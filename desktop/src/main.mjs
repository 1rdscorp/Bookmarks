// Electron main process of the Bookmarks desktop app.
// It runs the same server as the web version, privately on 127.0.0.1, and
// shows it in a window that is signed in automatically.
import {
  BrowserWindow, Menu, app, dialog, ipcMain, nativeImage, screen, session, shell,
} from 'electron';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SESSION_COOKIE } from './server/auth.js';
import { startDesktopServer } from './server/desktop.js';
import { isPrivateAddress } from './server/meta.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const APP_NAME = 'Bookmarks';
const selfTest = process.argv.includes('--self-test');

app.setName(APP_NAME);
if (process.env.BOOKMARKS_USER_DATA) app.setPath('userData', path.resolve(process.env.BOOKMARKS_USER_DATA));
if (process.platform === 'win32') app.setAppUserModelId('com.bookmarkshub.desktop');

let server = null;
let win = null;
let quitting = false;

const isOurs = (url) => {
  try {
    return new URL(url).origin === new URL(server.url).origin;
  } catch {
    return false;
  }
};

function openOutside(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (['http:', 'https:', 'mailto:', 'tel:'].includes(parsed.protocol)) shell.openExternal(parsed.href);
}

// ------------------------------------------------------------ window state

const stateFile = () => path.join(app.getPath('userData'), 'window.json');

function loadWindowState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  } catch {
    return {};
  }
}

function saveWindowState(w) {
  try {
    const bounds = w.getNormalBounds();
    fs.writeFileSync(stateFile(), JSON.stringify({ ...bounds, maximized: w.isMaximized() }));
  } catch {
    // not important
  }
}

// ------------------------------------------------------------------ window

async function signIn() {
  // Versions before 1.2 named the cookie "sid".
  await session.defaultSession.cookies.remove(server.url, 'sid').catch(() => {});
  await session.defaultSession.cookies.set({
    url: server.url,
    name: SESSION_COOKIE,
    value: server.newSessionToken(),
    httpOnly: true,
    sameSite: 'lax',
    expirationDate: Math.floor(Date.now() / 1000) + 3650 * 86400,
  });
}

const webPreferences = () => ({
  preload: path.join(here, 'preload.cjs'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  spellcheck: true,
});

function wireContents(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    // Our own pages (file previews) open in an app window; everything else in the browser.
    if (isOurs(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { autoHideMenuBar: true, icon: path.join(here, 'icon.png'), webPreferences: webPreferences() },
      };
    }
    openOutside(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!isOurs(url)) {
      event.preventDefault();
      openOutside(url);
    }
  });
  // Cut / copy / paste for text; the app shows its own menus everywhere else.
  contents.on('context-menu', (event, params) => {
    if (!params.isEditable && !params.selectionText) return;
    const items = params.dictionarySuggestions.slice(0, 4)
      .map((word) => ({ label: word, click: () => contents.replaceMisspelling(word) }));
    if (items.length) items.push({ type: 'separator' });
    if (params.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' }, { role: 'selectAll' });
    else items.push({ role: 'copy' });
    Menu.buildFromTemplate(items).popup();
  });
}

function createWindow() {
  const state = loadWindowState();
  win = new BrowserWindow({
    width: state.width || 1400,
    height: state.height || 900,
    x: state.x,
    y: state.y,
    minWidth: 360,
    minHeight: 480,
    title: APP_NAME,
    icon: path.join(here, 'icon.png'),
    backgroundColor: '#ffffff',
    show: false,
    autoHideMenuBar: true,
    webPreferences: webPreferences(),
  });
  if (state.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.on('close', () => saveWindowState(win));
  win.on('closed', () => {
    win = null;
  });
  win.webContents.on('render-process-gone', () => win?.reload());
  win.loadURL(`${server.url}/`);
}

function buildMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'File',
      submenu: [
        {
          label: 'Open in browser',
          accelerator: 'CmdOrCtrl+Shift+B',
          click: () => shell.openExternal(server.browserLink()),
        },
        { label: 'Open data folder', click: () => shell.openPath(app.getPath('userData')) },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Help',
      submenu: [{
        label: `About ${APP_NAME}`,
        click: () => dialog.showMessageBox({
          type: 'info',
          title: APP_NAME,
          message: `${APP_NAME} ${app.getVersion()}`,
          detail: `Bookmarks, contacts, notes and documents.\nData folder: ${app.getPath('userData')}`,
        }),
      }],
    },
  ]));
}

