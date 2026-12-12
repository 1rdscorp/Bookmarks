import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createApp } from '../server/app.js';
import { clientIp } from '../server/auth.js';
import { loadConfig } from '../server/config.js';
import { openDb } from '../server/db.js';
import { isPrivateAddress, parseHtmlMeta } from '../server/meta.js';
import { normalizeUrl } from '../server/util.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function startApp({ screenshot = null, ...overrides } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookmarks-test-'));
  const config = loadConfig({ dataDir, ...overrides });
  const db = openDb(dataDir);
  const app = createApp({ db, config, screenshot });
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        base,
        dataDir,
        store: app.store,
        async close() {
          await new Promise((r) => server.close(r));
          db.close();
          fs.rmSync(dataDir, { recursive: true, force: true });
        },
      });
    });
  });
}

/** Tiny HTTP client with its own cookie jar. */
function client(base) {
  let cookie = '';
  const call = async (method, url, body, { headers = {}, raw = false, csrf = true } = {}) => {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    if (csrf) h['X-Requested-With'] = 'test';
    let payload;
    if (body !== undefined) {
      if (raw) payload = body;
      else {
        h['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }
    }
    const res = await fetch(base + url, { method, headers: h, body: payload, redirect: 'manual' });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, data };
  };
  return {
    get: (u, o) => call('GET', u, undefined, o),
    post: (u, b = {}, o) => call('POST', u, b, o),
    patch: (u, b = {}, o) => call('PATCH', u, b, o),
    put: (u, b, o) => call('PUT', u, b, o),
    del: (u, o) => call('DELETE', u, undefined, o),
  };
}

describe('unit helpers', () => {
  test('isPrivateAddress blocks internal ranges', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.10', '172.20.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1', '0.0.0.0']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
  });

  test('normalizeUrl adds a scheme and rejects script URLs', () => {
    assert.equal(normalizeUrl('example.com/a'), 'https://example.com/a');
    assert.equal(normalizeUrl('https://x.org'), 'https://x.org');
    assert.equal(normalizeUrl('mailto:a@b.c'), 'mailto:a@b.c');
    assert.equal(normalizeUrl('javascript:alert(1)'), null);
    assert.equal(normalizeUrl('data:text/html,hi'), null);
    assert.equal(normalizeUrl(''), '');
  });

  test('clientIp ignores forged X-Forwarded-For entries', () => {
    const req = (xff) => ({ headers: xff ? { 'x-forwarded-for': xff } : {}, socket: { remoteAddress: '10.0.0.9' } });
    const forged = '6.6.6.6, 203.0.113.7';
    assert.equal(clientIp(req(forged), { trustProxy: 0 }), '10.0.0.9');
    assert.equal(clientIp(req(forged), { trustProxy: 1 }), '203.0.113.7');
    assert.equal(clientIp(req(forged), { trustProxy: true }), '203.0.113.7');
    assert.equal(clientIp(req('6.6.6.6, 203.0.113.7, 10.1.1.1'), { trustProxy: 2 }), '203.0.113.7');
    assert.equal(clientIp(req(''), { trustProxy: 1 }), '10.0.0.9');

    const saved = process.env.TRUST_PROXY;
    try {
      for (const [value, hops] of [['true', 1], ['2', 2], ['false', 0], ['', 0]]) {
        process.env.TRUST_PROXY = value;
        assert.equal(loadConfig().trustProxy, hops);
      }
    } finally {
      if (saved === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = saved;
    }
  });

  test('parseHtmlMeta extracts title, description, image and icon', () => {
    const meta = parseHtmlMeta(`<html><head><title>Plain &amp; simple</title>
      <meta property="og:title" content="OG &quot;Title&quot;">
      <meta name="description" content="A description">
      <meta property="og:image" content="/img/cover.jpg">
      <link rel="icon" href="/favicon-16.png" sizes="16x16">
      <link rel="apple-touch-icon" href="/touch.png"></head></html>`, new URL('https://site.example/page'));
    assert.equal(meta.title, 'OG "Title"');
    assert.equal(meta.description, 'A description');
    assert.equal(meta.imageUrl, 'https://site.example/img/cover.jpg');
    assert.equal(meta.iconUrl, 'https://site.example/touch.png');
  });
});

describe('API', () => {
  let app;
  let site;
  let siteUrl;
  let a; // user A
  let b; // user B

  before(async () => {
    app = await startApp({ allowRegistration: true, allowPrivateFetch: true });
    // A local web page for the link-preview fetcher.
    site = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>Test page</title><meta name="description" content="Hello"><meta property="og:image" content="/og.png"><link rel="icon" href="/icon.png"></head></html>');
      } else if (req.url === '/og.png' || req.url === '/icon.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(PNG);
      } else if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/' });
        res.end();
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((r) => site.listen(0, '127.0.0.1', r));
    siteUrl = `http://127.0.0.1:${site.address().port}`;
    a = client(app.base);
    b = client(app.base);
  });

  after(async () => {
    await app.close();
    await new Promise((r) => site.close(r));
  });

  test('registration, login and session handling', async () => {
    let res = await a.get('/api/auth/status');
    assert.equal(res.data.firstUser, true);
    assert.equal(res.data.user, null);

    res = await a.post('/api/auth/register', { username: 'x', password: 'short' });
    assert.equal(res.status, 400);

    res = await a.post('/api/auth/register', { username: 'alice', password: 'correct horse', displayName: 'Alice' });
    assert.equal(res.status, 200);
    assert.equal(res.data.user.displayName, 'Alice');

    res = await a.get('/api/me');
    assert.equal(res.data.user.username, 'alice');

    res = await b.post('/api/auth/register', { username: 'ALICE', password: 'whatever123' });
    assert.equal(res.status, 409, 'usernames are case-insensitive');

    res = await b.post('/api/auth/login', { username: 'alice', password: 'wrong password' });
    assert.equal(res.status, 401);

    res = await b.post('/api/auth/register', { username: 'bob', password: 'bobpassword' });
    assert.equal(res.status, 200);
  });

  test('requests without a session or CSRF header are refused', async () => {
    const anon = client(app.base);
    assert.equal((await anon.get('/api/items?module=bookmarks')).status, 401);
    const res = await a.post('/api/items', { module: 'bookmarks', title: 'x' }, { csrf: false });
    assert.equal(res.status, 403);
  });

  test('new accounts get starter folders', async () => {
    const res = await a.get('/api/folders?module=bookmarks');
    assert.ok(res.data.folders.length >= 3);
    assert.ok(res.data.folders.some((f) => f.section === 'public'));
  });

  test('folders: create, nest, move, protect against cycles', async () => {
    const parent = (await a.post('/api/folders', { module: 'bookmarks', name: 'Electronics', color: 'yellow' })).data.folder;
    const child = (await a.post('/api/folders', { module: 'bookmarks', name: 'Repair', parentId: parent.id })).data.folder;
    assert.equal(child.parentId, parent.id);
    assert.equal(parent.color, 'yellow');

    let res = await a.patch(`/api/folders/${parent.id}`, { parentId: child.id });
    assert.equal(res.status, 400, 'cannot move a folder into its own child');

    res = await a.patch(`/api/folders/${child.id}`, { parentId: null, section: 'public' });
    assert.equal(res.data.folder.section, 'public');
    assert.equal(res.data.folder.parentId, null);

    res = await a.patch(`/api/folders/${child.id}`, { parentId: parent.id });
    assert.equal(res.data.folder.section, 'private', 'section follows the new parent');

    res = await a.patch(`/api/folders/${child.id}`, { name: 'Repairs', color: 'not-a-color' });
    assert.equal(res.data.folder.name, 'Repairs');
    assert.equal(res.data.folder.color, '');
  });

  test('items: create, validate, update, search, tags, reorder', async () => {
    const folder = (await a.post('/api/folders', { module: 'bookmarks', name: 'Links' })).data.folder;
    let res = await a.post('/api/items', { module: 'bookmarks', folderId: folder.id, title: 'Bad', data: { url: 'javascript:alert(1)' } });
    assert.equal(res.status, 400);

    const one = (await a.post('/api/items', { module: 'bookmarks', folderId: folder.id, title: 'Zeta site', tags: ['Web', 'web', ' tools '], data: { url: 'zeta.example', description: 'Unique Banana words', bogus: 1 } })).data.item;
    assert.equal(one.data.url, 'https://zeta.example');
    assert.deepEqual(one.tags, ['Web', 'tools']);
    assert.equal(one.data.bogus, undefined);
    const two = (await a.post('/api/items', { module: 'bookmarks', folderId: folder.id, title: 'Alpha site', data: { url: 'https://alpha.example' } })).data.item;

    res = await a.get(`/api/items?module=bookmarks&folder=${folder.id}`);
    assert.deepEqual(res.data.items.map((i) => i.id), [one.id, two.id]);

    // Move "two" before "one".
    await a.post('/api/items/move', { ids: [two.id], folderId: folder.id, beforeId: one.id });
    res = await a.get(`/api/items?module=bookmarks&folder=${folder.id}`);
    assert.deepEqual(res.data.items.map((i) => i.id), [two.id, one.id]);

    res = await a.get('/api/items?module=bookmarks&q=banana');
    assert.deepEqual(res.data.items.map((i) => i.id), [one.id]);
    res = await a.get('/api/items?module=all&q=100%25');
    assert.equal(res.status, 200);

    res = await a.patch(`/api/items/${one.id}`, { title: 'Zeta renamed', data: { description: null } });
    assert.equal(res.data.item.title, 'Zeta renamed');
    assert.equal(res.data.item.data.description, undefined);
    assert.equal(res.data.item.data.url, 'https://zeta.example', 'PATCH merges data');

    res = await a.get('/api/tags?module=bookmarks');
    assert.ok(res.data.tags.some((t) => t.tag === 'tools'));
    await a.post('/api/tags/rename', { module: 'bookmarks', from: 'tools', to: 'utilities' });
    res = await a.get('/api/items?module=bookmarks&tag=utilities');
    assert.deepEqual(res.data.items.map((i) => i.id), [one.id]);

    res = await a.post('/api/items/sort', { module: 'bookmarks', folderId: folder.id });
    res = await a.get(`/api/items?module=bookmarks&folder=${folder.id}`);
    assert.deepEqual(res.data.items.map((i) => i.title), ['Alpha site', 'Zeta renamed']);
  });

  test('trash: delete folder, restore, purge', async () => {
    const folder = (await a.post('/api/folders', { module: 'notes', name: 'Temp' })).data.folder;
    const sub = (await a.post('/api/folders', { module: 'notes', name: 'Temp sub', parentId: folder.id })).data.folder;
    const note = (await a.post('/api/items', { module: 'notes', folderId: sub.id, title: 'Note', data: { body: 'hello', color: 'blue' } })).data.item;

    let res = await a.del(`/api/folders/${folder.id}`);
    assert.equal(res.data.deletedFolders, 2);
    assert.equal(res.data.trashedItems, 1);

    res = await a.get('/api/items?module=notes&trash=1');
    assert.ok(res.data.items.some((i) => i.id === note.id));

    await a.post('/api/items/restore', { ids: [note.id] });
    res = await a.get('/api/items?module=notes&folder=root');
    assert.ok(res.data.items.some((i) => i.id === note.id), 'restored to the root because its folder is gone');

    await a.post('/api/items/trash', { ids: [note.id] });
    res = await a.post('/api/trash/empty', { module: 'notes' });
    assert.ok(res.data.count >= 1);
    assert.equal((await a.get(`/api/items/${note.id}`)).status, 404);
  });

  test('documents: upload, download headers, purge removes the file', async () => {
    let res = await a.post('/api/docs/upload?filename=evil.html', Buffer.from('<script>alert(1)</script>'), { raw: true, headers: { 'Content-Type': 'text/html' } });
    assert.equal(res.status, 200);
    const doc = res.data.item;
    assert.equal(doc.module, 'docs');
    assert.equal(doc.data.filename, 'evil.html');

    res = await a.get(`/api/files/${doc.data.fileId}`);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream', 'HTML is never served inline');
    assert.match(res.headers.get('content-disposition'), /^attachment/);
    assert.match(res.headers.get('content-security-policy'), /sandbox/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

    res = await a.post('/api/docs/upload?filename=pixel.png', PNG, { raw: true, headers: { 'Content-Type': 'image/png' } });
    const img = res.data.item;
    res = await a.get(`/api/files/${img.data.fileId}`, { headers: { Range: 'bytes=0-3' } });
    assert.equal(res.status, 206);
    assert.equal(res.data.length, 4);

    const file = app.store.getFile(1, doc.data.fileId);
    const onDisk = app.store.filePath(file);
    assert.ok(fs.existsSync(onDisk));
    await a.post('/api/items/purge', { ids: [doc.id] });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fs.existsSync(onDisk), false);
  });

  test('users cannot see each other\'s data', async () => {
    const item = (await a.post('/api/items', { module: 'contacts', title: 'Secret', data: { firstName: 'Secret' } })).data.item;
    const up = (await a.post('/api/files?filename=x.png', PNG, { raw: true, headers: { 'Content-Type': 'image/png' } })).data.file;
    assert.equal((await b.get(`/api/items/${item.id}`)).status, 404);
    assert.equal((await b.patch(`/api/items/${item.id}`, { title: 'pwned' })).status, 404);
    assert.equal((await b.get(`/api/files/${up.id}`)).status, 404);
    assert.equal((await b.post('/api/items/trash', { ids: [item.id] })).data.count, 0);
    const bFolder = (await b.post('/api/folders', { module: 'contacts', name: 'B' })).data.folder;
    assert.equal((await a.post('/api/items', { module: 'contacts', folderId: bFolder.id, title: 'x' })).status, 404);
    // b cannot attach a's file to its own item
    const bItem = (await b.post('/api/items', { module: 'contacts', title: 'B', data: { photoFile: up.id } })).data.item;
    assert.equal(app.store.getFile(1, up.id).item_id, null);
    assert.equal(bItem.module, 'contacts');
  });

  test('link previews download images and are blocked for private hosts by default', async () => {
    let res = await a.post('/api/meta', { url: `${siteUrl}/redirect` });
    assert.equal(res.status, 200);
    assert.equal(res.data.title, 'Test page');
    assert.equal(res.data.description, 'Hello');
    assert.ok(res.data.thumbFile);
    assert.ok(res.data.iconFile);

    const strict = await startApp({ allowPrivateFetch: false });
    const c = client(strict.base);
    await c.post('/api/auth/register', { username: 'carol', password: 'carolpassword' });
    res = await c.post('/api/meta', { url: siteUrl });
    assert.equal(res.status, 422);
    assert.match(res.data.error, /private/i);
    // Registration is closed after the first account when not enabled.
    res = await client(strict.base).post('/api/auth/register', { username: 'dave', password: 'davepassword' });
    assert.equal(res.status, 403);
    await strict.close();
  });

  test('where the app can take pictures of sites, previews use them', async () => {
    assert.equal((await a.get('/api/auth/status')).data.screenshots, false);
    const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
    const calls = [];
    let broken = false;
    const desk = await startApp({
      allowPrivateFetch: true,
      screenshot: async (url, opts) => {
        calls.push({ url, opts });
        if (broken) throw new Error('could not load');
        return JPEG;
      },
    });
    try {
      const c = client(desk.base);
      await c.post('/api/auth/register', { username: 'erin', password: 'erinpassword' });
      assert.equal((await c.get('/api/auth/status')).data.screenshots, true);

      // The page itself is pictured, where the redirect led, instead of its og:image.
      let res = await c.post('/api/meta', { url: `${siteUrl}/redirect` });
      assert.equal(res.data.thumbShot, true);
      assert.deepEqual(calls.at(-1), { url: `${siteUrl}/`, opts: { allowPrivate: true } });
      let file = await c.get(`/api/files/${res.data.thumbFile}`);
      assert.equal(file.headers.get('content-type'), 'image/jpeg');
      assert.deepEqual(file.data, JPEG);
      assert.ok(res.data.iconFile);

      // A link to an image or a file is not a page to picture.
      const before = calls.length;
      res = await c.post('/api/meta', { url: `${siteUrl}/og.png` });
      assert.equal(calls.length, before);
      assert.equal(res.data.thumbShot, false);

      // When the picture fails, the page's own image is used.
      broken = true;
      res = await c.post('/api/meta', { url: siteUrl });
      assert.equal(res.data.thumbShot, false);
      assert.deepEqual((await c.get(`/api/files/${res.data.thumbFile}`)).data, PNG);
      broken = false;

      // "Get thumbnails" swaps a page's image for a picture of the site...
      const { item } = (await c.post('/api/items', { module: 'bookmarks', title: 'Site', data: { url: siteUrl, thumbFile: res.data.thumbFile } })).data;
      res = await c.post(`/api/items/${item.id}/refresh-meta`, { keepUploaded: true });
      assert.equal(res.data.item.data.thumbShot, true);
      // ...but keeps a picture the user uploaded,
      const mine = (await c.post('/api/files?filename=mine.png', PNG, { raw: true, headers: { 'Content-Type': 'image/png' } })).data.file;
      await c.patch(`/api/items/${item.id}`, { data: { thumbFile: mine.id, thumbShot: false } });
      const count = calls.length;
      res = await c.post(`/api/items/${item.id}/refresh-meta`, { keepUploaded: true });
      assert.equal(res.data.item.data.thumbFile, mine.id);
      assert.equal(res.data.item.data.thumbShot, false);
      assert.equal(calls.length, count);
      // which "Refresh preview" on that bookmark does replace.
      res = await c.post(`/api/items/${item.id}/refresh-meta`, {});
      assert.equal(res.data.item.data.thumbShot, true);
      assert.notEqual(res.data.item.data.thumbFile, mine.id);
    } finally {
      await desk.close();
    }
  });

  test('import and export bookmarks, contacts and backups', async () => {
    let res = await a.post('/api/import/bookmarks', {
      intoNewFolder: 'Imported',
      tree: {
        bookmarks: [{ title: 'Top', url: 'https://top.example', addDate: '1700000000' }],
        folders: [{ name: 'Sub', bookmarks: [{ title: 'Inner', url: 'https://inner.example', tags: ['x'] }, { title: 'Bad', url: 'javascript:void(0)' }], folders: [] }],
      },
    });
    assert.deepEqual(res.data, { folders: 2, bookmarks: 2, skipped: 1, duplicates: 0 });

    res = await a.post('/api/import/bookmarks', { tree: { bookmarks: [{ title: 'Top again', url: 'https://top.example' }] } });
    assert.equal(res.data.duplicates, 1);

    res = await a.get('/api/export/bookmarks.html');
    const html = res.data.toString();
    assert.match(html, /NETSCAPE-Bookmark-file-1/);
    assert.match(html, /<H3>Sub<\/H3>/);
    assert.match(html, /HREF="https:\/\/inner.example" ADD_DATE="\d+" LAST_MODIFIED="\d+" TAGS="x"/);

    res = await a.post('/api/import/contacts', { contacts: [{ firstName: 'Jane', lastName: 'Doe', emails: [{ label: 'work', value: 'jane@x.example' }], tags: ['vip'] }, {}] });
    assert.deepEqual(res.data, { contacts: 1, skipped: 1 });
    res = await a.get('/api/export/contacts.vcf');
    const vcf = res.data.toString();
    assert.match(vcf, /BEGIN:VCARD/);
    assert.match(vcf, /FN:Jane Doe/);
    assert.match(vcf, /EMAIL;TYPE=INTERNET,WORK:jane@x.example/);

    res = await a.get('/api/export/backup.json');
    assert.match(res.headers.get('content-disposition'), /^attachment/);
    const backup = res.data;
    assert.equal(backup.format, 'bookmarks-hub-backup');
    const restored = await b.post('/api/import/backup', { backup });
    assert.ok(restored.data.items > 0);
    assert.ok(restored.data.folders > 0);
    res = await b.get('/api/items?module=contacts&q=jane');
    assert.equal(res.data.items.length, 1);
  });

  test('public page only exposes public folders when enabled', async () => {
    const pub = (await a.post('/api/folders', { module: 'bookmarks', name: 'Shared', section: 'public' })).data.folder;
    const priv = (await a.post('/api/folders', { module: 'bookmarks', name: 'Private stuff' })).data.folder;
    const thumb = (await a.post('/api/files?filename=t.png', PNG, { raw: true, headers: { 'Content-Type': 'image/png' } })).data.file;
    const secretThumb = (await a.post('/api/files?filename=s.png', PNG, { raw: true, headers: { 'Content-Type': 'image/png' } })).data.file;
    await a.post('/api/items', { module: 'bookmarks', folderId: pub.id, title: 'Visible', data: { url: 'https://visible.example', thumbFile: thumb.id } });
    await a.post('/api/items', { module: 'bookmarks', folderId: priv.id, title: 'Hidden', data: { url: 'https://hidden.example', thumbFile: secretThumb.id } });

    const anon = client(app.base);
    assert.equal((await anon.get('/api/public/alice')).status, 404, 'disabled by default');
    await a.patch('/api/me', { settings: { publicPage: true } });
    const res = await anon.get('/api/public/alice');
    assert.equal(res.status, 200);
    const titles = res.data.items.map((i) => i.title);
    assert.ok(titles.includes('Visible'));
    assert.ok(!titles.includes('Hidden'));
    assert.ok(!res.data.folders.some((f) => f.name === 'Private stuff'));
    assert.equal((await anon.get(`/api/public/alice/files/${thumb.id}`)).status, 200);
    assert.equal((await anon.get(`/api/public/alice/files/${secretThumb.id}`)).status, 404);
  });

  test('settings and password change', async () => {
    let res = await a.patch('/api/me', { displayName: 'Alice A.', settings: { views: { bookmarks: 'list', evil: 'x' }, openInNewTab: false } });
    assert.equal(res.data.user.displayName, 'Alice A.');
    assert.equal(res.data.user.settings.views.bookmarks, 'list');
    assert.equal(res.data.user.settings.views.evil, undefined);
    assert.equal(res.data.user.settings.openInNewTab, false);

    // Appearance: the standard look until changed; unknown choices are ignored.
    const look = (u) => ({ fontFamily: u.settings.fontFamily, fontSize: u.settings.fontSize, folderIconSize: u.settings.folderIconSize });
    assert.deepEqual(look(res.data.user), { fontFamily: 'default', fontSize: 100, folderIconSize: 15 });
    res = await a.patch('/api/me', { settings: { fontFamily: 'georgia', fontSize: 130, folderIconSize: 22 } });
    assert.deepEqual(look(res.data.user), { fontFamily: 'georgia', fontSize: 130, folderIconSize: 22 });
    res = await a.patch('/api/me', { settings: { fontFamily: 'Comic Sans; color: red', fontSize: 1000, folderIconSize: '22' } });
    assert.deepEqual(look(res.data.user), { fontFamily: 'georgia', fontSize: 130, folderIconSize: 22 });
    assert.deepEqual(look((await a.get('/api/me')).data.user), { fontFamily: 'georgia', fontSize: 130, folderIconSize: 22 });

    res = await a.post('/api/me/password', { currentPassword: 'nope', newPassword: 'new password 1' });
    assert.equal(res.status, 400);
    res = await a.post('/api/me/password', { currentPassword: 'correct horse', newPassword: 'new password 1' });
    assert.equal(res.status, 200);
    assert.equal((await a.get('/api/me')).status, 200, 'current session is renewed');
    const again = client(app.base);
    assert.equal((await again.post('/api/auth/login', { username: 'alice', password: 'new password 1' })).status, 200);
  });

  test('static files are served and path traversal is blocked', async () => {
    const anon = client(app.base);
    let res = await anon.get('/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    res = await anon.get('/u/alice');
    assert.match(res.data.toString(), /public\.js/);
    res = await fetch(`${app.base}/..%2f..%2fpackage.json`);
    assert.equal(res.status, 404);
    res = await fetch(`${app.base}/js/../../server/app.js`);
    assert.equal(res.status, 404);
  });
});
