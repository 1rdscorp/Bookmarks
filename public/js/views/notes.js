import { api } from '../api.js';
import { field, formatDate, formatDateTime, h, hiddenSubmit, modal, tagInput, toast } from '../dom.js';
import { icon } from '../icons.js';
import { markdownExcerpt, renderMarkdown } from '../markdown.js';
import { app } from '../state.js';
import { defaultFolder, selectedFolder, tagChips } from './common.js';

export const NOTE_COLORS = [
  { id: 'white', css: '#ffffff' },
  { id: 'yellow', css: '#fff4b8' },
  { id: 'orange', css: '#ffe0bf' },
  { id: 'red', css: '#ffd6d6' },
  { id: 'pink', css: '#ffdcef' },
  { id: 'purple', css: '#e8dcff' },
  { id: 'blue', css: '#d6eaff' },
  { id: 'teal', css: '#cff3ee' },
  { id: 'green', css: '#dcf5d0' },
  { id: 'gray', css: '#e9ecef' },
];
const colorCss = (id) => (NOTE_COLORS.find((c) => c.id === id) || NOTE_COLORS[1]).css;

/** Render trusted output of the Markdown renderer (input is escaped there). */
function markdownEl(text, cls) {
  const el = h(`div.${cls}`);
  el.innerHTML = renderMarkdown(text);
  return el;
}

function pinBadge(item) {
  return item.data.pinned ? h('span.pin-badge', { title: 'Pinned' }, icon('pin')) : null;
}

function card(item) {
  const d = item.data;
  return h('div.card.card-note', { style: { background: colorCss(d.color) } },
    pinBadge(item),
    h('div.card-body',
      item.title ? h('div.card-title', item.title) : null,
      markdownEl(d.body || '', 'note-body.markdown')),
    h('div.card-foot', tagChips(item.tags), h('span.card-date', formatDate(item.updatedAt))));
}

function row(item) {
  return h('div.row',
    h('span.row-icon', h('span.color-dot', { style: { background: colorCss(item.data.color) } })),
    h('div.row-main', h('span.row-title', item.title || 'Untitled note'), h('span.row-sub', markdownExcerpt(item.data.body, 120))),
    tagChips(item.tags, 'row-tags'),
    pinBadge(item),
    h('span.row-date', formatDate(item.updatedAt)));
}

function detail(item) {
  return h('div.detail.detail-note', { style: { borderLeftColor: colorCss(item.data.color) } },
    h('div.detail-main',
      h('span.detail-title', pinBadge(item), item.title || 'Untitled note'),
      h('p.detail-desc', markdownExcerpt(item.data.body, 400)),
      tagChips(item.tags)),
    h('div.detail-meta', h('span', `Updated ${formatDateTime(item.updatedAt)}`)));
}

