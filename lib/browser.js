/**
 * 插件里的「官网浏览」窗口：直接打开咪咕官网（地址栏里也能输任意网址）。
 *
 * 宿主的进程隔离模式会把 <webview> 标签过滤掉，也没有开放 BrowserView，
 * 所以窗口本身加载网页，再由 ui/browser-preload.js 在网页里注入一条地址栏。
 * 窗口用的是插件自己的会话 partition，网页里登录后的 Cookie 和登录窗口共用，
 * 下载取流也直接读这份 Cookie，点「同步登录」只是把它换成 token 存下来。
 */

'use strict';

const path = require('path');
const auth = require('./login');
const { DEFAULT_URL, normalizeAddress } = require('./browser-url');

const SYNC_CHANNEL = 'migu-browser:sync';
const PARSE_CHANNEL = 'migu-browser:parse';

let win = null;
let ipcReady = false;

function preloadPath() {
  return path.join(__dirname, '..', 'ui', 'browser-preload.js');
}

function pageUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return DEFAULT_URL;
  return normalizeAddress(text) || DEFAULT_URL;
}

/** 点「解析这一页」以后把插件主界面调到前面，并让它读当前网址 */
function focusMain(app) {
  try {
    if (app.win && !app.win.isDestroyed()) {
      if (app.win.isMinimized()) app.win.restore();
      app.win.show();
      app.win.focus();
    }
  } catch (e) { /* 窗口可能已经关了 */ }
}

function setupIpc(app) {
  if (ipcReady) return;
  ipcReady = true;
  const { ipcMain } = require('electron');

  ipcMain.on(PARSE_CHANNEL, (event, url) => {
    const u = String(url || '').trim();
    if (!u || !/^https?:\/\//i.test(u)) return;
    app.emit('browser.page', { url: u });
    focusMain(app);
  });

  ipcMain.handle(SYNC_CHANNEL, async () => {
    try {
      // 咪咕的登录态只活在页面里（window.mgUserInfo），网页自己的用户接口返回的是加密串，
      // 所以这里必须先读当前页面，读不到再退回 Cookie。
      let page = null;
      if (win && !win.isDestroyed()) {
        try {
          page = await raceTimeout(win.webContents.executeJavaScript(auth.READ_PAGE_JS, false), 5000);
        } catch (e) { /* 页面正在跳转 */ }
      }
      if (page === TIMEOUT) page = null;
      const fromPage = auth.pageUser(page);
      if (fromPage.userId && fromPage.userToken) return finishSync(app, fromPage);

      // 页面还没初始化完（刚跳转）：再等两三秒读一次
      if (win && !win.isDestroyed() && (!page || page.info === undefined)) {
        const waited = await auth.readWindowUser(win, 2500);
        if (waited) return finishSync(app, waited);
      }

      let cookie = '';
      try { cookie = await app.accounts.pluginCookieHeader('https://www.miguvideo.com/'); } catch (e) { /* 会话还没起来 */ }

      // 窗口还停在登录页（passport.migu.cn）时，登录态根本不在这个页面上。
      // 登录已经完成（migu.cn 上有 SSO Cookie）才把窗口带回官网读一次；
      // 还没登录时不能跳，用户可能正在登录页里扫码 / 填手机号。
      if (win && !win.isDestroyed()) {
        const host = await auth.pageHost(win);
        if (auth.isMiguSite(host) && !auth.isVideoSite(host) && await auth.loginLikelyDone(app)) {
          const back = await auth.harvestFromLoginPage(win, { afterNavigateMs: 8000 });
          if (back) return finishSync(app, back);
        }
      }

      // 页面里确实没有登录态：用插件会话的 Cookie 最后试一次
      if (cookie) {
        const r = await auth.sync(app, { cookie, timeout: 8000 });
        if (r.ok && r.user) {
          return {
            ok: true,
            userId: r.user.userId,
            name: r.user.name || '',
            vip: !!r.user.vip,
            vipEnd: r.user.vipEnd || ''
          };
        }
        if (auth.cookieIdentity(cookie)) {
          return { ok: true, cookieOnly: true, userId: (r.user && r.user.userId) || fromPage.userId || '', name: (r.user && r.user.name) || fromPage.name || '' };
        }
      }
      if (fromPage.userId) {
        return { ok: true, cookieOnly: true, userId: fromPage.userId, name: fromPage.name || '' };
      }
      return { ok: false, error: '网页里还没有登录：先在咪咕网页里登录（页面右上角能看到账号），再点「同步登录」；也可以用插件右上角的「登录」按钮登录一次' };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });
}

const TIMEOUT = Symbol('timeout');

function raceTimeout(promise, ms) {
  let timer = null;
  const guard = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), ms); });
  const settled = promise.then((value) => ({ value }), (error) => ({ error }));
  return Promise.race([settled, guard]).then((r) => {
    clearTimeout(timer);
    if (r === TIMEOUT) return TIMEOUT;
    if (r && r.error) throw r.error;
    return r && r.value;
  });
}

