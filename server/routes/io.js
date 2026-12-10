import fs from 'node:fs';
import { sniffImageType } from '../meta.js';
import { MODULE_NAMES, PUBLIC_MODULES, sanitizeData } from '../modules.js';
import { rowToFolder, rowToItem } from '../store.js';
import { HttpError, escapeHtml, normalizeUrl, nowIso, readJson, sendText, str } from '../util.js';

const IMPORT_LIMIT = 50 * 1024 * 1024;

function dataUriToImage(uri, maxBytes = 256 * 1024) {
  const m = /^data:([\w/+.-]+)?(;base64)?,(.*)$/s.exec(String(uri || ''));
  if (!m || !m[2]) return null;
  const buffer = Buffer.from(m[3], 'base64');
  if (!buffer.length || buffer.length > maxBytes) return null;
  const mime = sniffImageType(buffer);
  return mime ? { buffer, mime } : null;
}

const unixToIso = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  // Firefox exports microseconds in some places, Chrome seconds.
  const ms = n > 1e14 ? n / 1000 : n > 1e11 ? n : n * 1000;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const isoToUnix = (iso) => Math.floor(new Date(iso).getTime() / 1000);

// ------------------------------------------------------------------ vCard

function vEscape(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
}

function vFold(line) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts = [];
  let current = '';
  for (const ch of line) {
    if (Buffer.byteLength(current + ch) > (parts.length ? 74 : 75)) {
      parts.push(current);
      current = '';
    }
    current += ch;
  }
  parts.push(current);
  return parts.join('\r\n ');
}

function contactToVcard(item, store) {
  const d = item.data;
  const lines = ['BEGIN:VCARD', 'VERSION:3.0'];
  lines.push(`N:${vEscape(d.lastName)};${vEscape(d.firstName)};;;`);
  lines.push(`FN:${vEscape(item.title || [d.firstName, d.lastName].filter(Boolean).join(' ') || d.company || 'Unnamed')}`);
  if (d.company) lines.push(`ORG:${vEscape(d.company)}`);
  if (d.jobTitle) lines.push(`TITLE:${vEscape(d.jobTitle)}`);
  for (const e of d.emails || []) lines.push(`EMAIL;TYPE=INTERNET${e.label ? `,${vEscape(e.label).toUpperCase()}` : ''}:${vEscape(e.value)}`);
  for (const p of d.phones || []) lines.push(`TEL${p.label ? `;TYPE=${vEscape(p.label).toUpperCase()}` : ''}:${vEscape(p.value)}`);
  if (d.address) lines.push(`ADR;TYPE=HOME:;;${vEscape(d.address)};;;;`);
  if (d.website) lines.push(`URL:${vEscape(d.website)}`);
  if (d.birthday) lines.push(`BDAY:${vEscape(d.birthday)}`);
  if (d.notes) lines.push(`NOTE:${vEscape(d.notes)}`);
  if (item.tags.length) lines.push(`CATEGORIES:${item.tags.map(vEscape).join(',')}`);
  if (d.photoFile) {
    try {
      const file = store.getFile(item.userId, d.photoFile);
      if (file.size < 1024 * 1024) {
        const type = file.mime.split('/')[1]?.toUpperCase() || 'JPEG';
        lines.push(`PHOTO;ENCODING=b;TYPE=${type}:${fs.readFileSync(store.filePath(file)).toString('base64')}`);
      }
    } catch {
      /* photo missing: skip */
    }
  }
  lines.push(`REV:${item.updatedAt}`);
  lines.push('END:VCARD');
  return lines.map(vFold).join('\r\n');
}

// ------------------------------------------------------- Netscape bookmarks

