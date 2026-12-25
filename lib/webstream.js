/**
 * 网页取流兜底：少数新节目（比如超前点播 / AI 漫剧）安卓接口返回
 * 「当前版本不支持播放该内容」，但网页播放器能正常播放。
 *
 * 这里用一个隐藏窗口打开那一集的网页，等播放器自己拿到 m3u8 后把地址取回来，
 * 后面的分段下载仍然由插件自己完成。只在安卓接口明确拒绝时才会用到，平时不打开任何窗口。
 */

'use strict';

const util = require('../kit/main/util');
const UA = require('../kit/main/http').UA;

const POLL_MS = 600;
const WINDOW_IDLE_MS = 120000;

let holder = null;
let queue = Promise.resolve();

function isPlaylist(url) {
  return /\.m3u8(\?|$)/i.test(String(url || '')) && /miguvideo|cmvideo/i.test(String(url || ''));
}

/** 从 m3u8 地址中尽量识别实际清晰度（rateType 2=540P, 3=720P, 4=1080P, 7=原画, 9=4K） */
function detectRateFromUrl(url) {
  const s = String(url || '');
  const m = /[?&](?:rateType|RateType)=(\d+)/i.exec(s);
  if (m) return Number(m[1]) || 0;
  // 咪咕部分 CDN 文件名后缀编码：_50=540P, _56=720P, _75=1080P, _80/_85=原画/4K
  if (/(?:_|-)4k(?:_|-|\.)|2160p/i.test(s)) return 9;
  if (/1080p|_(?:75|76|77|78)\.mp4/i.test(s)) return 4;
  if (/720p|_(?:55|56|57)\.mp4/i.test(s)) return 3;
  if (/540p|480p|_(?:50|51|52)\.mp4/i.test(s)) return 2;
  return 0;
}

function pickCapturedUrl(urls, pid, preferH264, targetRate = 0) {
  const all = (Array.isArray(urls) ? urls : []).filter(isPlaylist);
  if (!all.length) return '';
  const pidRe = new RegExp(`[?&]ProgramID=${pid}(&|$)`);
  const rank = (u) => {
    const hasPid = pidRe.test(u) ? 1000 : 0;
    const rate = detectRateFromUrl(u);
    const matchesTarget = (targetRate && rate === targetRate) ? 500 : 0;
    const isWww = /appCode=miguvideo_www|mgspwww/.test(u) ? 20 : 0;
    return hasPid + matchesTarget + rate * 40 + isWww;
  };
  const pickFrom = (list) => {
    if (!list.length) return '';
    // 分数严格更高者胜出（清晰度更高或匹配目标 rateType）；同分保留原始顺序（开启 h265 时不跳过首条）
    let best = list[0];
    let bestScore = rank(best);
    for (let i = 1; i < list.length; i++) {
      const sc = rank(list[i]);
      if (sc > bestScore) {
        best = list[i];
        bestScore = sc;
      }
    }
    return best;
  };
  if (preferH264 !== false) {
    const nonHevc = all.filter((n) => !/(?:^|[?&/_-])(?:h265|hevc|hvc1|hev1)(?:[=&/_-]|$)/i.test(n));
    const h264 = nonHevc.filter((n) => /(?:^|[?&/_-])(?:h264|avc1?)(?:[=&/_-]|$)/i.test(n));
    if (h264.length) return pickFrom(h264);
    if (nonHevc.length) return pickFrom(nonHevc);
  }
  return pickFrom(all);
}

function rewritePlayUrl(rawUrl, wantedRate, wantH265, method) {
  if (String(method || '').toUpperCase() === 'OPTIONS') return '';
  const wanted = Number(wantedRate) || 0;
  if (wanted < 2) return '';
  const u = new URL(String(rawUrl || ''));
  const curRate = Number(u.searchParams.get('rateType')) || 0;
  const h265Str = wantH265 === true ? 'true' : 'false';
  const curH265 = u.searchParams.get('xh265');
  let changed = false;
  if (curRate !== wanted) {
    u.searchParams.set('rateType', String(wanted));
    changed = true;
  }
  if (curH265 !== null && curH265 !== h265Str) {
    u.searchParams.set('xh265', h265Str);
    changed = true;
  }
  return changed ? u.toString() : '';
}

function mergeAuthHeaders(requestHeaders, identity) {
  if (!identity || !identity.userId || !identity.userToken) return null;
  const uid = String(identity.userId).trim();
  const tok = String(identity.userToken).trim();
  if (!uid || !tok) return null;
  const hdrs = Object.assign({}, requestHeaders || {});
  let hasUid = false;
  let hasTok = false;
  for (const k of Object.keys(hdrs)) {
    const lk = k.toLowerCase();
    if (lk === 'userid') {
      if (String(hdrs[k] || '').trim()) hasUid = true;
      else delete hdrs[k];
    } else if (lk === 'usertoken') {
      if (String(hdrs[k] || '').trim()) hasTok = true;
      else delete hdrs[k];
    }
  }
  if (!hasUid) hdrs.UserId = uid;
  if (!hasTok) hdrs.UserToken = tok;
  return hdrs;
}

