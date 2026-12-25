/**
 * 咪咕视频取流协议（全部逻辑在插件里，不依赖任何外部解析站）。
 *
 * 1. 节目信息：webapi 的 content-info / episode-infos，直接给出剧名、集数、每集 pID。
 * 2. 取流：play.miguvideo.com 的安卓端 playurl，签名 = md5(md5(时间戳+pID+版本) + 固定盐)。
 * 3. 防盗链：返回的地址还要按安卓客户端的算法拼一段 ddCalcu 校验串，请求后 302 才是真 m3u8。
 * 4. 会员清晰度：请求头带 UserId / UserToken，账号有会员时服务器才给蓝光 / 原画 / 4K，
 *    没有权限时服务器自动降回标清，这里如实显示实际拿到的清晰度，不做任何绕过。
 */

'use strict';

const crypto = require('crypto');
const util = require('../kit/main/util');
const UA_DESKTOP = require('../kit/main/http').UA.desktop;

const WEB = 'https://www.miguvideo.com';
const PLAY = 'https://play.miguvideo.com/playurl/v1/play/playurl';
const API = 'https://webapi.miguvideo.com/gateway';
// 直播页右侧栏的数据：recommendList 是【进球】【花絮】这类比赛片段，replayList 是全场回放
const ALLVIEW = 'https://vms-sc.miguvideo.com/vms-match/v5/staticcache/basic/all-view-list';

const APP_VERSION = '26000370';
const SIGN_SALT = '3ce941cc3cbc40528bfd1c64f9fdf6c0migu0123';
const SALT = '1230024';
const UA = 'okhttp/3.12.0';
const CHANNEL_ID = '2600037000-99000-200300220100002';

// ddCalcu 用到的字母表与固定词
const DD_KEYS = 'cdabyzwxkl';
const DD_WORDS = ['v', 'a', '0', 'a'];

/** 清晰度档位：rateType → 名称。4 及以上要账号有会员，服务器说了算。 */
const QUALITIES = [
  { key: 2, name: '标清 540P', vip: false },
  { key: 3, name: '高清 720P', vip: false },
  { key: 4, name: '蓝光 1080P', vip: true },
  { key: 7, name: '原画', vip: true },
  { key: 9, name: '4K', vip: true }
];

function qualityOf(rateType) {
  const n = Number(rateType);
  return QUALITIES.find((q) => q.key === n) || { key: n, name: n ? `清晰度 ${n}` : '未知', vip: n >= 4 };
}

function qualityName(rateType) {
  return qualityOf(rateType).name;
}

function md5(text) {
  return crypto.createHash('md5').update(String(text)).digest('hex');
}

function playSign(timestamp, contId) {
  return md5(md5(`${timestamp}${contId}${APP_VERSION}`) + SIGN_SALT);
}

function androidHeaders(auth) {
  const a = auth || {};
  const headers = {
    AppVersion: '2600037000',
    TerminalId: 'android',
    'X-UP-CLIENT-CHANNEL-ID': CHANNEL_ID,
    appCode: 'miguvideo_default_android',
    'User-Agent': UA
  };
  if (a.userId && a.userToken) {
    headers.UserId = String(a.userId).trim();
    headers.UserToken = String(a.userToken).trim();
  }
  return headers;
}

/**
 * 安卓客户端的 ddCalcu 校验串：把 puData 前后交错排列，再按位置插入 4 个字母，
 * 其中前两个跟清晰度和日期有关，登录后第一个换成用户 id 里的字符。
 */
function ddCalcu(puData, programId, rateType, userId) {
  const raw = String(puData || '');
  const pid = String(programId || '');
  if (!raw || !pid) return '';
  const id = String(userId || '');
  const words = DD_WORDS.slice();
  if (id && DD_KEYS[id[7]] !== undefined) words[0] = DD_KEYS[id[7]];
  if (rateType === '2') words[0] = 'v';
  if (id.length > 3 && id.length <= 8) words[0] = 'e';
  const today = new Date();
  const ds = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
  const len = raw.length;
  const out = [];
  for (let i = 0; i < len / 2; i++) {
    out.push(raw[len - i - 1]);
    out.push(raw[i]);
    if (i === 1) out.push(words[0]);
    else if (i === 2) out.push(DD_KEYS[Number(ds[0])]);
    else if (i === 3) out.push(DD_KEYS[Number(pid[6])]);
    else if (i === 4) out.push(words[3]);
  }
  return out.join('');
}

