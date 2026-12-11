import path from 'node:path';

function flag(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

// TRUST_PROXY: how many reverse proxies sit in front of the app.
// "true" means one, the usual case (a single HTTPS proxy or a hosting platform).
function proxyHops(value) {
  if (value === undefined || value === '') return 0;
  const hops = Number(value);
  if (Number.isInteger(hops) && hops >= 0) return hops;
  return flag(value) ? 1 : 0;
}

/**
 * Build the runtime configuration from environment variables.
 * Every option can be overridden (used by the tests).
 */
export function loadConfig(overrides = {}) {
  const env = process.env;
  return {
    port: Number(env.PORT) || 3000,
    host: env.HOST || '0.0.0.0',
    dataDir: path.resolve(env.DATA_DIR || './data'),
    appName: env.APP_NAME || 'Bookmarks',
    // When false only the very first account can be created.
    allowRegistration: flag(env.ALLOW_REGISTRATION, false),
    maxUploadMb: Number(env.MAX_UPLOAD_MB) || 50,
    // Trust X-Forwarded-* headers from this many proxies (0 = none).
    trustProxy: proxyHops(env.TRUST_PROXY),
    // 'auto' marks cookies Secure when the request arrived over HTTPS.
    cookieSecure: env.COOKIE_SECURE || 'auto',
    sessionDays: Number(env.SESSION_DAYS) || 30,
    // Allow the metadata fetcher to reach private network addresses (dev only).
    allowPrivateFetch: flag(env.ALLOW_PRIVATE_FETCH, false),
    ...overrides,
  };
}
