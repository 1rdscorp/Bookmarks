// Electron main process of the Bookmarks desktop app.
// It runs the same server as the web version, privately on 127.0.0.1, and
// shows it in a window that is signed in automatically.
import {
  BrowserWindow, Menu, app, dialog, ipcMain, session, shell,
} from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDesktopServer } from './server/desktop.js';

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
  await session.defaultSession.cookies.set({
    url: server.url,
    name: 'sid',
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
        headers: { Cookie: `sid=${token}`, 'X-Requested-With': 'self-test', ...(body ? { 'Content-Type': 'application/json' } : {}) },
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
  app.on('web-contents-created', (event, contents) => wireContents(contents));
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
