import { createSession, destroySession, sessionCookie } from '../auth.js';
import { HttpError, escapeHtml } from '../util.js';

/**
 * "Open in browser" for the desktop app: its window asks for a one-time link,
 * and opening that link in a web browser (Firefox, Chrome, ...) signs that
 * browser in to the same library, for as long as the app is running.
 */
export function registerDesktopRoutes(router, { db, config, desktop }) {
  // Only the app's own window may sign browsers in or out: a browser that was
  // signed in with a link cannot hand out more links.
  const fromApp = (ctx) => {
    if (ctx.user.id !== desktop.userId || ctx.user.session_kind !== 'app') {
      throw new HttpError(403, 'Only the Bookmarks app can do this');
    }
  };
  const browserCount = () => db
    .prepare(`SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND kind = 'browser' AND expires_at > ?`)
    .get(desktop.userId, new Date().toISOString()).n;

  router.get('/api/desktop/open', (ctx) => {
    const { req, res } = ctx;
    res.setHeader('Cache-Control', 'no-store');
    if (!desktop.redeem(ctx.query.get('token'))) {
      sendPage(res, 410, `${config.appName}: link expired`, `
        <h1>This link has expired</h1>
        <p>Each link signs one browser in, once, within ${desktop.linkMinutes} minutes.</p>
        <p>To get a new one, open the ${escapeHtml(config.appName)} app, click your name at the top right
        and choose <b>Open in browser</b>.</p>`);
      return;
    }
    // Replace this browser's old session, if it had one.
    destroySession(db, req);
    const { token, maxAge } = createSession(db, desktop.userId, config.sessionDays, 'browser');
    res.writeHead(302, { Location: '/', 'Set-Cookie': sessionCookie(req, config, token, maxAge) });
    res.end();
  }, { auth: false });

  router.get('/api/desktop/browsers', (ctx) => {
    fromApp(ctx);
    return { count: browserCount(), address: desktop.address(), linkMinutes: desktop.linkMinutes };
  });

  router.post('/api/desktop/browser-link', (ctx) => {
    fromApp(ctx);
    return { url: desktop.browserLink(), expiresInMinutes: desktop.linkMinutes };
  });

  router.post('/api/desktop/sign-out-browsers', (ctx) => {
    fromApp(ctx);
    db.prepare(`DELETE FROM sessions WHERE user_id = ? AND kind = 'browser'`).run(desktop.userId);
    return { count: 0 };
  });
}

function sendPage(res, status, title, body) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1f2937; background: #f3f4f6;
         display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1rem; box-sizing: border-box; }
  main { background: #fff; border-radius: 12px; box-shadow: 0 1px 3px rgba(0,0,0,.12); padding: 2rem; max-width: 30rem; }
  h1 { font-size: 1.3rem; margin: 0 0 .75rem; }
  p { margin: .5rem 0; }
</style></head>
<body><main>${body}</main></body></html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  });
  res.end(html);
}