function edit(item, defaults = {}) {
  const isNew = !item;
  const d = item ? item.data : { color: 'yellow' };
  let color = d.color || 'yellow';
  let pinned = Boolean(d.pinned);
  const titleInput = h('input.input.note-title-input', { type: 'text', value: item?.title || '', placeholder: 'Title', autofocus: true });
  const body = h('textarea.input.note-editor', { rows: 14, placeholder: 'Write your note… Markdown is supported: **bold**, *italic*, # headings, - lists, - [ ] tasks, [links](https://…)' }, d.body || '');
  const preview = h('div.note-preview.markdown');
  const folder = app.folderSelect(item ? item.folderId : (defaults.folderId ?? defaultFolder()));
  const tags = tagInput(item?.tags || [], app.tagSuggestions());

  const editorWrap = h('div.note-edit-area', { style: { background: colorCss(color) } }, body, preview);
  const setMode = (mode) => {
    editorWrap.classList.toggle('previewing', mode === 'preview');
    if (mode === 'preview') preview.innerHTML = renderMarkdown(body.value);
    tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  };
  const tabs = h('div.seg',
    h('button.active', { type: 'button', dataset: { mode: 'write' }, onclick: () => setMode('write') }, 'Write'),
    h('button', { type: 'button', dataset: { mode: 'preview' }, onclick: () => setMode('preview') }, 'Preview'));

  const swatches = h('div.swatches', NOTE_COLORS.map((c) => h(`button.swatch${c.id === color ? '.active' : ''}`, {
    type: 'button',
    title: c.id,
    'aria-label': `Color ${c.id}`,
    style: { background: c.css },
    onclick: (e) => {
      color = c.id;
      swatches.querySelectorAll('.swatch').forEach((s) => s.classList.remove('active'));
      e.currentTarget.classList.add('active');
      editorWrap.style.background = c.css;
    },
  })));
  const pinBtn = h(`button.btn.btn-sm${pinned ? '.active' : ''}`, {
    type: 'button',
    onclick: () => {
      pinned = !pinned;
      pinBtn.classList.toggle('active', pinned);
    },
  }, icon('pin'), 'Pin to top');

  const form = h('form.form', {
    onsubmit: async (e) => {
      e.preventDefault();
      if (!titleInput.value.trim() && !body.value.trim()) {
        toast('The note is empty', { type: 'error' });
        return;
      }
      saveBtn.disabled = true;
      const payload = {
        title: titleInput.value.trim(),
        tags: tags.value,
        folderId: selectedFolder(folder),
        data: { body: body.value, color, pinned },
      };
      try {
        if (isNew) await api.post('/api/items', { module: 'notes', ...payload });
        else await api.patch(`/api/items/${item.id}`, payload);
        m.close();
        app.reload();
      } catch (err) {
        app.notifyError(err);
        saveBtn.disabled = false;
      }
    },
  },
  titleInput,
  h('div.note-toolbar', tabs, swatches, pinBtn),
  editorWrap,
  h('div.form-cols', field('Folder', folder), h('div.field', h('span.field-label', 'Tags'), tags.el)),
  hiddenSubmit());

  // Ctrl/⌘+Enter saves from inside the text area.
  body.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  const saveBtn = h('button.btn.btn-primary', { type: 'button', onclick: () => form.requestSubmit() }, 'Save note');
  const m = modal({
    title: isNew ? 'New note' : 'Edit note',
    size: 'lg',
    content: form,
    footer: [
      item ? h('span.foot-meta', `Created ${formatDateTime(item.createdAt)}`) : null,
      h('span.spacer'),
      h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'),
      saveBtn,
    ],
  });
}

function quickBox() {
  const input = h('textarea.input', { rows: 3, placeholder: 'Jot something down…', 'aria-label': 'Quick note' });
  const btn = h('button.btn-orange', { type: 'submit' }, 'Save note');
  return h('form.quick-box', {
    onsubmit: async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) {
        edit(null);
        return;
      }
      btn.disabled = true;
      try {
        const [first, ...rest] = text.split('\n');
        await api.post('/api/items', {
          module: 'notes',
          folderId: defaultFolder(),
          title: first.slice(0, 120),
          data: { body: rest.join('\n').trim() || (first.length > 120 ? first : ''), color: 'yellow' },
        });
        input.value = '';
        toast('Note saved');
        app.reload();
      } catch (err) {
        app.notifyError(err);
      }
      btn.disabled = false;
    },
  }, input, btn);
}

export const notesModule = {
  id: 'notes',
  label: 'Notes',
  singular: 'note',
  icon: 'note',
  rootIcon: 'note',
  emptyHint: 'Notes support simple Markdown and can be colour-coded and pinned.',
  card,
  row,
  detail,
  open: (item) => edit(item),
  edit: (item) => edit(item),
  create: (defaults = {}) => edit(null, defaults),
  quickBox,
  menu: (item) => [
    {
      label: item.data.pinned ? 'Unpin' : 'Pin to top',
      icon: 'pin',
      onClick: async () => {
        await api.patch(`/api/items/${item.id}`, { data: { pinned: !item.data.pinned } }).catch(app.notifyError);
        app.loadItems();
      },
    },
    { label: 'Copy text', icon: 'copy', onClick: () => navigator.clipboard.writeText(`${item.title}\n\n${item.data.body || ''}`).then(() => toast('Copied')) },
    'divider',
  ],
};
