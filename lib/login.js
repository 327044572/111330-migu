/**
 * 登录：插件自己开一个登录窗口（和客户端同一个插件会话，Cookie 留在插件里）。
 *
 * 咪咕网页的登录方式（扫码 / 短信 / 密码）都在官方登录页里，插件不伪造请求；
 * 登录成功后自动从网页里读用户 id 和 token，会员清晰度取流时再用它们。
 * 这是账号自己的权限，插件不做任何绕过。
 */

'use strict';

const util = require('../kit/main/util');

// 官网当前用的登录地址（sourceid 203058 + nodeId），从这里登录和官网弹窗里登录是同一套。
const LOGIN_URL = 'https://passport.migu.cn/login?sourceid=203058&apptype=2&forceAuthn=true'
  + '&isPassive=false&authType=&display=&nodeId=70027513&relayState=login&weibo=1'
  + '&callbackURL=' + encodeURIComponent('https://www.miguvideo.com/p/home/');
// 登录态所在的站点（登录页在 passport.migu.cn，凭证只落在 www.miguvideo.com 的页面里）
const WEB = 'https://www.miguvideo.com';
const TOKEN_URL = 'https://webapi.miguvideo.com/gateway/userCenterLogin/login/getToken'
  + '?clientId=79acd784-cbbb-4cae-8778-8723e001164b&timestamp=';
const INFO_URLS = [
  'https://webapi.miguvideo.com/gateway/user/videox/v1/user-infos',
  'https://webapi.miguvideo.com/gateway/user/videox/v1/user-info',
  'https://webapi.miguvideo.com/gateway/user/v1/member-info'
];

// 网页端发请求时带的头，插件直接照抄
const WEB_HEADERS = {
  TerminalId: 'h5',
  appId: 'miguvideo',
  channel: 'H5',
  clientId: '27fb3129-5a54-45bc-8af1-7dc8f1155501',
  'Support-Pendant': '1'
};

// 咪咕网页把用户信息存在混淆过名字的 key 里（例如 _dl$.t[_dl$.ai]），
// 所以不能只按 key 名筛选：全部 key 都读一份短内容，让 digUser 自己去翻。
const READ_PAGE_JS = `(() => {
  const out = { keys: {}, info: null, infoUser: null, info2: null, userinfo: null, header: null, isLogin: null };
  // 咪咕网页把登录态固定存在这几个名字里（resetMGU 里 _dl$.t[211]='userInfo'、[288]='token'），
  // 这些 key 不管多长都带走；其他 key 只挑内容像数据的，避免把压缩过的代码块也塞回来。
  const NAMED = /^(userinfo|userdata|token|migutoken|userid|usertoken|user_token)$/i;
  const take = (store, prefix) => {
    try {
      const n = store.length;
      for (let i = 0; i < n; i++) {
        const k = store.key(i);
        if (!k) continue;
        const v = store.getItem(k);
        if (!v) continue;
        const named = NAMED.test(String(k).replace(/^s:/, ''));
        if (!named && (v.length > 4000 || !/[{}]|token|user/i.test(v))) continue;
        out.keys[prefix + k] = v.length > 20000 ? v.slice(0, 20000) : v;
      }
    } catch (e) { /* 跨域页面读不到就算了 */ }
  };
  take(localStorage, '');
  take(sessionStorage, 's:');
  try {
    const mi = window.mgUserInfo;
    if (mi && typeof mi === 'object') {
      if (typeof mi.isLogin === 'function') { try { out.isLogin = !!mi.isLogin(); } catch (e) { /* ignore */ } }
      if (mi.info && typeof mi.info === 'object') {
        out.info = mi.info;
        if (mi.info.encryptedUserInfo) out.encrypted = mi.info.encryptedUserInfo;
        if (mi.info.userInfo && typeof mi.info.userInfo === 'object') {
          out.infoUser = mi.info.userInfo;
          out.info = Object.assign({}, mi.info, mi.info.userInfo);
        }
      }
      // 网页自己有解码好的登录信息，比接口返回的加密串可靠
      if (typeof mi.getUserInfo === 'function') { try { out.info2 = mi.getUserInfo(); } catch (e) { /* ignore */ } }
      if (typeof mi.getEncryptedUserInfo === 'function') { try { out.userinfo = mi.getEncryptedUserInfo(); } catch (e) { /* ignore */ } }
      if (typeof mi.getHeaderParams === 'function') { try { out.header = mi.getHeaderParams(); } catch (e) { /* ignore */ } }
      out.mgUserInfo = { keys: Object.keys(mi).slice(0, 30) };
    }
  } catch (e) { /* ignore */ }
  try { out.cookie = document.cookie; } catch (e) { /* ignore */ }
  try { out.href = location.href; } catch (e) { /* ignore */ }
  return out;
})()`;

