/**
 * HLS 下载：把 m3u8 里的分段全部取下来，按顺序拼成一个完整文件。
 *
 * 咪咕的分段是标准 MPEG-TS，直接按字节拼接就能播放，所以不需要 ffmpeg 之类的外部程序；
 * 顺手支持 AES-128 加密和 fMP4（EXT-X-MAP）两种少见情况。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('../kit/main/util');

const PLAYLIST_MAX_BYTES = 4 * 1024 * 1024;
const SEGMENT_MAX_BYTES = 64 * 1024 * 1024;
const SEGMENT_RETRIES = 2;

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t.unref) t.unref();
  });
}

/** 简单的 m3u8 解析：媒体列表 / 主列表、EXT-X-KEY、EXT-X-MAP */
function parseM3u8(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const abs = (uri) => {
    try {
      return new URL(uri, baseUrl).href;
    } catch (e) {
      return uri;
    }
  };
  const out = { master: false, variant: '', variants: [], segments: [], map: '', duration: 0, targetDuration: 0 };
  let key = null;
  let seq = 0;
  let pendingDur = 0;
  let pendingInf = null;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      out.master = true;
      const bw = (/BANDWIDTH=(\d+)/i.exec(line) || [])[1];
      const codecs = (/CODECS="([^"]+)"/i.exec(line) || [])[1] || '';
      const res = (/RESOLUTION=([0-9xX]+)/i.exec(line) || [])[1] || '';
      pendingInf = { bandwidth: Number(bw) || 0, codecs, resolution: res };
      continue;
    }
    if (out.master) {
      if (!line.startsWith('#')) {
        const url = abs(line);
        if (!out.variant) out.variant = url;
        out.variants.push(Object.assign({ url }, pendingInf || { bandwidth: 0, codecs: '', resolution: '' }));
        pendingInf = null;
      }
      continue;
    }
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      out.targetDuration = Number(line.slice(line.indexOf(':') + 1)) || 0;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      seq = Number(line.slice(line.indexOf(':') + 1)) || 0;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      key = parseKey(line.slice(line.indexOf(':') + 1), abs);
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const m = /URI="([^"]+)"/i.exec(line);
      if (m) out.map = abs(m[1]);
    } else if (line.startsWith('#EXTINF:')) {
      const m = /#EXTINF:([\d.]+)/.exec(line);
      pendingDur = m ? Number(m[1]) : 0;
    } else if (!line.startsWith('#')) {
      out.segments.push({ url: abs(line), duration: pendingDur, key, sequence: seq + out.segments.length });
      out.duration += pendingDur;
      pendingDur = 0;
    }
  }
  return out;
}

function parseKey(attr, abs) {
  const method = (/METHOD=([A-Za-z0-9-]+)/.exec(attr) || [])[1] || 'NONE';
  const uri = (/URI="([^"]+)"/.exec(attr) || [])[1];
  const iv = (/IV=0x([0-9a-fA-F]+)/.exec(attr) || [])[1];
  if (method === 'NONE' || !uri) return null;
  return { method, uri: abs(uri), iv: iv ? iv.toLowerCase() : '' };
}

async function fetchPlaylist(http, url, options) {
  const o = options || {};
  const res = await http.request(url, {
    responseType: 'text',
    headers: o.headers,
    signal: o.signal,
    timeout: 20000,
    maxBytes: PLAYLIST_MAX_BYTES
  });
  if (!res.ok) throw util.userError(`播放列表返回 HTTP ${res.status}`);
  return res.data;
}

const HEVC_RE = /(?:^|,|\b)(?:hvc1|hev1|hevc|h265)\b|h265|hevc/i;
const AVC_RE = /(?:^|,|\b)(?:avc1|avc3|h264)\b|h264/i;

