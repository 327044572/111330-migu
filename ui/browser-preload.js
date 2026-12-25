'use strict';

/**
 * 官网浏览窗口的 preload：在网页顶部注入一条本地地址栏。
 *
 * 宿主没有给插件开放 <webview> / BrowserView，所以窗口直接加载网页，
 * 地址栏只能由 preload 注入。网页内容拿不到这里的 ipc；它只会看到一条
 * 固定在页面顶部的工具条。
 */

const { ipcRenderer } = require('electron');
const { DEFAULT_URL, QUICK, normalizeAddress } = require('../lib/browser-url');

const BAR_ID = '__zc_migu_browser_bar';
const INPUT_ID = '__zc_migu_browser_addr';
const STATUS_ID = '__zc_migu_browser_status';
const LIST_ID = '__zc_migu_browser_urls';
const TOAST_ID = '__zc_migu_browser_toast';
const BAR_HEIGHT = 42;

let mounted = false;
let statusTimer = null;
let watchTimer = null;
let toastTimer = null;
let observer = null;

function style(el, props) {
  for (const key of Object.keys(props)) {
    try { el.style.setProperty(key, props[key], 'important'); } catch (e) { /* 忽略 */ }
  }
  return el;
}

function isMiguPage() {
  try { return /(^|\.)miguvideo\.com$/i.test(location.hostname); } catch (e) { return false; }
}

function say(text, ms) {
  const el = document.getElementById(STATUS_ID);
  if (!el) return;
  el.textContent = String(text || '');
  el.title = String(text || '');
  clearTimeout(statusTimer);
  if (text && ms !== 0) statusTimer = setTimeout(() => { if (el) el.textContent = ''; }, ms || 4200);
}

/**
 * 工具条下面的大提示：同步登录这种结果只在角落写一行小字，
 * 用户会以为「点了没反应」，所以结果都在页面中间浮一下。
 */
function toast(text, tone, ms) {
  if (!text) return;
  let el = document.getElementById(TOAST_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = TOAST_ID;
    style(el, {
      'position': 'fixed',
      'top': (BAR_HEIGHT + 10) + 'px',
      'left': '50%',
      'transform': 'translateX(-50%)',
      'z-index': '2147483647',
      'max-width': '76vw',
      'padding': '9px 16px',
      'border-radius': '8px',
      'box-shadow': '0 6px 20px rgba(0, 0, 0, 0.16)',
      'font': '13px/1.5 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif',
      'white-space': 'normal',
      'word-break': 'break-word',
      'pointer-events': 'none',
      'box-sizing': 'border-box'
    });
    (document.body || document.documentElement).appendChild(el);
  }
  const tones = {
    ok: { background: '#e8f7ee', color: '#116b3a', border: '1px solid #9fd8b4' },
    warn: { background: '#fff6e5', color: '#8a5200', border: '1px solid #f0c37a' },
    info: { background: '#eef4ff', color: '#1d4ed8', border: '1px solid #a9c2f5' }
  };
  const t = tones[tone] || tones.info;
  style(el, {
    'background': t.background,
    'color': t.color,
    'border': t.border,
    'display': 'block'
  });
  el.textContent = String(text);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    const node = document.getElementById(TOAST_ID);
    if (node) node.style.setProperty('display', 'none', 'important');
  }, ms || 6000);
}

function navigate(raw) {
  const url = normalizeAddress(raw);
  if (!url) return;
  const input = document.getElementById(INPUT_ID);
  if (input) input.value = url;
  try { location.assign(url); } catch (e) { say('这个网址打不开：' + url, 0); }
}

/**
 * 同步登录：把当前网页里的咪咕登录态交给插件主进程保存。
 * 结果在页面中间大字提示，用户不会以为「点了没反应」。
 */
