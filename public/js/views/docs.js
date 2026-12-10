import { api, fileUrl } from '../api.js';
import {
  download, field, formatDate, formatSize, h, hiddenSubmit, modal, pickFiles, tagInput, toast,
} from '../dom.js';
import { icon } from '../icons.js';
import { app } from '../state.js';
import { defaultFolder, selectedFolder, tagChips } from './common.js';

const TYPE_COLORS = {
  pdf: '#e2463b', doc: '#2b6cc4', docx: '#2b6cc4', odt: '#2b6cc4', rtf: '#2b6cc4', txt: '#6b7785', md: '#6b7785',
  xls: '#1f8f4e', xlsx: '#1f8f4e', csv: '#1f8f4e', ods: '#1f8f4e', ppt: '#d9622b', pptx: '#d9622b', odp: '#d9622b',
  zip: '#8a6d3b', rar: '#8a6d3b', '7z': '#8a6d3b', gz: '#8a6d3b', tar: '#8a6d3b',
  jpg: '#8e44ad', jpeg: '#8e44ad', png: '#8e44ad', gif: '#8e44ad', webp: '#8e44ad', svg: '#8e44ad',
  mp3: '#c0398a', wav: '#c0398a', flac: '#c0398a', mp4: '#c0392b', mov: '#c0392b', mkv: '#c0392b', webm: '#c0392b',
};

const extOf = (name) => (/\.([a-z0-9]{1,6})$/i.exec(name || '') || [])[1]?.toLowerCase() || '';
const isImage = (mime) => /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i.test(mime || '');
const isPdf = (mime) => mime === 'application/pdf';
const isMedia = (mime) => /^(audio|video)\//.test(mime || '');
const isText = (mime, name) => /^text\/|json|xml|javascript|csv/.test(mime || '') || /\.(txt|md|csv|json|log|ini|ya?ml|xml|js|ts|py|sh|css|html?)$/i.test(name || '');

function fileBadge(item, size = 'lg') {
  const ext = extOf(item.data.filename || item.title) || 'file';
  return h(`div.file-badge.file-badge-${size}`, { style: { '--badge': TYPE_COLORS[ext] || '#5b6b7e' } },
    icon('file', 'file-badge-icon'),
    h('span.file-badge-ext', ext.slice(0, 4).toUpperCase()));
}

function thumb(item) {
  const d = item.data;
  if (d.fileId && isImage(d.mime)) {
    const img = h('img', { src: fileUrl(d.fileId), alt: '', loading: 'lazy' });
    img.addEventListener('error', () => img.replaceWith(fileBadge(item)));
    return img;
  }
  return fileBadge(item);
}

const meta = (d) => [extOf(d.filename).toUpperCase(), formatSize(d.size)].filter(Boolean).join(' · ');

function card(item) {
  const d = item.data;
  return h('div.card.card-doc',
    h('div.card-thumb.doc-thumb', thumb(item)),
    h('div.card-body',
      h('div.card-title', { title: d.filename }, item.title || d.filename),
      d.description ? h('div.card-desc', d.description) : null,
      tagChips(item.tags)),
    h('div.card-foot', icon('grip', 'grip'), h('span.card-meta', meta(d)), h('span.card-date', formatDate(item.createdAt))));
}

function row(item) {
  const d = item.data;
  return h('div.row',
    h('span.row-icon', fileBadge(item, 'sm')),
    h('div.row-main', h('span.row-title', item.title || d.filename), h('span.row-sub', d.filename !== item.title ? d.filename : '')),
    tagChips(item.tags, 'row-tags'),
    h('span.row-col.row-size', formatSize(d.size)),
    h('span.row-date', formatDate(item.createdAt)));
}

function detail(item) {
  const d = item.data;
  return h('div.detail',
    h('div.detail-thumb.doc-thumb', thumb(item)),
    h('div.detail-main',
      h('span.detail-title', item.title || d.filename),
      h('span.detail-url', d.filename),
      d.description ? h('p.detail-desc', d.description) : null,
      tagChips(item.tags)),
    h('div.detail-meta', h('span', meta(d)), h('span', formatDate(item.createdAt))));
}

// ---------------------------------------------------------------- preview

