/**
 * 咪咕视频下载：解析链接、读剧集、选清晰度、下载。
 *
 * 取流协议、剧集接口、HLS 拼文件全部在插件里实现，不依赖任何外部解析站或外部程序；
 * 进度、取消、重试、历史记录交给套件的任务队列。
 * 会员清晰度按登录账号本身的权限取流，服务器不给就如实降级显示，不做任何绕过。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');
const migu = require('./lib/migu');
const hls = require('./lib/hls');
const auth = require('./lib/login');
const webstream = require('./lib/webstream');
const browser = require('./lib/browser');
const UA_DESKTOP = require('./kit/main/http').UA.desktop;

const SETTINGS = {
  downloadDir: '',
  quality: '3',
  outputFormat: 'mp4',
  nameTemplate: '{episode}',
  concurrency: 4,
  jobs: 2,
  folderPerSeries: true,
  skipDownloaded: true,
  h265: false,
  transcodeH264: true,
  allowTrial: false,
  // 留空（none）：会员清晰度只用插件里登录的账号；也可以选保持器里的咪咕账号，复用它的 Cookie 换 token
  accountSource: 'none',
  // 登录凭证（userId / userToken / 昵称 / 会员 / 失效标记）也必须有默认值：
  // 底座设置只接受声明过的键，没声明的会被静默丢弃，凭证就永远存不下来。
  ...auth.ACCOUNT_SETTINGS
};

const MAX_TARGETS = 20;
const MAX_ITEMS = 500;

const state = { limiter: null, limiterSize: 0, memberProbe: null };

const TRIAL_SECONDS = 360;

function clamp(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/** 同时下载几集：可调，但最多 4 集一起 */
function limit(app, fn) {
  const n = clamp(app.settings.get('jobs'), 1, 4, 2);
  if (!state.limiter || n !== state.limiterSize) {
    state.limiter = util.createLimiter(n);
    state.limiterSize = n;
  }
  return state.limiter(fn);
}

/**
 * 取流身份：插件里登录得到的 userId / userToken 优先；
 * 没有的话用插件会话 Cookie（或保持器账号 Cookie）去网页接口换一次，换到就存下来。
 * @returns {Promise<{userId, userToken, source}>}
 */
async function authOf(app, options) {
  const o = options || {};
  const s = auth.saved(app);
  if (s.userId && s.userToken) {
    return { userId: s.userId, userToken: s.userToken, source: '插件登录' };
  }
  try {
    const c = await app.credentials('https://www.miguvideo.com/');
    let cookie = String((c && c.cookie) || '');
    // 没配外部账号来源时，也读插件自己会话里的 Cookie：
    // 在插件的网页浏览窗口 / 登录窗口里登录过，就直接用这份 Cookie 换 token
    if (!cookie) {
      try {
        cookie = await app.accounts.pluginCookieHeader('https://www.miguvideo.com/');
      } catch (e) { /* 没有 Cookie 就匿名 */ }
    }
    if (cookie) {
      const user = await auth.webUser(app.http, cookie, { signal: o.signal });
      if (user && user.userId && user.userToken) {
        const saved = auth.save(app, user);
        app.emit('account', Object.assign({ loggedIn: true, source: 'Cookie' }, saved));
        return { userId: saved.userId, userToken: saved.userToken, source: 'Cookie' };
      }
    }
  } catch (e) {
    app.log('读取账号 Cookie 失败:', (e && e.message) || e);
  }
  return { userId: '', userToken: '', source: '' };
}

function qualityKey(value) {
  const n = Number(value);
  return n >= 2 ? n : 3;
}

/**
 * 用一份登录凭证试请求一次（最低清晰度，开销小），看服务器认不认这个身份。
 * 咪咕的取流接口对「凭证不对」不会报错，而是静默按未登录降到 480P，
 * 所以只能看响应里的 auth.logined。
 * @returns {Promise<boolean|null>} true 认 / false 不认 / null 判断不了
 */
async function identityOk(app, identity, pid, signal) {
  if (!identity || !identity.userId || !identity.userToken) return null;
  if (!/^\d{6,}$/.test(String(pid || ''))) return null;
  try {
    const probe = await migu.playurl(app.http, Object.assign({}, identity, {
      contId: String(pid),
      rateType: 2,
      signal
    }));
    return probe.logined === true;
  } catch (e) {
    if (e && e.logined === false) return false;
    return null;
  }
}

/**
 * 会员内容是否有权限：拿这一集试请求一次蓝光，服务器给到 4 及以上说明账号有这个会员权益。
 * 结果按账号缓存 10 分钟，批量下载时不会每集都多请求一次。
 */