async function reloadProxy(ses) {
  if (!ses || typeof ses.forceReloadProxyConfig !== 'function') return false;
  let timer = null;
  try {
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), 1500);
      if (timer.unref) timer.unref();
    });
    const ok = await Promise.race([
      Promise.resolve(ses.forceReloadProxyConfig()).then(() => true, () => false),
      guard
    ]);
    return ok === true;
  } catch (e) {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 1) onBeforeRequest：拦截网页播放器发出的 playurl/v3 请求，按用户选择的清晰度重写 rateType（不绕过权限，由咪咕服务端按当前登录账号会员权益决定是否放行），
 *    从而让网页自带的 WASM ddCalcu 签名直接签出 720P / 1080P / 原画 / 4K 真流，解决安卓接口被封后回退网页只能拿到默认 540P 的问题（反馈 #278）。
 *    跳过 OPTIONS 预检请求，避免重定向破坏 CORS。
 * 2) onBeforeSendHeaders：若用户通过手动凭证/保持器账号登录，清理空值重复键并补齐 UserId / UserToken 请求头。
 * 3) onCompleted：捕获网页播放器最终拉取的 .m3u8。
 */
function watchRequests(win) {
  const ses = win.webContents.session;
  ses.webRequest.onBeforeRequest({ urls: ['https://webapi.miguvideo.com/gateway/playurl/*'] }, (d, cb) => {
    try {
      if (!holder || !holder.win || holder.win.isDestroyed()) return cb({});
      const wid = d.webContentsId !== undefined ? d.webContentsId : (d.webContents && d.webContents.id);
      if (wid !== holder.wcId) return cb({});
      const redirectURL = rewritePlayUrl(d.url, holder.rateType, holder.h265, d.method);
      if (redirectURL) return cb({ redirectURL });
    } catch (e) { /* 忽略非法地址 */ }
    cb({});
  });

  ses.webRequest.onBeforeSendHeaders({ urls: ['https://webapi.miguvideo.com/gateway/playurl/*'] }, (d, cb) => {
    try {
      if (!holder || !holder.win || holder.win.isDestroyed()) return cb({});
      const wid = d.webContentsId !== undefined ? d.webContentsId : (d.webContents && d.webContents.id);
      if (wid !== holder.wcId) return cb({});
      const merged = mergeAuthHeaders(d.requestHeaders, holder.identity);
      if (merged) return cb({ requestHeaders: merged });
    } catch (e) { /* ignore */ }
    cb({});
  });

  ses.webRequest.onCompleted({ urls: ['*://*/*'] }, (d) => {
    if (!holder || !holder.win || holder.win.isDestroyed()) return;
    const wid = d.webContentsId !== undefined ? d.webContentsId : (d.webContents && d.webContents.id);
    if (wid !== holder.wcId) return;
    if (Number(d.statusCode) >= 400) return;
    const url = String(d.url || '');
    if (!isPlaylist(url) || holder.urls.includes(url)) return;
    holder.urls.push(url);
  });
}

