/**
 * Runs the app for the Windows (or other) desktop version: a private server
 * on 127.0.0.1 with one local user who is signed in automatically, plus
 * syncing between computers through a shared folder.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import { createApp } from './app.js';
import { createSession, hashPassword, purgeExpiredSessions } from './auth.js';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { DEFAULT_SETTINGS, seedNewUser } from './routes/auth.js';
import { Store } from './store.js';
import { SyncService } from './sync.js';
import { nowIso } from './util.js';

/** A fixed port keeps the window's saved view preferences between launches. */
export const DESKTOP_PORT = 47231;

function listenOnce(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function listen(server, port, host) {
  try {
    await listenOnce(server, port, host);
  } catch (err) {
    // Another copy of the app (for example another Windows user) has the port.
    if (err.code !== 'EADDRINUSE' || port === 0) throw err;
    await listenOnce(server, 0, host);
  }
  return server.address().port;
}

async function ensureDesktopUser(db, store) {
  const row = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get();
  if (row) return row.id;
  let displayName = 'Me';
  try {
    displayName = os.userInfo().username || displayName;
  } catch {
    // no user name available
  }
  // Nobody types this password: the desktop app signs in by itself.
  const hash = await hashPassword(crypto.randomBytes(24).toString('base64url'));
  const info = db
    .prepare('INSERT INTO users (username, password_hash, display_name, settings, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('me', hash, displayName, JSON.stringify(DEFAULT_SETTINGS), nowIso());
  const userId = Number(info.lastInsertRowid);
  seedNewUser(store, userId);
  return userId;
}

/**
 * @param {object} opts
 * @param {string} opts.dataDir  where the database and files are kept
 * @param {(url: string, opts: {allowPrivate: boolean}) => Promise<Buffer|null>} [opts.screenshot]
 *   takes a JPEG picture of a web page, for bookmark previews
 * @returns {Promise<{url: string, port: number, sync: SyncService, newSessionToken: () => string, close: () => Promise<void>}>}
 */
export async function startDesktopServer({
  dataDir, appName = 'Bookmarks', port = DESKTOP_PORT, syncInterval = 3000, deviceName, log = console,
  screenshot = null,
}) {
  const config = loadConfig({
    dataDir,
    appName,
    host: '127.0.0.1',
    port,
    desktop: true,
    allowRegistration: false,
    trustProxy: 0,
    cookieSecure: 'false',
    sessionDays: 3650,
    allowedHosts: [],
  });
  const db = openDb(config.dataDir);
  const store = new Store(db, config);
  const userId = await ensureDesktopUser(db, store);
  const sync = new SyncService({ db, store, userId, interval: syncInterval, deviceName, log });
  // Start recording changes before the first request can make any.
  sync.start();

  const handler = createApp({ db, config, store, sync, screenshot });
  const server = http.createServer(handler);
  server.requestTimeout = 10 * 60_000;
  const actualPort = await listen(server, port, '127.0.0.1');
  config.port = actualPort;
  config.allowedHosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];

  const housekeeping = () => {
    try {
      purgeExpiredSessions(db);
      store.cleanupOrphanFiles();
    } catch (err) {
      log.error?.('Housekeeping failed:', err);
    }
  };
  housekeeping();
  const timer = setInterval(housekeeping, 6 * 3600_000);
  timer.unref();
  let closing = null;

  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    sync,
    /** Sign the window in: returns a fresh session token (older ones are dropped). */
    newSessionToken() {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      return createSession(db, userId, config.sessionDays).token;
    },
    /** Send the last changes, stop the server and close the database (safe to call twice). */
    close() {
      closing ??= (async () => {
        clearInterval(timer);
        sync.stop();
        await new Promise((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
        db.close();
      })();
      return closing;
    },
  };
}