async function memberOk(app, identity, pid, signal) {
  const cache = state.memberProbe;
  const now = Date.now();
  if (cache && cache.userId === identity.userId && now - cache.at < 10 * 60000 && cache.pid === pid) {
    return cache.ok;
  }
  let ok = false;
  try {
    const probe = await migu.playurl(app.http, Object.assign({}, identity, { contId: pid, rateType: 4, signal }));
    ok = probe.granted >= 4;
  } catch (e) {
    // 安卓接口拒绝的节目探不了清晰度，只能按登录信息里记的会员状态判断
    ok = !!(e && e.code === 'WEB_ONLY' && auth.saved(app).vip);
  }
  state.memberProbe = { userId: identity.userId, pid, at: now, ok };
  return ok;
}

/** 历史里记着「下过哪一集」，文件还在才算真下过 */
function downloadedMap(app) {
  const map = new Map();
  for (const entry of app.history.list({ limit: 1000 })) {
    if (!entry.key || map.has(entry.key)) continue;
    if (entry.path && fs.existsSync(entry.path)) map.set(entry.key, entry.path);
  }
  return map;
}

function itemKey(pid) {
  return `migu:${pid}`;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t.unref) t.unref();
  });
}

function retryable(err) {
  if (!err) return false;
  const code = String(err.code || '');
  if (code === 'ABORTED' || code === 'INVALID' || code === 'TOOL_MISSING') return false;
  const msg = String(err.message || '');
  return code === 'TIMEOUT' || code === 'NETWORK' || code === 'HTTP_ERROR' || /超时|网络|HTTP 5\d\d|受限/.test(msg);
}

// ---------------- 解析 ----------------

function sourceOf(info, target) {
  const items = info.episodes.slice(0, MAX_ITEMS).map((it) => ({
    pid: it.pid,
    index: it.index,
    name: it.name,
    duration: it.duration,
    durationText: it.durationText,
    vip: it.vip,
    tipText: it.tipText,
    selected: true
  }));
  if (!items.length) {
    items.push({
      pid: info.playing && info.playing.pid ? info.playing.pid : String(target.contId),
      index: 1,
      name: info.playing ? info.playing.name : (info.name || `咪咕视频 ${target.contId}`),
      duration: info.playing ? info.playing.duration : 0,
      durationText: info.playing ? info.playing.durationText : '',
      vip: !!(info.playing && info.playing.vip),
      tipText: info.playing ? info.playing.tipText : '',
      selected: true
    });
  }
  const total = Math.max(Number(info.epsCount) || 0, items.length);
  const truncated = total > items.length;
  const vipCount = items.filter((x) => x.vip).length;
  const notes = [];
  if (truncated) notes.push(`接口只给到 ${items.length} 集（共 ${total} 集），后面的可以单独粘贴那几集链接下载。`);
  if (vipCount) notes.push(`${vipCount} 集带 VIP 标记，需要登录有会员的账号才能下完整版；不登录或非会员账号会自动降到能下的清晰度。`);
  if (info.label4K) notes.push('这部有 4K 片源，会员账号可选 4K。');
  const isSeries = items.length > 1 || Number(info.epsCount) > 1;
  return {
    key: `${isSeries ? 's' : 'v'}:${info.contId}`,
    kind: isSeries ? 'series' : 'video',
    title: info.name || `咪咕视频 ${info.contId}`,
    cover: info.cover,
    url: target.url || migu.watchUrl(info.contId),
    pid: info.contId,
    epsCount: total,
    total: items.length,
    truncated,
    vipCount,
    note: notes.join(' '),
    meta: [info.year, info.area, info.score ? `${info.score} 分` : '', info.actor ? `主演 ${info.actor}` : '']
      .filter(Boolean).join(' · '),
    items
  };
}