/** 调安卓 playurl，拿服务器愿意给的那一档地址 */
async function playurl(http, options) {
  const o = options || {};
  const contId = String(o.contId || '');
  if (!/^\d{6,}$/.test(contId)) throw util.userError('节目 id 无效');
  const rateType = Number(o.rateType) || 2;
  const ts = Date.now();
  const url = `${PLAY}?sign=${playSign(ts, contId)}&rateType=${rateType}&contId=${contId}`
    + `&timestamp=${ts}&salt=${SALT}&flvEnable=true&super4k=true&h265N=${o.h265 ? 'true' : 'false'}`;
  const res = await http.request(url, {
    headers: androidHeaders(o),
    signal: o.signal,
    timeout: 20000,
    responseType: 'json'
  });
  const j = res.data || {};
  const v = j.body && j.body.urlInfo;
  // 服务器对这个请求的登录判定：带了 UserId / UserToken 但这里还是 false，
  // 说明凭证不被接受（过期 / 账号不匹配），服务器会静默降回标清，必须让用户知道。
  const auth = (j.body && j.body.auth) || {};
  const logined = auth.logined === true;
  if (!v || !v.url) {
    const message = String(j.message || '');
    const rid = String(j.rid || '');
    if (/MEMBER|VIP/i.test(message) || rid.includes('MEMBER')) {
      const err = util.userError('这个清晰度需要咪咕会员：请在插件里登录有会员的账号，或先选低一档清晰度');
      err.logined = logined;
      throw err;
    }
    const err = util.userError(`取流失败：${message || `接口返回 ${j.code || '未知错误'}`}`);
    // 服务器把安卓取流接口整段拉黑（要求更新客户端）时，网页播放器还能正常播，
    // 交给网页取流兜底，记为全局限制，下载时不再按会员状态拦。
    if (rid === 'BLACK_APP_OR_TERMINAL' || /更新至最新版本/.test(message)) {
      err.code = 'WEB_ONLY';
      err.webGlobal = true;
      err.message = '咪咕已限制安卓取流接口（要求更新客户端），下载会自动改用网页播放地址';
    } else if (rid === 'ADVANCED_ON_DEMAND') {
      // 少数新节目（超前点播 / AI 漫剧）安卓端被限制，网页播放器能播，交给网页取流兜底
      err.code = 'WEB_ONLY';
    }
    err.logined = logined;
    throw err;
  }
  return {
    raw: String(v.url),
    granted: Number(v.rateType) || 2,
    rateDesc: String(v.rateDesc || qualityName(v.rateType) || ''),
    width: Number(v.mediaWidth) || 0,
    height: Number(v.mediaHeight) || 0,
    codec: String(v.videoCoding || ''),
    size: Number(v.mediaSize) || 0,
    trySee: Number(v.trySeeDuration) || 0,
    // 302 校验串要用服务器认的节目 id（个别节目的内容 id 和请求的 contId 不一样）
    contId: String((j.body && j.body.content && j.body.content.contId) || contId),
    logined,
    authResult: String(auth.authResult || ''),
    authDesc: String(auth.resultDesc || ''),
    member: auth.member === true,
    urlInfo: v
  };
}

/**
 * 取到真正能下的 m3u8：拼 ddCalcu 后请求一次，拿到 302 的目标地址。
 * @returns {Promise<object>} playurl 的结果 + { m3u8 }
 */
