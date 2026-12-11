import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS = [
  // v1 — initial schema
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    settings TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  CREATE TABLE folders (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    module TEXT NOT NULL,
    section TEXT NOT NULL DEFAULT 'private',
    parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '',
    position REAL NOT NULL DEFAULT 0,
    collapsed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX folders_user_module ON folders(user_id, module);
  CREATE INDEX folders_parent ON folders(parent_id);

  CREATE TABLE items (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    module TEXT NOT NULL,
    folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
    title TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    data TEXT NOT NULL DEFAULT '{}',
    search_text TEXT NOT NULL DEFAULT '',
    position REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  );
  CREATE INDEX items_user_module_folder ON items(user_id, module, folder_id);
  CREATE INDEX items_deleted ON items(user_id, deleted_at);

  CREATE TABLE files (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
    kind TEXT NOT NULL DEFAULT 'temp',
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX files_item ON files(item_id);
  CREATE INDEX files_user ON files(user_id);
  `,
  // v2 — global ids and bookkeeping for syncing between computers (server/sync.js)
  `
  ALTER TABLE folders ADD COLUMN uid TEXT;
  ALTER TABLE items ADD COLUMN uid TEXT;
  UPDATE folders SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL;
  UPDATE items SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL;
  CREATE UNIQUE INDEX folders_uid ON folders(uid);
  CREATE UNIQUE INDEX items_uid ON items(uid);
  CREATE TRIGGER folders_new_uid AFTER INSERT ON folders WHEN NEW.uid IS NULL
    BEGIN UPDATE folders SET uid = lower(hex(randomblob(16))) WHERE id = NEW.id; END;
  CREATE TRIGGER items_new_uid AFTER INSERT ON items WHEN NEW.uid IS NULL
    BEGIN UPDATE items SET uid = lower(hex(randomblob(16))) WHERE id = NEW.id; END;

  CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE sync_outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    tbl TEXT NOT NULL,
    row_id INTEGER,
    user_id INTEGER,
    uid TEXT,
    op TEXT NOT NULL,
    cols TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE sync_versions (
    tbl TEXT NOT NULL, uid TEXT NOT NULL, col TEXT NOT NULL, hlc TEXT NOT NULL,
    PRIMARY KEY (tbl, uid, col)
  ) WITHOUT ROWID;
  CREATE TABLE sync_tombstones (
    tbl TEXT NOT NULL, uid TEXT NOT NULL, hlc TEXT NOT NULL,
    PRIMARY KEY (tbl, uid)
  ) WITHOUT ROWID;
  CREATE TABLE sync_cursors (device TEXT PRIMARY KEY, seq INTEGER NOT NULL);
  CREATE TABLE sync_pending (id INTEGER PRIMARY KEY, change TEXT NOT NULL);
  CREATE TABLE sync_hashes (file_id TEXT PRIMARY KEY, sha TEXT NOT NULL);
  `,
  // v3: what a session belongs to. 'web' (signed in with a password), or in
  // the desktop app 'app' (its own window) or 'browser' (opened from the app).
  `
  ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'web';
  `,
];

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'files'), { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db) {
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  for (let v = version; v < MIGRATIONS.length; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

/** Run fn inside a transaction (nested calls join the outer transaction). */
export function transaction(db, fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