async function runSync() {
  const btn = document.getElementById('__zc_migu_browser_sync');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  say('正在读取登录状态…', 0);
  toast('正在读取网页里的登录状态…', 'info', 4000);
  try {
    const r = await ipcRenderer.invoke('migu-browser:sync');
    if (r && r.ok && r.cookieOnly) {
      const msg = '网页里有登录 Cookie，但没读到下载要用的凭证：请在咪咕网页里确认已经显示登录成功（右上角有账号），再点一次「同步登录」。';
      say(msg, 0);
      toast(msg, 'warn', 12000);
    } else if (r && r.ok) {
      const who = r.name || ('咪咕账号 ' + (r.userId || ''));
      const msg = `已同步登录：${who}${r.vip ? '（会员' + (r.vipEnd ? '，' + r.vipEnd + ' 到期' : '') + '）' : ''}，下载会用这个账号的权限`;
      say(msg, 0);
      toast(msg, 'ok', 8000);
    } else {
      const msg = (r && r.error) || '同步失败';
      say(msg, 0);
      toast(msg, 'warn', 12000);
    }
  } catch (e) {
    const msg = '同步失败：' + ((e && e.message) || e);
    say(msg, 0);
    toast(msg, 'warn', 12000);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function button(text, title, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  b.title = title || '';
  style(b, {
    'flex': '0 0 auto',
    'height': '28px',
    'padding': '0 8px',
    'border': '1px solid #dcdfe4',
    'border-radius': '6px',
    'background': '#ffffff',
    'color': '#333333',
    'font': '12px/1 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif',
    'cursor': 'pointer',
    'white-space': 'nowrap',
    'box-sizing': 'border-box'
  });
  b.addEventListener('mouseenter', () => { b.style.setProperty('background', '#f3f4f6', 'important'); });
  b.addEventListener('mouseleave', () => { b.style.setProperty('background', '#ffffff', 'important'); });
  b.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  }, true);
  return b;
}

function buildBar() {
  const old = document.getElementById(BAR_ID);
  if (old) old.remove();

  const bar = document.createElement('div');
  bar.id = BAR_ID;
  style(bar, {
    'position': 'fixed',
    'top': '0',
    'left': '0',
    'right': '0',
    'height': BAR_HEIGHT + 'px',
    'z-index': '2147483647',
    'display': 'flex',
    'align-items': 'center',
    'gap': '6px',
    'padding': '0 8px',
    'background': '#ffffff',
    'border-bottom': '1px solid #e3e5e8',
    'box-shadow': '0 1px 4px rgba(0, 0, 0, 0.08)',
    'font': '12px/1 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif',
    'color': '#1f2329',
    'box-sizing': 'border-box',
    'overflow': 'hidden'
  });
  // 工具条上的键盘、点击事件冒泡到工具条就停住，不再交给网页（避免触发站内快捷键）。
  // 必须用冒泡阶段：捕获阶段的 stopPropagation 会连自己按钮的点击都收不到。
  for (const type of ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'click', 'dblclick']) {
    bar.addEventListener(type, (e) => { e.stopPropagation(); }, false);
  }

  const back = button('←', '后退', () => { try { history.back(); } catch (e) { /* 忽略 */ } });
  const forward = button('→', '前进', () => { try { history.forward(); } catch (e) { /* 忽略 */ } });
  const reload = button('↻', '刷新当前页', () => { try { location.reload(); } catch (e) { /* 忽略 */ } });

  const input = document.createElement('input');
  input.id = INPUT_ID;
  input.type = 'text';
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.placeholder = '输入或粘贴网址，回车打开；也可以直接输关键字搜索';
  input.value = location.href;
  style(input, {
    'flex': '1 1 auto',
    'min-width': '0',
    'height': '30px',
    'padding': '0 9px',
    'border': '1px solid #dcdfe4',
    'border-radius': '7px',
    'background': '#fafbfc',
    'color': '#1f2329',
    'font': '12px/1 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif',
    'outline': 'none',
    'box-sizing': 'border-box'
  });
  input.addEventListener('focus', () => { input.select(); });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      navigate(input.value);
    } else if (e.key === 'Escape') {
      input.value = location.href;
      input.blur();
    }
  });

  const datalist = document.createElement('datalist');
  datalist.id = LIST_ID;
  for (const item of QUICK) {
    const opt = document.createElement('option');
    opt.value = item.url;
    opt.label = item.label;
    datalist.append(opt);
  }
  input.setAttribute('list', LIST_ID);

  const go = button('打开', '打开地址栏里的网址', () => navigate(input.value));
  go.id = '__zc_migu_browser_go';
  style(go, { 'border-color': '#ff7a00', 'background': '#fff4ec', 'color': '#c45000' });

  const quick = document.createElement('select');
  quick.title = '快捷进入咪咕频道';
  style(quick, {
    'flex': '0 0 auto',
    'height': '28px',
    'max-width': '110px',
    'border': '1px solid #dcdfe4',
    'border-radius': '6px',
    'background': '#ffffff',
    'color': '#444444',
    'font': '12px "Microsoft YaHei", "PingFang SC", system-ui, sans-serif',
    'cursor': 'pointer'
  });
  const first = document.createElement('option');
  first.value = '';
  first.textContent = '快捷进入…';
  quick.append(first);
  for (const item of QUICK) {
    const opt = document.createElement('option');
    opt.value = item.url;
    opt.textContent = item.label;
    quick.append(opt);
  }
  quick.addEventListener('change', () => {
    const url = quick.value;
    quick.selectedIndex = 0;
    if (url) navigate(url);
  });

  const home = button('咪咕', '打开咪咕视频首页', () => navigate(DEFAULT_URL));

  const sync = button('同步登录', '把网页里的咪咕登录状态同步给下载用', async () => { await runSync(); });
  sync.id = '__zc_migu_browser_sync';
  style(sync, { 'border-color': '#ffb27a', 'color': '#a04000' });

  // Ctrl+S 和「同步登录」是同一件事：用户在登录页里按下习惯的保存键也能同步
  if (!window.__zcMiguSyncKeys) {
    window.__zcMiguSyncKeys = true;
    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        runSync();
      }
    }, true);
  }

  const parse = button('解析这一页', '把当前咪咕页面发回插件，直接开始解析', () => {
    ipcRenderer.send('migu-browser:parse', location.href);
    say('已发给插件解析：' + location.href, 0);
  });
  parse.id = '__zc_migu_browser_parse';
  if (!isMiguPage()) {
    parse.disabled = true;
    parse.title = '当前页面不是咪咕，不能解析';
    style(parse, { 'opacity': '0.55', 'cursor': 'default' });
  }

  const status = document.createElement('span');
  status.id = STATUS_ID;
  style(status, {
    'flex': '0 1 260px',
    'min-width': '0',
    'max-width': '260px',
    'overflow': 'hidden',
    'text-overflow': 'ellipsis',
    'white-space': 'nowrap',
    'color': '#7a828c',
    'font': '12px/1 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif'
  });

  bar.append(back, forward, reload, input, go, quick, home, sync, parse, status);
  (document.body || document.documentElement).appendChild(datalist);
  (document.body || document.documentElement).appendChild(bar);
  mounted = true;
  say('地址栏可以打开任意网址；在咪咕网页里登录后点「同步登录」，下载就会用你的账号 Cookie', 9000);
}

