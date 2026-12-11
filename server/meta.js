/**
 * Fetches web pages to extract title / description / preview image / icon
 * for bookmarks. Requests are restricted to public addresses (SSRF guard),
 * size limited and time limited.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

const USER_AGENT = 'Mozilla/5.0 (compatible; BookmarksHub/1.0; link preview)';

const blockList = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blockList.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32],
]) blockList.addSubnet(addr, prefix, 'ipv6');

export function isPrivateAddress(address) {
  if (net.isIPv4(address)) return blockList.check(address, 'ipv4');
  if (net.isIPv6(address)) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return isPrivateAddress(mapped[1]);
    return blockList.check(address, 'ipv6');
  }
  return true;
}

function guardedLookup(allowPrivate) {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      if (!allowPrivate && addresses.some((a) => isPrivateAddress(a.address))) {
        return callback(Object.assign(new Error(`Refusing to connect to private address for ${hostname}`), { code: 'EPRIVATE' }));
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

function requestOnce(url, { accept, maxBytes, deadline, allowPrivate, truncate }) {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !allowPrivate && isPrivateAddress(host)) {
      reject(new Error('Refusing to connect to a private address'));
      return;
    }
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(url, {
      lookup: guardedLookup(allowPrivate),
      headers: {
        'User-Agent': USER_AGENT,
        Accept: accept,
        'Accept-Encoding': 'gzip, deflate, br',
        'Accept-Language': 'en-US,en;q=0.8,*;q=0.5',
      },
    });
    const timer = setTimeout(() => req.destroy(new Error('Request timed out')), Math.max(1, deadline - Date.now()));
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('response', (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        clearTimeout(timer);
        res.resume();
        resolve({ redirect: new URL(res.headers.location, url) });
        return;
      }
      let stream = res;
      const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
      if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
      else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (truncated) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), url, truncated });
      };
      stream.on('data', (chunk) => {
        if (done) return;
        size += chunk.length;
        if (size > maxBytes) {
          if (truncate) {
            chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes)));
            finish(true);
            req.destroy();
          } else {
            done = true;
            clearTimeout(timer);
            req.destroy();
            reject(new Error('Response is too large'));
          }
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => finish(false));
      stream.on('error', (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  });
}

export async function safeFetch(input, {
  accept = '*/*', maxBytes = 1024 * 1024, timeoutMs = 10_000, allowPrivate = false, truncate = false, maxRedirects = 5,
} = {}) {
  let url = new URL(input);
  const deadline = Date.now() + timeoutMs;
  for (let i = 0; i <= maxRedirects; i++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http(s) URLs can be fetched');
    const res = await requestOnce(url, { accept, maxBytes, deadline, allowPrivate, truncate });
    if (!res.redirect) return res;
    url = res.redirect;
  }
  throw new Error('Too many redirects');
}

// ------------------------------------------------------------- HTML parsing

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', middot: '·', bull: '•' };

export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      try {
        return String.fromCodePoint(n);
      } catch {
        return m;
      }
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

function parseAttributes(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let m;
  while ((m = re.exec(tag))) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  return attrs;
}

const clean = (s, max = 1000) => decodeEntities(String(s || '')).replace(/\s+/g, ' ').trim().slice(0, max);

export function parseHtmlMeta(html, baseUrl) {
  const head = html.slice(0, 600_000);
  const meta = {};
  for (const tag of head.match(/<meta\b[^>]*>/gi) || []) {
    const a = parseAttributes(tag);
    const key = (a.property || a.name || a.itemprop || '').toLowerCase();
    if (key && a.content !== undefined && !(key in meta)) meta[key] = a.content;
  }
  const icons = [];
  for (const tag of head.match(/<link\b[^>]*>/gi) || []) {
    const a = parseAttributes(tag);
    const rel = (a.rel || '').toLowerCase().split(/\s+/);
    if (!a.href || !(rel.includes('icon') || rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed'))) continue;
    const size = Math.max(0, ...String(a.sizes || '').split(/\s+/).map((s) => parseInt(s, 10) || 0));
    const touch = rel.some((r) => r.startsWith('apple-touch-icon'));
    icons.push({ href: a.href, score: (touch ? 1000 : 0) + (size || (touch ? 180 : 16)) - (/\.svg(\?|$)/i.test(a.href) ? 1 : 0) });
  }
  icons.sort((x, y) => y.score - x.score);
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  const resolve = (href) => {
    if (!href) return '';
    try {
      const u = new URL(href.trim(), baseUrl);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
    } catch {
      return '';
    }
  };
  return {
    title: clean(meta['og:title'] || meta['twitter:title'] || (titleMatch && titleMatch[1]), 500),
    description: clean(meta['og:description'] || meta.description || meta['twitter:description'], 2000),
    imageUrl: resolve(meta['og:image'] || meta['og:image:url'] || meta['og:image:secure_url'] || meta['twitter:image'] || meta['twitter:image:src']),
    iconUrl: resolve(icons[0]?.href) || resolve('/favicon.ico'),
  };
}

function detectCharset(headers, buf) {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(String(headers['content-type'] || ''));
  if (fromHeader) return fromHeader[1];
  const sniff = buf.subarray(0, 4096).toString('latin1');
  const fromMeta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(sniff);
  return fromMeta ? fromMeta[1] : 'utf-8';
}

function decodeBody(headers, buf) {
  try {
    return new TextDecoder(detectCharset(headers, buf)).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

export async function fetchPageMeta(url, { allowPrivate = false } = {}) {
  const res = await safeFetch(url, {
    accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
    maxBytes: 1024 * 1024,
    truncate: true,
    allowPrivate,
  });
  const type = String(res.headers['content-type'] || '');
  if (res.status >= 400) {
    return { title: '', description: '', imageUrl: '', iconUrl: new URL('/favicon.ico', res.url).href, finalUrl: res.url.href, status: res.status, page: true };
  }
  if (type && !/html|xml/i.test(type)) {
    // Not a web page (a PDF, an image...): use the file name as title.
    const name = decodeURIComponent(res.url.pathname.split('/').pop() || res.url.hostname);
    return {
      title: name,
      description: '',
      imageUrl: /^image\//i.test(type) ? res.url.href : '',
      iconUrl: new URL('/favicon.ico', res.url).href,
      finalUrl: res.url.href,
      status: res.status,
      page: false,
    };
  }
  const html = decodeBody(res.headers, res.body);
  return { ...parseHtmlMeta(html, res.url), finalUrl: res.url.href, status: res.status, page: true };
}

/** Identify common image formats from their first bytes. */
export function sniffImageType(buf) {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x00000100) return 'image/x-icon';
  if (buf.length >= 12 && buf.subarray(4, 12).toString('ascii').startsWith('ftypavif')) return 'image/avif';
  const head = buf.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return null;
}

export async function fetchImage(url, { maxBytes = 5 * 1024 * 1024, allowPrivate = false } = {}) {
  const res = await safeFetch(url, { accept: 'image/*,*/*;q=0.5', maxBytes, allowPrivate });
  if (res.status >= 400) throw new Error(`Image request failed with status ${res.status}`);
  const mime = sniffImageType(res.body);
  if (!mime) throw new Error('Not an image');
  return { buffer: res.body, mime };
}
