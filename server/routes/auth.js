import {
  RateLimiter, clearSessionCookie, clientIp, createSession, destroySession, hashPassword, sessionCookie, verifyPassword,
} from '../auth.js';
import { HttpError, nowIso, readJson, str } from '../util.js';

export const DEFAULT_SETTINGS = {
  views: { bookmarks: 'grid', contacts: 'grid', notes: 'grid', docs: 'grid' },
  sort: { bookmarks: 'manual', contacts: 'name', notes: 'manual', docs: 'manual' },
  openInNewTab: true,
  confirmDelete: true,
  publicPage: false,
  rightPanel: true,
  avatarColor: '#1f4f3f',
  avatarFile: null,
  // Appearance; the choices match public/js/appearance.js.
  fontFamily: 'default',
  fontSize: 100,
  folderIconSize: 15,
};

const FONT_FAMILIES = ['default', 'segoe', 'arial', 'calibri', 'verdana', 'tahoma', 'trebuchet', 'georgia', 'times', 'consolas'];
const FONT_SIZES = [90, 100, 115, 130, 150];
const FOLDER_ICON_SIZES = [15, 18, 22, 28];

export function publicUser(row) {
  const settings = { ...DEFAULT_SETTINGS, ...JSON.parse(row.settings || '{}') };
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    createdAt: row.created_at,
    settings,
  };
}

function sanitizeSettings(input, current) {
  const out = { ...current };
  if (!input || typeof input !== 'object') return out;
  const viewValues = ['grid', 'list', 'details'];
  const sortValues = ['manual', 'name', 'created', 'updated'];
  if (input.views && typeof input.views === 'object') {
    out.views = { ...current.views };
    for (const [k, v] of Object.entries(input.views)) if (k in DEFAULT_SETTINGS.views && viewValues.includes(v)) out.views[k] = v;
  }
  if (input.sort && typeof input.sort === 'object') {
    out.sort = { ...current.sort };
    for (const [k, v] of Object.entries(input.sort)) if (k in DEFAULT_SETTINGS.sort && sortValues.includes(v)) out.sort[k] = v;
  }
  for (const key of ['openInNewTab', 'confirmDelete', 'publicPage', 'rightPanel']) {
    if (key in input) out[key] = Boolean(input[key]);
  }
  if (typeof input.avatarColor === 'string' && /^#[0-9a-f]{6}$/i.test(input.avatarColor)) out.avatarColor = input.avatarColor;
  if (FONT_FAMILIES.includes(input.fontFamily)) out.fontFamily = input.fontFamily;
  if (FONT_SIZES.includes(input.fontSize)) out.fontSize = input.fontSize;
  if (FOLDER_ICON_SIZES.includes(input.folderIconSize)) out.folderIconSize = input.folderIconSize;
  return out;
}

function validateCredentials({ username, password }) {
  const name = str(username, 64).trim();
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(name)) {
    throw new HttpError(400, 'Username must be 3–32 characters: letters, numbers, dot, dash or underscore');
  }
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
    throw new HttpError(400, 'Password must be at least 8 characters');
  }
  return { name, password };
}