async function preview(item) {
  const d = item.data;
  if (!d.fileId) return;
  const src = fileUrl(d.fileId);
  let body;
  if (isImage(d.mime)) body = h('div.preview-media', h('img', { src, alt: item.title }));
  else if (isPdf(d.mime)) body = h('iframe.preview-frame', { src, title: item.title });
  else if (/^video\//.test(d.mime)) body = h('div.preview-media', h('video', { src, controls: true }));
  else if (/^audio\//.test(d.mime)) body = h('div.preview-media', h('audio', { src, controls: true }));
  else if (isText(d.mime, d.filename) && d.size < 1024 * 1024) {
    const pre = h('pre.preview-text', 'Loading…');
    body = pre;
    fetch(src, { credentials: 'same-origin' }).then((r) => r.text()).then((t) => { pre.textContent = t; }).catch(() => { pre.textContent = 'Could not load file.'; });
  } else {
    body = h('div.preview-none', fileBadge(item), h('p', 'No preview available for this file type.'), h('p.muted', `${d.filename} · ${formatSize(d.size)}`));
  }
  const m = modal({
    title: item.title || d.filename,
    size: isPdf(d.mime) || isText(d.mime, d.filename) ? 'xl' : 'lg',
    className: 'modal-preview',
    content: h('div.preview', body, d.description ? h('p.preview-desc', d.description) : null),
    footer: [
      h('span.foot-meta', `${d.filename} · ${formatSize(d.size)} · added ${formatDate(item.createdAt)}`),
      h('span.spacer'),
      h('a.btn', { href: src, target: '_blank', rel: 'noopener' }, icon('external'), 'Open'),
      h('button.btn', { type: 'button', onclick: () => { m.close(); edit(item); } }, icon('pencil'), 'Edit'),
      h('button.btn.btn-primary', { type: 'button', onclick: () => download(fileUrl(d.fileId, { download: true })) }, icon('download'), 'Download'),
    ],
  });
}

// ------------------------------------------------------------------ edit

function edit(item) {
  if (!item) {
    uploadFiles();
    return;
  }
  const d = item.data;
  const title = h('input.input', { type: 'text', value: item.title || d.filename, autofocus: true });
  const desc = h('textarea.input', { rows: 3 }, d.description || '');
  const folder = app.folderSelect(item.folderId);
  const tags = tagInput(item.tags, app.tagSuggestions());
  const fileInfo = h('div.file-info', fileBadge(item, 'sm'), h('div', h('strong', d.filename), h('div.muted', `${d.mime} · ${formatSize(d.size)}`)));
  const form = h('form.form', {
    onsubmit: async (e) => {
      e.preventDefault();
      saveBtn.disabled = true;
      try {
        await api.patch(`/api/items/${item.id}`, {
          title: title.value.trim() || d.filename,
          tags: tags.value,
          folderId: selectedFolder(folder),
          data: { description: desc.value },
        });
        m.close();
        app.reload();
      } catch (err) {
        app.notifyError(err);
        saveBtn.disabled = false;
      }
    },
  },
  fileInfo,
  field('Name', title),
  field('Description', desc),
  h('div.form-cols', field('Folder', folder), h('div.field', h('span.field-label', 'Tags'), tags.el)),
  hiddenSubmit());
  const saveBtn = h('button.btn.btn-primary', { type: 'button', onclick: () => form.requestSubmit() }, 'Save');
  const m = modal({
    title: 'Edit document',
    content: form,
    footer: [
      h('button.btn', {
        type: 'button',
        onclick: async () => {
          const [file] = await pickFiles();
          if (!file) return;
          try {
            await api.upload(`/api/docs/${item.id}/file`, file, { method: 'PUT' });
            toast('File replaced');
            m.close();
            app.reload();
          } catch (err) {
            app.notifyError(err);
          }
        },
      }, icon('upload'), 'Replace file'),
      h('span.spacer'),
      h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'),
      saveBtn,
    ],
  });
}

async function uploadFiles(files, folderId = defaultFolder()) {
  const list = files || await pickFiles({ multiple: true });
  if (!list.length) return;
  const t = toast(`Uploading ${list.length} file(s)…`, { timeout: 0 });
  let ok = 0;
  for (const [i, file] of list.entries()) {
    try {
      await api.upload(`/api/docs/upload${folderId ? `?folderId=${folderId}` : ''}`, file, {
        onProgress: (p) => t.update(`Uploading ${file.name} (${i + 1}/${list.length}) — ${Math.round(p * 100)}%`),
      });
      ok += 1;
    } catch (err) {
      toast(`${file.name}: ${err.message}`, { type: 'error', timeout: 7000 });
    }
  }
  t.close();
  if (ok) toast(`Uploaded ${ok} file${ok > 1 ? 's' : ''}`);
  app.reload();
}

function quickBox() {
  return h('div.quick-box',
    h('p.quick-text', 'Upload manuals, receipts, scans or any other file.', h('br'), 'You can also drag files onto the page.'),
    h('button.btn-orange', { type: 'button', onclick: () => uploadFiles() }, 'Upload files'));
}

export const docsModule = {
  id: 'docs',
  label: 'Docs',
  singular: 'document',
  icon: 'doc',
  rootIcon: 'doc',
  emptyHint: 'Drag files from your computer onto this area, or use “Upload files”.',
  card,
  row,
  detail,
  open: (item) => preview(item),
  edit: (item) => edit(item),
  create: () => uploadFiles(),
  quickBox,
  menu: (item) => [
    { label: 'Preview', icon: 'eye', onClick: () => preview(item) },
    { label: 'Download', icon: 'download', onClick: () => download(fileUrl(item.data.fileId, { download: true })) },
    'divider',
  ],
  onExternalDrop({ files }) {
    if (files.length) uploadFiles(files);
  },
};
