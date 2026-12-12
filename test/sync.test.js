import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { loadConfig } from '../server/config.js';
import { openDb } from '../server/db.js';
import { SESSION_COOKIE } from '../server/auth.js';
import { movePublicFolders, startDesktopServer } from '../server/desktop.js';
import { Store } from '../server/store.js';
import { SYNC_FOLDER_NAME, SyncService } from '../server/sync.js';
import { nowIso } from '../server/util.js';

const quiet = { warn() {}, error() {}, log() {} };
const temps = [];
const openDbs = [];
const tmpDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
after(() => {
  // Windows cannot delete a database file that is still open.
  for (const db of openDbs) if (db.isOpen) db.close();
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/** A shared clock the test moves forward, so "who edited last" is under control. */
function testClock() {
  let t = Date.parse('2026-01-01T00:00:00Z');
  const now = () => t;
  now.advance = (ms = 1000) => {
    t += ms;
  };
  return now;
}

/** One simulated computer: its own database and files, no timer. */
function computer(name, now, opts = {}) {
  const dataDir = tmpDir(`bh-${name}-`);
  const db = openDb(dataDir);
  openDbs.push(db);
  const store = new Store(db, loadConfig({ dataDir }));
  db.prepare('INSERT INTO users (username, password_hash, display_name, settings, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('me', 'x', name, '{}', nowIso());
  const sync = new SyncService({ db, store, userId: 1, interval: 0, deviceName: name, now, log: quiet, ...opts });
  sync.start();
  return { name, dataDir, db, store, sync, userId: 1 };
}

/** Everything that should match between computers, keyed by global ids. */
function library(pc) {
  const folders = pc.db
    .prepare(
      `SELECT f.uid, f.module, f.section, f.name, f.color, f.position, p.uid AS parent
         FROM folders f LEFT JOIN folders p ON p.id = f.parent_id WHERE f.user_id = 1 ORDER BY f.uid`,
    )
    .all()
    .map((r) => ({ ...r }));
  const items = pc.db
    .prepare(
      `SELECT i.uid, i.module, i.title, i.tags, i.data, i.position, i.deleted_at, i.created_at, f.uid AS folder
         FROM items i LEFT JOIN folders f ON f.id = i.folder_id WHERE i.user_id = 1 ORDER BY i.uid`,
    )
    .all()
    .map((r) => ({ ...r }));
  return { folders, items };
}

const syncAll = (...pcs) => {
  for (let round = 0; round < 2; round++) for (const pc of pcs) pc.sync.runOnce();
  for (const pc of pcs) assert.equal(pc.sync.lastError, null, `${pc.name}: ${pc.sync.lastError}`);
};

const itemByTitle = (pc, title) => pc.db.prepare('SELECT * FROM items WHERE title = ?').get(title);
const folderByName = (pc, name) => pc.db.prepare('SELECT * FROM folders WHERE name = ?').get(name);

describe('sync between computers', () => {
  test('a second computer gets the whole library and edits flow both ways', () => {
    const now = testClock();
    const shared = tmpDir('bh-cloud-');
    const a = computer('A', now);
    const b = computer('B', now);
    const work = a.store.createFolder(1, { module: 'bookmarks', name: 'Work', color: 'blue' });
    const sub = a.store.createFolder(1, { module: 'bookmarks', name: 'Tools', parentId: work.id });
    a.store.createItem(1, { module: 'bookmarks', folderId: sub.id, title: 'Example', tags: ['x'], data: { url: 'https://example.com', description: 'Hi' } });
    a.store.createItem(1, { module: 'notes', title: 'Note', data: { body: 'hello **world**', color: 'yellow' } });

    a.sync.enable(shared, null);
    assert.ok(fs.existsSync(path.join(shared, SYNC_FOLDER_NAME, 'bookmarks-sync.json')));
    assert.equal(b.sync.inspect(shared).hasLibrary, true);
    assert.throws(() => b.sync.enable(shared, null), /already holds a shared library/);
    b.sync.enable(shared, 'replace');
    assert.deepEqual(library(b), library(a));
    assert.equal(folderByName(b, 'Tools').parent_id, folderByName(b, 'Work').id);

    // B edits; A picks it up.
    now.advance();
    b.store.updateItem(1, itemByTitle(b, 'Example').id, { title: 'Example site', tags: ['x', 'y'] });
    syncAll(b, a);
    assert.equal(itemByTitle(a, 'Example site').tags, '["x","y"]');
    assert.match(itemByTitle(a, 'Example site').search_text, /example site/);
    assert.deepEqual(library(a), library(b));
    assert.ok(a.sync.revision > 0, 'the UI is told to refresh');
  });

  test('edits to different fields both survive; for the same field the newest wins', () => {
    const now = testClock();
    const shared = tmpDir('bh-cloud-');
    const a = computer('A', now);
    const b = computer('B', now);
    const f1 = a.store.createFolder(1, { module: 'bookmarks', name: 'One' });
    a.store.createFolder(1, { module: 'bookmarks', name: 'Two' });
    a.store.createItem(1, { module: 'bookmarks', folderId: f1.id, title: 'Item', data: { url: 'https://a.example' } });
    a.sync.enable(shared);
    b.sync.enable(shared, 'replace');

    // At the same time: A renames the item, B moves it.
    a.store.updateItem(1, itemByTitle(a, 'Item').id, { title: 'Renamed on A' });
    b.store.updateItem(1, itemByTitle(b, 'Item').id, { folderId: folderByName(b, 'Two').id });
    now.advance();
    a.sync.runOnce();
    now.advance();
    b.sync.runOnce();
    syncAll(a, b);
    for (const pc of [a, b]) {
      const item = itemByTitle(pc, 'Renamed on A');
      assert.ok(item, `${pc.name} has the new title`);
      assert.equal(item.folder_id, folderByName(pc, 'Two').id, `${pc.name} has the move`);
    }

    // Both change the title: the one sent later wins on both.
    a.store.updateItem(1, itemByTitle(a, 'Renamed on A').id, { title: 'From A' });
    b.store.updateItem(1, itemByTitle(b, 'Renamed on A').id, { title: 'From B' });
    now.advance();
    a.sync.runOnce();
    now.advance();
    b.sync.runOnce();
    syncAll(a, b);
    assert.ok(itemByTitle(a, 'From B'));
    assert.ok(itemByTitle(b, 'From B'));
    assert.deepEqual(library(a), library(b));
  });

  test('deleting folders and items, including a folder another computer just added to', () => {
    const now = testClock();
    const shared = tmpDir('bh-cloud-');
    const a = computer('A', now);
    const b = computer('B', now);
    const top = a.store.createFolder(1, { module: 'bookmarks', name: 'Top' });
    const inner = a.store.createFolder(1, { module: 'bookmarks', name: 'Inner', parentId: top.id });
    a.store.createItem(1, { module: 'bookmarks', folderId: inner.id, title: 'Inside', data: { url: 'https://in.example' } });
    a.store.createItem(1, { module: 'bookmarks', title: 'Doomed', data: { url: 'https://d.example' } });
    a.sync.enable(shared);
    b.sync.enable(shared, 'replace');

    // B adds a folder inside Top while A deletes Top.
    b.store.createFolder(1, { module: 'bookmarks', name: 'Added on B', parentId: folderByName(b, 'Top').id });
    a.store.deleteFolder(1, folderByName(a, 'Top').id);
    a.store.purgeItems(1, [itemByTitle(a, 'Doomed').id]);
    now.advance();
    a.sync.runOnce();
    now.advance();
    b.sync.runOnce();
    syncAll(a, b);

    for (const pc of [a, b]) {
      assert.equal(folderByName(pc, 'Top'), undefined, `${pc.name}: Top is gone`);
      assert.equal(folderByName(pc, 'Inner'), undefined, `${pc.name}: Inner is gone`);
      assert.equal(itemByTitle(pc, 'Doomed'), undefined, `${pc.name}: purged item is gone`);
      assert.ok(itemByTitle(pc, 'Inside').deleted_at, `${pc.name}: item from the folder is in the trash`);
      assert.equal(folderByName(pc, 'Added on B').parent_id, null, `${pc.name}: B's new folder kept at top level`);
    }
    assert.deepEqual(library(a), library(b));
  });

  test('uploaded files travel with their items and wait until the file has synced', () => {
    const now = testClock();
    const shared = tmpDir('bh-cloud-');
    const a = computer('A', now);
    const b = computer('B', now);
    a.sync.enable(shared);
    b.sync.enable(shared, 'replace');

    const content = Buffer.from('quarterly report contents');
    const file = a.store.saveFile(1, { filename: 'report.txt', mime: 'text/plain', buffer: content });
    a.store.createItem(1, { module: 'docs', title: 'report.txt', data: { fileId: file.id, filename: 'report.txt', mime: 'text/plain', size: content.length } });
    a.sync.runOnce();

    // The sync app hasn't delivered the file itself yet.
    const blobs = path.join(shared, SYNC_FOLDER_NAME, 'files');
    const held = tmpDir('bh-held-');
    fs.renameSync(blobs, path.join(held, 'files'));
    b.sync.runOnce();
    assert.equal(itemByTitle(b, 'report.txt'), undefined);
    assert.equal(b.sync.status().waiting, 1);

    fs.renameSync(path.join(held, 'files'), blobs);
    b.sync.runOnce();
    const item = itemByTitle(b, 'report.txt');
    assert.ok(item);
    const local = b.store.getFile(1, file.id);
    assert.equal(local.item_id, item.id);
    assert.deepEqual(fs.readFileSync(b.store.filePath(local)), content);
    assert.equal(b.sync.status().waiting, 0);

    // Purging on B removes the file on A.
    b.store.purgeItems(1, [item.id]);
    syncAll(b, a);
    assert.equal(itemByTitle(a, 'report.txt'), undefined);
    assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 0);
  });

  test('changes that arrive out of order wait for what they refer to', () => {
    const now = testClock();
    const shared = tmpDir('bh-cloud-');
    const a = computer('A', now);
    const b = computer('B', now);
    const c = computer('C', now);
    a.sync.enable(shared);
    b.sync.enable(shared, 'replace');
    c.sync.enable(shared, 'replace');

    c.store.createFolder(1, { module: 'bookmarks', name: 'From C' });
    c.sync.runOnce();
    b.sync.runOnce();
    b.store.createItem(1, { module: 'bookmarks', folderId: folderByName(b, 'From C').id, title: 'From B', data: { url: 'https://b.example' } });
    b.sync.runOnce();

    // A sees B's change before C's folder has reached it.
    const cDir = path.join(shared, SYNC_FOLDER_NAME, 'devices', c.sync.deviceId);
    const hidden = `${cDir}-hidden`;
    fs.renameSync(cDir, hidden);
    a.sync.runOnce();
    assert.equal(itemByTitle(a, 'From B'), undefined);
    assert.equal(a.sync.status().waiting, 1);

    fs.renameSync(hidden, cDir);
    a.sync.runOnce();
    assert.equal(itemByTitle(a, 'From B').folder_id, folderByName(a, 'From C').id);
    assert.equal(a.sync.status().waiting, 0);
    syncAll(a, b, c);
    assert.deepEqual(library(a), library(b));
    assert.deepEqual(library(a), library(c));
  });

  test('moving two folders into each other at once ends the same, without a loop', () => {
    const now = testClock();
    const shared = tmpDir('bh-cloud-');
    const a = computer('A', now);
    const b = computer('B', now);
    a.store.createFolder(1, { module: 'bookmarks', name: 'X' });
    a.store.createFolder(1, { module: 'bookmarks', name: 'Y' });
    a.sync.enable(shared);
    b.sync.enable(shared, 'replace');

    a.store.updateFolder(1, folderByName(a, 'X').id, { parentId: folderByName(a, 'Y').id });
    b.store.updateFolder(1, folderByName(b, 'Y').id, { parentId: folderByName(b, 'X').id });
    now.advance();
    a.sync.runOnce();
    now.advance();
    b.sync.runOnce();
    syncAll(a, b);

    assert.deepEqual(library(a), library(b));
    const x = folderByName(a, 'X');
    const y = folderByName(a, 'Y');
    assert.ok(x.parent_id === null || y.parent_id === null, 'the loop is broken');
    // The folder tree loads without hanging.
    assert.equal(a.store.subtreeIds(1, x.parent_id === null ? x.id : y.id).length, 2);
  });

  test('old changes are compacted and a computer that joins later still gets everything', () => {
    const now = testClock();
    const shared = tmpDir('bh-cloud-');
    const a = computer('A', now, { compactAfter: 4 });
    const b = computer('B', now);
    a.sync.enable(shared);
    b.sync.enable(shared, 'replace');
    const folder = a.store.createFolder(1, { module: 'notes', name: 'Journal' });
    a.sync.runOnce();
    b.sync.runOnce(); // B has read part of A's history
    for (let i = 0; i < 6; i++) {
      now.advance();
      a.store.createItem(1, { module: 'notes', folderId: folder.id, title: `Day ${i}`, data: { body: `entry ${i}` } });
      a.sync.runOnce();
    }
    a.store.updateFolder(1, folder.id, { name: 'Diary' });
    a.sync.runOnce();
    const dir = path.join(shared, SYNC_FOLDER_NAME, 'devices', a.sync.deviceId);
    const names = fs.readdirSync(dir);
    assert.ok(names.some((n) => n.startsWith('snapshot-')), 'a snapshot was written');
    assert.ok(names.filter((n) => /^\d{12}\.json$/.test(n)).length < 4, 'old batches were removed');

    const c = computer('C', now);
    c.sync.enable(shared, 'replace');
    syncAll(a, b, c);
    assert.equal(c.db.prepare(`SELECT COUNT(*) AS n FROM items WHERE module = 'notes' AND title LIKE 'Day %'`).get().n, 6);
    assert.ok(folderByName(c, 'Diary'));
    assert.deepEqual(library(c), library(a));
    assert.deepEqual(library(b), library(a));
  });

  test('a half-downloaded batch is read again later', () => {
    const now = testClock();
    const shared = tmpDir('bh-cloud-');
    const a = computer('A', now);
    const b = computer('B', now);
    a.sync.enable(shared);
    b.sync.enable(shared, 'replace');
    a.store.createItem(1, { module: 'bookmarks', title: 'Partial', data: { url: 'https://p.example' } });
    a.sync.runOnce();
    const dir = path.join(shared, SYNC_FOLDER_NAME, 'devices', a.sync.deviceId);
    const latest = fs.readdirSync(dir).filter((n) => /^\d{12}\.json$/.test(n)).sort().pop();
    const full = fs.readFileSync(path.join(dir, latest));
    fs.writeFileSync(path.join(dir, latest), full.subarray(0, Math.floor(full.length / 2)));
    b.sync.runOnce();
    assert.equal(itemByTitle(b, 'Partial'), undefined);
    fs.writeFileSync(path.join(dir, latest), full);
    b.sync.runOnce();
    assert.ok(itemByTitle(b, 'Partial'));
  });

  test('combining keeps this computer\'s own items, replacing drops them', () => {
    const now = testClock();
    const shared = tmpDir('bh-cloud-');
    const a = computer('A', now);
    const b = computer('B', now);
    const c = computer('C', now);
    a.store.createItem(1, { module: 'bookmarks', title: 'Shared', data: { url: 'https://s.example' } });
    b.store.createItem(1, { module: 'bookmarks', title: 'Only on B', data: { url: 'https://b.example' } });
    c.store.createItem(1, { module: 'bookmarks', title: 'Only on C', data: { url: 'https://c.example' } });
    a.sync.enable(shared);
    b.sync.enable(shared, 'merge');
    c.sync.enable(shared, 'replace');
    syncAll(a, b, c);
    for (const pc of [a, b, c]) {
      assert.ok(itemByTitle(pc, 'Shared'), `${pc.name} has the shared item`);
      assert.ok(itemByTitle(pc, 'Only on B'), `${pc.name} has B's item`);
      assert.equal(itemByTitle(pc, 'Only on C'), undefined, `${pc.name}: C's own item was replaced`);
    }
    assert.deepEqual(library(a), library(b));
    assert.deepEqual(library(a), library(c));
  });

  test('turning sync off stops recording; a copied data folder gets its own sync id', () => {
    const now = testClock();
    const shared = tmpDir('bh-cloud-');
    const a = computer('A', now);
    a.sync.enable(shared);
    a.sync.disable();
    assert.equal(a.sync.status().enabled, false);
    a.store.createItem(1, { module: 'bookmarks', title: 'While off', data: { url: 'https://o.example' } });
    assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM sync_outbox').get().n, 0);

    a.sync.enable(shared, 'merge');
    const id = a.sync.deviceId;
    // Someone else writes as this computer (its data folder was copied).
    fs.writeFileSync(path.join(shared, SYNC_FOLDER_NAME, 'devices', id, `${'9'.padStart(12, '0')}.json`),
      JSON.stringify({ format: 'bookmarks-hub-sync', version: 1, changes: [] }));
    a.sync.stop();
    const again = new SyncService({ db: a.db, store: a.store, userId: 1, interval: 0, now, log: quiet });
    again.start();
    assert.notEqual(again.deviceId, id);
    assert.equal(again.lastError, null);
  });
});

describe('desktop server', () => {
  test('has no Public section: folders there move to the private ones', async () => {
    const dataDir = tmpDir('bh-desktop-');
    let app = await startDesktopServer({ dataDir, port: 0, syncInterval: 0, deviceName: 'Test PC', log: quiet });
    const folders = async () => {
      const res = await fetch(`${app.url}/api/folders?module=bookmarks`, {
        headers: { Cookie: `${SESSION_COOKIE}=${app.newSessionToken()}` },
      });
      return res.json();
    };
    try {
      const fresh = await folders();
      assert.equal(fresh.publicSection, false);
      assert.deepEqual(fresh.folders.filter((f) => f.section === 'public'), [], 'a new library has no public folders');
    } finally {
      await app.close();
    }

    // A library from version 1.2, with folders under Public.
    const db = openDb(dataDir);
    const store = new Store(db, loadConfig({ dataDir }));
    const shared = store.createFolder(1, { module: 'bookmarks', name: 'Shared links', section: 'public' });
    const inner = store.createFolder(1, { module: 'bookmarks', name: 'Inner', parentId: shared.id });
    store.createItem(1, { module: 'bookmarks', folderId: inner.id, title: 'Kept', data: { url: 'https://kept.example' } });
    db.close();

    app = await startDesktopServer({ dataDir, port: 0, syncInterval: 0, deviceName: 'Test PC', log: quiet });
    try {
      const after = (await folders()).folders;
      assert.deepEqual(after.filter((f) => f.section === 'public'), []);
      const moved = after.find((f) => f.name === 'Shared links');
      assert.equal(moved.section, 'private');
      assert.equal(moved.parentId, null);
      assert.equal(after.find((f) => f.name === 'Inner').parentId, moved.id, 'subfolders stay inside');
      const top = after.filter((f) => f.parentId === null).sort((x, y) => x.position - y.position);
      assert.equal(top.at(-1).id, moved.id, 'placed after the other private folders');
      const res = await fetch(`${app.url}/api/items?module=bookmarks&folder=${after.find((f) => f.name === 'Inner').id}`, {
        headers: { Cookie: `${SESSION_COOKIE}=${app.newSessionToken()}` },
      });
      assert.deepEqual((await res.json()).items.map((i) => i.title), ['Kept']);
    } finally {
      await app.close();
    }
  });

  test('public folders made on a computer with an older version move too, everywhere', () => {
    const now = testClock();
    const shared = tmpDir('bh-cloud-');
    // A runs this version; B an older one that still has a Public section.
    const a = computer('A', now, { afterImport: () => movePublicFolders(a.db, a.store, 1) });
    const b = computer('B', now);
    a.sync.enable(shared, null);
    b.sync.enable(shared, 'replace');

    now.advance();
    const pub = b.store.createFolder(1, { module: 'bookmarks', name: 'From B', section: 'public' });
    b.store.createFolder(1, { module: 'bookmarks', name: 'B inner', parentId: pub.id });
    syncAll(b, a);
    assert.equal(folderByName(a, 'From B').section, 'private');
    assert.equal(folderByName(a, 'B inner').section, 'private');
    syncAll(a, b);
    assert.equal(folderByName(b, 'From B').section, 'private', 'the other computer gets the move');
    assert.deepEqual(library(a), library(b));
  });

  test('signs in by itself, only answers to localhost and offers sync', async () => {
    const dataDir = tmpDir('bh-desktop-');
    const shared = tmpDir('bh-cloud-');
    const app = await startDesktopServer({ dataDir, port: 0, syncInterval: 0, deviceName: 'Test PC', log: quiet });
    try {
      const token = app.newSessionToken();
      const call = (method, p, body, headers = {}) => fetch(`${app.url}${p}`, {
        method,
        headers: {
          Cookie: `${SESSION_COOKIE}=${token}`, 'X-Requested-With': 'fetch', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      });

      const status = await (await call('GET', '/api/auth/status')).json();
      assert.equal(status.desktop, true);
      assert.equal(status.user.username, 'me');
      assert.equal(status.registrationOpen, false);
      assert.equal((await call('POST', '/api/auth/logout')).status, 403);
      assert.equal((await call('GET', '/api/public/me')).status, 404);
      // DNS rebinding: a page on another host name pointing at 127.0.0.1.
      const rebinding = await new Promise((resolve, reject) => {
        import('node:http').then(({ default: http }) => {
          http.get({ host: '127.0.0.1', port: app.port, path: '/api/auth/status', headers: { Host: 'evil.example' } }, (res) => {
            res.resume();
            resolve(res.statusCode);
          }).on('error', reject);
        });
      });
      assert.equal(rebinding, 403);

      assert.equal((await (await call('GET', '/api/sync')).json()).enabled, false);
      const look = await (await call('POST', '/api/sync/inspect', { folder: shared })).json();
      assert.equal(look.hasLibrary, false);
      const on = await (await call('POST', '/api/sync/enable', { folder: shared })).json();
      assert.equal(on.enabled, true);
      assert.equal(on.devices.length, 1);
      assert.equal(on.devices[0].name, 'Test PC');

      const res = await call('POST', '/api/items', { module: 'bookmarks', title: 'Via API', data: { url: 'https://api.example' } });
      assert.equal(res.status, 200);
      const after = await (await call('POST', '/api/sync/run')).json();
      assert.equal(after.unsent, 0);
      const dir = path.join(shared, SYNC_FOLDER_NAME, 'devices', app.sync.deviceId);
      const text = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && n !== 'info.json')
        .map((n) => fs.readFileSync(path.join(dir, n), 'utf8')).join('');
      assert.match(text, /Via API/);
    } finally {
      await app.close();
    }
  });

  test('signs a web browser in with a one-time link', async () => {
    const dataDir = tmpDir('bh-desktop-');
    const app = await startDesktopServer({ dataDir, port: 0, syncInterval: 0, deviceName: 'Test PC', log: quiet });
    try {
      const call = (cookie, method, p, body) => fetch(`${app.url}${p}`, {
        method,
        redirect: 'manual',
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          'X-Requested-With': 'fetch',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = async (res) => {
        assert.equal(res.status, 200, `${res.url}: ${res.status}`);
        return res.json();
      };
      const appCookie = `${SESSION_COOKIE}=${app.newSessionToken()}`;
      assert.equal((await json(await call(appCookie, 'GET', '/api/auth/status'))).session, 'app');

      // Not signed in: no library, and no way to make a link.
      const nobody = await json(await call(null, 'GET', '/api/auth/status'));
      assert.equal(nobody.user, null);
      assert.equal((await call(null, 'POST', '/api/desktop/browser-link')).status, 401);
      assert.equal((await call(null, 'GET', '/api/desktop/open?token=made-up')).status, 410);

      const browsers = await json(await call(appCookie, 'GET', '/api/desktop/browsers'));
      assert.deepEqual(browsers, { count: 0, address: app.url, linkMinutes: 10 });

      // The app's window makes a link; opening it signs the browser in once.
      const { url, expiresInMinutes } = await json(await call(appCookie, 'POST', '/api/desktop/browser-link'));
      assert.equal(expiresInMinutes, 10);
      assert.ok(url.startsWith(`${app.url}/api/desktop/open?token=`));
      const opened = await fetch(url, { redirect: 'manual' });
      assert.equal(opened.status, 302);
      assert.equal(opened.headers.get('location'), '/');
      const setCookie = opened.headers.get('set-cookie');
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Lax/);
      const browserCookie = setCookie.split(';')[0];
      assert.ok(browserCookie.startsWith(`${SESSION_COOKIE}=`));
      const again = await fetch(url, { redirect: 'manual' });
      assert.equal(again.status, 410, 'a link works only once');
      assert.match(await again.text(), /Open in browser/);

      const asBrowser = await json(await call(browserCookie, 'GET', '/api/auth/status'));
      assert.equal(asBrowser.user.username, 'me');
      assert.equal(asBrowser.session, 'browser');
      assert.equal((await json(await call(appCookie, 'GET', '/api/desktop/browsers'))).count, 1);

      // A browser can use the library but cannot sign more browsers in.
      assert.equal((await call(browserCookie, 'POST', '/api/desktop/browser-link')).status, 403);
      assert.equal((await call(browserCookie, 'GET', '/api/desktop/browsers')).status, 403);
      assert.equal((await call(browserCookie, 'POST', '/api/desktop/sign-out-browsers')).status, 403);
      assert.equal((await call(browserCookie, 'POST', '/api/auth/login', { username: 'me', password: 'x' })).status, 403);

      // Edits in one window are counted, so the other window refreshes.
      const before = (await json(await call(appCookie, 'GET', '/api/sync'))).changes;
      const made = await call(browserCookie, 'POST', '/api/items', { module: 'bookmarks', title: 'From Firefox', data: { url: 'https://ff.example' } });
      assert.equal(made.status, 200);
      assert.equal(Number(made.headers.get('x-changes')), before + 1);
      assert.equal((await json(await call(appCookie, 'GET', '/api/sync'))).changes, before + 1);
      const listed = await json(await call(appCookie, 'GET', '/api/items?module=bookmarks'));
      assert.ok(listed.items.some((i) => i.title === 'From Firefox'));
      // Syncing and other housekeeping calls don't count as edits.
      await call(appCookie, 'POST', '/api/sync/run');
      assert.equal((await json(await call(appCookie, 'GET', '/api/sync'))).changes, before + 1);

      // Restarting the window keeps browsers signed in.
      const appCookie2 = `${SESSION_COOKIE}=${app.newSessionToken()}`;
      assert.equal((await call(appCookie, 'GET', '/api/auth/status').then((r) => r.json())).user, null, 'old window session dropped');
      assert.equal((await json(await call(browserCookie, 'GET', '/api/auth/status'))).session, 'browser');

      // The app's window can't sign out; a browser can sign itself out.
      assert.equal((await call(appCookie2, 'POST', '/api/auth/logout')).status, 403);
      const link2 = app.browserLink();
      const second = (await fetch(link2, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
      assert.equal((await json(await call(appCookie2, 'GET', '/api/desktop/browsers'))).count, 2);
      const out = await call(second, 'POST', '/api/auth/logout');
      assert.equal(out.status, 200);
      assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
      assert.equal((await json(await call(second, 'GET', '/api/auth/status'))).user, null);
      assert.equal((await json(await call(appCookie2, 'GET', '/api/desktop/browsers'))).count, 1);

      // The app signs every browser out at once.
      assert.deepEqual(await json(await call(appCookie2, 'POST', '/api/desktop/sign-out-browsers')), { count: 0 });
      assert.equal((await json(await call(browserCookie, 'GET', '/api/auth/status'))).user, null);
      assert.equal((await call(browserCookie, 'GET', '/api/items?module=bookmarks')).status, 401);
      assert.equal((await json(await call(appCookie2, 'GET', '/api/auth/status'))).session, 'app');
    } finally {
      await app.close();
    }
  });

  test('a database from version 1.1 keeps its sessions', () => {
    const dataDir = tmpDir('bh-upgrade-');
    // Make a database as version 1.1 left it: no session kinds yet.
    let db = openDb(dataDir);
    db.exec(`ALTER TABLE sessions DROP COLUMN kind; PRAGMA user_version = 2;`);
    db.prepare('INSERT INTO users (username, password_hash, display_name, settings, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('me', 'x', 'Me', '{}', nowIso());
    db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, 1, ?, ?)')
      .run('old', nowIso(), '2999-01-01T00:00:00.000Z');
    db.close();

    db = openDb(dataDir);
    openDbs.push(db);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
    assert.deepEqual({ ...db.prepare('SELECT token_hash, kind FROM sessions').get() }, { token_hash: 'old', kind: 'web' });
  });
});