function pickVariant(parsed, preferCodec) {
  const variants = Array.isArray(parsed && parsed.variants) && parsed.variants.length
    ? parsed.variants.slice()
    : (parsed && parsed.variant ? [{ url: parsed.variant, bandwidth: 0, codecs: '' }] : []);
  if (!variants.length) return '';
  const wantHevc = String(preferCodec || '').toLowerCase() === 'h265';
  const isHevc = (v) => HEVC_RE.test(v.codecs || '') || HEVC_RE.test(v.url || '');
  const isAvc = (v) => AVC_RE.test(v.codecs || '') || AVC_RE.test(v.url || '');
  let pool = wantHevc
    ? variants.filter(isHevc)
    : variants.filter((v) => isAvc(v) || (!isHevc(v) && !v.codecs));
  if (!pool.length && !wantHevc) pool = variants.filter((v) => !isHevc(v));
  if (!pool.length) pool = variants;
  pool.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
  return pool[0].url;
}

async function resolvePlaylist(http, url, options) {
  const o = options || {};
  let text = await fetchPlaylist(http, url, o);
  let baseUrl = url;
  // 网页播放器给的地址有时是一层纯文本跳转（响应体只有一个 http 地址），需要再取一次；
  // 分段是相对路径，必须相对最后一层播放列表的地址解析，否则会拼到错误的 CDN 上被拒（661）
  for (let hop = 0; hop < 2; hop++) {
    const t = String(text || '').trim();
    if (!/^https?:\/\/[^\s]+$/.test(t) || t.length > 8192) break;
    text = await fetchPlaylist(http, t, o);
    baseUrl = t;
  }
  let parsed = parseM3u8(text, baseUrl);
  if (parsed.master) {
    const chosen = pickVariant(parsed, o.preferCodec);
    if (!chosen) throw util.userError('播放列表里没有可用的清晰度');
    text = await fetchPlaylist(http, chosen, o);
    parsed = parseM3u8(text, chosen);
    if (parsed.master) throw util.userError('播放列表嵌套层数太多');
  }
  if (!parsed.segments.length) throw util.userError('播放列表里没有分段，可能这一档清晰度不可用');
  return parsed;
}

async function fetchKeys(http, keys, options) {
  const o = options || {};
  const out = new Map();
  for (const k of keys) {
    if (!k || out.has(k.uri)) continue;
    if (k.method !== 'AES-128') throw util.userError(`暂不支持的分段加密方式：${k.method}`);
    const res = await http.request(k.uri, {
      responseType: 'buffer',
      headers: o.headers,
      signal: o.signal,
      timeout: 15000,
      maxBytes: 1024 * 1024
    });
    if (!res.ok) throw util.userError('取分段解密密钥失败');
    const buf = res.data;
    if (buf.length !== 16) throw util.userError('解密密钥长度不对');
    out.set(k.uri, buf);
  }
  return out;
}