// ------------------------------------------------ pictures of web pages

// Bookmark cards show a picture of the site. It is taken in a hidden window
// with its own session, which keeps no cookies or storage and may not ask
// for permissions, download, open windows, show dialogs or play sound.
const PREVIEW_PARTITION = 'bookmark-previews'; // no "persist:" prefix: memory only
// Pages are laid out as on a 1280 x 960 screen (4:3, like the cards), in a
// window of at most 640 x 480 zoomed to fit. A hidden window may not be
// larger than the screen, so a full-size one would be cut short on small
// laptops; this way it fits on any screen.
const PREVIEW_LAYOUT_WIDTH = 1280;
const PREVIEW_WIDTH = 640; // stored size: sharp on high-DPI screens, 20-80 KB

function previewWindowSize() {
  const area = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.max(320, Math.min(PREVIEW_WIDTH, Math.floor(area.width * 0.9), Math.floor(((area.height * 0.9) * 4) / 3)));
  return { width, height: Math.round((width * 3) / 4) };
}
const PREVIEW_PARALLEL = 2;
// Cookie notices would cover most pictures. Best effort, for the common ones.
const HIDE_NOTICES_CSS = `
#onetrust-consent-sdk, #onetrust-banner-sdk, #CybotCookiebotDialog, #CybotCookiebotDialogBodyUnderlay,
#usercentrics-root, #usercentrics-cmp-ui, #cookie-law-info-bar, .cky-consent-container, .cky-overlay,
.cc-window, .cc-banner, .cc-grower, #cookie-notice, #cookieConsent, #cookie-banner, .cookie-banner,
.cookie-consent, .qc-cmp2-container, .fc-consent-root, #didomi-host, #truste-consent-track,
.truste_overlay, .truste_box_overlay, [id^="sp_message_container"], .osano-cm-window,
#hs-eu-cookie-confirmation, #cmplz-cookiebanner-container, .cmplz-cookiebanner,
#moove_gdpr_cookie_info_bar, #gdpr-cookie-message, #iubenda-cs-banner, .termly-styles-root,
#termly-code-snippet-support, #ccc, #cookiescript_injected, #axeptio_overlay
{ display: none !important; }`;

let previewSession = null;
let previewAllowPrivate = false;
let creatingPreview = false;
let previewsRunning = 0;
const previewQueue = [];

/** Chromium's own user agent, without this app's and Electron's names, so sites send their normal page. */
const browserUserAgent = () => app.userAgentFallback
  .replace(/\s(?!(?:AppleWebKit|Chrome|Safari|Mobile)\/)[A-Za-z][\w.-]*\/\S+/g, '');

function previewMayLoad(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === 'data:' || url.protocol === 'blob:') return true;
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const local = host === 'localhost' || host.endsWith('.localhost') || (net.isIP(host) !== 0 && isPrivateAddress(host));
  if (!local) return true;
  // Never this app's own server; the local network only when the settings allow it.
  if (server && (url.port || (url.protocol === 'https:' ? '443' : '80')) === String(server.port)) return false;
  return previewAllowPrivate;
}

function getPreviewSession() {
  if (previewSession) return previewSession;
  const ses = session.fromPartition(PREVIEW_PARTITION);
  ses.setUserAgent(browserUserAgent());
  ses.setPermissionRequestHandler((contents, permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !previewMayLoad(details.url) }));
  previewSession = ses;
  return ses;
}

const sleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/** Load a page in a hidden window and return a JPEG of its top, or null. */
async function capturePage(url, { timeout = 15000, settle = 1200 } = {}) {
  getPreviewSession();
  const size = previewWindowSize();
  creatingPreview = true;
  let w;
  try {
    w = new BrowserWindow({
      ...size,
      useContentSize: true,
      show: false,
      skipTaskbar: true,
      focusable: false,
      webPreferences: {
        partition: PREVIEW_PARTITION,
        zoomFactor: size.width / PREVIEW_LAYOUT_WIDTH,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
        disableDialogs: true,
        autoplayPolicy: 'user-gesture-required',
      },
    });
  } finally {
    creatingPreview = false;
  }
  const contents = w.webContents;
  try {
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    let status = 0;
    contents.on('did-navigate', (event, navUrl, code) => {
      status = code;
    });
    contents.on('dom-ready', () => {
      contents.insertCSS(HIDE_NOTICES_CSS).catch(() => {});
    });
    const loaded = contents.loadURL(url).then(() => 'loaded', () => 'failed');
    const outcome = await Promise.race([loaded, sleep(timeout).then(() => 'slow')]);
    // A page that replaced itself (a script redirect) or is slow to finish
    // can still be photographed, as long as something arrived.
    if (!status || status >= 400) return null;
    await sleep(outcome === 'loaded' ? settle : settle + 1500);
    // Capturing fails until the page has drawn at least once; try a few times.
    let image = null;
    for (let attempt = 0; attempt < 3 && !w.isDestroyed(); attempt += 1) {
      if (attempt) await sleep(500);
      try {
        image = await contents.capturePage(undefined, { stayHidden: true });
        if (!image.isEmpty()) break;
      } catch {
        image = null;
      }
    }
    if (!image || image.isEmpty()) return null;
    return image.resize({ width: PREVIEW_WIDTH, quality: 'good' }).toJPEG(80);
  } finally {
    if (!w.isDestroyed()) w.destroy();
  }
}