/** 直播频道页（/p/live/…）：列这场比赛的「回放」和右侧栏的集锦 / 花絮 */
async function resolveLive(app, target, identity) {
  const room = await migu.liveRoom(app.http, target.contId, identity);
  const base = room.title || room.competition || '咪咕直播';
  const title = room.teams.length ? `${base}（${room.teams.join(' vs ')}）` : base;
  const liveMeta = room.competition
    ? [room.competition, room.live ? '正在直播' : '直播已结束'].filter(Boolean).join(' · ')
    : '';
  const sources = [];

  // 1. 全场回放（长的正片）
  if (room.replays.length) {
    const apiMap = new Map((room.replayItems || []).map((x) => [x.pid, x]));
    const items = [];
    for (const pid of room.replays.slice(0, MAX_ITEMS)) {
      const api = apiMap.get(pid) || {};
      try {
        const info = await migu.contentInfo(app.http, pid, identity);
        const p = info.playing || {};
        items.push({
          pid,
          index: items.length + 1,
          name: String(p.name || info.name || api.name || `回放 ${items.length + 1}`).trim(),
          duration: migu.parseDuration(p.duration) || api.duration || 0,
          durationText: migu.durationTextOf(p.duration) || api.durationText || '',
          vip: !!p.vip,
          tipText: p.tipText || api.tipText || '',
          selected: true
        });
      } catch (e) {
        // 这一条回放还没转好码或已下架；接口里有标题就先列出来，下线了下载时会报错
        if (!api.pid) continue;
        items.push({
          pid,
          index: items.length + 1,
          name: api.name || `回放 ${items.length + 1}`,
          duration: api.duration || 0,
          durationText: api.durationText || '',
          vip: !!api.vip,
          tipText: api.tipText || '',
          selected: true
        });
      }
    }
    if (items.length) {
      const vipCount = items.filter((x) => x.vip).length;
      const notes = [];
      if (room.live) notes.push('这场正在直播：直播画面不能录制，下面是已经上传的回放。');
      if (vipCount) notes.push(`${vipCount} 个回放需要会员账号才能下完整版。`);
      sources.push({
        key: `l:${room.mgdbId}`,
        kind: 'replay',
        title,
        cover: room.cover,
        url: target.url || `${migu.WEB}/p/live/${room.mgdbId}`,
        pid: room.mgdbId,
        epsCount: items.length,
        total: items.length,
        truncated: false,
        vipCount,
        note: notes.join(' '),
        meta: liveMeta,
        items
      });
    }
  }

  // 2. 右侧栏的【进球】【花絮】等比赛片段（短视频）
  const clips = (room.clips || []).slice(0, MAX_ITEMS);
  if (clips.length) {
    const items = clips.map((x, i) => ({
      pid: x.pid,
      index: i + 1,
      name: x.name || `片段 ${i + 1}`,
      duration: x.duration || 0,
      durationText: x.durationText || '',
      vip: !!x.vip,
      tipText: x.tipText || '',
      selected: true
    }));
    const vipCount = items.filter((x) => x.vip).length;
    sources.push({
      key: `c:${room.mgdbId}`,
      kind: 'clip',
      title: `${title} · 集锦/花絮`,
      cover: room.cover,
      url: target.url || `${migu.WEB}/p/live/${room.mgdbId}`,
      pid: room.mgdbId,
      epsCount: items.length,
      total: items.length,
      truncated: false,
      vipCount,
      note: `右边栏的【进球】【花絮】等片段，共 ${items.length} 个，可以单独勾选下载。${vipCount ? `${vipCount} 个需要会员账号。` : ''}`,
      meta: liveMeta,
      items
    });
  }

  if (!sources.length) {
    throw util.userError(room.live
      ? '这个直播频道正在直播：直播画面不能录制；这场目前还没有回放，等比赛结束后回放出来（一般几小时内）再贴这个链接就能下载。'
      : '这个直播频道没有可下载的回放或片段：换点播 / 竖屏链接，或等回放出来再试。');
  }
  return sources;
}

async function resolveTarget(app, target, identity) {
  if (target.kind === 'live') return resolveLive(app, target, identity);
  let info = null;
  try {
    info = await migu.contentInfo(app.http, target.contId, identity);
  } catch (err) {
    // 点播接口查不到时，可能贴的是直播频道（手机版分享的链接不带 /p/live/），按直播再试一次
    if (err && err.code === 'NOT_FOUND') {
      try {
        return await resolveLive(app, target, identity);
      } catch (e) {
        if (e && e.code === 'ABORTED') throw e;
      }
    }
    throw err;
  }
  let episodes = info.episodes;
  // 详情里集数不全时用 episode-infos 补全（这个接口一次给全列表）
  if (Number(info.epsCount) > 1 && episodes.length < Number(info.epsCount)) {
    const more = await migu.episodesOf(app.http, info.contId, identity);
    if (more.length > episodes.length) episodes = more;
  }
  if (!episodes.length && !info.playing) {
    const more = await migu.subContentsOf(app.http, info.contId, identity);
    if (more.length) episodes = more;
  }
  return sourceOf(Object.assign({}, info, { episodes }), target);
}

