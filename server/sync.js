/**
 * Sync between computers through a shared folder (Google Drive, OneDrive,
 * Dropbox, a network drive, …).
 *
 * Several computers can't safely open one SQLite file in a synced folder at
 * the same time, so every computer keeps its own database and the computers
 * exchange *changes* through the folder instead:
 *
 *   Bookmarks Sync/
 *     bookmarks-sync.json            marker
 *     devices/<deviceId>/info.json   computer name, last seen
 *     devices/<deviceId>/000000000001.json, …   numbered batches of changes
 *     devices/<deviceId>/snapshot-000000000400.json   compacted history
 *     files/<ab>/<sha256>            uploaded files, stored by content hash
 *
 * Each computer only ever writes its own devices/<id>/ folder and never
 * changes a file after creating it, so the sync software never sees two
 * computers editing the same file. Every computer reads the others' batches
 * in order and merges them field by field: for each field of a folder or
 * item the change with the newest hybrid logical clock (HLC) wins, so all
 * computers end up with the same result whatever order they read things in.
 *
 * Local changes are recorded by temporary SQLite triggers into sync_outbox,
 * which catches every write path (including cascading deletes).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transaction } from './db.js';
import { MODULES, PUBLIC_MODULES, buildSearchText, fileRefs, sanitizeData, sanitizeTags } from './modules.js';
import { FOLDER_COLORS } from './store.js';
import { HttpError, nowIso, str } from './util.js';

export const SYNC_FOLDER_NAME = 'Bookmarks Sync';
const MARKER = 'bookmarks-sync.json';
const FORMAT = 'bookmarks-hub-sync';
const BATCH_RE = /^(\d{12})\.json$/;
const SNAPSHOT_RE = /^snapshot-(\d{12})\.json$/;
const DEVICE_RE = /^[0-9a-f]{16}$/;
const UID_RE = /^[0-9a-f]{32}$/;
const HLC_RE = /^(\d{15})-(\d{9})-([0-9a-f]{16})$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const CHANGES_PER_BATCH = 2000;

/** Synced fields of each table: field name in change records → column. */
const TABLES = {
  folders: {
    fields: {
      module: 'module', section: 'section', parent: 'parent_id', name: 'name', color: 'color',
      position: 'position', createdAt: 'created_at',
    },
    required: ['module', 'name'],
  },
  items: {
    fields: {
      module: 'module', folder: 'folder_id', title: 'title', tags: 'tags', data: 'data', position: 'position',
      createdAt: 'created_at', updatedAt: 'updated_at', deletedAt: 'deleted_at',
    },
    required: ['module'],
  },
};
for (const spec of Object.values(TABLES)) {
  spec.cols = Object.fromEntries(Object.entries(spec.fields).map(([field, col]) => [col, field]));
}

const pad = (n) => String(n).padStart(12, '0');
const newDeviceId = () => crypto.randomBytes(8).toString('hex');
const formatHlc = (ms, counter, device) => `${String(ms).padStart(15, '0')}-${String(counter).padStart(9, '0')}-${device}`;

function isoOr(value, fallback) {
  const t = Date.parse(value);
  return Number.isNaN(t) ? fallback : new Date(t).toISOString();
}

function readdirSafe(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** Write a file so readers (and sync apps) never see it half written. */
function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** The folder that holds the shared library for a folder the user picked. */
export function resolveSyncRoot(picked) {
  const abs = path.resolve(String(picked));
  if (path.basename(abs) === SYNC_FOLDER_NAME || fs.existsSync(path.join(abs, MARKER))) return abs;
  return path.join(abs, SYNC_FOLDER_NAME);
}

function checkPickedFolder(picked) {
  if (typeof picked !== 'string' || !picked.trim() || !path.isAbsolute(picked.trim())) {
    throw new HttpError(400, 'Choose a folder');
  }
  const dir = path.resolve(picked.trim());
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw new HttpError(400, `Folder not found: ${dir}`);
  }
  if (!stat.isDirectory()) throw new HttpError(400, `Not a folder: ${dir}`);
  return dir;
}

export class SyncService {
  /**
   * @param {object} opts
   * @param {import('node:sqlite').DatabaseSync} opts.db
   * @param {import('./store.js').Store} opts.store
   * @param {number} opts.userId  the account whose library is synced
   */
  constructor({
    db, store, userId, interval = 3000, compactAfter = 300, now = Date.now, deviceName = os.hostname(), log = console,
    afterImport = null,
  }) {
    this.db = db;
    /** Runs after changes from other computers were applied. */
    this.afterImport = afterImport;
    this.store = store;
    this.userId = userId;
    this.interval = interval;
    this.compactAfter = compactAfter;
    this.now = now;
    this.deviceName = str(deviceName, 100) || 'Computer';
    this.log = log;
    this.revision = 0;
    this.lastSync = null;
    this.lastError = null;
    this.timer = null;
    this.running = false;
    this.lastInfoWrite = 0;
    this.clock = { ms: 0, counter: 0 };
  }

