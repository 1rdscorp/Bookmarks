import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { userFromRequest } from './auth.js';
import { Router } from './router.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerDataRoutes } from './routes/data.js';
import { registerDesktopRoutes } from './routes/desktop.js';
import { registerFileRoutes } from './routes/files.js';
import { registerIoRoutes } from './routes/io.js';
import { registerPublicRoutes } from './routes/public.js';
import { registerSyncRoutes } from './routes/sync.js';
import { Store } from './store.js';
import { HttpError, sendJson } from './util.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const PAGE_CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "frame-src 'self'",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

function setBaseHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
}

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  let rel = pathname;
  if (rel === '/' || rel === '/index.html') rel = '/index.html';
  else if (/^\/u\/[^/]+\/?$/.test(rel)) rel = '/public.html';
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    throw new HttpError(400, 'Bad path');
  }
  const filePath = path.resolve(PUBLIC_DIR, `.${decoded}`);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'Not found');
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    throw new HttpError(404, 'Not found');
  }
  const ext = path.extname(filePath).toLowerCase();
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
    ETag: etag,
  };
  if (ext === '.html') headers['Content-Security-Policy'] = PAGE_CSP;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

/**
 * Requests that change nothing another open window shows (see `changes` below).
 */
const QUIET_CHANGES = /^\/api\/(auth|sync|desktop)\/|^\/api\/(meta|files)$|^\/api\/items\/[^/]+\/visit$/;

export function createApp({
  db, config, store = new Store(db, config), sync = null, screenshot = null, desktop = null,
}) {
  const router = new Router();
  // Counts saved changes, so that other windows on the same library (the
  // desktop app and a browser opened from it) know when to refresh.
  const changes = { revision: 0 };
  const deps = { db, config, store, sync, screenshot, desktop, changes };
  registerAuthRoutes(router, deps);
  registerDataRoutes(router, deps);
  registerFileRoutes(router, deps);
  registerIoRoutes(router, deps);
  // The desktop app is personal: no public page there, but syncing between computers.
  if (!config.desktop) registerPublicRoutes(router, deps);
  if (sync) registerSyncRoutes(router, deps);
  if (desktop) registerDesktopRoutes(router, deps);

  async function handleApi(req, res, url) {
    const match = router.match(req.method, url.pathname);
    if (!match) throw new HttpError(404, 'Not found');
    if (match.methodNotAllowed) throw new HttpError(405, 'Method not allowed');
    const { route, params } = match;
    // CSRF protection: state changing requests must carry a custom header,
    // which a cross-site form or image cannot add.
    if (!['GET', 'HEAD'].includes(req.method) && !req.headers['x-requested-with']) {
      throw new HttpError(403, 'Missing X-Requested-With header');
    }
    const user = userFromRequest(db, req);
    if (route.opts.auth !== false && !user) throw new HttpError(401, 'Please sign in');
    const ctx = { req, res, params, query: url.searchParams, user };
    const result = await route.handler(ctx);
    if (!['GET', 'HEAD'].includes(req.method) && !QUIET_CHANGES.test(url.pathname)) {
      changes.revision += 1;
      // Tells the window that made the change which revision is its own.
      if (!res.headersSent) res.setHeader('X-Changes', String(changes.revision));
    }
    if (result !== undefined && !res.headersSent) sendJson(res, 200, result);
  }

  const handler = async (req, res) => {
    setBaseHeaders(res);
    // The desktop app listens on 127.0.0.1 only. Refusing other Host names
    // stops web pages from reaching it through DNS rebinding.
    if (config.allowedHosts && !config.allowedHosts.includes(String(req.headers.host || '').toLowerCase())) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      sendJson(res, 400, { error: 'Bad request' });
      return;
    }
    try {
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
      else serveStatic(req, res, url.pathname);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (!url.pathname.startsWith('/api/') && status === 404) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      sendJson(res, status, { error: status === 500 ? 'Internal server error' : err.message });
    }
  };
  handler.store = store;
  return handler;
}