const SYNC_TTL = 60 * 1000;
const syncCache = { cookie: '', at: 0, user: null };

/**
 * 登录凭证存在插件设置里，所以必须在 SETTINGS 里声明默认值：
 * 底座的 Settings 只接受声明过的键，没声明的会被 **静默丢弃**。
 * 这里曾经的键就没声明，结果每次登录都「读取成功」却什么都没存下，
 * 重启后凭证没了、取流一直按未登录降到 480P。
 */
const ACCOUNT_SETTINGS = {
  miguUserId: '',
  miguUserToken: '',
  miguName: '',
  miguVip: false,
  miguVipEnd: '',
  miguTokenBad: false
};

/** 从任意 JSON 里翻出用户 id / token / 昵称 / 会员字段（咪咕各接口字段名不统一） */
function digUser(value, depth, acc) {
  const d = depth || 0;
  const a = acc || { userId: '', userToken: '', mobile: '', name: '', vip: false, vipEnd: '' };
  if (d > 6 || value === null || typeof value !== 'object') return a;
  for (const key of Object.keys(value)) {
    const v = value[key];
    // 会员标记常常是布尔值（isMember: true / isVip: false），先单独处理：
    // 只认「键名里带 vip / member」且值为真的，免得把 memberLevel 之类的数字误判成会员
    if (!a.vip && (v === true || v === 1) && /vip|member/i.test(key)) a.vip = true;
    if (typeof v === 'string' || typeof v === 'number') {
      const s = String(v).trim();
      if (!a.userId && /^(userId|uid|userID|mgUserId|accountId)$/i.test(key) && s && s.length <= 40) a.userId = s;
      else if (!a.userToken && /^(userToken|token|accessToken|mgUserToken|user_token)$/i.test(key) && s.length >= 8 && s.length <= 2048) a.userToken = s;
      else if (!a.mobile && /^(mobile|phone|msisdn)$/i.test(key) && /^\d{10,13}$/.test(s)) a.mobile = s;
      else if (!a.name && /^(nickName|nickname|nick|userName|sname|uname|name|displayName)$/i.test(key) && s && s.length <= 60) a.name = s;
      else if (!a.vip && /vip|member/i.test(key) && /vip|会员|权益/i.test(s)) a.vip = true;
      else if (!a.vipEnd && /^(vipEndTime|memberEndTime|vipExpire|endTime|expireTime)$/i.test(key) && /^\d{4}-\d{2}-\d{2}/.test(s)) a.vipEnd = s.slice(0, 10);
    } else if (v && typeof v === 'object') {
      digUser(v, d + 1, a);
    }
  }
  return a;
}

function mergeUser(target, next) {
  const t = target || {};
  const n = next || {};
  return {
    userId: t.userId || n.userId || '',
    userToken: t.userToken || n.userToken || '',
    mobile: t.mobile || n.mobile || '',
    name: t.name || n.name || '',
    vip: t.vip || n.vip || false,
    vipEnd: t.vipEnd || n.vipEnd || ''
  };
}

/** 用插件会话里的 Cookie 到网页接口换 userId / userToken */
async function webUser(http, cookie, options) {
  const o = options || {};
  if (!cookie) return null;
  const timeout = Number(o.timeout) > 0 ? Number(o.timeout) : 12000;
  const headers = Object.assign({}, WEB_HEADERS, { Cookie: cookie });
  let user = null;
  for (const url of INFO_URLS) {
    try {
      const res = await http.request(url, {
        headers,
        signal: o.signal,
        timeout,
        maxBytes: 2 * 1024 * 1024
      });
      if (res.status !== 200) continue;
      let j = null;
      try { j = JSON.parse(res.data); } catch (e) { continue; }
      user = mergeUser(user, digUser(j, 0));
    } catch (e) { /* 换下一个接口 */ }
  }
  if (user && !user.userToken) {
    try {
      // 这个接口现在只接 POST（GET 会 405），请求体留空即可，身份靠 Cookie
      const res = await http.request(TOKEN_URL + Date.now(), {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json;charset=UTF-8' }, WEB_HEADERS, { Cookie: cookie }),
        json: {},
        signal: o.signal,
        timeout,
        maxBytes: 1024 * 1024
      });
      if (res.status === 200) {
        const j = JSON.parse(res.data);
        user = mergeUser(user, digUser(j, 0));
      }
    } catch (e) { /* ignore */ }
  }
  return user && user.userToken ? user : user;
}

