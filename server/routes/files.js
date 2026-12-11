import fs from 'node:fs';
import { fetchImage, fetchPageMeta } from '../meta.js';
import { HttpError, contentDisposition, normalizeUrl, readBody, readJson, toInt } from '../util.js';

/** Types a browser may render inline. Everything else is served as a download. */
const INLINE_TYPES = /^(image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)|application\/pdf|text\/plain|audio\/.+|video\/.+)$/i;

function uploadName(ctx) {
  const raw = ctx.query.get('filename') || ctx.req.headers['x-filename'] || 'file';
  let name;
  try {
    name = decodeURIComponent(String(raw));
  } catch {
    name = String(raw);
  }
  return name.replace(/[\\/\0\r\n]/g, '_').slice(0, 255) || 'file';
}

function uploadMime(ctx) {
  const type = String(ctx.req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  return /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream';
}

/**
 * Stream a stored file to the client. Supports single byte ranges so videos
 * and large PDFs can seek.
 */
export function sendFile(req, res, store, file, { download = false } = {}) {
  const filePath = store.filePath(file);
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new HttpError(404, 'File is missing on disk');
  }
  const inline = !download && INLINE_TYPES.test(file.mime);
  const headers = {
    'Content-Type': inline ? file.mime : 'application/octet-stream',
    'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', file.filename),
    'Cache-Control': 'private, max-age=86400',
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    ETag: `"${file.id}"`,
  };
  // User uploads must never be able to run script on our origin.
  // (Chrome's PDF viewer refuses to load inside a CSP sandbox, so PDFs are excluded.)
  headers['Content-Security-Policy'] = file.mime === 'application/pdf'
    ? "default-src 'none'; object-src 'none'; script-src 'none'"
    : "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
  if (req.headers['if-none-match'] === headers.ETag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  if (range && stat.size > 0) {
    if (range[1] === '') {
      start = Math.max(0, stat.size - Number(range[2]));
    } else {
      start = Number(range[1]);
      if (range[2] !== '') end = Math.min(end, Number(range[2]));
    }
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }
  headers['Content-Length'] = stat.size === 0 ? 0 : end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || stat.size === 0) {
    res.end();
    return;
  }
  fs.createReadStream(filePath, { start, end }).pipe(res);
}

