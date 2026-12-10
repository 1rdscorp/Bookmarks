import { rowToFolder, rowToItem } from '../store.js';
import { HttpError } from '../util.js';
import { publicUser } from './auth.js';
import { sendFile } from './files.js';

/**
 * Read-only access to a user's "Public" bookmark folders, only when they
 * have enabled the public page in their settings.
 */
export function registerPublicRoutes(router, { db, store }) {
  function loadPublic(username) {
    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username));
    if (!row) throw new HttpError(404, 'Page not found');
    const user = publicUser(row);
    if (!user.settings.publicPage) throw new HttpError(404, 'Page not found');
    const folders = db
      .prepare(`SELECT * FROM folders WHERE user_id = ? AND module = 'bookmarks' AND section = 'public' ORDER BY position, id`)
      .all(user.id)
      .map(rowToFolder);
    const ids = folders.map((f) => f.id);
    const items = ids.length
      ? db
        .prepare(
          `SELECT * FROM items WHERE user_id = ? AND module = 'bookmarks' AND deleted_at IS NULL
              AND folder_id IN (${ids.map(() => '?').join(',')}) ORDER BY position, id`,
        )
        .all(user.id, ...ids)
        .map(rowToItem)
      : [];
    return { user, folders, items };
  }

  router.get('/api/public/:username', (ctx) => {
    const { user, folders, items } = loadPublic(ctx.params.username);
    return {
      user: { username: user.username, displayName: user.displayName, avatarFile: user.settings.avatarFile, avatarColor: user.settings.avatarColor },
      folders: folders.map(({ id, parentId, name, color }) => ({ id, parentId, name, color })),
      items: items.map((i) => ({
        id: i.id,
        folderId: i.folderId,
        title: i.title,
        tags: i.tags,
        createdAt: i.createdAt,
        data: { url: i.data.url, description: i.data.description, thumbFile: i.data.thumbFile, iconFile: i.data.iconFile },
      })),
    };
  }, { auth: false });

  router.get('/api/public/:username/files/:id', (ctx) => {
    const { user, items } = loadPublic(ctx.params.username);
    const id = ctx.params.id;
    const allowed = user.settings.avatarFile === id || items.some((i) => i.data.thumbFile === id || i.data.iconFile === id);
    if (!allowed) throw new HttpError(404, 'File not found');
    const file = store.getFile(user.id, id);
    if (!/^image\//.test(file.mime)) throw new HttpError(404, 'File not found');
    sendFile(ctx.req, ctx.res, store, file);
  }, { auth: false });
}