/** 页面里读到的 mgUserInfo / localStorage 就是登录凭证本身 */
function pageUser(payload) {
  const p = payload || {};
  // 网页自己解码好的登录信息（mgUserInfo.getUserInfo() / info.userInfo）最可信，
  // 优先用它；注意 encryptedUserInfo 是给网页播放器加密通道用的另一套凭证，
  // 不能当成普通 userId / userToken 发给安卓取流接口（那样服务器不认，会静默降到 480P）。
  let user = mergeUser(null, digUser(p.info2 || {}, 0));
  user = mergeUser(user, digUser(p.infoUser || {}, 0));
  const info = p.info && typeof p.info === 'object' ? Object.assign({}, p.info) : {};
  delete info.encryptedUserInfo;
  delete info.encryptedUserHeaderInfo;
  user = mergeUser(user, digUser(info, 0));
  user = mergeUser(user, digUser(p.header || {}, 0));
  for (const k of Object.keys(p.keys || {})) {
    if (/encrypt/i.test(k)) continue;
    const raw = String(p.keys[k] || '');
    if (!raw) continue;
    if (raw.startsWith('{') || raw.startsWith('[')) {
      try { user = mergeUser(user, digUser(JSON.parse(raw), 0)); } catch (e) { /* 不是 JSON */ }
    }
    if (!user.userToken && /token/i.test(k) && raw.length >= 8 && raw.length <= 2048 && !/^[{\[]/.test(raw)) {
      user.userToken = raw;
    }
    if (!user.userId && /^(userid|uid)$/i.test(k.replace(/^s:/, '')) && /^[0-9]{6,}$/.test(raw)) user.userId = raw;
  }
  if (!user.userId) {
    const m = /(?:^|;)\s*(?:userId|uid|USERID)=([0-9]+)/i.exec(String(p.cookie || ''));
    if (m) user.userId = m[1];
  }
  // 有些登录态只把 token 放在页面可见的 Cookie 里，localStorage 里没有
  if (!user.userToken) {
    const m = /(?:^|;)\s*(?:userToken|usertoken|USERTOKEN|mgUserToken)=([^;]+)/i.exec(String(p.cookie || ''));
    if (m && m[1] && m[1].length >= 8 && m[1].length <= 2048) {
      let token = m[1];
      try { token = decodeURIComponent(token); } catch (e) { /* 本来就是明文 */ }
      if (token.length >= 8 && token.length <= 2048) user.userToken = token;
    }
  }
  // 登录成功后咪咕会把 userId / userToken 拼在跳转地址上（网页参数名是 userId / token / miguToken）
  if (!user.userId || !user.userToken) {
    try {
      const q = new URL(String(p.href || '')).searchParams;
      if (!user.userId && /^[0-9]{5,}$/.test(q.get('userId') || '')) user.userId = q.get('userId');
      const qToken = q.get('userToken') || q.get('token') || q.get('miguToken') || '';
      if (!user.userToken && /^[A-Za-z0-9._~+\/-]{8,}$/.test(qToken)) user.userToken = qToken;
    } catch (e) { /* 地址不是合法的 URL */ }
  }
  return user;
}

/**
 * Cookie 里有没有咪咕的登录身份。匿名访客的 Cookie 里也常有叫 token 的字段，
 * 所以要求值像真的身份：userId 是长数字，token 是够长的随机串。
 */
function cookieIdentity(header) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    let value = part.slice(i + 1).trim();
    try { value = decodeURIComponent(value); } catch (e) { /* 原文 */ }
    if (/^(userId|uid|USERID|mgUserId)$/.test(name) && /^[0-9]{5,}$/.test(value)) return true;
    if (/user[_]?token|mgUserToken|^(usertoken|USERTOKEN|token)$/i.test(name)
      && /^[A-Za-z0-9._~+\/-]{12,}$/.test(value)) return true;
  }
  return false;
}