  // ------------------------------------------------------------ bookkeeping

  meta(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM sync_meta WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setMeta(key, value) {
    if (value === null || value === undefined) this.db.prepare('DELETE FROM sync_meta WHERE key = ?').run(key);
    else this.db.prepare('INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?)').run(key, String(value));
  }

  get enabled() {
    return this.meta('enabled') === '1';
  }

  get root() {
    return this.meta('folder');
  }

  get deviceId() {
    return this.meta('device');
  }

  ownDir() {
    return path.join(this.root, 'devices', this.deviceId);
  }

  blobPath(sha) {
    return path.join(this.root, 'files', sha.slice(0, 2), sha);
  }

  // -------------------------------------------------------------- lifecycle

  start() {
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS sync_applying (x)');
    if (this.enabled) {
      this.installTriggers();
      this.loadClock();
      this.checkDeviceClash();
    }
    if (this.interval) {
      this.timer = setInterval(() => this.runOnce(), this.interval);
      this.timer.unref?.();
    }
    if (this.enabled) this.runOnce();
  }

  /** Stop the timer and send any changes that are still waiting. */
  stop() {
    clearInterval(this.timer);
    this.timer = null;
    if (this.enabled) {
      try {
        this.exportOutbox();
      } catch (err) {
        this.log.warn?.('Sync: could not send the last changes:', err.message);
      }
    }
  }

  /** One sync round: send local changes, then read the other computers'. */
  runOnce() {
    if (!this.enabled || this.running) return;
    this.running = true;
    try {
      if (!fs.existsSync(path.join(this.root, MARKER))) {
        throw new Error(`Can't reach the sync folder ${this.root}. Check that the drive or sync app is running.`);
      }
      this.exportOutbox();
      this.importAll();
      this.maybeCompact();
      this.writeDeviceInfo();
      this.lastSync = nowIso();
      this.lastError = null;
    } catch (err) {
      this.lastError = err.message;
    } finally {
      this.running = false;
    }
  }

  installTriggers() {
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS sync_applying (x)');
    const when = 'NOT EXISTS (SELECT 1 FROM temp.sync_applying)';
    for (const [tbl, spec] of Object.entries(TABLES)) {
      const changed = Object.keys(spec.cols)
        .map((c) => `(CASE WHEN OLD.${c} IS NOT NEW.${c} THEN '${c},' ELSE '' END)`)
        .join(' || ');
      this.db.exec(`
        CREATE TEMP TRIGGER IF NOT EXISTS sync_${tbl}_insert AFTER INSERT ON main.${tbl} WHEN ${when}
        BEGIN
          INSERT INTO main.sync_outbox (tbl, row_id, user_id, op) VALUES ('${tbl}', NEW.id, NEW.user_id, 'insert');
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS sync_${tbl}_update AFTER UPDATE ON main.${tbl} WHEN ${when} AND (${changed}) != ''
        BEGIN
          INSERT INTO main.sync_outbox (tbl, row_id, user_id, op, cols) VALUES ('${tbl}', NEW.id, NEW.user_id, 'update', ${changed});
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS sync_${tbl}_delete AFTER DELETE ON main.${tbl} WHEN ${when}
        BEGIN
          INSERT INTO main.sync_outbox (tbl, row_id, user_id, uid, op) VALUES ('${tbl}', OLD.id, OLD.user_id, OLD.uid, 'delete');
        END;`);
    }
  }

  removeTriggers() {
    for (const tbl of Object.keys(TABLES)) {
      for (const op of ['insert', 'update', 'delete']) this.db.exec(`DROP TRIGGER IF EXISTS temp.sync_${tbl}_${op}`);
    }
  }

  /** Run fn without recording its writes as local changes. */
  applying(fn) {
    this.db.exec('INSERT INTO temp.sync_applying VALUES (1)');
    try {
      return fn();
    } finally {
      this.db.exec('DELETE FROM temp.sync_applying');
    }
  }

  resetState() {
    for (const table of ['sync_outbox', 'sync_versions', 'sync_tombstones', 'sync_cursors', 'sync_pending', 'sync_hashes']) {
      this.db.exec(`DELETE FROM ${table}`);
    }
    for (const key of ['enabled', 'folder', 'device', 'outSeq']) this.setMeta(key, null);
  }

  /**
   * If this computer's folder holds batches it never wrote, its data folder
   * was copied to another computer that now writes as the same device.
   * Continue under a new id and read the other copy's batches from here on.
   */
  checkDeviceClash() {
    const out = Number(this.meta('outSeq', '0'));
    let max = 0;
    for (const name of readdirSafe(this.ownDir())) {
      const m = BATCH_RE.exec(name) || SNAPSHOT_RE.exec(name);
      if (m) max = Math.max(max, Number(m[1]));
    }
    if (max <= out) return;
    const old = this.deviceId;
    transaction(this.db, () => {
      this.setMeta('device', newDeviceId());
      this.setMeta('outSeq', '0');
      this.db.prepare('INSERT OR REPLACE INTO sync_cursors (device, seq) VALUES (?, ?)').run(old, out);
    });
    this.log.warn?.(`Sync: another computer is using this computer's sync id; continuing as ${this.deviceId}`);
  }

  // ------------------------------------------------------------------ clock

  loadClock() {
    const m = /^(\d+)-(\d+)$/.exec(this.meta('clock', '') || '');
    this.clock = m ? { ms: Number(m[1]), counter: Number(m[2]) } : { ms: 0, counter: 0 };
  }

  saveClock() {
    this.setMeta('clock', `${this.clock.ms}-${this.clock.counter}`);
  }

  tick() {
    const now = this.now();
    if (now > this.clock.ms) this.clock = { ms: now, counter: 0 };
    else this.clock = { ms: this.clock.ms, counter: this.clock.counter + 1 };
    return formatHlc(this.clock.ms, this.clock.counter, this.deviceId);
  }

  observe(hlc) {
    const m = HLC_RE.exec(hlc);
    if (!m) return;
    const ms = Number(m[1]);
    const counter = Number(m[2]);
    if (ms > this.clock.ms || (ms === this.clock.ms && counter > this.clock.counter)) this.clock = { ms, counter };
  }

  // ------------------------------------------------------- folder handling

  listDevices(root) {
    const dir = path.join(root, 'devices');
    return readdirSafe(dir)
      .filter((name) => DEVICE_RE.test(name))
      .map((id) => {
        let info = {};
        try {
          info = JSON.parse(fs.readFileSync(path.join(dir, id, 'info.json'), 'utf8'));
        } catch {
          // not synced yet
        }
        const hasData = readdirSafe(path.join(dir, id)).some((n) => BATCH_RE.test(n) || SNAPSHOT_RE.test(n));
        return {
          id,
          name: str(info.name, 100) || 'Unknown computer',
          lastSeen: typeof info.lastSeen === 'string' ? isoOr(info.lastSeen, null) : null,
          hasData,
        };
      });
  }

  /** Look at a folder the user picked, before turning sync on. */
  inspect(picked) {
    const root = resolveSyncRoot(checkPickedFolder(picked));
    const mine = this.enabled ? this.deviceId : null;
    const devices = this.listDevices(root).filter((d) => d.id !== mine);
    return { root, devices, hasLibrary: devices.some((d) => d.hasData) };
  }

  /**
   * Turn sync on with the folder the user picked.
   * mode (only needed when the folder already holds a library):
   *   'replace' — this computer's library is replaced by the shared one
   *   'merge'   — this computer's items are added to the shared library
   */
  enable(picked, mode = null) {
    const root = resolveSyncRoot(checkPickedFolder(picked));
    const markerFile = path.join(root, MARKER);
    if (fs.existsSync(markerFile)) {
      let marker = null;
      try {
        marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
      } catch {
        // unreadable: treat as foreign
      }
      if (!marker || marker.format !== FORMAT) throw new HttpError(400, 'That folder is used by something else');
    }
    if (this.enabled) this.disable();
    const devices = this.listDevices(root);
    const hasLibrary = devices.some((d) => d.hasData);
    if (hasLibrary && !['merge', 'replace'].includes(mode)) {
      throw new HttpError(409, 'This folder already holds a shared library. Choose whether to combine or replace.');
    }
    fs.mkdirSync(path.join(root, 'devices'), { recursive: true });
    fs.mkdirSync(path.join(root, 'files'), { recursive: true });
    if (!fs.existsSync(markerFile)) {
      writeFileAtomic(markerFile, JSON.stringify({
        format: FORMAT,
        version: 1,
        createdAt: nowIso(),
        about: 'Shared library of the Bookmarks desktop app. Each computer writes only its own folder in devices/. Do not edit these files.',
      }, null, 2));
    }

    transaction(this.db, () => {
      this.resetState();
      this.setMeta('device', newDeviceId());
      this.setMeta('folder', root);
      this.setMeta('outSeq', '0');
      if (hasLibrary && mode === 'replace') this.applying(() => this.wipeLocalLibrary());
      this.setMeta('enabled', '1');
    });
    this.loadClock();
    this.installTriggers();
    this.writeDeviceInfo(true);
    if (hasLibrary) this.importAll();
    // Send everything this computer has that the shared library doesn't.
    this.queueRows(hasLibrary ? 'unsynced' : 'all');
    this.runOnce();
    return this.status();
  }

  /** Stop syncing. The shared folder is left as it is. */
  disable() {
    if (this.enabled) {
      try {
        this.exportOutbox();
      } catch {
        // the folder may be gone; nothing more to do
      }
    }
    this.removeTriggers();
    transaction(this.db, () => this.resetState());
    this.lastSync = null;
    this.lastError = null;
    return this.status();
  }

  wipeLocalLibrary() {
    const files = this.db.prepare(`SELECT * FROM files WHERE user_id = ? AND kind != 'avatar'`).all(this.userId);
    this.db.prepare('DELETE FROM items WHERE user_id = ?').run(this.userId);
    this.db.prepare('DELETE FROM folders WHERE user_id = ?').run(this.userId);
    for (const file of files) this.store.deleteFile(file);
  }

  queueRows(which) {
    for (const tbl of Object.keys(TABLES)) {
      const unsynced = which === 'all' ? '' : `AND uid NOT IN (SELECT uid FROM sync_versions WHERE tbl = '${tbl}')`;
      this.db
        .prepare(
          `INSERT INTO sync_outbox (tbl, row_id, user_id, op)
           SELECT '${tbl}', id, user_id, 'insert' FROM ${tbl} WHERE user_id = ? ${unsynced} ORDER BY id`,
        )
        .run(this.userId);
    }
  }

  writeDeviceInfo(force = false) {
    if (!force && this.now() - this.lastInfoWrite < 10 * 60_000) return;
    try {
      writeFileAtomic(path.join(this.ownDir(), 'info.json'), JSON.stringify({
        name: this.deviceName,
        app: 'Bookmarks',
        lastSeen: nowIso(),
      }, null, 2));
      this.lastInfoWrite = this.now();
    } catch {
      // a sync app may hold the file open; try again later
    }
  }

  status() {
    const enabled = this.enabled;
    const count = (table) => this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    return {
      enabled,
      folder: enabled ? this.root : null,
      deviceName: this.deviceName,
      devices: enabled
        ? this.listDevices(this.root).map(({ hasData, ...d }) => ({ ...d, me: d.id === this.deviceId }))
        : [],
      lastSync: this.lastSync,
      lastError: this.lastError,
      unsent: enabled ? count('sync_outbox') : 0,
      waiting: enabled ? count('sync_pending') : 0,
      revision: this.revision,
    };
  }

  // ----------------------------------------------------------------- export

  /** Write the recorded local changes to this computer's folder. */
  exportOutbox() {
    let total = 0;
    for (;;) {
      const rows = this.db.prepare('SELECT * FROM sync_outbox ORDER BY seq LIMIT 20000').all();
      if (!rows.length) return total;
      const maxSeq = rows[rows.length - 1].seq;
      const changes = this.buildChanges(rows);
      for (let i = 0; i < changes.length; i += CHANGES_PER_BATCH) {
        this.writeBatch(changes.slice(i, i + CHANGES_PER_BATCH));
      }
      transaction(this.db, () => {
        this.recordExported(changes);
        this.db.prepare('DELETE FROM sync_outbox WHERE seq <= ?').run(maxSeq);
        this.saveClock();
      });
      total += changes.length;
    }
  }

  buildChanges(rows) {
    const groups = new Map();
    for (const r of rows) {
      if (r.user_id !== this.userId || !TABLES[r.tbl]) continue;
      const del = r.op === 'delete';
      const key = del ? `${r.tbl}|uid|${r.uid}` : `${r.tbl}|row|${r.row_id}`;
      let g = groups.get(key);
      if (!g) {
        g = { tbl: r.tbl, del, rowId: r.row_id, uid: r.uid, all: false, cols: new Set() };
        groups.set(key, g);
      }
      if (r.op === 'insert') g.all = true;
      for (const c of r.cols.split(',')) if (c) g.cols.add(c);
    }
    // Folders before the items that may be in them; deletions last, children first.
    const rank = (g) => (g.del ? (g.tbl === 'items' ? 2 : 3) : g.tbl === 'folders' ? 0 : 1);
    const ordered = [...groups.values()].map((g, i) => [g, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]);

    const changes = [];
    for (const [g] of ordered) {
      if (g.del) {
        if (g.uid) changes.push({ t: g.tbl, u: g.uid, h: this.tick(), d: 1 });
        continue;
      }
      const row = this.db.prepare(`SELECT * FROM ${g.tbl} WHERE id = ? AND user_id = ?`).get(g.rowId, this.userId);
      if (!row || !row.uid) continue;
      const spec = TABLES[g.tbl];
      const cols = g.all ? Object.keys(spec.cols) : [...g.cols].filter((c) => c in spec.cols);
      if (!cols.length) continue;
      if (!cols.includes('module')) cols.unshift('module');
      const f = {};
      for (const col of cols) f[spec.cols[col]] = this.exportValue(col, row);
      const change = { t: g.tbl, u: row.uid, h: this.tick(), f };
      if (g.tbl === 'items' && 'data' in f) change.files = this.exportFiles(row.module, f.data);
      changes.push(change);
    }
    return changes;
  }

  exportValue(col, row) {
    const value = row[col];
    if (col === 'parent_id' || col === 'folder_id') {
      if (value === null || value === undefined) return null;
      return this.db.prepare('SELECT uid FROM folders WHERE id = ?').get(value)?.uid ?? null;
    }
    if (col === 'tags' || col === 'data') return JSON.parse(value);
    return value;
  }

  /** Copy an item's files into the shared folder and describe them. */
  exportFiles(module, data) {
    const out = {};
    for (const id of fileRefs(module, data)) {
      const file = this.db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(String(id), this.userId);
      if (!file) continue;
      const local = this.store.filePath(file);
      let sha = this.db.prepare('SELECT sha FROM sync_hashes WHERE file_id = ?').get(file.id)?.sha;
      if (!sha) {
        if (!fs.existsSync(local)) continue;
        sha = sha256File(local);
        this.db.prepare('INSERT OR REPLACE INTO sync_hashes (file_id, sha) VALUES (?, ?)').run(file.id, sha);
      }
      const blob = this.blobPath(sha);
      let present = false;
      try {
        present = fs.statSync(blob).size === file.size;
      } catch {
        // not copied yet
      }
      if (!present) {
        fs.mkdirSync(path.dirname(blob), { recursive: true });
        const tmp = `${blob}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        fs.copyFileSync(local, tmp);
        fs.renameSync(tmp, blob);
      }
      out[file.id] = { name: file.filename, mime: file.mime, size: file.size, sha };
    }
    return out;
  }

  nextSeq() {
    let max = Number(this.meta('outSeq', '0'));
    for (const name of readdirSafe(this.ownDir())) {
      const m = BATCH_RE.exec(name) || SNAPSHOT_RE.exec(name);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return max + 1;
  }

  writeBatch(changes) {
    const seq = this.nextSeq();
    const body = { format: FORMAT, version: 1, device: this.deviceId, seq, createdAt: nowIso(), changes };
    writeFileAtomic(path.join(this.ownDir(), `${pad(seq)}.json`), JSON.stringify(body));
    this.setMeta('outSeq', seq);
  }

  recordExported(changes) {
    const setVersion = this.db.prepare(
      `INSERT INTO sync_versions (tbl, uid, col, hlc) VALUES (?, ?, ?, ?)
       ON CONFLICT (tbl, uid, col) DO UPDATE SET hlc = excluded.hlc`,
    );
    for (const ch of changes) {
      if (ch.d) {
        this.db.prepare('INSERT OR REPLACE INTO sync_tombstones (tbl, uid, hlc) VALUES (?, ?, ?)').run(ch.t, ch.u, ch.h);
        this.db.prepare('DELETE FROM sync_versions WHERE tbl = ? AND uid = ?').run(ch.t, ch.u);
      } else {
        for (const field of Object.keys(ch.f)) setVersion.run(ch.t, ch.u, field, ch.h);
      }
    }
  }

  // ----------------------------------------------------------------- import

  /** Read and apply what the other computers wrote since the last round. */
  importAll() {
    let applied = 0;
    for (const id of readdirSafe(path.join(this.root, 'devices'))) {
      if (DEVICE_RE.test(id) && id !== this.deviceId) applied += this.importDevice(id);
    }
    applied += this.retryPending();
    if (applied) {
      transaction(this.db, () => this.applying(() => this.fixFolderCycles()));
      this.saveClock();
      this.revision += 1;
      try {
        this.afterImport?.();
      } catch (err) {
        this.log.error?.('After import:', err);
      }
    }
    return applied;
  }

  importDevice(device) {
    const dir = path.join(this.root, 'devices', device);
    const names = readdirSafe(dir);
    const batches = new Set();
    const snapshots = [];
    for (const name of names) {
      let m = BATCH_RE.exec(name);
      if (m) batches.add(Number(m[1]));
      m = SNAPSHOT_RE.exec(name);
      if (m) snapshots.push(Number(m[1]));
    }
    let cursor = this.db.prepare('SELECT seq FROM sync_cursors WHERE device = ?').get(device)?.seq ?? 0;
    let applied = 0;
    for (;;) {
      let seq;
      let file;
      if (batches.has(cursor + 1)) {
        seq = cursor + 1;
        file = path.join(dir, `${pad(seq)}.json`);
      } else {
        // Earlier batches were compacted into a snapshot (or haven't arrived yet).
        const newer = snapshots.filter((s) => s > cursor);
        if (!newer.length) break;
        seq = Math.max(...newer);
        file = path.join(dir, `snapshot-${pad(seq)}.json`);
      }
      const n = this.applyFile(device, file, seq);
      if (n === null) break;
      applied += n;
      cursor = seq;
    }
    return applied;
  }

  /** Apply one batch or snapshot file. Returns null if it can't be read yet. */
  applyFile(device, file, seq) {
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null; // still downloading or locked by the sync app; try again next round
    }
    const changes = doc && doc.format === FORMAT && Array.isArray(doc.changes) ? doc.changes : [];
    let applied = 0;
    transaction(this.db, () => this.applying(() => {
      for (const ch of changes) {
        const result = this.applySafely(ch);
        if (result === 'defer') this.db.prepare('INSERT INTO sync_pending (change) VALUES (?)').run(JSON.stringify(ch));
        else if (result === 'done') applied += 1;
      }
      this.db.prepare('INSERT OR REPLACE INTO sync_cursors (device, seq) VALUES (?, ?)').run(device, seq);
    }));
    return applied;
  }

  /** Changes that referred to something not here yet: try them again. */
  retryPending() {
    let total = 0;
    for (;;) {
      const rows = this.db.prepare('SELECT id, change FROM sync_pending ORDER BY id').all();
      if (!rows.length) return total;
      let progress = 0;
      transaction(this.db, () => this.applying(() => {
        for (const row of rows) {
          let ch;
          try {
            ch = JSON.parse(row.change);
          } catch {
            ch = null;
          }
          const result = ch ? this.applySafely(ch) : 'skip';
          if (result !== 'defer') {
            this.db.prepare('DELETE FROM sync_pending WHERE id = ?').run(row.id);
            progress += 1;
          }
        }
      }));
      total += progress;
      if (!progress) return total;
    }
  }

  /** Apply one change; a change that fails is skipped without touching anything. */
  applySafely(ch) {
    this.db.exec('SAVEPOINT sync_change');
    try {
      const result = this.applyChange(ch);
      this.db.exec('RELEASE sync_change');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK TO sync_change');
      this.db.exec('RELEASE sync_change');
      this.log.warn?.('Sync: skipped a change that could not be applied:', err.message);
      return 'skip';
    }
  }

  /** @returns {'done'|'defer'|'skip'} */
  applyChange(ch) {
    if (!ch || typeof ch !== 'object') return 'skip';
    const spec = TABLES[ch.t];
    if (!spec || typeof ch.u !== 'string' || !UID_RE.test(ch.u) || !HLC_RE.test(ch.h)) return 'skip';
    this.observe(ch.h);
    if (ch.d) return this.applyDelete(ch);
    if (this.db.prepare('SELECT 1 FROM sync_tombstones WHERE tbl = ? AND uid = ?').get(ch.t, ch.u)) return 'done';
    if (!ch.f || typeof ch.f !== 'object') return 'skip';

    const row = this.db.prepare(`SELECT * FROM ${ch.t} WHERE uid = ?`).get(ch.u);
    if (row && row.user_id !== this.userId) return 'skip';
    const versions = new Map(
      this.db.prepare('SELECT col, hlc FROM sync_versions WHERE tbl = ? AND uid = ?').all(ch.t, ch.u).map((r) => [r.col, r.hlc]),
    );
    // Fields of this change that are newer than what we have.
    const fresh = new Map();
    for (const [field, value] of Object.entries(ch.f)) {
      if (!(field in spec.fields)) continue;
      const hlc = ch.fh && HLC_RE.test(ch.fh[field]) ? ch.fh[field] : ch.h;
      this.observe(hlc);
      const current = versions.get(field);
      if (current && current >= hlc) continue;
      if (row && field === 'module') continue; // never changes
      fresh.set(field, { value, hlc });
    }
    if (!fresh.size) return 'done';
    if (!row && spec.required.some((field) => !fresh.has(field))) return 'defer';

    const module = row ? row.module : fresh.get('module').value;
    if (!MODULES[module]) return 'skip';
    const vals = {};
    for (const [field, { value }] of fresh) {
      const col = spec.fields[field];
      if (col === 'parent_id' || col === 'folder_id') {
        if (value === null || value === undefined) {
          vals[col] = null;
          continue;
        }
        const ref = this.db.prepare('SELECT id, module, user_id FROM folders WHERE uid = ?').get(String(value));
        if (ref) {
          vals[col] = ref.user_id === this.userId && ref.module === module && !(row && ref.id === row.id) ? ref.id : null;
        } else if (this.db.prepare(`SELECT 1 FROM sync_tombstones WHERE tbl = 'folders' AND uid = ?`).get(String(value))) {
          vals[col] = null; // the folder was deleted: the item lands at the top level
        } else {
          return 'defer'; // the folder hasn't arrived yet
        }
        continue;
      }
      vals[col] = this.cleanValue(field, value, module);
    }
    if (ch.t === 'folders' && vals.section === 'public' && !PUBLIC_MODULES.has(module)) vals.section = 'private';

    // Files must be here before the item can point at them.
    if ('data' in vals) {
      for (const id of fileRefs(module, JSON.parse(vals.data))) {
        if (this.ensureLocalFile(String(id), ch.files && ch.files[id]) === 'defer') return 'defer';
      }
    }

    let id;
    if (row) {
      id = row.id;
      const cols = Object.keys(vals);
      if (cols.length) {
        this.db.prepare(`UPDATE ${ch.t} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(vals), id);
      }
    } else {
      const ts = nowIso();
      const base = ch.t === 'folders'
        ? { user_id: this.userId, uid: ch.u, module, section: 'private', parent_id: null, name: 'Untitled', color: '', position: 0, created_at: ts }
        : {
          user_id: this.userId, uid: ch.u, module, folder_id: null, title: '', tags: '[]', data: '{}', search_text: '',
          position: 0, created_at: ts, updated_at: ts, deleted_at: null,
        };
      Object.assign(base, vals);
      const cols = Object.keys(base);
      id = Number(this.db.prepare(`INSERT INTO ${ch.t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(...Object.values(base)).lastInsertRowid);
    }

    if (ch.t === 'items') {
      const item = this.db.prepare('SELECT * FROM items WHERE id = ?').get(id);
      const tags = JSON.parse(item.tags);
      const data = JSON.parse(item.data);
      this.db.prepare('UPDATE items SET search_text = ? WHERE id = ?').run(buildSearchText(item.module, item.title, tags, data), id);
      if ('data' in vals) this.store.syncItemFiles(this.userId, id, fileRefs(item.module, data));
    }
    const setVersion = this.db.prepare(
      `INSERT INTO sync_versions (tbl, uid, col, hlc) VALUES (?, ?, ?, ?)
       ON CONFLICT (tbl, uid, col) DO UPDATE SET hlc = excluded.hlc`,
    );
    for (const [field, { hlc }] of fresh) setVersion.run(ch.t, ch.u, field, hlc);
    return 'done';
  }

  cleanValue(field, value, module) {
    switch (field) {
      case 'module': return module;
      case 'section': return value === 'public' ? 'public' : 'private';
      case 'name': return str(value, 200).trim() || 'Untitled';
      case 'color': return FOLDER_COLORS.includes(value) ? value : '';
      case 'position': {
        const n = Number(value);
        return Number.isFinite(n) ? n : 0;
      }
      case 'title': return str(value, 500);
      case 'tags': return JSON.stringify(sanitizeTags(value));
      case 'data': {
        const data = sanitizeData(module, value && typeof value === 'object' && !Array.isArray(value) ? value : {});
        for (const key of Object.keys(data)) if (data[key] === null) delete data[key];
        return JSON.stringify(data);
      }
      case 'createdAt':
      case 'updatedAt': return isoOr(value, nowIso());
      case 'deletedAt': return value === null || value === undefined ? null : isoOr(value, nowIso());
      default: throw new Error(`Unknown field ${field}`);
    }
  }

  /** Make sure a file an item refers to exists locally, copying it from the shared folder. */
  ensureLocalFile(id, meta) {
    if (this.db.prepare('SELECT 1 FROM files WHERE id = ?').get(id)) return 'ok';
    if (!meta || !SHA_RE.test(meta.sha) || !Number.isSafeInteger(meta.size) || meta.size < 0) return 'missing';
    const blob = this.blobPath(meta.sha);
    try {
      if (fs.statSync(blob).size !== meta.size) return 'defer'; // still downloading
    } catch {
      return 'defer';
    }
    const file = {
      id, user_id: this.userId, item_id: null, kind: 'item', filename: str(meta.name, 255) || 'file',
      mime: str(meta.mime, 255) || 'application/octet-stream', size: meta.size, created_at: nowIso(),
    };
    const dest = this.store.filePath(file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(blob, dest);
    this.db
      .prepare(
        `INSERT INTO files (id, user_id, item_id, kind, filename, mime, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(file.id, file.user_id, null, file.kind, file.filename, file.mime, file.size, file.created_at);
    this.db.prepare('INSERT OR REPLACE INTO sync_hashes (file_id, sha) VALUES (?, ?)').run(id, meta.sha);
    return 'ok';
  }

  applyDelete(ch) {
    const known = this.db.prepare('SELECT hlc FROM sync_tombstones WHERE tbl = ? AND uid = ?').get(ch.t, ch.u);
    if (!known || known.hlc < ch.h) {
      this.db.prepare('INSERT OR REPLACE INTO sync_tombstones (tbl, uid, hlc) VALUES (?, ?, ?)').run(ch.t, ch.u, ch.h);
    }
    this.db.prepare('DELETE FROM sync_versions WHERE tbl = ? AND uid = ?').run(ch.t, ch.u);
    const row = this.db.prepare(`SELECT * FROM ${ch.t} WHERE uid = ? AND user_id = ?`).get(ch.u, this.userId);
    if (!row) return 'done';
    if (ch.t === 'folders') {
      // Anything still inside was added elsewhere after the deletion: keep it, at the top level.
      this.db.prepare('UPDATE folders SET parent_id = NULL WHERE parent_id = ?').run(row.id);
      this.db.prepare('UPDATE items SET folder_id = NULL WHERE folder_id = ?').run(row.id);
      this.db.prepare('DELETE FROM folders WHERE id = ?').run(row.id);
    } else {
      const files = this.db.prepare('SELECT * FROM files WHERE item_id = ?').all(row.id);
      this.db.prepare('DELETE FROM items WHERE id = ?').run(row.id);
      for (const file of files) this.store.deleteFile(file);
    }
    return 'done';
  }

  /**
   * Two computers can each move a folder into the other at the same time.
   * Every computer ends up with the same loop, so breaking it at the same
   * folder everywhere keeps them in agreement.
   */
  fixFolderCycles() {
    const rows = this.db.prepare('SELECT id, uid, parent_id FROM folders WHERE user_id = ?').all(this.userId);
    const parent = new Map(rows.map((r) => [r.id, r.parent_id]));
    const uid = new Map(rows.map((r) => [r.id, r.uid]));
    const settled = new Set();
    for (const r of rows) {
      const trail = [];
      const onTrail = new Set();
      let cur = r.id;
      while (cur !== null && cur !== undefined && !settled.has(cur) && !onTrail.has(cur)) {
        trail.push(cur);
        onTrail.add(cur);
        cur = parent.get(cur) ?? null;
      }
      if (cur !== null && onTrail.has(cur)) {
        const loop = trail.slice(trail.indexOf(cur));
        const at = loop.reduce((a, b) => (uid.get(a) > uid.get(b) ? a : b));
        this.db.prepare('UPDATE folders SET parent_id = NULL WHERE id = ?').run(at);
        parent.set(at, null);
      }
      for (const id of trail) settled.add(id);
    }
  }

  // ------------------------------------------------------------- compaction

  /** Replace this computer's many batch files with one snapshot. */
  maybeCompact() {
    const batches = readdirSafe(this.ownDir()).filter((n) => BATCH_RE.test(n));
    if (batches.length < this.compactAfter) return false;
    this.writeSnapshot();
    return true;
  }

  writeSnapshot() {
    const seq = Number(this.meta('outSeq', '0'));
    if (!seq) return;
    const mine = `%-${this.deviceId}`;
    const upserts = [];
    const deletes = [];
    for (const [tbl, spec] of Object.entries(TABLES)) {
      const byUid = new Map();
      for (const v of this.db.prepare('SELECT uid, col, hlc FROM sync_versions WHERE tbl = ? AND hlc LIKE ?').all(tbl, mine)) {
        if (!byUid.has(v.uid)) byUid.set(v.uid, {});
        byUid.get(v.uid)[v.col] = v.hlc;
      }
      for (const [uid, fh] of byUid) {
        const row = this.db.prepare(`SELECT * FROM ${tbl} WHERE uid = ? AND user_id = ?`).get(uid, this.userId);
        if (!row) continue;
        const f = { module: row.module };
        for (const field of Object.keys(fh)) if (field in spec.fields) f[field] = this.exportValue(spec.fields[field], row);
        const change = { t: tbl, u: uid, h: Object.values(fh).sort().pop(), fh, f };
        if (tbl === 'items' && 'data' in fh) change.files = this.exportFiles(row.module, f.data);
        upserts.push(change);
      }
      for (const t of this.db.prepare('SELECT uid, hlc FROM sync_tombstones WHERE tbl = ? AND hlc LIKE ?').all(tbl, mine)) {
        deletes.push({ t: tbl, u: t.uid, h: t.hlc, d: 1 });
      }
    }
    const body = {
      format: FORMAT, version: 1, device: this.deviceId, seq, snapshot: true, createdAt: nowIso(),
      changes: [...upserts, ...deletes.reverse()],
    };
    const dir = this.ownDir();
    writeFileAtomic(path.join(dir, `snapshot-${pad(seq)}.json`), JSON.stringify(body));
    for (const name of readdirSafe(dir)) {
      const m = BATCH_RE.exec(name) || SNAPSHOT_RE.exec(name);
      if (m && Number(m[1]) <= seq && name !== `snapshot-${pad(seq)}.json`) {
        try {
          fs.rmSync(path.join(dir, name), { force: true });
        } catch {
          // held open by the sync app; removed next time
        }
      }
    }
  }
}