export function registerAuthRoutes(router, { db, config, store, screenshot }) {
  const limiter = new RateLimiter({ max: 20 });
  const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const registrationOpen = () => !config.desktop && (config.allowRegistration || userCount() === 0);
  // The desktop app signs its one user in by itself; there is no password to use.
  const notInDesktop = () => {
    if (config.desktop) throw new HttpError(403, 'Not available in the desktop app');
  };
  const loadUser = (id) => publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));

  router.get('/api/auth/status', (ctx) => ({
    appName: config.appName,
    desktop: Boolean(config.desktop),
    screenshots: Boolean(screenshot),
    user: ctx.user ? loadUser(ctx.user.id) : null,
    // 'app' (the desktop app's window), 'browser' (opened from it) or 'web'.
    session: ctx.user ? ctx.user.session_kind : null,
    registrationOpen: registrationOpen(),
    firstUser: userCount() === 0,
  }), { auth: false });

  router.post('/api/auth/register', async (ctx) => {
    limiter.check(`reg:${clientIp(ctx.req, config)}`);
    if (!registrationOpen()) throw new HttpError(403, 'Registration is closed on this server');
    const body = await readJson(ctx.req);
    const { name, password } = validateCredentials(body);
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(name)) {
      throw new HttpError(409, 'That username is already taken');
    }
    const hash = await hashPassword(password);
    const info = db
      .prepare('INSERT INTO users (username, password_hash, display_name, settings, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(name, hash, str(body.displayName, 100).trim() || name, JSON.stringify(DEFAULT_SETTINGS), nowIso());
    const userId = Number(info.lastInsertRowid);
    seedNewUser(store, userId);
    const { token, maxAge } = createSession(db, userId, config.sessionDays);
    ctx.res.setHeader('Set-Cookie', sessionCookie(ctx.req, config, token, maxAge));
    return { user: loadUser(userId) };
  }, { auth: false });

  router.post('/api/auth/login', async (ctx) => {
    notInDesktop();
    const ip = clientIp(ctx.req, config);
    limiter.check(`login:${ip}`);
    const body = await readJson(ctx.req);
    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(str(body.username, 64).trim());
    // Always run a hash comparison so response time does not reveal valid usernames.
    const ok = await verifyPassword(String(body.password || ''), row ? row.password_hash : 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86) + '==');
    if (!row || !ok) throw new HttpError(401, 'Wrong username or password');
    limiter.reset(`login:${ip}`);
    const { token, maxAge } = createSession(db, row.id, config.sessionDays);
    ctx.res.setHeader('Set-Cookie', sessionCookie(ctx.req, config, token, maxAge));
    return { user: publicUser(row) };
  }, { auth: false });

  router.post('/api/auth/logout', (ctx) => {
    // In the desktop app only a browser opened from it can sign out; the
    // app's own window is always signed in.
    if (config.desktop && ctx.user?.session_kind !== 'browser') notInDesktop();
    destroySession(db, ctx.req);
    ctx.res.setHeader('Set-Cookie', clearSessionCookie(ctx.req, config));
    return { ok: true };
  }, { auth: false });

  router.get('/api/me', (ctx) => ({ user: loadUser(ctx.user.id) }));

  router.patch('/api/me', async (ctx) => {
    const body = await readJson(ctx.req);
    const user = loadUser(ctx.user.id);
    const settings = sanitizeSettings(body.settings, user.settings);
    let displayName = user.displayName;
    if (body.displayName !== undefined) displayName = str(body.displayName, 100).trim() || user.username;
    if ('avatarFile' in body) {
      const old = user.settings.avatarFile;
      if (body.avatarFile) {
        const file = store.getFile(ctx.user.id, body.avatarFile);
        if (!/^image\//.test(file.mime)) throw new HttpError(400, 'Avatar must be an image');
        db.prepare(`UPDATE files SET kind = 'avatar' WHERE id = ?`).run(file.id);
        settings.avatarFile = file.id;
      } else {
        settings.avatarFile = null;
      }
      if (old && old !== settings.avatarFile) {
        const oldFile = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(old, ctx.user.id);
        if (oldFile) store.deleteFile(oldFile);
      }
    }
    db.prepare('UPDATE users SET display_name = ?, settings = ? WHERE id = ?')
      .run(displayName, JSON.stringify(settings), ctx.user.id);
    return { user: loadUser(ctx.user.id) };
  });

  router.post('/api/me/password', async (ctx) => {
    notInDesktop();
    limiter.check(`pw:${ctx.user.id}`);
    const body = await readJson(ctx.req);
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.user.id);
    if (!(await verifyPassword(String(body.currentPassword || ''), row.password_hash))) {
      throw new HttpError(400, 'Current password is incorrect');
    }
    const { password } = validateCredentials({ username: row.username, password: body.newPassword });
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), ctx.user.id);
    // Sign out every other session.
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(ctx.user.id);
    const { token, maxAge } = createSession(db, ctx.user.id, config.sessionDays);
    ctx.res.setHeader('Set-Cookie', sessionCookie(ctx.req, config, token, maxAge));
    return { ok: true };
  });
}

/**
 * Give a brand new account a little starter content. `publicSection`: the
 * account has a public page (not in the desktop app).
 */
export function seedNewUser(store, userId, { publicSection = true } = {}) {
  store.tx(() => {
    const dev = store.createFolder(userId, { module: 'bookmarks', name: 'Programming', color: '' });
    store.createFolder(userId, { module: 'bookmarks', name: 'Reading', color: 'yellow' });
    if (publicSection) store.createFolder(userId, { module: 'bookmarks', name: 'Shared links', section: 'public', color: 'green' });
    store.createItem(userId, {
      module: 'bookmarks', folderId: dev.id, title: 'MDN Web Docs', tags: ['reference', 'web'],
      data: { url: 'https://developer.mozilla.org/', description: 'Resources for developers, by developers.' },
    });
    store.createItem(userId, {
      module: 'bookmarks', folderId: dev.id, title: 'Node.js', tags: ['javascript'],
      data: { url: 'https://nodejs.org/', description: 'JavaScript runtime built on Chrome\'s V8 engine.' },
    });
    store.createFolder(userId, { module: 'contacts', name: 'Family', color: 'red' });
    store.createFolder(userId, { module: 'contacts', name: 'Work', color: 'blue' });
    store.createFolder(userId, { module: 'notes', name: 'Ideas', color: 'yellow' });
    store.createItem(userId, {
      module: 'notes', title: 'Welcome!', tags: ['getting-started'],
      data: {
        color: 'yellow',
        body: '## Welcome to your new workspace\n\n- **Bookmarks**: paste a link in *Quick add* to save it with a preview.\n- **Contacts**: keep phone numbers, emails and addresses.\n- **Notes**: write with simple *Markdown*.\n- **Docs**: drag files onto the page to upload them.\n\nDrag cards onto folders in the left sidebar to organise them.',
      },
    });
    store.createFolder(userId, { module: 'docs', name: 'Manuals', color: 'orange' });
    store.createFolder(userId, { module: 'docs', name: 'Receipts', color: 'green' });
  });
}