async function cookieOf(app) {
  try {
    return await app.accounts.pluginCookieHeader('https://www.miguvideo.com/');
  } catch (e) {
    return '';
  }
}

/**
 * 读一个网页窗口里的登录态。
 *
 * 咪咕网页的登录信息只活在页面里（window.mgUserInfo.info.userInfo 带 userId / userToken），
 * 而网页自己的用户接口返回的是一串加密数据，用 Cookie 去「换 token」换不出来。
 * 所以登录窗口 / 官网浏览窗口里登录过之后，直接从页面读是最可靠的方式。
 *
 * 页面刚跳转完时 mgUserInfo 还没初始化完，所以在 waitMs 内重试几次。
 * @returns {Promise<object|null>}
 */
async function readWindowUser(win, waitMs) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return null;
  const wc = win.webContents || win;
  if (!wc || typeof wc.executeJavaScript !== 'function') return null;
  const deadline = Date.now() + (Number(waitMs) > 0 ? Number(waitMs) : 0);
  for (;;) {
    let payload = null;
    try {
      payload = await raceTimeout(wc.executeJavaScript(READ_PAGE_JS, false), 4000);
    } catch (e) { /* 页面正在跳转 */ }
    if (payload && payload !== TIMEOUT) {
      // 页面不在 miguvideo.com 上（还停在登录页、或用户在看别的站）：这里读不到登录态，
      // 也就不用在接下来的几秒里反复读，直接把窗口留给用户。
      const host = hostOfUrl(payload.href);
      if (host && !isVideoSite(host)) return null;
      const user = pageUser(payload);
      if (user.userId && user.userToken) return user;
      // 网页明确说没登录、且不是「还没初始化」，就不用再等
      if (payload.isLogin === false && !payload.info) return null;
    }
    if (Date.now() >= deadline) return null;
    await sleep(600);
  }
}

/** 找一个能读到登录态的窗口：登录窗口 → 官网浏览窗口 */
function windowsOf(app) {
  const out = [];
  try {
    if (app && app.loginWin && !app.loginWin.isDestroyed()) out.push(app.loginWin);
  } catch (e) { /* ignore */ }
  try {
    const browser = require('./browser');
    const win = browser.currentWindow && browser.currentWindow();
    if (win) out.push(win);
  } catch (e) { /* ignore */ }
  return out;
}

/** 窗口现在停在哪个网址（子进程代理只能拿到缓存的网址，拿不到就返回空） */
function windowUrl(win) {
  try {
    const wc = win && (win.webContents || win);
    if (wc && typeof wc.getURL === 'function') return String(wc.getURL() || '');
  } catch (e) { /* ignore */ }
  return '';
}

/**
 * 窗口当前页面的域名。子进程里的 webContents.getURL() 只是缓存，页面跳转后
 * 常常还是旧值，所以直接问页面要 location.hostname。
 * @returns {Promise<string>} 读不到返回空串
 */