async function parse(app, payload) {
  const input = String((payload && payload.text) || '').slice(0, 20000);
  const targets = migu.parseTargets(input);
  if (!targets.length) {
    throw util.userError('没有识别到咪咕视频链接。支持 www.miguvideo.com 的视频页（/p/detail/…、/p/vertical/…）、剧集页和直播页（/p/live/… 会列出这场比赛的直播回放），也可以直接粘贴内容 id（一串 8 位以上的数字）。');
  }
  const identity = await authOf(app);
  // 顺手确认登录凭证服务器认不认：不认的话取流会静默降到 480P，先告诉用户去重新登录。
  // 直播页的 id 不是点播节目，取流接口查不到，等下载时再用具体的回放 id 判断。
  if (identity.userToken) {
    const probeTarget = targets.slice(0, MAX_TARGETS).find((t) => t.contId && t.kind !== 'live');
    if (probeTarget) {
      const ok = await identityOk(app, identity, probeTarget.contId);
      if (ok !== null) auth.markToken(app, ok === false);
    }
  }
  const sources = [];
  const errors = [];
  const seen = new Set();
  for (const target of targets.slice(0, MAX_TARGETS)) {
    if (!target.contId) {
      errors.push({ input: target.url, message: target.hint || '这个链接里没有视频 id' });
      continue;
    }
    try {
      const resolved = await resolveTarget(app, target, identity);
      for (const source of Array.isArray(resolved) ? resolved : [resolved]) {
        if (!source || seen.has(source.key)) continue;
        seen.add(source.key);
        sources.push(source);
      }
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err;
      errors.push({ input: target.url || target.contId, message: (err && err.message) || String(err) });
    }
  }
  if (targets.length > MAX_TARGETS) {
    errors.push({ input: '', message: `一次最多解析 ${MAX_TARGETS} 个链接，请分批粘贴` });
  }
  const done = downloadedMap(app);
  for (const source of sources) {
    for (const item of source.items) item.downloaded = done.has(itemKey(item.pid)) ? done.get(itemKey(item.pid)) : '';
  }
  return { sources, errors, account: await auth.state(app) };
}

// ---------------- 清晰度 ----------------

async function qualities(app, payload) {
  const pid = String((payload && (payload.pid || payload.contId)) || '');
  if (!/^\d{6,}$/.test(pid)) throw util.userError('条目无效，请重新解析');
  const identity = await authOf(app);
  const saved = auth.saved(app);
  const picked = qualityKey(payload && payload.quality !== undefined ? payload.quality : app.settings.get('quality'));
  const out = {
    pid,
    qualities: migu.QUALITIES.map((q) => ({
      key: String(q.key),
      name: q.name,
      vip: q.vip,
      allowed: !q.vip || (!!identity.userToken && saved.vip)
    })),
    picked: { key: String(picked), name: migu.qualityName(picked) },
    loggedIn: !!identity.userToken,
    vip: saved.vip
  };
  // 登录后顺手试一下会员档：服务器真的给，说明 token 和会员都有效
  if (identity.userToken) {
    try {
      const probe = await migu.playurl(app.http, Object.assign({}, identity, { contId: pid, rateType: 4 }));
      out.granted = { key: probe.granted, name: migu.qualityName(probe.granted) };
      // 服务器不认这份凭证时不会报错，只会按未登录降级；这时「不是会员」的判断是假的
      if (probe.logined === false) {
        auth.markToken(app, true);
        out.tokenInvalid = true;
        out.memberOk = false;
        out.note = '登录凭证已失效（服务器不认这个账号）：请点右上角「登录」重新登录一次，否则只能取到 480P';
      } else {
        auth.markToken(app, false);
        out.memberOk = probe.granted >= 4;
        // 服务器真的给了会员清晰度：顺手把账号记成会员，界面提示才准确
        if (out.memberOk && !saved.vip) {
          app.settings.patch({ miguVip: true });
          out.vip = true;
          app.emit('account', await auth.state(app));
        }
        if (!out.memberOk) {
          out.note = '登录的账号没有拿到会员清晰度：可能不是会员，或这条内容不在会员权益里。';
        }
      }
    } catch (e) {
      out.note = (e && e.message) || String(e);
    }
  } else {
    out.note = '没有登录：咪咕对未登录账号最高只给 480P，会员档位会自动降级；点右上角「登录」用有会员的账号登录后再下。';
  }
  return out;
}

// ---------------- 下载 ----------------

function resolveDir(app, album) {
  if (app.settings.get('folderPerSeries') === false || !album) return app.downloadDir();
  return app.subDir(util.sanitizeFilename(album, '咪咕视频'));
}

function jobTitle(item, album) {
  const t = item.name || `第 ${item.index} 集`;
  return album && album !== t ? `${album} · ${t}` : t;
}

function normalizeOutputFormat(value) {
  return String(value || 'mp4').toLowerCase() === 'ts' ? 'ts' : 'mp4';
}

async function remuxTsToMp4(app, tsPath, mp4Dest, options) {
  const o = options || {};
  const baseArgs = ['-y', '-i', tsPath, '-c', 'copy'];
  const faststart = ['-movflags', '+faststart', mp4Dest];
  const runOpts = {
    duration: o.duration || 0,
    signal: o.signal,
    onProgress: (p) => {
      if (!o.job) return;
      const pct = Math.min(99, 90 + Math.round((Number(p && p.percent) || 0) * 0.09));
      o.job.update({ text: '封装 MP4 中', percent: pct });
    }
  };
  try {
    await app.media.ffmpeg(baseArgs.concat(['-bsf:a', 'aac_adtstoasc'], faststart), runOpts);
  } catch (err) {
    if (err && (err.code === 'ABORTED' || err.code === 'TOOL_MISSING')) throw err;
    await fs.promises.rm(mp4Dest, { force: true }).catch(() => {});
    await app.media.ffmpeg(baseArgs.concat(faststart), runOpts);
  }
}