function syncAddress() {
  const input = document.getElementById(INPUT_ID);
  if (input && document.activeElement !== input) input.value = location.href;
}

function mount() {
  const root = document.body || document.documentElement;
  if (!root) return;
  const existing = document.getElementById(BAR_ID);
  if (existing) { mounted = true; syncAddress(); return; }
  if (document.getElementById(LIST_ID)) mounted = true;
  buildBar();
}

/**
 * 工具条一被网页的整页重绘冲掉就立刻补回来。
 * 之前是 2.5 秒轮询，咪咕首页打开的那一下会有一段「没有工具条」的空档，
 * 用户会以为「点官网浏览没反应」，所以改成 DOM 变化时马上补。
 */
function observe() {
  if (observer) return;
  const root = document.documentElement;
  if (!root) return;
  let pending = false;
  observer = new MutationObserver(() => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      if (document.getElementById(BAR_ID)) { syncAddress(); return; }
      mount();
    }, 80);
  });
  observer.observe(root, { childList: true, subtree: true });
}

function watch() {
  if (watchTimer) return;
  // 兜底：万一网页把 MutationObserver 那一层也弄丢了，轮询仍然会把工具条补回来
  watchTimer = setInterval(() => {
    if (!document.body && !document.documentElement) return;
    if (!document.getElementById(BAR_ID)) {
      mounted = false;
      mount();
    } else {
      syncAddress();
    }
  }, 2500);
}

function boot() {
  mount();
  if (document.getElementById(BAR_ID)) observe();
  watch();
}

// preload 在页面脚本之前执行：能挂就马上挂，挂不上等 DOM 一出现就挂
boot();
document.addEventListener('DOMContentLoaded', boot, { once: true });
if (!document.documentElement) {
  const early = setInterval(() => {
    if (!document.documentElement) return;
    clearInterval(early);
    boot();
  }, 40);
}

// 网页里 target="_blank" 的链接改在当前窗口打开（这个窗口没有标签页）
document.addEventListener('click', (e) => {
  const a = e.target && e.target.closest ? e.target.closest('a[target="_blank"]') : null;
  if (!a) return;
  const href = String(a.href || '');
  if (!/^https?:/i.test(href)) return;
  e.preventDefault();
  e.stopPropagation();
  location.assign(href);
}, true);

window.addEventListener('load', () => mount());
window.addEventListener('popstate', () => syncAddress());
window.addEventListener('hashchange', () => syncAddress());
window.addEventListener('pageshow', () => syncAddress());