async function pageHost(win) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return '';
  const wc = win.webContents || win;
  if (!wc || typeof wc.executeJavaScript !== 'function') return '';
  try {
    const host = await raceTimeout(wc.executeJavaScript('location.hostname', false), 2500);
    if (host && host !== TIMEOUT) return String(host).toLowerCase();
  } catch (e) { /* 页面正在跳转 */ }
  try {
    return new URL(windowUrl(win)).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

/** 咪咕自己的站点（登录页 passport.migu.cn / 官网 miguvideo.com） */
function isMiguSite(host) {
  return /(^|\.)(migu\.cn|miguvideo\.com)$/i.test(String(host || ''));
}

/** 能读到登录态的页面（只有 miguvideo.com 的页面有 window.mgUserInfo） */
function isVideoSite(host) {
  return /(^|\.)miguvideo\.com$/i.test(String(host || ''));
}

function hostOfUrl(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

/** 窗口是否停在咪咕视频自己的页面（登录态只在这个域的页面里） */
async function onMiguVideoPage(win) {
  return isVideoSite(await pageHost(win));
}

/**
 * 登录窗口里点「保存登录」时，如果窗口还停在登录页（passport.migu.cn），
 * 直接读是读不到登录态的，用户会觉得「点了没反应」。这种情况下把窗口带回官网
 * 读一次。只有用户主动点保存时才走这里，被动刷新不会调用。
 * @returns {Promise<object|null>}
 */
async function harvestFromLoginPage(win, options) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return null;
  const o = options || {};
  if (await onMiguVideoPage(win)) return null;
  try {
    const wc = win.webContents || win;
    if (wc && typeof wc.loadURL === 'function') {
      await Promise.resolve(wc.loadURL(`${WEB}/p/home/`)).catch(() => {});
    }
  } catch (e) { return null; }
  return readWindowUser(win, o.afterNavigateMs || 6000);
}

/**
 * 从一个网页窗口里取登录态。
 *
 * 咪咕的登录页在 passport.migu.cn，登录态只存在 www.miguvideo.com 的页面里
 * （window.mgUserInfo.info.userInfo 带 userId / userToken）。登录成功后咪咕会自己
 * 跳回 callbackURL，那时才读得到——所以这里只读、不替用户跳转：
 * 被动刷新时跳转会把用户正在填的登录表单刷掉，比读不到更糟。
 *
 * @returns {Promise<object|null>}
 */
async function harvestUser(win, options) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return null;
  const o = options || {};
  const user = await readWindowUser(win, o.waitMs || 0);
  return user && user.userId && user.userToken ? user : null;
}

/**
 * 窗口还停在登录页，但插件会话里已经有登录身份：把窗口带回官网，
 * 下一次确认就能读到 mgUserInfo 里的凭证。
 *
 * 只在 Cookie 里确实有身份时才做——正在填登录表单的人是匿名会话，
 * 不会被动跳走；同一个窗口 20 秒内最多跳一次，防止反复刷新。
 * @returns {boolean} 这次是不是真的开始跳了
 */
const nudged = new WeakMap();

/**
 * 登录页（passport.migu.cn）的登录是不是已经成功了。
 *
 * 实测：没登录时登录页一个 Cookie 都没有；登录成功后咪咕会在 migu.cn 上写 SSO 的
 * Cookie，然后才跳回官网。所以「migu.cn 上出现了 Cookie」就说明登录已经完成、
 * 只是窗口还停在登录页没跳走。这时把窗口带回官网是安全的；一个 Cookie 都没有时不跳，
 * 免得把用户正在扫码 / 填手机号的表单刷掉。
 * @returns {Promise<boolean>}
 */
async function loginLikelyDone(app) {
  try {
    const { session } = require('electron');
    const partition = app && app.ctx && app.ctx.partition;
    if (!session || !partition) return false;
    const cookies = await session.fromPartition(String(partition)).cookies.get({ domain: 'migu.cn' });
    return !!(cookies && cookies.length);
  } catch (e) {
    return false;
  }
}

function nudgeToVideoPage(win, allowed) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false;
  if (!allowed) return false;
  const now = Date.now();
  if (now - (nudged.get(win) || 0) < 20000) return false;
  nudged.set(win, now);
  try {
    const wc = win.webContents || win;
    if (wc && typeof wc.loadURL === 'function') {
      Promise.resolve(wc.loadURL(`${WEB}/p/home/`)).catch(() => {});
      return true;
    }
  } catch (e) { /* ignore */ }
  return false;
}

/** 从插件里打开的网页窗口读一次登录态（登录窗口优先，其次官网浏览窗口） */
async function userFromWindows(app, waitMs, options) {
  const o = Object.assign({}, options || {}, { waitMs });
  for (const win of windowsOf(app)) {
    const user = await harvestUser(win, o);
    if (user && user.userId && user.userToken) return user;
  }
  return null;
}

const TIMEOUT = Symbol('timeout');

function raceTimeout(promise, ms) {
  let timer = null;
  const guard = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), ms); });
  const settled = Promise.resolve(promise).then((value) => ({ value }), (error) => ({ error }));
  return Promise.race([settled, guard]).then((r) => {
    clearTimeout(timer);
    if (r === TIMEOUT) return TIMEOUT;
    if (r && r.error) throw r.error;
    return r && r.value;
  });
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t && t.unref) t.unref();
  });
}