function netscapeExport(folders, items, title) {
  const byFolder = new Map();
  for (const item of items) {
    const key = item.folderId ?? 'root';
    if (!byFolder.has(key)) byFolder.set(key, []);
    byFolder.get(key).push(item);
  }
  const children = new Map();
  for (const f of folders) {
    const key = `${f.section}:${f.parentId ?? 'root'}`;
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(f);
  }
  const out = [];
  const pad = (n) => '    '.repeat(n);
  const writeItems = (list, depth) => {
    for (const item of list || []) {
      const tags = item.tags.length ? ` TAGS="${escapeHtml(item.tags.join(','))}"` : '';
      out.push(`${pad(depth)}<DT><A HREF="${escapeHtml(item.data.url || '')}" ADD_DATE="${isoToUnix(item.createdAt)}" LAST_MODIFIED="${isoToUnix(item.updatedAt)}"${tags}>${escapeHtml(item.title || item.data.url)}</A>`);
      if (item.data.description) out.push(`${pad(depth)}<DD>${escapeHtml(item.data.description)}`);
    }
  };
  const writeFolders = (section, parentId, depth) => {
    for (const f of children.get(`${section}:${parentId ?? 'root'}`) || []) {
      out.push(`${pad(depth)}<DT><H3>${escapeHtml(f.name)}</H3>`);
      out.push(`${pad(depth)}<DL><p>`);
      writeFolders(section, f.id, depth + 1);
      writeItems(byFolder.get(f.id), depth + 1);
      out.push(`${pad(depth)}</DL><p>`);
    }
  };
  out.push('<!DOCTYPE NETSCAPE-Bookmark-file-1>');
  out.push('<!-- This is an automatically generated file.\n     It will be read and overwritten.\n     DO NOT EDIT! -->');
  out.push('<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">');
  out.push(`<TITLE>${escapeHtml(title)}</TITLE>`);
  out.push(`<H1>${escapeHtml(title)}</H1>`);
  out.push('<DL><p>');
  writeFolders('private', null, 1);
  writeItems(byFolder.get('root'), 1);
  if (children.has('public:root')) {
    out.push(`${pad(1)}<DT><H3>Public</H3>`);
    out.push(`${pad(1)}<DL><p>`);
    writeFolders('public', null, 2);
    out.push(`${pad(1)}</DL><p>`);
  }
  out.push('</DL><p>');
  return `${out.join('\n')}\n`;
}