function decryptSegment(data, segment, keys) {
  if (!segment.key) return data;
  const key = keys.get(segment.key.uri);
  if (!key) throw util.userError('缺少解密密钥');
  const iv = segment.key.iv
    ? Buffer.from(segment.key.iv.padStart(32, '0').slice(-32), 'hex')
    : Buffer.from(String(segment.sequence.toString(16)).padStart(16, '0'), 'hex');
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

async function fetchSegment(http, segment, options) {
  const o = options || {};
  const res = await http.request(segment.url, {
    responseType: 'buffer',
    headers: o.headers,
    signal: o.signal,
    timeout: 20000,
    maxBytes: SEGMENT_MAX_BYTES
  });
  if (!res.ok) throw util.userError(`分段下载失败（HTTP ${res.status}）`);
  return decryptSegment(res.data, segment, o.keys);
}

/**
 * 下载整个 HLS 流。
 * @returns {Promise<{path, size, segments, duration, container}>}
 *   container 为 'ts' 或 'mp4'（fMP4 时直接拼 init + 分段，也是可播放的 mp4）
 */
async function download(options) {
  const o = options || {};
  const { http, job, dir, name, tmpDir } = o;
  if (!http) throw new Error('缺少 http');
  const headers = o.headers || {};
  const concurrency = Math.max(1, Math.min(8, Number(o.concurrency) || 4));

  if (o.playlistUrl && !String(o.playlistUrl).startsWith('http')) throw util.userError('播放地址无效');
  job.update({ text: '读取播放列表', percent: 0 });
  let parsed = await resolvePlaylist(http, o.playlistUrl, { headers, signal: o.signal, preferCodec: o.preferCodec });

  // 只能试看的会员内容：只下服务器允许的那一段，不越过权限
  let truncated = false;
  const maxDuration = Number(o.maxDuration) || 0;
  if (maxDuration > 0 && parsed.duration > maxDuration + 1) {
    let acc = 0;
    let count = 0;
    for (const seg of parsed.segments) {
      if (acc >= maxDuration) break;
      acc += Number(seg.duration) || parsed.targetDuration || 10;
      count++;
    }
    if (count > 0 && count < parsed.segments.length) {
      truncated = true;
      parsed = { master: false, variant: '', map: parsed.map, segments: parsed.segments.slice(0, count), duration: acc, targetDuration: parsed.targetDuration };
    }
  }

  // fMP4：先取 init 分片，最后和普通分段一起按顺序拼起来
  let initData = null;
  if (parsed.map) {
    const res = await http.request(parsed.map, {
      responseType: 'buffer',
      headers,
      signal: o.signal,
      timeout: 15000,
      maxBytes: SEGMENT_MAX_BYTES
    });
    if (!res.ok) throw util.userError(`取初始化分片失败（HTTP ${res.status}）`);
    initData = res.data;
  }

  const keys = await fetchKeys(http, parsed.segments.map((s) => s.key).filter(Boolean), {
    headers,
    signal: o.signal
  });

  const total = parsed.segments.length;
  const tmp = tmpDir || path.join(path.dirname(dir), `.hls-${Date.now().toString(36)}`);
  await fs.promises.mkdir(tmp, { recursive: true });
  const limit = util.createLimiter(concurrency);
  const bytesList = new Array(total).fill(0);
  let done = 0;
  let failed = null;
  const startedAt = Date.now();

  const report = (text) => {
    const bytes = bytesList.reduce((s, x) => s + x, 0);
    const elapsed = Math.max(0.3, (Date.now() - startedAt) / 1000);
    job.update({
      percent: (done / total) * 88,
      received: bytes,
      total: 0,
      speed: Math.round(bytes / elapsed),
      text: text || `下载分段 ${done}/${total}`
    });
  };
  report('开始下载分段');

  const files = new Array(total);
  try {
    await Promise.all(parsed.segments.map((seg, i) => limit(async () => {
      job.throwIfCanceled();
      let lastErr = null;
      for (let attempt = 0; attempt <= SEGMENT_RETRIES; attempt++) {
        try {
          const data = await fetchSegment(http, seg, { headers, signal: o.signal, keys });
          const file = path.join(tmp, `${String(i).padStart(5, '0')}.part`);
          await fs.promises.writeFile(file, data);
          files[i] = file;
          bytesList[i] = data.length;
          done += 1;
          if (done % 5 === 0 || done === total) report();
          return;
        } catch (err) {
          if (err && (err.code === 'ABORTED' || job.signal.aborted)) throw err;
          lastErr = err;
          if (attempt < SEGMENT_RETRIES) await sleep(800 * (attempt + 1));
        }
      }
      throw lastErr || util.userError('分段下载失败');
    }))).catch((err) => {
      failed = err;
      throw err;
    });
  } finally {
    if (failed) {
      job.throwIfCanceled();
      await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  const container = initData ? 'mp4' : 'ts';
  const dest = util.uniquePath(dir, name);
  const out = fs.createWriteStream(dest);
  let written = 0;
  try {
    if (initData) {
      written += initData.length;
      await new Promise((resolve, reject) => out.write(initData, (err) => (err ? reject(err) : resolve())));
    }
    for (let i = 0; i < files.length; i++) {
      job.throwIfCanceled();
      if (files[i]) {
        const buf = await fs.promises.readFile(files[i]);
        written += buf.length;
        if (!out.write(buf)) await new Promise((resolve) => out.once('drain', resolve));
      }
      if (i % 10 === 0 || i === files.length - 1) {
        job.update({ percent: 88 + ((i + 1) / files.length) * 12, received: written, text: `合并文件 ${i + 1}/${files.length}` });
      }
    }
  } finally {
    await new Promise((resolve) => out.end(resolve));
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }

  job.update({ text: '完成', percent: 100, received: written });
  return { path: dest, size: written, segments: total, duration: parsed.duration, container, truncated };
}

module.exports = { download, parseM3u8, pickVariant, resolvePlaylist, fetchPlaylist };