function isHevcCodec(vcodec) {
  return /^(hevc|h265|hvc1|hev1)$/i.test(String(vcodec || '').trim());
}

async function transcodeToH264(app, srcPath, mp4Dest, options) {
  const o = options || {};
  const baseArgs = ['-y', '-i', srcPath, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p'];
  const tail = ['-movflags', '+faststart', mp4Dest];
  const runOpts = {
    duration: o.duration || 0,
    signal: o.signal,
    onProgress: (p) => {
      if (!o.job) return;
      const pct = Math.min(99, 90 + Math.round((Number(p && p.percent) || 0) * 0.09));
      o.job.update({ text: 'H.265 转码为 H.264 中', percent: pct });
    }
  };
  try {
    await app.media.ffmpeg(baseArgs.concat(['-c:a', 'copy', '-bsf:a', 'aac_adtstoasc'], tail), runOpts);
  } catch (err) {
    if (err && (err.code === 'ABORTED' || err.code === 'TOOL_MISSING')) throw err;
    await fs.promises.rm(mp4Dest, { force: true }).catch(() => {});
    await app.media.ffmpeg(baseArgs.concat(['-c:a', 'aac', '-b:a', '128k'], tail), runOpts);
  }
}

/** 输出保持 TS 时也转成 H.264：只换视频编码，容器仍是 mpegts */
async function transcodeTsToH264(app, srcPath, tsDest, options) {
  const o = options || {};
  const baseArgs = ['-y', '-i', srcPath, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p'];
  const tail = ['-f', 'mpegts', tsDest];
  const runOpts = {
    duration: o.duration || 0,
    signal: o.signal,
    onProgress: (p) => {
      if (!o.job) return;
      const pct = Math.min(99, 90 + Math.round((Number(p && p.percent) || 0) * 0.09));
      o.job.update({ text: 'H.265 转码为 H.264 中', percent: pct });
    }
  };
  try {
    await app.media.ffmpeg(baseArgs.concat(['-c:a', 'copy'], tail), runOpts);
  } catch (err) {
    if (err && (err.code === 'ABORTED' || err.code === 'TOOL_MISSING')) throw err;
    await fs.promises.rm(tsDest, { force: true }).catch(() => {});
    await app.media.ffmpeg(baseArgs.concat(['-c:a', 'aac', '-b:a', '128k'], tail), runOpts);
  }
}

async function runItem(app, job, item, opts) {
  const o = opts || {};
  let identity = await authOf(app, { signal: job.signal });
  const requested = qualityKey(o.quality);
  const wantH265 = app.settings.get('h265') === true;
  const autoH264 = !wantH265 && app.settings.get('transcodeH264') !== false;
  job.update({ text: '取播放地址', percent: 1 });
  const fetchStream = () => migu.streamOf(app.http, Object.assign({}, identity, {
    contId: item.pid,
    rateType: requested,
    h265: wantH265,
    signal: job.signal
  }));
  let stream = null;
  let webOnly = false;
  let webGlobal = false;
  try {
    stream = await fetchStream();
  } catch (err) {
    // 安卓接口拒绝的新节目 / 整段接口被拉黑：改用网页播放器取地址，分段还是插件自己下
    if (!err || err.code !== 'WEB_ONLY') throw err;
    webOnly = true;
    webGlobal = err.webGlobal === true;
    app.log('安卓接口拒绝，改用网页取流:', item.pid);
  }

  // 明明带了登录凭证、服务器却说没登录：凭证过期或在别处退出了。
  // 咪咕这里不报错，只会按未登录静默降到 480P，所以先重新读一次凭证再试；
  // 读不到新凭证就明确告诉用户去重新登录，不能假装只是「账号没权限」。
  if (!webOnly && identity.userToken && stream && stream.logined === false) {
    auth.markToken(app, true);
    job.update({ text: '登录已失效，重新读取凭证', percent: 2 });
    const fresh = await auth.refresh(app, { signal: job.signal });
    if (fresh.changed && fresh.userId && fresh.userToken) {
      identity = { userId: fresh.userId, userToken: fresh.userToken, source: '重新读取' };
      try {
        stream = await fetchStream();
      } catch (err) {
        if (!err || err.code !== 'WEB_ONLY') throw err;
        webOnly = true;
        webGlobal = err.webGlobal === true;
        app.log('安卓接口拒绝，改用网页取流:', item.pid);
      }
    }
    if (!webOnly && stream && stream.logined === false) {
      throw util.userError('登录凭证已失效：服务器不认当前账号（可能已过期或在别处退出了）。请点右上角「登录」重新登录一次再下载；不登录只能取到 480P。');
    }
  }
  if (!webOnly && stream && stream.logined === true) auth.markToken(app, false);

  const granted = webOnly ? requested : stream.granted;
  const grantedName = webOnly ? '网页默认清晰度' : migu.qualityName(granted);
  // 安卓接口整段被服务器限制时探不到会员状态（一探就报「请更新版本」），
  // memberOk 会退回用登录时记下的会员状态判断；网页播放器自己也会按账号权限决定能播到哪一档。
  const member = item.vip && identity.userToken
    ? await memberOk(app, identity, item.pid, job.signal)
    : !item.vip;
  const trialOnly = !!item.vip && !member;
  if (trialOnly && !(o.allowTrial === true || app.settings.get('allowTrial') === true)) {
    throw util.userError('这是会员内容，当前账号没有会员权限：请点右上角「登录」登录会员账号，或在设置里打开「会员内容只下试看片段」。');
  }
  const maxDuration = trialOnly ? ((stream && stream.trySee > 0) ? stream.trySee : TRIAL_SECONDS) : 0;
  let note = '';
  if (webOnly) {
    note = webGlobal
      ? '咪咕已限制安卓取流接口（要求更新客户端），已自动改用网页播放地址下载（清晰度以网页为准）'
      : '这个节目安卓接口不给地址，已改用网页播放地址下载（清晰度以网页为准）';
  } else if (granted < requested) {
    const sizeText = stream && stream.width && stream.height ? `（${stream.width}×${stream.height}）` : '';
    note = identity.userToken
      ? `服务器只给了 ${grantedName}${sizeText}：这个账号没有该档清晰度的权限`
      : `服务器只给了 ${grantedName}${sizeText}：没有登录，咪咕对未登录账号最高只给 480P，点右上角「登录」用会员账号登录后可以下高清 / 蓝光`;
  }
  if (maxDuration > 0) {
    note = `${note ? `${note}；` : ''}这一集是会员内容，当前账号只能试看 ${Math.max(1, Math.round(maxDuration / 60))} 分钟，只下载试看片段；登录会员账号后可以下完整版`;
  }
  job.update({
    text: `${grantedName}${note ? '（已降级）' : ''}`,
    percent: 3
  });

  let playlistUrl = stream ? stream.m3u8 : '';
  let segmentHeaders = { 'User-Agent': migu.UA };
  let effectiveQuality = granted;
  let effectiveQualityName = grantedName;
  if (webOnly) {
    job.update({ text: `通过网页请求 ${migu.qualityName(requested)}`, percent: 2 });
    const captured = await webstream.capture(app, {
      pid: item.pid,
      rateType: requested,
      h265: wantH265,
      identity,
      signal: job.signal
    });
    playlistUrl = captured.m3u8;
    segmentHeaders = { 'User-Agent': UA_DESKTOP, Referer: 'https://www.miguvideo.com/' };
    if (captured.grantedRate) {
      effectiveQuality = captured.grantedRate;
      effectiveQualityName = migu.qualityName(captured.grantedRate);
      if (captured.grantedRate < requested) {
        note = identity.userToken
          ? `网页取流实际返回 ${effectiveQualityName}（当前账号无 ${migu.qualityName(requested)} 权限或片源最高仅此档）`
          : `网页取流实际返回 ${effectiveQualityName}（未登录账号受限，请点右上角「登录」使用会员账号）`;
      } else {
        note = '';
      }
      job.update({ text: `${effectiveQualityName}${note ? '（已降级）' : ''}`, percent: 3 });
    }
  }

  const dir = o.dir || resolveDir(app, o.album);
  fs.mkdirSync(dir, { recursive: true });
  const outputFormat = normalizeOutputFormat(o.outputFormat !== undefined ? o.outputFormat : app.settings.get('outputFormat'));
  const wantMp4 = outputFormat === 'mp4';
  if (wantMp4) app.requireTools(['ffmpeg']);

  const vars = {
    title: o.album || item.name || `咪咕视频 ${item.pid}`,
    episode: item.name || '',
    index: String(item.index || 1),
    quality: effectiveQualityName,
    pid: item.pid
  };
  const template = o.template || app.settings.get('nameTemplate');
  const base = util.sanitizeFilename(migu.buildName(template, vars), '咪咕视频');
  const tmpDir = path.join(app.tmpDir(), `hls-${job.id}-${Date.now().toString(36)}`);
  const remuxDir = wantMp4 ? path.join(app.tmpDir(), `remux-${job.id}-${Date.now().toString(36)}`) : '';
  if (remuxDir) fs.mkdirSync(remuxDir, { recursive: true });

  let result;
  try {
    job.update({ text: '下载中', percent: 4 });
    result = await hls.download({
      http: app.http,
      job,
      playlistUrl,
      headers: segmentHeaders,
      dir: wantMp4 ? remuxDir : dir,
      name: wantMp4 ? 'stream.ts' : `${base}.ts`,
      tmpDir,
      maxDuration,
      concurrency: clamp(app.settings.get('concurrency'), 1, 8, 4),
      preferCodec: wantH265 ? 'h265' : 'h264',
      signal: job.signal
    });

    if (wantMp4) {
      const mp4Dest = util.uniquePath(dir, `${base}.mp4`);
      let needH264Transcode = false;
      let probeInfo = null;
      if (autoH264) {
        try {
          probeInfo = await app.media.probe(result.path, { signal: job.signal });
          needH264Transcode = !!(probeInfo && isHevcCodec(probeInfo.vcodec));
        } catch (e) {
          needH264Transcode = false;
        }
      }
      if (needH264Transcode) {
        job.update({ text: 'H.265 转码为 H.264 中', percent: 90 });
        await transcodeToH264(app, result.path, mp4Dest, {
          duration: result.duration || (probeInfo && probeInfo.duration) || 0,
          signal: job.signal,
          job
        });
        note = `${note ? `${note}；` : ''}片源为 H.265，已自动转为兼容的 H.264`;
      } else if (result.container === 'mp4') {
        await fs.promises.rename(result.path, mp4Dest).catch(async () => {
          await fs.promises.copyFile(result.path, mp4Dest);
          await fs.promises.rm(result.path, { force: true }).catch(() => {});
        });
      } else {
        job.update({ text: '封装 MP4 中', percent: 90 });
        await remuxTsToMp4(app, result.path, mp4Dest, { duration: result.duration, signal: job.signal, job });
      }
      result.path = mp4Dest;
      result.size = fs.statSync(mp4Dest).size;
      result.container = 'mp4';
      job.update({ text: '完成', percent: 100, received: result.size });
    } else if (autoH264 && app.media.has('ffmpeg')) {
      // 输出 TS 也要守「片源 H.265 就转 H.264」这个设置；没装 ffmpeg 或转码失败就保留原文件，不弄丢已经下好的内容
      const tmpOut = `${result.path}.h264.tmp`;
      try {
        const info = await app.media.probe(result.path, { signal: job.signal });
        if (info && isHevcCodec(info.vcodec)) {
          job.update({ text: 'H.265 转码为 H.264 中', percent: 90 });
          await transcodeTsToH264(app, result.path, tmpOut, {
            duration: result.duration || info.duration || 0,
            signal: job.signal,
            job
          });
          await fs.promises.rm(result.path, { force: true });
          await fs.promises.rename(tmpOut, result.path);
          result.size = fs.statSync(result.path).size;
          result.container = 'ts';
          note = `${note ? `${note}；` : ''}片源为 H.265，已自动转为兼容的 H.264`;
          job.update({ text: '完成', percent: 100, received: result.size });
        }
      } catch (err) {
        await fs.promises.rm(tmpOut, { force: true }).catch(() => {});
        if (err && err.code === 'ABORTED') throw err;
        app.log('TS 转 H.264 失败，保留原文件:', err && err.message);
      }
    }
  } finally {
    if (remuxDir) await fs.promises.rm(remuxDir, { recursive: true, force: true }).catch(() => {});
  }
  result.quality = effectiveQuality;
  result.qualityName = effectiveQualityName;
  result.requested = requested;
  result.title = item.name;
  result.pid = item.pid;
  result.account = identity.source;
  if (webOnly) result.web = true;
  if (result.truncated) result.trial = true;
  if (note) result.note = note;
  return result;
}

async function downloadItem(app, job, item, opts) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await runItem(app, job, item, opts);
    } catch (err) {
      const canceled = job.signal && job.signal.aborted;
      if (attempt >= 1 || canceled || !retryable(err)) throw err;
      job.update({ text: '网络不稳，1.5 秒后重试', percent: 0 });
      await sleep(1500);
      if (job.signal && job.signal.aborted) throw util.abortError();
    }
  }
}