/** 当前保存的账号信息 */
function saved(app) {
  return {
    userId: String(app.settings.get('miguUserId') || ''),
    userToken: String(app.settings.get('miguUserToken') || ''),
    name: String(app.settings.get('miguName') || ''),
    vip: app.settings.get('miguVip') === true,
    vipEnd: String(app.settings.get('miguVipEnd') || '')
  };
}

function save(app, user) {
  const before = saved(app);
  const n = user || {};
  // 关键：新读到的是完整凭证（userId + userToken 都有）时必须整体替换。
  // 以前这里用 mergeUser(before, user)「旧的优先」，只要设置里存过残缺 / 过期的
  // userId，重新登录读到的新 token 就会被旧 userId 盖住，拼成一个服务器不认的身份：
  // 界面显示「已读取登录」，取流却静默降到 480P。
  const complete = !!(n.userId && n.userToken);
  const hadBefore = !!(before.userId && before.userToken);
  // 凭证只能成对更新：只读到新 token、没读到 userId 时，绝不能拿它去配旧 userId，
  // 那会拼出一个服务器不认的身份（同样会静默降到 480P）。
  const useNew = complete || (!hadBefore && !!(n.userId || n.userToken));
  const sameUser = complete && before.userId === n.userId;
  const s = {
    userId: useNew ? (n.userId || '') : before.userId,
    userToken: useNew ? (n.userToken || '') : before.userToken,
    name: n.name || (complete && !sameUser ? '' : before.name) || '',
    vip: complete
      ? !!(n.vip || (sameUser && before.vip))
      : !!(n.vip || before.vip),
    vipEnd: n.vipEnd || (complete && !sameUser ? '' : before.vipEnd) || ''
  };
  const name = s.name || '';
  // 值没变就别写设置：套件确认登录态时会反复调用，不必要地写设置会触发界面刷新
  if (s.userId !== before.userId || s.userToken !== before.userToken
    || name !== before.name || s.vip !== before.vip || s.vipEnd !== before.vipEnd
    || app.settings.get('miguTokenBad') === true) {
    app.settings.patch({
      miguUserId: s.userId,
      miguUserToken: s.userToken,
      miguName: name,
      miguVip: s.vip,
      miguVipEnd: s.vipEnd,
      // 新的完整凭证一定重新验证过，先清掉「失效」标记
      miguTokenBad: complete ? false : app.settings.get('miguTokenBad') === true
    });
  }
  // 以设置里实际存下的值为准：底座对没声明的设置项不会报错，只会悄悄丢掉。
  // 这里再读一次，写不进去就能被上层发现，而不是显示「已读取登录」却什么都没存。
  const stored = saved(app);
  if (stored.userId !== s.userId || stored.userToken !== s.userToken) {
    if (typeof app.log === 'function') {
      app.log('登录凭证没有写进设置（miguUserId / miguUserToken 未在 SETTINGS 里声明？）');
    }
  }
  return stored;
}

/** 记录取流接口对这份凭证的判定：true = 服务器不认（会静默降到 480P） */
function markToken(app, bad) {
  const next = !!bad;
  if ((app.settings.get('miguTokenBad') === true) !== next) app.settings.patch({ miguTokenBad: next });
}

/**
 * 现在能不能用会员：有 token 才算；只有 Cookie 的话网页登录了，但取流需要 token。
 * @returns {Promise<object>}
 */
async function state(app) {
  const s = saved(app);
  const cookie = await cookieOf(app);
  // 只有 Cookie 里带着真正的登录身份才算「网页已登录」。
  // 匿名访客的会话里也有统计 / 设备 Cookie，按「有 Cookie」判断会让每个没登录的人都看到
  // 「网页已登录·缺凭证」，以为是自己没登上。
  const webIdentity = cookieIdentity(cookie);
  return {
    loggedIn: !!(s.userId && s.userToken),
    hasCookie: webIdentity,
    userId: s.userId,
    name: s.name || (s.userId ? `咪咕账号 ${s.userId}` : ''),
    vip: !!s.vip,
    vipEnd: s.vipEnd,
    // 取流接口明确说过这份凭证不认（过期 / 账号不匹配）：界面提示重新登录
    tokenInvalid: s.userId && s.userToken ? app.settings.get('miguTokenBad') === true : false,
    tokenMissing: webIdentity && !(s.userId && s.userToken)
  };
}

