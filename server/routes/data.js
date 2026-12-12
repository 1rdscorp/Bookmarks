import { MODULE_NAMES, PUBLIC_MODULES, assertModule } from '../modules.js';
import { rowToItem } from '../store.js';
import { HttpError, readJson, str, toInt } from '../util.js';

const SORTS = {
  manual: 'items.position, items.id',
  name: 'items.title COLLATE NOCASE, items.id',
  created: 'items.created_at DESC, items.id DESC',
  updated: 'items.updated_at DESC, items.id DESC',
  deleted: 'items.deleted_at DESC, items.id DESC',
};

function idList(body) {
  if (!Array.isArray(body.ids)) throw new HttpError(400, 'ids must be an array');
  return body.ids.map(toInt).filter((n) => n !== null).slice(0, 10_000);
}

export function registerDataRoutes(router, { db, config, store }) {
  // ---------------------------------------------------------------- folders
  router.get('/api/folders', (ctx) => {
    const module = assertModule(ctx.query.get('module'));
    // The desktop app has no public page, so no Public section either.
    return { folders: store.listFolders(ctx.user.id, module), publicSection: !config.desktop && PUBLIC_MODULES.has(module) };
  });

  router.post('/api/folders', async (ctx) => {
    const body = await readJson(ctx.req);
    return { folder: store.createFolder(ctx.user.id, body) };
  });

  router.patch('/api/folders/:id', async (ctx) => {
    const body = await readJson(ctx.req);
    return { folder: store.updateFolder(ctx.user.id, toInt(ctx.params.id), body) };
  });

  router.delete('/api/folders/:id', (ctx) => store.deleteFolder(ctx.user.id, toInt(ctx.params.id)));

  // ------------------------------------------------------------------ items
  router.get('/api/items', (ctx) => {
    const q = ctx.query;
    const moduleParam = q.get('module') || 'all';
    const where = ['items.user_id = ?'];
    const args = [ctx.user.id];
    if (moduleParam !== 'all') {
      where.push('items.module = ?');
      args.push(assertModule(moduleParam));
    }
    const trash = q.get('trash') === '1';
    where.push(trash ? 'items.deleted_at IS NOT NULL' : 'items.deleted_at IS NULL');

    const search = str(q.get('q'), 200).trim().toLowerCase();
    const tag = q.get('tag');
    const folder = q.get('folder');
    let limit = 5000;
    if (search) {
      for (const term of search.split(/\s+/).slice(0, 8)) {
        where.push(`items.search_text LIKE ? ESCAPE '\\'`);
        args.push(`%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      }
      limit = 500;
    }
    if (tag) {
      where.push('EXISTS (SELECT 1 FROM json_each(items.tags) j WHERE j.value = ? COLLATE NOCASE)');
      args.push(str(tag, 60));
    }
    if (!trash && !search && !tag && folder !== 'all') {
      if (folder === null || folder === 'root' || folder === '') {
        where.push('items.folder_id IS NULL');
      } else {
        where.push('items.folder_id = ?');
        args.push(toInt(folder));
      }
    }
    let order = SORTS[q.get('sort')] || SORTS.manual;
    if (trash) order = SORTS.deleted;
    if (moduleParam === 'notes' && !trash) order = `COALESCE(json_extract(items.data, '$.pinned'), 0) DESC, ${order}`;
    if (moduleParam === 'contacts' && !trash) order = `COALESCE(json_extract(items.data, '$.favorite'), 0) DESC, ${order}`;
    const rows = db
      .prepare(`SELECT items.* FROM items WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${limit}`)
      .all(...args);
    return { items: rows.map(rowToItem) };
  });

  router.get('/api/items/:id', (ctx) => ({ item: store.getItem(ctx.user.id, ctx.params.id) }));

  router.post('/api/items', async (ctx) => {
    const body = await readJson(ctx.req);
    return { item: store.createItem(ctx.user.id, body) };
  });

  router.patch('/api/items/:id', async (ctx) => {
    const body = await readJson(ctx.req);
    return { item: store.updateItem(ctx.user.id, ctx.params.id, body) };
  });

  router.post('/api/items/:id/visit', (ctx) => ({ item: store.recordVisit(ctx.user.id, ctx.params.id) }));

  router.post('/api/items/move', async (ctx) => {
    const body = await readJson(ctx.req);
    return { items: store.moveItems(ctx.user.id, idList(body), body.folderId ?? null, body.beforeId ?? null) };
  });

  router.post('/api/items/trash', async (ctx) => ({ count: store.trashItems(ctx.user.id, idList(await readJson(ctx.req))) }));
  router.post('/api/items/restore', async (ctx) => ({ count: store.restoreItems(ctx.user.id, idList(await readJson(ctx.req))) }));
  router.post('/api/items/purge', async (ctx) => ({ count: store.purgeItems(ctx.user.id, idList(await readJson(ctx.req))) }));

  router.post('/api/trash/empty', async (ctx) => {
    const body = await readJson(ctx.req);
    const module = body.module ? assertModule(body.module) : null;
    return { count: store.emptyTrash(ctx.user.id, module) };
  });

  router.post('/api/items/tag', async (ctx) => {
    const body = await readJson(ctx.req);
    const add = Array.isArray(body.add) ? body.add : [];
    const remove = new Set((Array.isArray(body.remove) ? body.remove : []).map((t) => String(t).toLowerCase()));
    const items = store.tx(() => idList(body).map((id) => {
      const item = store.getItem(ctx.user.id, id);
      const tags = item.tags.filter((t) => !remove.has(t.toLowerCase())).concat(add);
      return store.updateItem(ctx.user.id, id, { tags });
    }));
    return { items };
  });

  /** Sort the items (and sub folders) of a folder alphabetically. */
  router.post('/api/items/sort', async (ctx) => {
    const body = await readJson(ctx.req);
    const module = assertModule(body.module);
    const folderId = store.resolveFolderId(ctx.user.id, module, body.folderId);
    return store.tx(() => {
      const rows = db
        .prepare(
          `SELECT id FROM items WHERE user_id = ? AND module = ? AND folder_id IS ? AND deleted_at IS NULL
            ORDER BY title COLLATE NOCASE, id`,
        )
        .all(ctx.user.id, module, folderId);
      const setItem = db.prepare('UPDATE items SET position = ? WHERE id = ?');
      rows.forEach((r, i) => setItem.run(i, r.id));
      let folders = 0;
      if (body.includeFolders) {
        const sections = folderId === null ? ['private', 'public'] : [store.getFolder(ctx.user.id, folderId).section];
        const setFolder = db.prepare('UPDATE folders SET position = ? WHERE id = ?');
        for (const section of sections) {
          const subs = db
            .prepare(
              `SELECT id FROM folders WHERE user_id = ? AND module = ? AND parent_id IS ? AND section = ?
                ORDER BY name COLLATE NOCASE, id`,
            )
            .all(ctx.user.id, module, folderId, section);
          subs.forEach((r, i) => setFolder.run(i, r.id));
          folders += subs.length;
        }
      }
      return { items: rows.length, folders };
    });
  });

  // ------------------------------------------------------------------- tags
  router.get('/api/tags', (ctx) => ({ tags: store.listTags(ctx.user.id, assertModule(ctx.query.get('module'))) }));

  router.post('/api/tags/rename', async (ctx) => {
    const body = await readJson(ctx.req);
    const module = assertModule(body.module);
    const from = str(body.from, 60).toLowerCase();
    const to = str(body.to, 60).trim();
    if (!from) throw new HttpError(400, 'Tag is required');
    const rows = db
      .prepare(
        `SELECT id, tags FROM items WHERE user_id = ? AND module = ?
            AND EXISTS (SELECT 1 FROM json_each(items.tags) j WHERE j.value = ? COLLATE NOCASE)`,
      )
      .all(ctx.user.id, module, from);
    store.tx(() => {
      for (const row of rows) {
        const tags = JSON.parse(row.tags).flatMap((t) => (t.toLowerCase() === from ? (to ? [to] : []) : [t]));
        store.updateItem(ctx.user.id, row.id, { tags });
      }
    });
    return { count: rows.length };
  });

  // ------------------------------------------------------------------ stats
  router.get('/api/stats', (ctx) => ({ stats: store.stats(ctx.user.id), modules: MODULE_NAMES }));
}
