import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError, nowIso, parseCookies, serializeCookie } from './util.js';

const scrypt = promisify(crypto.scrypt);
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
// Named after the app: cookies are shared by every port on a host, and other
// programs on 127.0.0.1 (where the desktop app runs) often use "sid".
export const SESSION_COOKIE = 'bookmarks_session';

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64, SCRYPT_PARAMS);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, saltB64, keyB64] = String(stored).split('$');
  if (scheme !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, SCRYPT_PARAMS);
  return crypto.timingSafeEqual(expected, actual);
}

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

export function createSession(db, userId, days, kind = 'web') {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + days * 86400_000).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, kind) VALUES (?, ?, ?, ?, ?)')
    .run(hashToken(token), userId, nowIso(), expires, kind);
  return { token, maxAge: days * 86400 };
}

export function destroySession(db, req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}

export function userFromRequest(db, req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.display_name, u.settings, u.created_at, s.expires_at, s.kind AS session_kind
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?`,
    )
    .get(hashToken(token));
  if (!row) return null;
  if (row.expires_at < nowIso()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
    return null;
  }
  return row;
}

export function purgeExpiredSessions(db) {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowIso());
}

export function isSecureRequest(req, config) {
  if (config.cookieSecure === '1' || config.cookieSecure === 'true') return true;
  if (config.cookieSecure === '0' || config.cookieSecure === 'false') return false;
  if (req.socket.encrypted) return true;
  return config.trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

export function sessionCookie(req, config, token, maxAge) {
  return serializeCookie(SESSION_COOKIE, token, { maxAge, secure: isSecureRequest(req, config) });
}

export function clearSessionCookie(req, config) {
  return serializeCookie(SESSION_COOKIE, '', { maxAge: 0, secure: isSecureRequest(req, config) });
}

/** Very small in-memory limiter for login/register attempts. */
export class RateLimiter {
  constructor({ windowMs = 15 * 60_000, max = 20 } = {}) {
    this.windowMs = windowMs;
    this.max = max;
    this.hits = new Map();
  }

  check(key) {
    const now = Date.now();
    const entry = this.hits.get(key);
    if (!entry || entry.reset < now) {
      this.hits.set(key, { count: 1, reset: now + this.windowMs });
      if (this.hits.size > 10_000) this.prune(now);
      return;
    }
    entry.count += 1;
    if (entry.count > this.max) {
      throw new HttpError(429, 'Too many attempts. Please wait a few minutes and try again.');
    }
  }

  reset(key) {
    this.hits.delete(key);
  }

  prune(now) {
    for (const [key, entry] of this.hits) if (entry.reset < now) this.hits.delete(key);
  }
}

export function clientIp(req, config) {
  const hops = config.trustProxy === true ? 1 : Number(config.trustProxy) || 0;
  const forwarded = req.headers['x-forwarded-for'];
  if (hops > 0 && forwarded) {
    // Each proxy appends the address it received the request from, so the
    // leftmost entries can be forged by the client. Count back from the right
    // past the trusted proxies instead.
    const chain = String(forwarded).split(',').map((part) => part.trim()).filter(Boolean);
    const ip = chain[Math.max(chain.length - hops, 0)];
    if (ip) return ip;
  }
  return req.socket.remoteAddress || 'unknown';
}