/**
 * 用插件会话里的 Cookie 换出 userId / userToken 并存下来。
 * 网页（登录窗口 / 官网浏览）里登录后，调用它能顺手把 token 拿到，
 * 这样别再让用户看到「网页已登录·缺凭证」这种半截状态。
 * @returns {Promise<{ok:boolean, user?:object, reason?:string}>}
 */
async function sync(app, options) {
  const o = options || {};
  // 先读插件里打开的网页窗口：咪咕的登录态只存在页面里，Cookie 换不出 token
  if (o.cookie === undefined && o.fromWindow !== false) {
    const winUser = await userFromWindows(app, o.waitMs || 0);
    if (winUser) {
      const s = save(app, winUser);
      const loggedIn = !!(s.userId && s.userToken);
      app.emit('account', Object.assign({ loggedIn, source: '网页' }, s));
      return { ok: loggedIn, user: s, reason: loggedIn ? '' : '读到了登录信息，但没能存下来，请重试' };
    }
  }
  const cookie = o.cookie !== undefined ? String(o.cookie || '') : await cookieOf(app);
  if (!cookie) {
    return { ok: false, reason: '还没有读到登录凭证：请点右上角「登录」在插件里登录一次，或在「官网浏览」里登录后点窗口里的「同步登录」' };
  }
  const user = await webUser(app.http, cookie, { timeout: o.timeout || 10000 });
  if (user && user.userId && user.userToken) {
    const s = save(app, user);
    const loggedIn = !!(s.userId && s.userToken);
    app.emit('account', Object.assign({ loggedIn, source: '网页' }, s));
    return { ok: loggedIn, user: s, reason: loggedIn ? '' : '读到了登录信息，但没能存下来，请重试' };
  }
  if (user && (user.userId || user.name)) {
    // 只换到身份、没换到 token：也存下昵称 / userId，界面上能说清楚是谁
    const s = save(app, user);
    return { ok: false, user: s, reason: '网页里登录了，但咪咕没给下载用的 token：请点右上角「登录」在登录窗口里重新登录一次' };
  }
  if (cookieIdentity(cookie)) {
    return { ok: false, reason: '网页里有登录 Cookie，但咪咕没拿它换出下载用的 token：请在「官网浏览」窗口里打开咪咕官网、确认右上角已是登录状态，再点「读取登录」' };
  }
  return { ok: false, reason: '插件里还没有登录咪咕：请点右上角「登录」登录一次' };
}

/**
 * 给套件的「插件内登录」用的检查：套件打开登录窗口后，
 * 点「保存登录」/ 登录后跳回官网时都会调到这里确认登录态。
 *
 * 关键是**不能只凭 Cookie 判断**：咪咕网页登录后 Cookie 里没有可直接用于取流的 token，
 * 网页接口返回的又是加密串，所以先读窗口页面里的 mgUserInfo，只有读不到才退回 Cookie 换 token。
 *
 * @param {object} app
 * @param {string} cookie
 * @param {{active?:boolean}} [options] active=true 表示是用户点了「保存登录」，
 *   可以把停在登录页的窗口带回官网再读；界面被动刷新时不能跳转。
 * @returns {Promise<{loggedIn:boolean, name:string, error?:string}>}
 */
