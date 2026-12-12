import { api, fileUrl } from '../api.js';
import {
  domainOf, field, formatDate, h, hashHue, hiddenSubmit, modal, pickFiles, safeHref, tagInput, toast,
} from '../dom.js';
import { icon } from '../icons.js';
import { app } from '../state.js';
import { defaultFolder, selectedFolder, tagChips } from './common.js';

function linkAttrs(item) {
  const href = safeHref(item.data.url);
  return {
    href: href || null,
    target: app.settings().openInNewTab ? '_blank' : null,
    rel: 'noopener noreferrer',
    onclick: () => {
      if (!item.deletedAt) api.post(`/api/items/${item.id}/visit`).catch(() => {});
    },
  };
}

function favicon(item, cls = 'favicon') {
  if (item.data.iconFile) {
    const img = h(`img.${cls}`, { src: fileUrl(item.data.iconFile), alt: '', loading: 'lazy' });
    img.addEventListener('error', () => img.replaceWith(icon('globe', cls)));
    return img;
  }
  return icon('globe', cls);
}

function placeholder(item) {
  const domain = domainOf(item.data.url) || 'link';
  const hue = hashHue(domain);
  return h('div.thumb-ph', { style: { background: `linear-gradient(135deg, hsl(${hue} 55% 95%), hsl(${(hue + 40) % 360} 50% 88%))`, color: `hsl(${hue} 35% 35%)` } },
    item.data.iconFile ? favicon(item, 'ph-icon') : h('span.ph-letter', { style: { background: `hsl(${hue} 45% 55%)` } }, domain.charAt(0).toUpperCase()),
    h('span.ph-domain', domain));
}

function thumb(item) {
  if (!item.data.thumbFile) return placeholder(item);
  const img = h('img', { src: fileUrl(item.data.thumbFile), alt: '', loading: 'lazy' });
  img.addEventListener('error', () => img.replaceWith(placeholder(item)));
  return img;
}

// A card is the picture of the site, its title, its icon and the date it was
// saved. Description, tags and visits are in the list and details views.
function card(item) {
  const d = item.data;
  const hover = [d.url, d.description].filter(Boolean).join('\n');
  return h('div.card.card-bookmark',
    h(d.thumbFile && d.thumbShot ? 'a.card-thumb.thumb-shot' : 'a.card-thumb', { ...linkAttrs(item), tabindex: '-1', 'aria-hidden': 'true' }, thumb(item)),
    h('div.card-body',
      h('a.card-title', { ...linkAttrs(item), title: hover }, item.title || domainOf(d.url))),
    h('div.card-foot',
      icon('grip', 'grip'),
      favicon(item),
      h('span.card-date', formatDate(item.createdAt))));
}

function row(item) {
  const d = item.data;
  return h('div.row',
    h('span.row-icon', favicon(item)),
    h('div.row-main',
      h('a.row-title', linkAttrs(item), item.title || d.url),
      h('span.row-sub', domainOf(d.url))),
    tagChips(item.tags, 'row-tags'),
    h('span.row-date', formatDate(item.createdAt)));
}

function detail(item) {
  const d = item.data;
  return h('div.detail',
    h('a.detail-thumb', { ...linkAttrs(item), tabindex: '-1', 'aria-hidden': 'true' }, thumb(item)),
    h('div.detail-main',
      h('a.detail-title', linkAttrs(item), item.title || d.url),
      h('a.detail-url', linkAttrs(item), favicon(item), h('span', d.url)),
      d.description ? h('p.detail-desc', d.description) : null,
      d.notes ? h('p.detail-notes', d.notes) : null,
      tagChips(item.tags)),
    h('div.detail-meta', h('span', formatDate(item.createdAt)), d.visits ? h('span', `${d.visits} visit${d.visits > 1 ? 's' : ''}`) : null));
}

// ------------------------------------------------------------------ editor

async function fetchMeta(url) {
  return api.post('/api/meta', { url });
}