async function startDownloads(app, payload) {
  const p = payload || {};
  const raw = Array.isArray(p.items) ? p.items.slice(0, MAX_ITEMS) : [];
  const items = raw
    .map((x) => ({
      pid: String((x && x.pid) || ''),
      name: String((x && x.name) || '').slice(0, 200),
      index: Number((x && x.index) || 0) || 1,
      vip: !!(x && x.vip)
    }))
    .filter((x) => /^\d{6,}$/.test(x.pid));
  if (!items.length) throw util.userError('请先勾选要下载的剧集');
  const album = typeof p.album === 'string' ? p.album.slice(0, 200) : '';
  const force = p.force === true;
  const done = force || app.settings.get('skipDownloaded') === false ? new Map() : downloadedMap(app);
  const dir = resolveDir(app, album);
  const skipped = [];
  let started = 0;
  for (const item of items) {
    const key = itemKey(item.pid);
    if (done.has(key)) {
      skipped.push({ pid: item.pid, name: item.name || `第 ${item.index} 集`, path: done.get(key) });
      continue;
    }
    app.jobs.start({
      title: jobTitle(item, album),
      kind: 'video',
      source: 'migu',
      meta: { key, url: migu.watchUrl(item.pid) },
      retry: {
        name: 'download',
        payload: {
          items: [item],
          album,
          force: true,
          quality: p.quality,
          outputFormat: p.outputFormat,
          allowTrial: p.allowTrial === true,
          template: p.template
        }
      }
    }, (job) => limit(app, () => downloadItem(app, job, item, {
      album,
      dir,
      allowTrial: p.allowTrial === true,
      outputFormat: p.outputFormat !== undefined ? p.outputFormat : app.settings.get('outputFormat'),
      quality: p.quality !== undefined ? p.quality : app.settings.get('quality'),
      template: p.template || app.settings.get('nameTemplate')
    })));
    started++;
  }
  return { started, skipped };
}