async function streamOf(http, options) {
  const o = options || {};
  const info = await playurl(http, o);
  const puData = info.raw.split('&puData=')[1] || '';
  const dd = ddCalcu(puData, info.contId || String(o.contId), String(info.granted), o.userId);
  const signed = dd ? `${info.raw}&ddCalcu=${dd}&sv=10004&ct=android` : info.raw;
  const res = await http.request(signed, {
    headers: { 'User-Agent': UA },
    redirect: 'manual',
    responseType: 'none',
    signal: o.signal,
    timeout: 15000
  });
  const location = res.headers.get('location') || '';
  const finalUrl = location ? new URL(location, signed).href : '';
  if (!finalUrl) {
    const why = res.status === 661
      ? '服务器拒绝了这次请求，可能是地址过期了，请重试'
      : '可能是账号没有这一档清晰度的权限';
    throw util.userError(`取播放地址失败（HTTP ${res.status}）：${why}`);
  }
  info.m3u8 = finalUrl;
  return info;
}

// ---------------- 节目信息 ----------------

function parseDuration(text) {
  const raw = String(text || '').trim();
  if (!raw) return 0;
  // 有些接口直接给秒数（回放常见）
  if (/^\d+$/.test(raw)) return Number(raw);
  const parts = raw.split(':').map((x) => Number(x));
  if (parts.length === 3 && parts.every(Number.isFinite)) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2 && parts.every(Number.isFinite)) return parts[0] * 60 + parts[1];
  return 0;
}

/** 时长显示：接口给秒数时转成 时:分:秒，已经是时间串就原样返回 */
function durationTextOf(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (!/^\d+$/.test(raw)) return raw;
  const total = Number(raw);
  if (!Number.isFinite(total) || total <= 0) return '';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = Math.floor(total % 60);
  const tail = `${String(m).padStart(h > 0 ? 2 : 1, '0')}:${String(sec).padStart(2, '0')}`;
  return h > 0 ? `${h}:${tail}` : tail;
}

/** 从「《剧名》第20集：标题」里抠出集号和标题 */
function episodeNumber(name) {
  const t = String(name || '');
  const m = /第\s*([0-9]{1,4})\s*[集话話期]/.exec(t);
  if (!m) return 0;
  return Number(m[1]);
}

function normalizeItem(raw, index) {
  const it = raw || {};
  const name = String(it.name || '').trim();
  const tip = it.tip || it.downloadTip || {};
  const vip = /VIP|MEMBER/i.test(String((tip && tip.code) || '')) || /VIP|会员/.test(String((tip && tip.msg) || ''));
  const num = episodeNumber(name) || Number(index) + 1;
  return {
    pid: String(it.pID || ''),
    index: num,
    name: name || `第 ${num} 集`,
    duration: parseDuration(it.duration),
    durationText: String(it.duration || ''),
    vip,
    tipText: String((tip && tip.msg) || '')
  };
}

/** 节目详情（单集 / 剧集 / 竖屏短视频都走这里） */
async function contentInfo(http, contId, options) {
  const o = options || {};
  const res = await http.request(`${API}/program/v2/cont/content-info/${contId}`, {
    headers: androidHeaders(o),
    signal: o.signal,
    timeout: 20000,
    responseType: 'json'
  });
  const j = res.data || {};
  const d = j.body && j.body.data;
  if (!d) {
    const err = util.userError(`没找到这个节目（id ${contId}），可能已经下架或链接不对`);
    err.code = 'NOT_FOUND';
    throw err;
  }
  const pics = d.pics || d.h5pics || {};
  const episodes = Array.isArray(d.datas) ? d.datas.map(normalizeItem).filter((x) => x.pid) : [];
  const playing = d.playing ? normalizeItem(Object.assign({}, d.playing, { tip: d.playing.downloadTip }), 0) : null;
  return {
    contId: String(d.epsID || d.pID || contId),
    assetId: String(d.assetID || ''),
    name: String(d.name || '').trim(),
    programType: String(d.programType || ''),
    programTypeV2: String(d.programTypeV2 || ''),
    epsCount: Number(d.epsCount || 0),
    updateEP: String(d.updateEP || ''),
    stateTime: String(d.stateTime || ''),
    year: String(d.year || ''),
    area: String(d.area || ''),
    score: String(d.score || ''),
    actor: String(d.actor || ''),
    director: String(d.director || ''),
    detail: String(d.detail || ''),
    label4K: !!d.label_4K,
    cover: String(pics.highResolutionH || pics.lowResolutionH || pics.highResolutionV || pics.lowResolutionV || ''),
    coverV: String(pics.highResolutionV || pics.lowResolutionV || ''),
    playing,
    episodes,
    raw: d
  };
}