/** Used by the server for bookmark previews. A couple of pictures at a time. */
async function screenshot(url, { allowPrivate = false } = {}) {
  if (!/^https?:\/\//i.test(url)) return null;
  previewAllowPrivate = allowPrivate;
  if (previewsRunning >= PREVIEW_PARALLEL) {
    await new Promise((resolve) => {
      previewQueue.push(resolve);
    });
  }
  previewsRunning += 1;
  try {
    return await capturePage(url);
  } finally {
    previewsRunning -= 1;
    previewQueue.shift()?.();
  }
}

// ---------------------------------------------------- calls from the page

const trusted = (event) => isOurs(event.senderFrame?.url || '');

ipcMain.handle('choose-folder', async (event) => {
  if (!trusted(event)) return null;
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title: 'Choose the shared folder (for example in Google Drive or OneDrive)',
    buttonLabel: 'Use this folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('open-sync-folder', (event) => {
  if (!trusted(event)) return;
  const folder = server.sync.status().folder;
  if (folder) shell.openPath(folder);
});

// Opens a sign-in link (made by POST /api/desktop/browser-link) in the
// computer's default web browser. Nothing else may be opened this way.
ipcMain.handle('open-in-browser', async (event, url) => {
  if (!trusted(event)) return false;
  if (typeof url !== 'string' || !url.startsWith(`${server.url}/api/desktop/open?token=`)) return false;
  await shell.openExternal(url);
  return true;
});

// --------------------------------------------------------------- self test

/** `Bookmarks.exe --self-test`: start everything, check it works, exit 0 or 1. */
async function runSelfTest() {
  const result = { ok: false, electron: process.versions.electron, node: process.versions.node, platform: process.platform, steps: [] };
  const step = (name) => result.steps.push(name);
  try {
    const token = server.newSessionToken();
    const call = async (p, method = 'GET', body) => {
      const res = await fetch(`${server.url}${p}`, {
        method,
        headers: { Cookie: `${SESSION_COOKIE}=${token}`, 'X-Requested-With': 'self-test', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${data.error}`);
      return data;
    };
    const page = await (await fetch(`${server.url}/`)).text();
    if (!page.includes('<html')) throw new Error('The page was not served');
    step('page served');
    const status = await call('/api/auth/status');
    if (!status.desktop || !status.user) throw new Error('Not signed in');
    step('signed in');
    await call('/api/items', 'POST', { module: 'bookmarks', title: 'Self test', data: { url: 'https://example.com' } });
    step('saved a bookmark');
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'bookmarks-self-test-'));
    const on = await call('/api/sync/enable', 'POST', { folder: shared });
    if (!on.enabled) throw new Error('Sync did not turn on');
    const after = await call('/api/sync/run', 'POST');
    if (after.lastError || after.unsent) throw new Error(`Sync failed: ${after.lastError || `${after.unsent} unsent`}`);
    step('synced to a folder');
    await call('/api/sync/disable', 'POST');

    // "Open in browser": a one-time link signs a browser in to the same library.
    const { url: link } = await call('/api/desktop/browser-link', 'POST');
    const opened = await fetch(link, { redirect: 'manual' });
    const browserCookie = /^[^;]+/.exec(opened.headers.get('set-cookie') || '')?.[0];
    if (opened.status !== 302 || !browserCookie?.startsWith(`${SESSION_COOKIE}=`)) {
      throw new Error(`The browser link did not sign in (${opened.status})`);
    }
    const asBrowser = await (await fetch(`${server.url}/api/auth/status`, { headers: { Cookie: browserCookie } })).json();
    if (!asBrowser.user || asBrowser.session !== 'browser') throw new Error('The browser was not signed in');
    if ((await fetch(link, { redirect: 'manual' })).status !== 410) throw new Error('A browser link worked twice');
    step('signed a browser in with a link');

    await signIn();
    const w = new BrowserWindow({ show: false, webPreferences: webPreferences() });
    await w.loadURL(`${server.url}/`);
    const shown = await w.webContents.executeJavaScript(`new Promise((resolve) => {
      const t0 = Date.now();
      (function wait() {
        if (document.querySelector('.modnav') && typeof window.bookmarksDesktop?.chooseFolder === 'function') resolve(true);
        else if (Date.now() - t0 > 15000) resolve(false);
        else setTimeout(wait, 100);
      })();
    })`);
    if (!shown) throw new Error('The window did not show the app');
    step('window shows the app');
    w.destroy();

    const jpeg = await capturePage('data:text/html,<body style="margin:0;background:rgb(200,30,60)"></body>', { settle: 300 });
    if (!jpeg) throw new Error('No picture of the page was taken');
    const picture = nativeImage.createFromBuffer(jpeg);
    const { width, height } = picture.getSize();
    const px = picture.toBitmap(); // BGRA
    const at = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
    const [b, g, r] = [px[at], px[at + 1], px[at + 2]];
    if (width !== PREVIEW_WIDTH || Math.abs(r - 200) > 25 || Math.abs(g - 30) > 25 || Math.abs(b - 60) > 25) {
      throw new Error(`The picture of the page is wrong: ${width}x${height}, rgb(${r}, ${g}, ${b})`);
    }
    step('took a picture of a page');
    result.ok = true;
  } catch (err) {
    result.error = String(err?.stack || err);
  }
  const out = process.env.BOOKMARKS_SELF_TEST_OUT;
  if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2));
  else console.log(JSON.stringify(result, null, 2));
  await server.close();
  app.exit(result.ok ? 0 : 1);
}

// -------------------------------------------------------------------- boot

async function main() {
  await app.whenReady();
  try {
    server = await startDesktopServer({
      dataDir: path.join(app.getPath('userData'), 'data'),
      appName: APP_NAME,
      deviceName: process.env.BOOKMARKS_DEVICE_NAME || os.hostname(),
      screenshot,
    });
  } catch (err) {
    if (selfTest) {
      // No dialog: nobody is there to close it.
      const result = JSON.stringify({ ok: false, error: `Could not start: ${err?.stack || err}` }, null, 2);
      if (process.env.BOOKMARKS_SELF_TEST_OUT) fs.writeFileSync(process.env.BOOKMARKS_SELF_TEST_OUT, result);
      else console.log(result);
    } else {
      dialog.showErrorBox(`${APP_NAME} could not start`, String(err?.stack || err));
    }
    app.exit(1);
    return;
  }
  app.on('web-contents-created', (event, contents) => {
    if (!creatingPreview) wireContents(contents);
  });
  if (selfTest) {
    await runSelfTest();
    return;
  }
  buildMenu();
  await signIn();
  createWindow();
}

if (!selfTest && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.on('window-all-closed', () => {
    if (!selfTest) app.quit();
  });
  app.on('before-quit', (event) => {
    // Send the last changes to the sync folder before exiting.
    if (quitting || !server) return;
    event.preventDefault();
    quitting = true;
    server.close().catch(() => {}).finally(() => app.quit());
  });
  main();
}