// ---------------- 命名预览 ----------------

function namingPreview(app, payload) {
  const p = payload || {};
  const template = typeof p.nameTemplate === 'string' ? p.nameTemplate : app.settings.get('nameTemplate');
  const ext = normalizeOutputFormat(p.outputFormat !== undefined ? p.outputFormat : app.settings.get('outputFormat'));
  const vars = { title: '水龙吟', episode: '水龙吟 第01集', index: '1', quality: '蓝光 1080P', pid: '712345678' };
  return {
    sample: `${util.sanitizeFilename(migu.buildName(template, vars), '咪咕视频')}.${ext}`,
    variables: [
      { name: 'title', desc: '剧名 / 选集所属的节目名' },
      { name: 'episode', desc: '这一集的标题' },
      { name: 'index', desc: '第几集（{index:2} 补零到两位）' },
      { name: 'quality', desc: '实际下载到的清晰度' },
      { name: 'pid', desc: '咪咕这一集的内容 id' }
    ]
  };
}

module.exports = createApp({
  title: '咪咕视频',
  page: 'ui/index.html',
  width: 1060,
  height: 760,
  tools: ['ffmpeg'],
  historyMax: 1000,
  settings: SETTINGS,
  // 用套件的「插件内登录」窗口登录咪咕（窗口里有「保存登录」浮条，登录后跳回官网会自动确认）：
  // 这样设置里的「登录来源」会显示「插件内登录」，不是只剩一个「匿名」。
  login: {
    url: auth.LOGIN_URL,
    cookieUrl: 'https://www.miguvideo.com/',
    width: 1080,
    height: 780,
    doneMatch: '^https?://(www\\.)?miguvideo\\.com(/|$)',
    check: (app, cookie) => auth.check(app, cookie)
  },
  setup(app) {
    app.handle('whoami', async () => auth.state(app));
    app.handle('login.open', () => app.openLogin());
    app.handle('login.check', async () => {
      // 还没登录、但插件里开着网页窗口时，顺手读一次页面里的登录态：
      // 用户在「官网浏览」里登录完回到主界面，右上角就自己变成「已登录」。
      // 没有窗口时这一步是空的，不会多发请求。
      if (!auth.saved(app).userToken) {
        try {
          const user = await auth.userFromWindows(app, 0);
          if (user) auth.save(app, user);
        } catch (e) { /* 读不到就按未登录显示 */ }
      }
      return auth.state(app);
    });
    app.handle('login.sync', async () => {
      // 先在打开的网页窗口里读（咪咕的登录态只在页面里），再退回 Cookie
      const r = await auth.sync(app, { waitMs: 2000 });
      return {
        ok: r.ok,
        reason: r.reason || '',
        userId: (r.user && r.user.userId) || '',
        name: (r.user && r.user.name) || '',
        state: await auth.state(app)
      };
    });
    app.handle('login.paste', async (p) => {
      auth.importToken(app, p || {});
      return auth.state(app);
    });
    app.handle('login.logout', () => auth.logout(app));
    app.handle('parse', (p) => parse(app, p));
    app.handle('qualities', (p) => qualities(app, p));
    app.handle('download', (p) => startDownloads(app, p));
    app.handle('downloaded', (p) => {
      const list = Array.isArray(p && p.items) ? p.items.slice(0, MAX_ITEMS) : [];
      const done = downloadedMap(app);
      return list
        .map((x) => String((x && x.pid) || ''))
        .filter((pid) => pid && done.has(itemKey(pid)))
        .map((pid) => ({ pid, path: done.get(itemKey(pid)) }));
    });
    app.handle('namingPreview', (p) => namingPreview(app, p));
    app.handle('browser.open', (p) => browser.open(app, p || {}));

    if (app.ctx.host.supports('membership:read') && app.ctx.host.supports('events:subscribe')) {
      const off = app.ctx.host.on('license:changed', (event) => app.emit('license', event));
      app.onDispose(off);
    }
  },
  teardown() {
    state.limiter = null;
    state.limiterSize = 0;
    state.memberProbe = null;
    webstream.dispose();
    browser.dispose();
  }
});