function withQueue(fn) {
  const run = queue.then(fn, fn);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

function closeHolder() {
  if (!holder) return;
  const h = holder;
  holder = null;
  if (h.timer) clearTimeout(h.timer);
  try {
    if (h.win && !h.win.isDestroyed()) h.win.destroy();
  } catch (e) { /* 窗口已经关掉 */ }
}

function scheduleClose() {
  if (!holder) return;
  if (holder.timer) clearTimeout(holder.timer);
  holder.timer = setTimeout(closeHolder, WINDOW_IDLE_MS);
  if (holder.timer.unref) holder.timer.unref();
}

/** 复用一个隐藏窗口，批量下载连续几集时不用每集都新建 */
function windowFor(app) {
  if (holder && holder.app === app && holder.win && !holder.win.isDestroyed()) {
    if (holder.timer) clearTimeout(holder.timer);
    return holder.win;
  }
  closeHolder();
  const { BrowserWindow } = require('electron');
  const win = new BrowserWindow({
    width: 960,
    height: 600,
    show: false,
    skipTaskbar: true,
    title: `${app.title()} · 网页取流`,
    webPreferences: {
      partition: app.ctx.partition || undefined,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
      userAgent: UA.desktop
    }
  });
  holder = { app, win, timer: null, wcId: win.webContents.id, urls: [], rateType: 3, h265: false, identity: null };
  win.on('closed', () => {
    if (holder && holder.win === win) holder = null;
  });
  watchRequests(win);
  return win;
}

const READ_JS = `(() => {
  const list = performance.getEntriesByType('resource').map((e) => e.name);
  const pick = list.filter((n) => n.indexOf('.m3u8') >= 0 && /miguvideo|cmvideo/.test(n));
  return pick;
})()`;

/**
 * 打开网页播放页，取回这一集真正的 m3u8 地址。
 * @param {object} app 插件 app
 * @param {{pid:string, signal:object, timeout:number}} options
 * @returns {Promise<{m3u8:string, pageUrl:string}>}
 */
function capture(app, options) {
  const o = options || {};
  const pid = String(o.pid || '');
  if (!/^\d{6,}$/.test(pid)) throw util.userError('节目 id 无效');
  return withQueue(() => captureNow(app, pid, o));
}

/** 兜底：若页面播放器未按 query 参数切换，尝试在 DOM 清晰度菜单中点击目标清晰度 */
function switchQualityJs(rateType) {
  const map = {
    9: ['4K', '臻彩4K', '超高清', '原画', '蓝光', '1080'],
    7: ['原画', '蓝光', '1080', '超清', '高清', '720'],
    4: ['蓝光', '1080', '超清', '高清', '720'],
    3: ['高清', '720', '超清'],
    2: ['标清', '540', '480']
  };
  const labels = map[Number(rateType)] || map[3];
  return `(() => {
    const wanted = ${JSON.stringify(labels)};
    const nodes = Array.from(document.querySelectorAll('li, button, div, span')).filter((el) => {
      const t = (el.textContent || '').trim();
      return t.length >= 2 && t.length <= 16 && el.children.length <= 1;
    });
    for (const kw of wanted) {
      const hit = nodes.find((el) => (el.textContent || '').trim().toUpperCase().includes(kw.toUpperCase()));
      if (hit) {
        try { hit.click(); return kw; } catch (e) {}
      }
    }
    return '';
  })()`;
}

async function captureNow(app, pid, o) {
  const url = `https://www.miguvideo.com/p/detail/${pid}`;
  const timeout = Number(o.timeout) || 30000;
  const targetRate = Number(o.rateType) || 3;
  const reused = !!(holder && holder.app === app && holder.win && !holder.win.isDestroyed());
  const win = windowFor(app);
  const wc = win.webContents;
  const deadline = Date.now() + timeout;
  let switchedDom = false;
  let upgradeUntil = 0;
  let navCommitted = !reused;
  const navDeadline = reused ? Date.now() + 4000 : 0;
  const onDidNavigate = () => {
    if (!navCommitted) {
      navCommitted = true;
      if (holder && holder.app === app) holder.urls = [];
    }
  };
  try {
    scheduleClose();
    if (holder && holder.app === app) {
      holder.urls = [];
      holder.rateType = targetRate;
      holder.h265 = o.h265 === true;
      holder.identity = o.identity || null;
    }
    // 切换过代理 / 梯子后不重启软件也重新加载系统代理配置，避免一直沿用旧出口
    await reloadProxy(wc.session);
    if (o.signal && o.signal.aborted) throw util.abortError();
    if (win.isDestroyed()) throw util.userError('网页取流窗口已关闭，请重试');
    if (reused && typeof wc.once === 'function') wc.once('did-navigate', onDidNavigate);
    win.loadURL(url).catch(() => {});
    while (Date.now() < deadline) {
      if (o.signal && o.signal.aborted) throw util.abortError();
      await new Promise((r) => setTimeout(r, POLL_MS));
      if (win.isDestroyed()) break;
      let perf = [];
      if (navCommitted || Date.now() >= navDeadline) {
        try {
          perf = await wc.executeJavaScript(READ_JS, false);
        } catch (e) {
          continue; // 页面正在跳转
        }
      }
      // 先找带这一集 ProgramID 的地址（页面右侧栏可能顺手预取别的集），默认优先非 H.265 且按目标清晰度择优
      const all = ((holder && holder.urls) || []).concat(perf || []).filter(isPlaylist);
      const pick = pickCapturedUrl(all, pid, o.h265 !== true, targetRate);
      if (pick) {
        const gotRate = detectRateFromUrl(pick);
        // 若用户选了高清/蓝光/原画/4K，但首次只抓到 540P，尝试点一次网页清晰度菜单并最多再等 3.6 秒
        if (targetRate >= 3 && gotRate > 0 && gotRate <= 2 && !switchedDom) {
          switchedDom = true;
          upgradeUntil = Math.min(deadline, Date.now() + 3600);
          try { await wc.executeJavaScript(switchQualityJs(targetRate), false); } catch (e) {}
          continue;
        }
        if (upgradeUntil && Date.now() < upgradeUntil && gotRate > 0 && gotRate < targetRate) {
          continue;
        }
        return { m3u8: pick, pageUrl: url, grantedRate: gotRate || 0 };
      }
    }
    throw util.userError('这个节目只能在网页里播放，但网页播放器没有给出播放地址（可能需要在网页里手动点一下播放，或需要登录会员账号）');
  } finally {
    if (reused && typeof wc.removeListener === 'function') {
      try { wc.removeListener('did-navigate', onDidNavigate); } catch (e) { /* 窗口已销毁 */ }
    }
    scheduleClose();
  }
}

function dispose() {
  closeHolder();
}

module.exports = { capture, dispose, pickCapturedUrl, detectRateFromUrl, rewritePlayUrl, mergeAuthHeaders, reloadProxy };