function edit(item, defaults = {}) {
  const isNew = !item;
  const d = item ? { ...item.data } : { url: defaults.url || '' };
  let thumbFile = d.thumbFile || null;
  let thumbShot = Boolean(d.thumbShot);
  let iconFile = d.iconFile || null;

  const urlInput = h('input.input', { type: 'url', value: d.url || '', placeholder: 'https://example.com', required: true, autofocus: true });
  const titleInput = h('input.input', { type: 'text', value: item?.title || '', placeholder: 'Title' });
  const descInput = h('textarea.input', { rows: 3, placeholder: 'Short description' }, d.description || '');
  const notesInput = h('textarea.input', { rows: 3, placeholder: 'Private notes' }, d.notes || '');
  const folder = app.folderSelect(item ? item.folderId : (defaults.folderId ?? defaultFolder()));
  const tags = tagInput(item?.tags || [], app.tagSuggestions());
  const preview = h('div.thumb-preview');
  const fetchBtn = h('button.btn', { type: 'button', onclick: () => doFetch(true) }, icon('refresh'), 'Fetch');

  const renderPreview = () => {
    preview.replaceChildren(thumbFile
      ? h('img', { src: fileUrl(thumbFile), alt: 'Preview image' })
      : h('div.thumb-preview-empty', icon('image'), h('span', 'No preview image')));
  };
  renderPreview();

  async function doFetch(overwrite) {
    const url = urlInput.value.trim();
    if (!url) {
      urlInput.focus();
      return;
    }
    fetchBtn.disabled = true;
    fetchBtn.classList.add('loading');
    try {
      const meta = await fetchMeta(url);
      urlInput.value = meta.url;
      if (meta.title && (overwrite || !titleInput.value)) titleInput.value = meta.title;
      if (meta.description && (overwrite || !descInput.value)) descInput.value = meta.description;
      if (meta.thumbFile) {
        thumbFile = meta.thumbFile;
        thumbShot = Boolean(meta.thumbShot);
      }
      if (meta.iconFile) iconFile = meta.iconFile;
      renderPreview();
      if (!meta.thumbFile && !meta.iconFile && !meta.title) toast('The page did not provide any preview information');
    } catch (err) {
      toast(err.message, { type: 'error' });
    } finally {
      fetchBtn.disabled = false;
      fetchBtn.classList.remove('loading');
    }
  }

  const form = h('form.form', {
    onsubmit: async (e) => {
      e.preventDefault();
      const payload = {
        title: titleInput.value.trim() || domainOf(urlInput.value.trim()),
        tags: tags.value,
        folderId: selectedFolder(folder),
        data: {
          url: urlInput.value.trim(),
          description: descInput.value,
          notes: notesInput.value,
          thumbFile: thumbFile || null,
          thumbShot: Boolean(thumbFile && thumbShot),
          iconFile: iconFile || null,
        },
      };
      const btn = saveBtn;
      btn.disabled = true;
      try {
        if (isNew) await api.post('/api/items', { module: 'bookmarks', ...payload });
        else await api.patch(`/api/items/${item.id}`, payload);
        m.close();
        toast(isNew ? 'Bookmark saved' : 'Bookmark updated');
        app.reload();
      } catch (err) {
        app.notifyError(err);
        btn.disabled = false;
      }
    },
  },
  h('div.field', h('span.field-label', 'Address (URL)'), h('div.input-row', urlInput, fetchBtn)),
  field('Title', titleInput),
  field('Description', descInput),
  h('div.form-cols',
    field('Folder', folder),
    h('div.field', h('span.field-label', 'Tags'), tags.el)),
  h('div.field',
    h('span.field-label', 'Preview image'),
    h('div.thumb-editor', preview,
      h('div.thumb-buttons',
        h('button.btn.btn-sm', {
          type: 'button',
          onclick: async () => {
            const [file] = await pickFiles({ accept: 'image/*' });
            if (!file) return;
            try {
              const res = await api.upload('/api/files', file);
              thumbFile = res.file.id;
              thumbShot = false;
              renderPreview();
            } catch (err) {
              app.notifyError(err);
            }
          },
        }, icon('upload'), 'Upload image'),
        h('button.btn.btn-sm', { type: 'button', onclick: () => doFetch(false) }, icon('refresh'), 'From page'),
        h('button.btn.btn-sm', { type: 'button', onclick: () => { thumbFile = null; thumbShot = false; renderPreview(); } }, icon('x'), 'Remove')))),
  field('Notes', notesInput),
  hiddenSubmit());

  const saveBtn = h('button.btn.btn-primary', { type: 'button', onclick: () => form.requestSubmit() }, isNew ? 'Add bookmark' : 'Save');
  const m = modal({
    title: isNew ? 'New bookmark' : 'Edit bookmark',
    content: form,
    footer: [
      item ? h('a.btn.btn-link', { ...linkAttrs(item), target: '_blank' }, icon('external'), 'Open link') : null,
      h('span.spacer'),
      h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'),
      saveBtn,
    ],
  });
  if (isNew && defaults.url) doFetch(true);
}

// --------------------------------------------------------------- quick add

async function quickAdd(url, { folderId = defaultFolder() } = {}) {
  const t = toast('Fetching page preview…', { timeout: 0 });
  let meta = null;
  try {
    meta = await fetchMeta(url);
  } catch (err) {
    t.close();
    if (err.status === 400) {
      toast(err.message, { type: 'error' });
      return false;
    }
    toast('Saved without a preview — the page could not be loaded', { type: 'warn' });
  }
  t.close();
  try {
    const finalUrl = meta?.url || url;
    await api.post('/api/items', {
      module: 'bookmarks',
      folderId,
      tags: app.state.view.kind === 'tag' ? [app.state.view.tag] : [],
      title: meta?.title || domainOf(finalUrl),
      data: {
        url: finalUrl,
        description: meta?.description || '',
        thumbFile: meta?.thumbFile || null,
        thumbShot: Boolean(meta?.thumbShot),
        iconFile: meta?.iconFile || null,
      },
    });
    if (meta) toast('Bookmark added');
    await app.reload();
    return true;
  } catch (err) {
    app.notifyError(err);
    return false;
  }
}