/** 详情里没带剧集列表时，用 episode-infos 补全（这个接口一次给全） */
async function episodesOf(http, contId, options) {
  const o = options || {};
  try {
    const res = await http.request(`${API}/program/v1/cont/episode-infos?epsIDS=${encodeURIComponent(contId)}`, {
      headers: androidHeaders(o),
      signal: o.signal,
      timeout: 20000,
      responseType: 'json'
    });
    const j = res.data || {};
    const first = j.body && j.body.data && j.body.data[0];
    const list = first && Array.isArray(first.datas) ? first.datas : [];
    return list.map(normalizeItem).filter((x) => x.pid);
  } catch (e) {
    return [];
  }
}

/** 只给单集信息、没有剧集列表时的兜底 */
async function subContentsOf(http, contId, options) {
  const o = options || {};
  try {
    const res = await http.request(`${API}/program/v1/cont/subContent-info?contId=${encodeURIComponent(contId)}`, {
      headers: androidHeaders(o),
      signal: o.signal,
      timeout: 20000,
      responseType: 'json'
    });
    const j = res.data || {};
    const list = (j.body && j.body.datas) || [];
    return list.map(normalizeItem).filter((x) => x.pid);
  } catch (e) {
    return [];
  }
}

// ---------------- 直播频道（/p/live/…） ----------------

/**
 * 直播页里的数据是直接写在 HTML 里的 window.__INITIAL_BASIC_DATA__ = { 频道 id: {…} }。
 * 这里从 marker 后面把那段 JSON 抠出来（按括号配平，跳过字符串里的括号）。
 */
function extractJsonAfter(html, marker) {
  const i = String(html || '').indexOf(marker);
  if (i < 0) return null;
  const start = html.indexOf('{', i);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let k = start; k < html.length; k++) {
    const c = html[k];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, k + 1));
        } catch (e) {
          return null;
        }
      }
    }
  }
  return null;
}

function picOf(pics) {
  const p = pics || {};
  return String(p.highResolutionH || p.lowResolutionH || p.highResolutionV || p.lowResolutionV || '');
}

/** 直播页接口里的一个片段 / 回放：统一成和剧集一样的结构 */
function normalizeView(raw, index) {
  const it = raw || {};
  const tip = it.tip || {};
  // 注意：这里的 tip.code 常是 EXCLUSIVEPLAY（独播），不等于会员内容，不能当 VIP
  const vip = /VIP|MEMBER/i.test(String(tip.code || '')) || /VIP|会员/.test(String(tip.msg || ''));
  const dur = String(it.duration || '');
  return {
    pid: String(it.pID || ''),
    index: Number(index) + 1,
    name: String(it.name || '').trim(),
    duration: parseDuration(dur),
    durationText: durationTextOf(dur),
    vip,
    tipText: String(tip.msg || ''),
    cover: picOf(it.image) || picOf(it.h5pic)
  };
}

/**
 * 直播页右侧栏的列表（进球 / 花絮等比赛片段 + 全场回放）。
 *
 * 这个接口是页面自己用的，和 HTML 里的回放列表是同一份数据的另一种形态，
 * 但它带着片段的标题和时长，所以用来补充 / 兜底最合适（匿名也能读）。
 *
 * @returns {Promise<{clips: object[], replays: object[]}>}
 */
async function allViews(http, mgdbId, options) {
  const o = options || {};
  const id = String(mgdbId || '');
  if (!/^\d{6,}$/.test(id)) return { clips: [], replays: [] };
  const res = await http.request(`${ALLVIEW}/${id}/2/miguvideo`, {
    headers: { 'User-Agent': UA_DESKTOP },
    signal: o.signal,
    timeout: 20000,
    maxBytes: 8 * 1024 * 1024,
    responseType: 'json'
  });
  const j = res.data || {};
  const b = j.body && typeof j.body === 'object' ? j.body : {};
  const norm = (list) => (Array.isArray(list) ? list : []).map(normalizeView).filter((x) => /^\d{6,}$/.test(x.pid));
  return {
    clips: norm(b.recommendList),
    replays: norm(b.replayList),
    start: Number(b.startTime) || 0,
    end: Number(b.endTime) || 0
  };
}

