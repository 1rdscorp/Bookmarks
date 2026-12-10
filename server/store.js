import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { transaction } from './db.js';
import {
  MODULES, PUBLIC_MODULES, assertModule, buildSearchText, fileRefs, mergeData, sanitizeData, sanitizeTags,
} from './modules.js';
import { HttpError, nowIso, str, toInt } from './util.js';

export const FOLDER_COLORS = ['', 'yellow', 'orange', 'red', 'pink', 'purple', 'blue', 'teal', 'green', 'gray'];

export function rowToItem(row) {
  return {
    id: row.id,
    module: row.module,
    folderId: row.folder_id,
    title: row.title,
    tags: JSON.parse(row.tags),
    data: JSON.parse(row.data),
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

export function rowToFolder(row) {
  return {
    id: row.id,
    module: row.module,
    section: row.section,
    parentId: row.parent_id,
    name: row.name,
    color: row.color,
    position: row.position,
    collapsed: Boolean(row.collapsed),
  };
}

export class Store {
  constructor(db, config) {
    this.db = db;
    this.config = config;
    this.filesDir = path.join(config.dataDir, 'files');
  }

  tx(fn) {
    return transaction(this.db, fn);
  }

  // ---------------------------------------------------------------- folders

  listFolders(userId, module) {
    return this.db
      .prepare('SELECT * FROM folders WHERE user_id = ? AND module = ? ORDER BY position, id')
      .all(userId, module)
      .map(rowToFolder);
  }

  getFolder(userId, id) {
    const row = this.db.prepare('SELECT * FROM folders WHERE id = ? AND user_id = ?').get(id, userId);
    if (!row) throw new HttpError(404, 'Folder not found');
    return rowToFolder(row);
  }

  /** Validate that folderId (or null = module root) can hold items of `module`. */
  resolveFolderId(userId, module, folderId) {
    const id = toInt(folderId);
    if (id === null) return null;
    const folder = this.getFolder(userId, id);
    if (folder.module !== module) throw new HttpError(400, 'Folder belongs to another module');
    return id;
  }

  /** All descendant folder ids of `folderId`, including itself. */
  subtreeIds(userId, folderId) {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM folders WHERE id = ? AND user_id = ?
           UNION ALL
           SELECT f.id FROM folders f JOIN tree t ON f.parent_id = t.id
         ) SELECT id FROM tree`,
      )
      .all(folderId, userId);
    return rows.map((r) => r.id);
  }

  nextFolderPosition(userId, module, parentId, section) {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM folders
          WHERE user_id = ? AND module = ? AND parent_id IS ? AND section = ?`,
      )
      .get(userId, module, parentId, section);
    return row.pos;
  }

  createFolder(userId, { module, parentId = null, name, color = '', section = 'private' }) {
    assertModule(module);
    const cleanName = str(name, 200).trim();
    if (!cleanName) throw new HttpError(400, 'Folder name is required');
    let parent = null;
    if (toInt(parentId) !== null) {
      parent = this.getFolder(userId, toInt(parentId));
      if (parent.module !== module) throw new HttpError(400, 'Parent folder belongs to another module');
    }
    let sec = parent ? parent.section : section === 'public' ? 'public' : 'private';
    if (sec === 'public' && !PUBLIC_MODULES.has(module)) sec = 'private';
    const pid = parent ? parent.id : null;
    const info = this.db
      .prepare(
        `INSERT INTO folders (user_id, module, section, parent_id, name, color, position, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, module, sec, pid, cleanName, FOLDER_COLORS.includes(color) ? color : '',
        this.nextFolderPosition(userId, module, pid, sec), nowIso());
    return this.getFolder(userId, Number(info.lastInsertRowid));
  }

  updateFolder(userId, id, patch) {
    const folder = this.getFolder(userId, id);
    return this.tx(() => {
      if (patch.name !== undefined) {
        const name = str(patch.name, 200).trim();
        if (!name) throw new HttpError(400, 'Folder name is required');
        this.db.prepare('UPDATE folders SET name = ? WHERE id = ?').run(name, id);
      }
      if (patch.color !== undefined) {
        const color = FOLDER_COLORS.includes(patch.color) ? patch.color : '';
        this.db.prepare('UPDATE folders SET color = ? WHERE id = ?').run(color, id);
      }
      if (patch.collapsed !== undefined) {
        this.db.prepare('UPDATE folders SET collapsed = ? WHERE id = ?').run(patch.collapsed ? 1 : 0, id);
      }
      if ('parentId' in patch || 'index' in patch || 'section' in patch) {
        this.moveFolder(userId, folder, patch);
      }
      return this.getFolder(userId, id);
    });
  }

  /** Move a folder under a new parent / section and place it at `index` among its siblings. */
  moveFolder(userId, folder, { parentId = folder.parentId, index, section }) {
    let newParent = null;
    const pid = toInt(parentId);
    if (pid !== null) {
      newParent = this.getFolder(userId, pid);
      if (newParent.module !== folder.module) throw new HttpError(400, 'Cannot move a folder into another module');
      if (this.subtreeIds(userId, folder.id).includes(newParent.id)) {
        throw new HttpError(400, 'Cannot move a folder into itself');
      }
    }
    let sec = folder.section;
    if (newParent) sec = newParent.section;
    else if (section) sec = section === 'public' ? 'public' : 'private';
    if (sec === 'public' && !PUBLIC_MODULES.has(folder.module)) sec = 'private';

    const siblings = this.db
      .prepare(
        `SELECT id FROM folders WHERE user_id = ? AND module = ? AND parent_id IS ? AND section = ? AND id != ?
          ORDER BY position, id`,
      )
      .all(userId, folder.module, newParent ? newParent.id : null, sec, folder.id)
      .map((r) => r.id);
    const at = Number.isInteger(index) ? Math.max(0, Math.min(index, siblings.length)) : siblings.length;
    siblings.splice(at, 0, folder.id);

    this.db.prepare('UPDATE folders SET parent_id = ? WHERE id = ?').run(newParent ? newParent.id : null, folder.id);
    const setPos = this.db.prepare('UPDATE folders SET position = ? WHERE id = ?');
    siblings.forEach((id, i) => setPos.run(i, id));
    if (sec !== folder.section) {
      const setSection = this.db.prepare('UPDATE folders SET section = ? WHERE id = ?');
      for (const id of this.subtreeIds(userId, folder.id)) setSection.run(sec, id);
    }
  }

  /** Delete a folder and its subfolders; their items are moved to the trash. */
  deleteFolder(userId, id) {
    const folder = this.getFolder(userId, id);
    return this.tx(() => {
      const ids = this.subtreeIds(userId, id);
      const marks = ids.map(() => '?').join(',');
      const trashed = this.db
        .prepare(
          `UPDATE items SET deleted_at = ?, folder_id = NULL
            WHERE user_id = ? AND deleted_at IS NULL AND folder_id IN (${marks})`,
        )
        .run(nowIso(), userId, ...ids).changes;
      this.db.prepare(`UPDATE items SET folder_id = NULL WHERE user_id = ? AND folder_id IN (${marks})`).run(userId, ...ids);
      this.db.prepare('DELETE FROM folders WHERE id = ? AND user_id = ?').run(id, userId);
      return { deletedFolders: ids.length, trashedItems: trashed, module: folder.module };
    });
  }

  // ------------------------------------------------------------------ items

  getItem(userId, id) {
    const row = this.db.prepare('SELECT * FROM items WHERE id = ? AND user_id = ?').get(toInt(id), userId);
    if (!row) throw new HttpError(404, 'Item not found');
    return rowToItem(row);
  }

  nextItemPosition(userId, module, folderId) {
    return this.db
      .prepare(
        `SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM items
          WHERE user_id = ? AND module = ? AND folder_id IS ? AND deleted_at IS NULL`,
      )
      .get(userId, module, folderId).pos;
  }

  createItem(userId, input) {
    const module = assertModule(input.module);
    const folderId = this.resolveFolderId(userId, module, input.folderId);
    const data = mergeData(module, {}, input.data || {});
    const tags = sanitizeTags(input.tags);
    const title = str(input.title, 500).trim();
    const ts = nowIso();
    return this.tx(() => {
      const info = this.db
        .prepare(
          `INSERT INTO items (user_id, module, folder_id, title, tags, data, search_text, position, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(userId, module, folderId, title, JSON.stringify(tags), JSON.stringify(data),
          buildSearchText(module, title, tags, data), this.nextItemPosition(userId, module, folderId),
          input.createdAt && !Number.isNaN(Date.parse(input.createdAt)) ? new Date(input.createdAt).toISOString() : ts, ts);
      const id = Number(info.lastInsertRowid);
      this.syncItemFiles(userId, id, fileRefs(module, data));
      return this.getItem(userId, id);
    });
  }

  updateItem(userId, id, patch) {
    const item = this.getItem(userId, id);
    return this.tx(() => {
      const title = patch.title !== undefined ? str(patch.title, 500).trim() : item.title;
      const tags = patch.tags !== undefined ? sanitizeTags(patch.tags) : item.tags;
      const data = patch.data !== undefined ? mergeData(item.module, item.data, patch.data) : item.data;
      let folderId = item.folderId;
      let position = item.position;
      if ('folderId' in patch) {
        folderId = this.resolveFolderId(userId, item.module, patch.folderId);
        if (folderId !== item.folderId) position = this.nextItemPosition(userId, item.module, folderId);
      }
      this.db
        .prepare(
          `UPDATE items SET title = ?, tags = ?, data = ?, search_text = ?, folder_id = ?, position = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(title, JSON.stringify(tags), JSON.stringify(data), buildSearchText(item.module, title, tags, data),
          folderId, position, nowIso(), item.id);
      if (patch.data !== undefined) this.syncItemFiles(userId, item.id, fileRefs(item.module, data));
      return this.getItem(userId, item.id);
    });
  }

  /** Bump visit statistics without touching updated_at. */
  recordVisit(userId, id) {
    const item = this.getItem(userId, id);
    const data = { ...item.data, visits: (item.data.visits || 0) + 1, lastVisited: nowIso() };
    this.db.prepare('UPDATE items SET data = ? WHERE id = ?').run(JSON.stringify(data), item.id);
    return { ...item, data };
  }

  /** Move items into `folderId`, optionally placing them before `beforeId`. */
  moveItems(userId, ids, folderId, beforeId = null) {
    const items = ids.map((id) => this.getItem(userId, id));
    if (!items.length) return [];
    const module = items[0].module;
    if (items.some((i) => i.module !== module)) throw new HttpError(400, 'Items belong to different modules');
    const target = this.resolveFolderId(userId, module, folderId);
    return this.tx(() => {
      const moving = new Set(items.map((i) => i.id));
      const order = this.db
        .prepare(
          `SELECT id FROM items WHERE user_id = ? AND module = ? AND folder_id IS ? AND deleted_at IS NULL
            ORDER BY position, id`,
        )
        .all(userId, module, target)
        .map((r) => r.id)
        .filter((id) => !moving.has(id));
      let at = order.length;
      const before = toInt(beforeId);
      if (before !== null && order.includes(before)) at = order.indexOf(before);
      order.splice(at, 0, ...items.map((i) => i.id));
      const set = this.db.prepare('UPDATE items SET folder_id = ?, position = ?, deleted_at = NULL WHERE id = ?');
      order.forEach((id, i) => set.run(target, i, id));
      return items.map((i) => this.getItem(userId, i.id));
    });
  }

  trashItems(userId, ids) {
    const stmt = this.db.prepare('UPDATE items SET deleted_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL');
    const ts = nowIso();
    return this.tx(() => ids.reduce((n, id) => n + stmt.run(ts, toInt(id), userId).changes, 0));
  }

  restoreItems(userId, ids) {
    return this.tx(() => {
      let restored = 0;
      for (const id of ids) {
        const row = this.db
          .prepare('SELECT * FROM items WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL')
          .get(toInt(id), userId);
        if (!row) continue;
        const pos = this.nextItemPosition(userId, row.module, row.folder_id);
        this.db.prepare('UPDATE items SET deleted_at = NULL, position = ? WHERE id = ?').run(pos, row.id);
        restored += 1;
      }
      return restored;
    });
  }

  /** Permanently delete items (and their stored files). */
  purgeItems(userId, ids) {
    return this.tx(() => {
      let purged = 0;
      for (const id of ids) {
        const files = this.db.prepare('SELECT * FROM files WHERE item_id = ? AND user_id = ?').all(toInt(id), userId);
        const res = this.db.prepare('DELETE FROM items WHERE id = ? AND user_id = ?').run(toInt(id), userId);
        if (!res.changes) continue;
        purged += 1;
        for (const file of files) this.deleteFile(file);
      }
      return purged;
    });
  }

  emptyTrash(userId, module) {
    const ids = this.db
      .prepare(
        `SELECT id FROM items WHERE user_id = ? AND deleted_at IS NOT NULL ${module ? 'AND module = ?' : ''}`,
      )
      .all(...(module ? [userId, module] : [userId]))
      .map((r) => r.id);
    return this.purgeItems(userId, ids);
  }

  // ------------------------------------------------------------------ files

  filePath(file) {
    return path.join(this.filesDir, String(file.user_id), file.id);
  }

  getFile(userId, id) {
    const row = this.db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(String(id), userId);
    if (!row) throw new HttpError(404, 'File not found');
    return row;
  }

  saveFile(userId, { filename, mime, buffer, kind = 'temp', itemId = null }) {
    const id = crypto.randomUUID();
    const dir = path.join(this.filesDir, String(userId));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id), buffer);
    this.db
      .prepare(
        `INSERT INTO files (id, user_id, item_id, kind, filename, mime, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, userId, itemId, kind, str(filename, 255) || 'file', str(mime, 255) || 'application/octet-stream',
        buffer.length, nowIso());
    return this.getFile(userId, id);
  }

  deleteFile(file) {
    this.db.prepare('DELETE FROM files WHERE id = ?').run(file.id);
    fs.rm(this.filePath(file), { force: true }, () => {});
  }

  /**
   * Attach the referenced files to an item and delete files that the item
   * no longer references.
   */
  syncItemFiles(userId, itemId, refs) {
    const attach = this.db.prepare(
      `UPDATE files SET item_id = ?, kind = 'item'
        WHERE id = ? AND user_id = ? AND kind != 'avatar' AND (item_id IS NULL OR item_id = ?)`,
    );
    for (const ref of refs) attach.run(itemId, ref, userId, itemId);
    const current = this.db.prepare('SELECT * FROM files WHERE item_id = ? AND user_id = ?').all(itemId, userId);
    for (const file of current) if (!refs.includes(file.id)) this.deleteFile(file);
  }

  /** Remove uploads that were never attached to anything. */
  cleanupOrphanFiles(maxAgeMs = 24 * 3600_000) {
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    const rows = this.db
      .prepare(`SELECT * FROM files WHERE item_id IS NULL AND kind != 'avatar' AND created_at < ?`)
      .all(cutoff);
    for (const row of rows) this.deleteFile(row);
    return rows.length;
  }

  // ------------------------------------------------------------------- misc

  listTags(userId, module) {
    return this.db
      .prepare(
        `SELECT j.value AS tag, COUNT(*) AS count FROM items, json_each(items.tags) j
          WHERE items.user_id = ? AND items.module = ? AND items.deleted_at IS NULL
          GROUP BY j.value COLLATE NOCASE ORDER BY j.value COLLATE NOCASE`,
      )
      .all(userId, module);
  }

  stats(userId) {
    const out = {};
    for (const m of Object.keys(MODULES)) out[m] = { items: 0, folders: 0, trash: 0 };
    for (const r of this.db
      .prepare(
        `SELECT module, SUM(deleted_at IS NULL) AS items, SUM(deleted_at IS NOT NULL) AS trash
           FROM items WHERE user_id = ? GROUP BY module`,
      )
      .all(userId)) {
      if (out[r.module]) Object.assign(out[r.module], { items: r.items, trash: r.trash });
    }
    for (const r of this.db.prepare('SELECT module, COUNT(*) AS n FROM folders WHERE user_id = ? GROUP BY module').all(userId)) {
      if (out[r.module]) out[r.module].folders = r.n;
    }
    return out;
  }

  sanitizeData(module, data) {
    return sanitizeData(module, data);
  }
}