function quickBox() {
  const input = h('input.input', { type: 'text', placeholder: 'Paste a link…', 'aria-label': 'Link to add' });
  const btn = h('button.btn-orange', { type: 'submit' }, 'Add link');
  return h('form.quick-box', {
    onsubmit: async (e) => {
      e.preventDefault();
      const url = input.value.trim();
      if (!url) {
        input.focus();
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Adding…';
      if (await quickAdd(url)) input.value = '';
      btn.disabled = false;
      btn.textContent = 'Add link';
    },
  },
  h('p.quick-text', 'Save a link in this folder.', h('br'), 'Title and preview are fetched for you.'),
  h('div.quick-row', input),
  btn);
}

// ------------------------------------------------------------------- tools

let refreshing = false;

/**
 * Fetch the preview (picture of the site and icon) of each bookmark again,
 * a few at a time, with progress and a Stop button in a message.
 * `keepUploaded` keeps pictures the user uploaded.
 */
export async function refreshPreviews(targets, { keepUploaded = true } = {}) {
  if (refreshing) {
    toast('Previews are already being refreshed');
    return;
  }
  refreshing = true;
  let stopped = false;
  let done = 0;
  let found = 0;
  const total = targets.length;
  const progress = toast(`Refreshing previews 0/${total}…`, {
    timeout: 0,
    action: { label: 'Stop', run: () => { stopped = true; } },
  });
  const queue = [...targets];
  const worker = async () => {
    while (queue.length && !stopped) {
      const item = queue.shift();
      try {
        const res = await api.post(`/api/items/${item.id}/refresh-meta`, { keepUploaded });
        if (res.found.thumb || res.found.icon) found += 1;
      } catch {
        /* skip pages that cannot be loaded */
      }
      done += 1;
      progress.update(`Refreshing previews ${done}/${total}…`);
    }
  };
  try {
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    refreshing = false;
    progress.close();
  }
  toast(stopped
    ? `Stopped after ${done} of ${total} bookmark(s); ${found} updated`
    : `Updated previews for ${found} of ${total} bookmark(s)`, { timeout: 8000 });
  app.loadItems();
}

/** True while refreshPreviews() is running. */
export const refreshingPreviews = () => refreshing;

function getThumbnails() {
  // Where the app can take pictures of sites, a page's own image is replaced
  // too; an image you uploaded yourself is kept.
  const shots = app.state.status.screenshots;
  const wanted = (d) => !d.thumbFile || !d.iconFile || (shots && !d.thumbShot);
  const targets = app.state.items.filter((i) => !i.deletedAt && /^https?:/i.test(i.data.url || '') && wanted(i.data));
  if (!targets.length) {
    toast(shots ? 'Every bookmark in this view already has a picture of its site' : 'Every bookmark in this view already has a preview');
    return;
  }
  refreshPreviews(targets, { keepUploaded: true });
}

export const bookmarksModule = {
  id: 'bookmarks',
  label: 'Bookmarks',
  singular: 'bookmark',
  icon: 'bookmark',
  rootIcon: 'globe',
  emptyHint: 'Paste a link anywhere on the page, use “Add link” in the tools panel, or drag a link here.',
  card,
  row,
  detail,
  open(item) {
    const href = safeHref(item.data.url);
    if (!href) return;
    api.post(`/api/items/${item.id}/visit`).catch(() => {});
    window.open(href, '_blank', 'noopener,noreferrer');
  },
  edit: (item) => edit(item),
  create: (defaults = {}) => edit(null, defaults),
  quickBox,
  quickAdd,
  tools: () => [
    h('button.tool-link', { type: 'button', onclick: getThumbnails }, icon('image'), h('span', 'Get thumbnails')),
    app.state.status.desktop ? null
      : h('button.tool-link', { type: 'button', onclick: () => import('./dialogs.js').then((d) => d.publicDialog()) }, icon('globe'), h('span', 'Public settings')),
  ],
  menu: (item) => [
    { label: 'Open link', icon: 'external', onClick: () => bookmarksModule.open(item) },
    { label: 'Copy link', icon: 'copy', onClick: () => navigator.clipboard.writeText(item.data.url).then(() => toast('Link copied')) },
    {
      label: 'Refresh preview',
      icon: 'refresh',
      onClick: async () => {
        try {
          const res = await api.post(`/api/items/${item.id}/refresh-meta`, {});
          toast(res.found.thumb ? 'Preview updated' : 'No preview image found on that page');
          app.loadItems();
        } catch (err) {
          app.notifyError(err);
        }
      },
    },
    'divider',
  ],
  onExternalDrop({ url }) {
    const link = (url || '').split('\n').find((l) => /^https?:\/\//i.test(l.trim()));
    if (link) quickAdd(link.trim());
  },
};