/**
 * 读取一个直播频道页的信息。
 *
 * 直播频道的 id（比如 /p/live/120000586106）不是点播节目，content-info 查不到；
 * 页面数据里带着这场比赛的「回放列表」（replayList），右侧栏还有大堆【进球】【花絮】
 * 片段（recommendList）。这些都是普通的点播节目，可以按平常的取流方式下载；
 * 直播画面本身没法当文件下。
 *
 * @returns {Promise<object>} { title, competition, teams, live, ended, cover, replays, replayItems, clips }
 */
async function liveRoom(http, mgdbId, options) {
  const o = options || {};
  const id = String(mgdbId || '');
  if (!/^\d{6,}$/.test(id)) throw util.userError('直播频道 id 无效');

  // 右侧栏列表（带标题 / 时长），拿不到不影响主流程
  let views = { clips: [], replays: [], start: 0, end: 0 };
  try {
    views = await allViews(http, id, o);
  } catch (e) {
    if (e && e.code === 'ABORTED') throw e;
  }

  const page = `${WEB}/p/live/${id}`;
  let html = '';
  let pageError = '';
  try {
    const res = await http.request(page, {
      headers: { 'User-Agent': UA_DESKTOP },
      signal: o.signal,
      timeout: 20000,
      maxBytes: 16 * 1024 * 1024,
      responseType: 'text'
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    html = String(res.data || '');
  } catch (e) {
    if (e && e.code === 'ABORTED') throw e;
    pageError = '打开这个直播页失败，请检查链接或稍后再试';
  }
  const all = html ? extractJsonAfter(html, '__INITIAL_BASIC_DATA__') : null;
  const node = all && (all[id] || Object.keys(all).map((k) => all[k]).find((v) => v && v.body && String(v.body.mgdbId || '') === id));
  const body = node && node.body;

  // 页面结构变了 / 打不开时，只要接口里还有片段或回放，就先把能下的列出来
  if (!body) {
    if (views.clips.length || views.replays.length) {
      const now = Date.now();
      return {
        mgdbId: id,
        title: '咪咕直播',
        competition: '',
        teams: [],
        live: views.start > 0 && views.end > 0 && now >= views.start && now <= views.end,
        ended: views.end > 0 && now > views.end,
        start: views.start,
        end: views.end,
        cover: '',
        replays: views.replays.map((x) => x.pid),
        replayItems: views.replays,
        clips: views.clips
      };
    }
    throw util.userError(pageError || '没读到这个直播频道的信息，可能链接不对或已经下线');
  }
  if (node.code && Number(node.code) !== 200) {
    throw util.userError(`这个直播频道读不到信息：${node.message || `接口返回 ${node.code}`}`);
  }
  const now = Date.now();
  const start = Number(body.startTime) || 0;
  const end = Number(body.endTime) || 0;
  const teams = (Array.isArray(body.confrontTeams) ? body.confrontTeams : [])
    .map((t) => String((t && t.name) || '').trim())
    .filter(Boolean);
  const apiReplays = new Map(views.replays.map((x) => [x.pid, x]));
  const seen = new Set();
  const replays = [];
  const replayItems = [];
  for (const item of Array.isArray(body.replayList) ? body.replayList : []) {
    const pid = String((item && item.pID) || '');
    if (!/^\d{6,}$/.test(pid) || seen.has(pid)) continue;
    seen.add(pid);
    replays.push(pid);
    const api = apiReplays.get(pid);
    if (api) replayItems.push(api);
    else replayItems.push(normalizeView(item, replayItems.length));
  }
  // 页面里没带 replayList 时，用接口里的回放补上
  for (const api of views.replays) {
    if (seen.has(api.pid)) continue;
    seen.add(api.pid);
    replays.push(api.pid);
    replayItems.push(api);
  }
  return {
    mgdbId: String(body.mgdbId || id),
    title: String(body.detailPageTitle || body.title || '').trim(),
    competition: String(body.competitionName || '').trim(),
    teams,
    live: start > 0 && end > 0 && now >= start && now <= end,
    ended: end > 0 && now > end,
    start,
    end,
    cover: picOf(body.img) || picOf(body.h5pic) || picOf(body.coverImg),
    replays,
    replayItems,
    clips: views.clips
  };
}

// ---------------- 输入解析 ----------------

/** 从一段文字里找出咪咕的内容 id；链接形式不认识的会给出提示 */
function parseTargets(text) {
  const input = String(text || '').slice(0, 20000);
  const out = [];
  const seen = new Set();
  const push = (contId, url, hint, kind) => {
    const id = String(contId || '');
    if (!/^\d{6,}$/.test(id) || seen.has(id)) return;
    seen.add(id);
    out.push({ contId: id, url: String(url || ''), hint: String(hint || ''), kind: String(kind || '') });
  };
  // 1. 网页详情 / 单集页
  const urlRe = /https?:\/\/[^\s"'<>，。！？、；：“”‘’（）【】《》|]+/gi;
  for (const m of input.matchAll(urlRe)) {
    let u = m[0].replace(/[),.;!?]+$/, '');
    try {
      const parsed = new URL(u);
      const host = parsed.hostname.toLowerCase();
      if (!host.endsWith('miguvideo.com') && !host.endsWith('migu.cn') && !host.endsWith('cmvideo.cn')) continue;
      const q = parsed.searchParams;
      const qid = q.get('contId') || q.get('pID') || q.get('pid') || q.get('contentId');
      const isLivePage = /\/p\/live\/\d{6,}/.test(parsed.pathname);
      if (qid && /^\d{6,}$/.test(qid)) {
        push(qid, u, '链接参数', isLivePage ? 'live' : '');
        continue;
      }
      const detail = /\/p\/(detail|vertical|shortvideo|live|drama)\/(\d{6,})/.exec(parsed.pathname)
        || /\/detail\/(\d{6,})/.exec(parsed.pathname)
        || /\/v\.miguvideo\.com\/.*?(\d{8,})/.exec(u);
      if (detail) {
        const pid = detail[2] || detail[1];
        const kind = detail[1] === 'live' || isLivePage ? 'live' : '';
        push(pid, u, '网页链接', kind);
        continue;
      }
      // 手机版分享出去的直播页（m.miguvideo.com/…/live/…）也按直播处理
      const anyLive = /\/live\/(\d{6,})/.exec(parsed.pathname);
      if (anyLive) {
        push(anyLive[1], u, '网页链接', 'live');
        continue;
      }
      // 频道页 / 首页这类没有内容 id 的，记一条提示
      if (/\/p\/channel\//.test(parsed.pathname) || host.endsWith('miguvideo.com') && parsed.pathname === '/') {
        out.push({ contId: '', url: u, hint: '这是频道页，请点进具体视频再复制链接' });
      }
    } catch (e) { /* 不是合法链接 */ }
  }
  // 2. 直接粘贴的一串数字（分享文案里也常见）
  for (const m of input.matchAll(/(?:^|[^\d])(\d{8,13})(?![\d])/g)) {
    push(m[1], '', '数字 id');
  }
  return out;
}

// ---------------- 文件名 ----------------

/** 文件名模板：{title} {episode} {index} {index:2} {quality} {pid} */
function buildName(template, vars) {
  return String(template || '{title}').replace(/\{([a-z]+)(?::(\d+))?\}/gi, (all, name, pad) => {
    const key = String(name).toLowerCase();
    const value = vars[key] === undefined ? '' : String(vars[key]);
    if (pad && /^\d+$/.test(pad)) return value.padStart(Number(pad), '0');
    return value;
  });
}

function watchUrl(contId) {
  return `${WEB}/p/vertical/${contId}`;
}

module.exports = {
  WEB,
  PLAY,
  API,
  UA,
  QUALITIES,
  qualityOf,
  qualityName,
  md5,
  playSign,
  playurl,
  streamOf,
  ddCalcu,
  androidHeaders,
  contentInfo,
  episodesOf,
  subContentsOf,
  allViews,
  liveRoom,
  extractJsonAfter,
  normalizeItem,
  parseTargets,
  buildName,
  parseDuration,
  durationTextOf,
  episodeNumber,
  watchUrl
};