export function registerFileRoutes(router, { config, store, screenshot }) {
  const maxUpload = config.maxUploadMb * 1024 * 1024;

  // Generic upload (thumbnails, contact photos, avatar). The file stays
  // "temporary" until an item references it.
  router.post('/api/files', async (ctx) => {
    const buffer = await readBody(ctx.req, maxUpload);
    if (!buffer.length) throw new HttpError(400, 'Empty upload');
    const file = store.saveFile(ctx.user.id, { filename: uploadName(ctx), mime: uploadMime(ctx), buffer });
    return { file: { id: file.id, filename: file.filename, mime: file.mime, size: file.size } };
  });

  router.get('/api/files/:id', (ctx) => {
    const file = store.getFile(ctx.user.id, ctx.params.id);
    sendFile(ctx.req, ctx.res, store, file, { download: ctx.query.get('dl') === '1' });
  });

  // Upload a document and create its "docs" item in one go.
  router.post('/api/docs/upload', async (ctx) => {
    const folderId = store.resolveFolderId(ctx.user.id, 'docs', ctx.query.get('folderId'));
    const buffer = await readBody(ctx.req, maxUpload);
    const filename = uploadName(ctx);
    const mime = uploadMime(ctx);
    const file = store.saveFile(ctx.user.id, { filename, mime, buffer });
    const item = store.createItem(ctx.user.id, {
      module: 'docs',
      folderId,
      title: filename,
      data: { fileId: file.id, filename, mime, size: buffer.length },
    });
    return { item };
  });

  // Replace the file of an existing document.
  router.put('/api/docs/:id/file', async (ctx) => {
    const item = store.getItem(ctx.user.id, ctx.params.id);
    if (item.module !== 'docs') throw new HttpError(400, 'Not a document');
    const buffer = await readBody(ctx.req, maxUpload);
    const filename = uploadName(ctx);
    const mime = uploadMime(ctx);
    const file = store.saveFile(ctx.user.id, { filename, mime, buffer });
    return { item: store.updateItem(ctx.user.id, item.id, { data: { fileId: file.id, filename, mime, size: buffer.length } }) };
  });

  // ------------------------------------------------------- bookmark previews
  const allowPrivate = config.allowPrivateFetch;
  // Names given to pictures fetched for bookmarks; anything else was uploaded by the user.
  const FETCHED_PICTURES = new Set(['thumbnail', 'screenshot.jpg']);
  const uploadedByUser = (userId, fileId) => {
    try {
      return !FETCHED_PICTURES.has(store.getFile(userId, fileId).filename);
    } catch {
      return false;
    }
  };

  async function collectMeta(userId, url, { picture = true } = {}) {
    // Fetching the page first also checks the address is allowed (no private
    // network addresses) before a browser is pointed at it.
    const meta = await fetchPageMeta(url, { allowPrivate });
    const out = { title: meta.title, description: meta.description, thumbFile: null, thumbShot: false, iconFile: null };
    const save = async (imageUrl, max, name) => {
      if (!imageUrl) return null;
      try {
        const img = await fetchImage(imageUrl, { maxBytes: max, allowPrivate });
        return store.saveFile(userId, { filename: name, mime: img.mime, buffer: img.buffer }).id;
      } catch {
        return null;
      }
    };
    // The desktop app can photograph the page itself, like a browser's
    // start page does; otherwise use the image the page suggests.
    const shoot = async () => {
      if (!picture || !screenshot || !meta.page) return null;
      try {
        const jpeg = await screenshot(meta.finalUrl || url, { allowPrivate });
        return jpeg?.length ? store.saveFile(userId, { filename: 'screenshot.jpg', mime: 'image/jpeg', buffer: jpeg }).id : null;
      } catch {
        return null;
      }
    };
    const [shot, icon] = await Promise.all([shoot(), save(meta.iconUrl, 512 * 1024, 'icon')]);
    out.iconFile = icon;
    if (shot) {
      out.thumbFile = shot;
      out.thumbShot = true;
    } else if (picture) {
      out.thumbFile = await save(meta.imageUrl, 6 * 1024 * 1024, 'thumbnail');
    }
    return out;
  }

  router.post('/api/meta', async (ctx) => {
    const body = await readJson(ctx.req);
    const url = normalizeUrl(body.url);
    if (!url || !/^https?:/i.test(url)) throw new HttpError(400, 'Enter a valid http(s) address');
    try {
      return { url, ...(await collectMeta(ctx.user.id, url)) };
    } catch (err) {
      throw new HttpError(422, `Could not load the page: ${err.message}`);
    }
  });

  /** Re-fetch preview image / icon for an existing bookmark. */
  router.post('/api/items/:id/refresh-meta', async (ctx) => {
    const body = await readJson(ctx.req);
    const item = store.getItem(ctx.user.id, ctx.params.id);
    if (item.module !== 'bookmarks') throw new HttpError(400, 'Not a bookmark');
    if (!/^https?:/i.test(item.data.url || '')) throw new HttpError(400, 'Only http(s) bookmarks have previews');
    // "Get thumbnails" keeps a picture the user uploaded; "Refresh preview" replaces it.
    const keep = Boolean(body.keepUploaded && item.data.thumbFile && uploadedByUser(ctx.user.id, item.data.thumbFile));
    let meta;
    try {
      meta = await collectMeta(ctx.user.id, item.data.url, { picture: !keep });
    } catch (err) {
      throw new HttpError(422, `Could not load the page: ${err.message}`);
    }
    const data = {};
    if (meta.thumbFile) {
      data.thumbFile = meta.thumbFile;
      data.thumbShot = meta.thumbShot;
    }
    if (meta.iconFile) data.iconFile = meta.iconFile;
    if (meta.description && (body.overwrite || !item.data.description)) data.description = meta.description;
    const patch = { data };
    if (meta.title && (body.overwrite || !item.title)) patch.title = meta.title;
    return { item: store.updateItem(ctx.user.id, item.id, patch), found: { thumb: Boolean(meta.thumbFile), icon: Boolean(meta.iconFile) } };
  });

  router.get('/api/items/:id/raw', (ctx) => {
    // Convenience: download a document by item id.
    const item = store.getItem(ctx.user.id, toInt(ctx.params.id));
    if (!item.data.fileId) throw new HttpError(404, 'This item has no file');
    sendFile(ctx.req, ctx.res, store, store.getFile(ctx.user.id, item.data.fileId), { download: true });
  });

}