export function registerIoRoutes(router, { db, store }) {
  const liveItems = (userId, module) => db
    .prepare('SELECT * FROM items WHERE user_id = ? AND module = ? AND deleted_at IS NULL ORDER BY position, id')
    .all(userId, module)
    .map((r) => ({ ...rowToItem(r), userId }));

  // ----------------------------------------------------------------- export
  router.get('/api/export/bookmarks.html', (ctx) => {
    const html = netscapeExport(store.listFolders(ctx.user.id, 'bookmarks'), liveItems(ctx.user.id, 'bookmarks'), 'Bookmarks');
    sendText(ctx.res, 200, html, 'text/html; charset=utf-8', {
      'Content-Disposition': `attachment; filename="bookmarks-${nowIso().slice(0, 10)}.html"`,
    });
  });

  router.get('/api/export/contacts.vcf', (ctx) => {
    const cards = liveItems(ctx.user.id, 'contacts').map((item) => contactToVcard(item, store));
    sendText(ctx.res, 200, `${cards.join('\r\n')}\r\n`, 'text/vcard; charset=utf-8', {
      'Content-Disposition': `attachment; filename="contacts-${nowIso().slice(0, 10)}.vcf"`,
    });
  });

  router.get('/api/export/backup.json', (ctx) => {
    const userId = ctx.user.id;
    const folders = db.prepare('SELECT * FROM folders WHERE user_id = ? ORDER BY module, position, id').all(userId).map(rowToFolder);
    const items = db.prepare('SELECT * FROM items WHERE user_id = ? AND deleted_at IS NULL ORDER BY module, position, id').all(userId).map(rowToItem);
    const payload = JSON.stringify({ format: 'bookmarks-hub-backup', version: 1, exportedAt: nowIso(), folders, items }, null, 1);
    sendText(ctx.res, 200, payload, 'application/json; charset=utf-8', {
      'Content-Disposition': `attachment; filename="backup-${nowIso().slice(0, 10)}.json"`,
    });
  });

  // ----------------------------------------------------------------- import

  /** Import a parsed browser bookmarks tree (parsed client side from Netscape HTML). */
  router.post('/api/import/bookmarks', async (ctx) => {
    const body = await readJson(ctx.req, IMPORT_LIMIT);
    const userId = ctx.user.id;
    const parentId = store.resolveFolderId(userId, 'bookmarks', body.folderId);
    const section = body.section === 'public' ? 'public' : 'private';
    const skipDuplicates = body.skipDuplicates !== false;
    const existing = new Set(
      skipDuplicates
        ? db.prepare(`SELECT json_extract(data, '$.url') AS url FROM items WHERE user_id = ? AND module = 'bookmarks' AND deleted_at IS NULL`)
          .all(userId).map((r) => r.url)
        : [],
    );
    const stats = { folders: 0, bookmarks: 0, skipped: 0, duplicates: 0 };
    const tree = body.tree || {};

    store.tx(() => {
      const walk = (node, folderId, depth) => {
        if (depth > 40) return;
        for (const b of Array.isArray(node.bookmarks) ? node.bookmarks : []) {
          const url = normalizeUrl(b.url);
          if (!url) {
            stats.skipped += 1;
            continue;
          }
          if (existing.has(url)) {
            stats.duplicates += 1;
            continue;
          }
          existing.add(url);
          const data = { url, description: str(b.description, 4000) };
          const icon = dataUriToImage(b.icon);
          if (icon) data.iconFile = store.saveFile(userId, { filename: 'icon', mime: icon.mime, buffer: icon.buffer }).id;
          store.createItem(userId, {
            module: 'bookmarks',
            folderId,
            title: str(b.title, 500) || url,
            tags: Array.isArray(b.tags) ? b.tags : String(b.tags || '').split(',').map((t) => t.trim()).filter(Boolean),
            data,
            createdAt: unixToIso(b.addDate),
          });
          stats.bookmarks += 1;
        }
        for (const f of Array.isArray(node.folders) ? node.folders : []) {
          const folder = store.createFolder(userId, {
            module: 'bookmarks', parentId: folderId, name: str(f.name, 200) || 'Imported', section,
          });
          stats.folders += 1;
          walk(f, folder.id, depth + 1);
        }
      };
      let root = parentId;
      if (body.intoNewFolder) {
        root = store.createFolder(userId, {
          module: 'bookmarks', parentId, name: str(body.intoNewFolder, 200), section, color: 'blue',
        }).id;
        stats.folders += 1;
      }
      walk(tree, root, 0);
    });
    return stats;
  });

  router.post('/api/import/contacts', async (ctx) => {
    const body = await readJson(ctx.req, IMPORT_LIMIT);
    const userId = ctx.user.id;
    const folderId = store.resolveFolderId(userId, 'contacts', body.folderId);
    const list = Array.isArray(body.contacts) ? body.contacts.slice(0, 20000) : [];
    let count = 0;
    let skipped = 0;
    store.tx(() => {
      for (const c of list) {
        let data;
        try {
          data = sanitizeData('contacts', { ...c, photoFile: undefined });
        } catch {
          data = sanitizeData('contacts', { ...c, website: undefined, photoFile: undefined });
        }
        const title = str(c.title, 500).trim()
          || [data.firstName, data.lastName].filter(Boolean).join(' ').trim()
          || data.company || data.emails?.[0]?.value || '';
        if (!title) {
          skipped += 1;
          continue;
        }
        const photo = dataUriToImage(c.photo, 2 * 1024 * 1024);
        if (photo) data.photoFile = store.saveFile(userId, { filename: 'photo', mime: photo.mime, buffer: photo.buffer }).id;
        store.createItem(userId, { module: 'contacts', folderId, title, tags: c.tags, data });
        count += 1;
      }
    });
    return { contacts: count, skipped };
  });

  /** Restore a JSON backup. Everything is added as new folders/items. */
  router.post('/api/import/backup', async (ctx) => {
    const body = await readJson(ctx.req, IMPORT_LIMIT);
    const backup = body.backup || body;
    if (backup.format !== 'bookmarks-hub-backup') throw new HttpError(400, 'This is not a backup file from this app');
    const userId = ctx.user.id;
    const stats = { folders: 0, items: 0, skipped: 0 };
    store.tx(() => {
      const idMap = new Map();
      const folders = Array.isArray(backup.folders) ? backup.folders : [];
      // Create parents before children.
      let pending = folders.filter((f) => MODULE_NAMES.includes(f.module));
      for (let guard = 0; pending.length && guard < 50; guard++) {
        const next = [];
        for (const f of pending) {
          if (f.parentId != null && !idMap.has(f.parentId) && pending.some((p) => p.id === f.parentId)) {
            next.push(f);
            continue;
          }
          const created = store.createFolder(userId, {
            module: f.module,
            parentId: f.parentId != null ? idMap.get(f.parentId) ?? null : null,
            name: f.name,
            color: f.color,
            section: PUBLIC_MODULES.has(f.module) ? f.section : 'private',
          });
          idMap.set(f.id, created.id);
          stats.folders += 1;
        }
        pending = next;
      }
      for (const item of Array.isArray(backup.items) ? backup.items : []) {
        if (!MODULE_NAMES.includes(item.module) || item.module === 'docs') {
          stats.skipped += 1;
          continue;
        }
        const data = { ...(item.data || {}) };
        delete data.thumbFile;
        delete data.iconFile;
        delete data.photoFile;
        try {
          store.createItem(userId, {
            module: item.module,
            folderId: item.folderId != null ? idMap.get(item.folderId) ?? null : null,
            title: item.title,
            tags: item.tags,
            data,
            createdAt: item.createdAt,
          });
          stats.items += 1;
        } catch {
          stats.skipped += 1;
        }
      }
    });
    return stats;
  });

}