function finishSync(app, user) {
  const saved = auth.save(app, user);
  app.emit('account', Object.assign({ loggedIn: !!(saved.userId && saved.userToken), source: '网页' }, saved));
  return {
    ok: true,
    userId: saved.userId,
    name: saved.name || '',
    vip: !!saved.vip,
    vipEnd: saved.vipEnd || ''
  };
}

/**
 * 网页里的 target="_blank" / window.open 改在当前窗口打开，免得弹出一堆
 * 没有地址栏的新窗口。注入在主世界，页面的点击照样能工作。
 */
function installPopupRedirect(browserWin) {
  try {
    browserWin.webContents.executeJavaScript(`(() => {
      if (window.__zcMiguBrowserPatched) return;
      window.__zcMiguBrowserPatched = true;
      window.open = function (url) {
        if (url) {
          try { window.location.assign(String(url)); } catch (e) { /* 忽略非法网址 */ }
        }
        return null;
      };
    })()`).catch(() => {});
  } catch (e) { /* 页面已经关了 */ }
}

function close() {
  if (win && !win.isDestroyed()) win.destroy();
  win = null;
}

/**
 * 打开（或复用）官网浏览窗口。
 * @param {object} app 插件 app
 * @param {{url?:string}} options
 */
function open(app, options) {
  const o = options || {};
  setupIpc(app);

  if (win && !win.isDestroyed()) {
    win.show();
    win.focus();
    if (o.url) {
      Promise.resolve(win.loadURL(pageUrl(o.url))).catch(() => {});
    }
    return { opened: true, reused: true };
  }

  const { BrowserWindow } = require('electron');
  win = new BrowserWindow({
    width: 1200,
    height: 860,
    minWidth: 760,
    minHeight: 520,
    title: `${app.title()} · 官网浏览`,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      partition: String(app.ctx.partition || ''),
      contextIsolation: true,
      nodeIntegration: false,
      preload: preloadPath()
    }
  });
  const autoSyncFromBrowser = () => {
    if (!win || win.isDestroyed()) return;
    auth.readWindowUser(win, 0).then((user) => {
      if (user && user.userId && user.userToken) {
        const prev = auth.saved(app);
        if (prev.userId !== user.userId || prev.userToken !== user.userToken || !!prev.vip !== !!user.vip) {
          finishSync(app, user);
        }
      }
    }).catch(() => {});
  };
  win.on('closed', () => { win = null; });
  win.webContents.on('dom-ready', () => {
    installPopupRedirect(win);
    autoSyncFromBrowser();
  });
  win.webContents.on('did-finish-load', () => autoSyncFromBrowser());
  Promise.resolve(win.loadURL(pageUrl(o.url))).catch(() => {});
  return { opened: true, reused: false };
}

function dispose() {
  close();
  if (ipcReady) {
    try {
      const { ipcMain } = require('electron');
      ipcMain.removeHandler(SYNC_CHANNEL);
      ipcMain.removeAllListeners(PARSE_CHANNEL);
    } catch (e) { /* 忽略 */ }
    ipcReady = false;
  }
}

/** 当前打开的官网浏览窗口（登录态读取要用），没打开返回 null */
function currentWindow() {
  if (win && !win.isDestroyed()) return win;
  return null;
}

module.exports = { open, close, dispose, currentWindow, DEFAULT_URL, SYNC_CHANNEL, PARSE_CHANNEL };