async function check(app, cookie, options) {
  const o = options || {};
  // 登录窗口刚跳回官网那一下，页面的 mgUserInfo 还没初始化完（套件每次跳转都会来问一次），
  // 所以登录窗口开着的时候多等两三秒再下结论，不然自动保存会落空、用户以为「点了没反应」。
  let hasLoginWin = false;
  try {
    hasLoginWin = !!(app && app.loginWin && !app.loginWin.isDestroyed());
  } catch (e) { /* ignore */ }
  const waitMs = o.waitMs !== undefined ? o.waitMs : (o.active || hasLoginWin ? 2500 : 0);
  // 1. 优先读登录窗口 / 官网浏览窗口里的真实登录态（咪咕自己解码好的 userId + userToken）
  let winUser = null;
  try {
    winUser = await userFromWindows(app, waitMs);
  } catch (e) { /* 窗口读不到就继续走 Cookie */ }
  // 2. 还停在登录页，但登录其实已经完成（会话里有 migu.cn 的 SSO Cookie）：带回官网读一次。
  //    没完成时绝不跳——用户可能正在登录页里扫码 / 填手机号，跳走等于把他的表单刷掉。
  if (!winUser && hasLoginWin && await loginLikelyDone(app)) {
    for (const win of windowsOf(app)) {
      try {
        if (await onMiguVideoPage(win)) continue;
        if (nudgeToVideoPage(win, true)) {
          winUser = await readWindowUser(win, 8000);
        }
      } catch (e) { /* ignore */ }
      if (winUser) break;
    }
  }
  if (winUser) {
    const s = save(app, winUser);
    const result = { loggedIn: !!(s.userId && s.userToken), name: s.name || s.mobile || '' };
    syncCache.cookie = String(cookie || '');
    syncCache.at = Date.now();
    syncCache.user = result;
    return result;
  }

  const header = String(cookie || '');
  if (!header) return { loggedIn: false, name: '' };
  // 换 token 要发几个请求，短时间内重复确认就用缓存，避免界面卡顿
  if (syncCache.cookie === header && Date.now() - syncCache.at < SYNC_TTL) {
    return syncCache.user || { loggedIn: false, name: '' };
  }
  let result = null;
  try {
    const r = await sync(app, { cookie: header, timeout: 5000 });
    result = r.user
      ? { loggedIn: !!(r.user.userId && r.user.userToken), name: r.user.name || r.user.mobile || '' }
      : { loggedIn: cookieIdentity(header), name: '' };
  } catch (e) {
    result = { loggedIn: cookieIdentity(header), name: '', error: (e && e.message) || String(e) };
  }
  // 只缓存「已登录」：没登录时用户随时可能在登录窗口里登完，缓存成 false 会让下一次确认
  // 直接返回旧结论，登录窗口看起来就像点了没反应。
  if (result.loggedIn) {
    syncCache.cookie = header;
    syncCache.at = Date.now();
    syncCache.user = result;
  }
  return result;
}

/** 手动保存用户给的 userId / userToken */
function importToken(app, payload) {
  const userId = String((payload && payload.userId) || '').trim();
  const userToken = String((payload && payload.userToken) || '').trim();
  if (!userId || !userToken) throw util.userError('userId 和 userToken 都要填');
  if (!/^[0-9]{4,}$/.test(userId)) throw util.userError('userId 一般是一串数字，请检查');
  if (userToken.length < 8) throw util.userError('userToken 太短，请检查');
  const s = save(app, { userId, userToken, name: `咪咕账号 ${userId}` });
  app.emit('account', Object.assign({ loggedIn: !!(s.userId && s.userToken) }, s, { source: '手动' }));
  return s;
}

/**
 * 正在用的凭证被服务器判定为未登录时，重新从打开的网页窗口 / Cookie 读一次。
 * @returns {Promise<{userId:string, userToken:string, changed:boolean}>}
 */
async function refresh(app, options) {
  const before = saved(app);
  try {
    const r = await sync(app, Object.assign({ waitMs: 1500 }, options || {}));
    if (r && r.ok && r.user) {
      return {
        userId: r.user.userId,
        userToken: r.user.userToken,
        changed: r.user.userId !== before.userId || r.user.userToken !== before.userToken
      };
    }
  } catch (e) { /* 读不到就用原来的 */ }
  const now = saved(app);
  return {
    userId: now.userId,
    userToken: now.userToken,
    changed: now.userId !== before.userId || now.userToken !== before.userToken
  };
}

async function logout(app) {
  app.settings.patch({ miguUserId: '', miguUserToken: '', miguName: '', miguVip: false, miguVipEnd: '', miguTokenBad: false });
  try {
    await app.accounts.clearPluginLogin();
  } catch (e) { /* ignore */ }
  return state(app);
}

module.exports = {
  LOGIN_URL,
  ACCOUNT_SETTINGS,
  check,
  sync,
  refresh,
  cookieIdentity,
  importToken,
  logout,
  state,
  saved,
  save,
  markToken,
  webUser,
  digUser,
  pageUser,
  readWindowUser,
  userFromWindows,
  harvestFromLoginPage,
  loginLikelyDone,
  pageHost,
  isMiguSite,
  isVideoSite,
  READ_PAGE_JS
};
