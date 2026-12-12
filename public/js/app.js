import { api, fileUrl, isOwnChange, setUnauthorizedHandler } from './api.js';
import { applyAppearance } from './appearance.js';
import {
  $, clear, closeMenu, closeTopModal, confirmDialog, h, hasOpenModal, iconButton, initials, promptDialog, showMenu, toast,
} from './dom.js';
import { icon } from './icons.js';
import { FOLDER_COLORS, app } from './state.js';
import { renderAuth } from './views/auth.js';
import { bookmarksModule } from './views/bookmarks.js';
import { browserDialog } from './views/browser.js';
import { contactsModule } from './views/contacts.js';
import * as dialogs from './views/dialogs.js';
import { docsModule } from './views/docs.js';
import { notesModule } from './views/notes.js';
import { syncDialog, syncSummary } from './views/sync.js';

const MODULES = { bookmarks: bookmarksModule, contacts: contactsModule, notes: notesModule, docs: docsModule };
const ORDER = ['bookmarks', 'contacts', 'notes', 'docs'];
const S = app.state;

app.modules = MODULES;
app.order = ORDER;

const ui = {}; // persistent layout elements
let drag = null; // current drag payload: { type: 'items', ids } | { type: 'folder', folder }

// ------------------------------------------------------------ local prefs
const prefs = JSON.parse(localStorage.getItem('bh-prefs') || '{}');
const savePrefs = () => localStorage.setItem('bh-prefs', JSON.stringify(prefs));
prefs.sections ||= {};

// ================================================================= helpers

app.mod = () => MODULES[S.module];
app.settings = () => S.user.settings;
app.currentFolderId = () => (S.view.kind === 'folder' ? S.view.folderId : null);
app.folderById = (id) => S.folders.find((f) => f.id === id);
app.tagSuggestions = () => S.tags.map((t) => t.tag);

app.folderPath = (id) => {
  const path = [];
  let f = app.folderById(id);
  let guard = 0;
  while (f && guard++ < 100) {
    path.unshift(f);
    f = f.parentId ? app.folderById(f.parentId) : null;
  }
  return path;
};

function childrenOf(parentId, section) {
  return S.folders
    .filter((f) => (f.parentId ?? null) === (parentId ?? null) && f.section === section)
    .sort((a, b) => a.position - b.position || a.id - b.id);
}

/** Folder choices for <select> elements, as a flattened indented tree. */
app.folderOptions = (folders = S.folders, { includeRoot = true, excludeSubtreeOf = null } = {}) => {
  const out = [];
  const excluded = new Set();
  if (excludeSubtreeOf) {
    const stack = [excludeSubtreeOf];
    while (stack.length) {
      const id = stack.pop();
      excluded.add(id);
      folders.filter((f) => f.parentId === id).forEach((f) => stack.push(f.id));
    }
  }
  const walk = (parentId, section, depth) => {
    folders
      .filter((f) => (f.parentId ?? null) === parentId && f.section === section && !excluded.has(f.id))
      .sort((a, b) => a.position - b.position || a.id - b.id)
      .forEach((f) => {
        out.push({ value: String(f.id), label: `${' '.repeat(depth)}${f.name}`, section });
        walk(f.id, section, depth + 1);
      });
  };
  if (includeRoot) out.push({ value: '', label: app.mod().label, section: 'private' });
  walk(null, 'private', includeRoot ? 1 : 0);
  if (folders.some((f) => f.section === 'public')) {
    out.push({ value: '__public', label: '— Public —', disabled: true });
    walk(null, 'public', 1);
  }
  return out;
};

app.folderSelect = (selected) => h('select.input', { name: 'folder' },
  app.folderOptions().map((o) => h('option', { value: o.value, disabled: o.disabled, selected: String(selected ?? '') === o.value }, o.label)));

app.updateSettings = async (patch) => {
  const { user } = await api.patch('/api/me', { settings: patch });
  S.user = user;
  return user;
};

app.notifyError = (err) => toast(err.message || String(err), { type: 'error', timeout: 6000 });

// ================================================================ routing

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [module, kind, ...rest] = raw.split('/');
  const arg = rest.length ? decodeURIComponent(rest.join('/')) : '';
  const mod = MODULES[module] ? module : 'bookmarks';
  if (kind === 'f') return { module: mod, view: { kind: 'folder', folderId: Number(arg) || null } };
  if (kind === 't') return { module: mod, view: { kind: 'tag', tag: arg } };
  if (kind === 'trash') return { module: mod, view: { kind: 'trash' } };
  if (kind === 'search') return { module: mod, view: { kind: 'search', q: arg, scope: 'module' } };
  if (kind === 'search-all') return { module: mod, view: { kind: 'search', q: arg, scope: 'all' } };
  return { module: mod, view: { kind: 'folder', folderId: null } };
}

app.hrefFor = (view, module = S.module) => {
  switch (view.kind) {
    case 'folder': return view.folderId ? `#/${module}/f/${view.folderId}` : `#/${module}`;
    case 'tag': return `#/${module}/t/${encodeURIComponent(view.tag)}`;
    case 'trash': return `#/${module}/trash`;
    case 'search': return `#/${module}/${view.scope === 'all' ? 'search-all' : 'search'}/${encodeURIComponent(view.q)}`;
    default: return `#/${module}`;
  }
};

app.go = (view, module = S.module) => {
  const href = app.hrefFor(view, module);
  if (location.hash === href) onRoute();
  else location.hash = href;
};

async function onRoute() {
  if (!S.user) return;
  const { module, view } = parseHash();
  const moduleChanged = module !== S.module || !S.foldersLoaded;
  S.module = module;
  S.view = view;
  S.selection.clear();
  closeMobilePanels();
  if (moduleChanged) {
    S.sidebarTab = view.kind === 'tag' ? 'tags' : S.sidebarTab;
    await loadStructure();
  }
  if (view.kind === 'folder' && view.folderId && !app.folderById(view.folderId)) {
    app.go({ kind: 'folder', folderId: null });
    return;
  }
  renderHeader();
  renderSidebar();
  renderTools();
  await loadItems();
}

// ============================================================ data loading

async function loadStructure() {
  try {
    const [folders, tags, stats] = await Promise.all([
      api.get(`/api/folders?module=${S.module}`),
      api.get(`/api/tags?module=${S.module}`),
      api.get('/api/stats'),
    ]);
    S.folders = folders.folders;
    S.publicSection = folders.publicSection;
    S.tags = tags.tags;
    S.stats = stats.stats;
    S.foldersLoaded = true;
  } catch (err) {
    app.notifyError(err);
  }
}

let itemsRequest = 0;
async function loadItems() {
  const req = ++itemsRequest;
  const v = S.view;
  const sort = app.settings().sort[S.module] || 'manual';
  const params = new URLSearchParams({ module: S.module, sort });
  if (v.kind === 'folder') params.set('folder', v.folderId ? String(v.folderId) : 'root');
  if (v.kind === 'tag') params.set('tag', v.tag);
  if (v.kind === 'trash') params.set('trash', '1');
  if (v.kind === 'search') {
    params.set('q', v.q);
    if (v.scope === 'all') params.set('module', 'all');
  }
  S.loading = true;
  renderMain();
  try {
    const { items } = await api.get(`/api/items?${params}`);
    if (req !== itemsRequest) return;
    S.items = items;
  } catch (err) {
    if (req !== itemsRequest) return;
    S.items = [];
    app.notifyError(err);
  }
  S.loading = false;
  for (const id of [...S.selection]) if (!S.items.some((i) => i.id === id)) S.selection.delete(id);
  renderMain();
}

/** Reload what changed after an edit. */
app.reload = async ({ structure = true } = {}) => {
  if (structure) await loadStructure();
  renderSidebar();
  renderTools();
  await loadItems();
};

// ================================================================== layout

function buildLayout() {
  const root = $('#app');
  clear(root);
  ui.header = h('header.topbar');
  ui.sidebar = h('aside.sidebar', { 'aria-label': 'Folders and tags' });
  ui.main = h('main.main');
  ui.tools = h('aside.tools', { 'aria-label': 'Tools' });
  ui.scrim = h('div.scrim', { onclick: closeMobilePanels });
  root.append(h('div.app', ui.header, h('div.layout', ui.sidebar, ui.main, ui.tools, ui.scrim)));
  applyToolsVisibility();
}

function applyToolsVisibility() {
  document.body.classList.toggle('tools-hidden', !app.settings().rightPanel);
}

function closeMobilePanels() {
  document.body.classList.remove('sidebar-open', 'tools-open');
}

function toggleSidebar() {
  if (window.matchMedia('(max-width: 760px)').matches) {
    document.body.classList.toggle('sidebar-open');
    document.body.classList.remove('tools-open');
  } else {
    document.body.classList.toggle('sidebar-collapsed');
  }
}

function toggleTools() {
  if (window.matchMedia('(max-width: 1100px)').matches) {
    document.body.classList.toggle('tools-open');
    document.body.classList.remove('sidebar-open');
  } else {
    const next = !app.settings().rightPanel;
    S.user.settings.rightPanel = next;
    applyToolsVisibility();
    app.updateSettings({ rightPanel: next }).catch(app.notifyError);
  }
}

// ------------------------------------------------------------------ header

function avatarEl(size = 40) {
  const s = app.settings();
  if (s.avatarFile) return h('img.avatar', { src: fileUrl(s.avatarFile), alt: '', style: { width: `${size}px`, height: `${size}px` } });
  return h('span.avatar', { style: { background: s.avatarColor || '#1f4f3f', width: `${size}px`, height: `${size}px`, fontSize: `${Math.round(size * 0.38)}px` } },
    initials(S.user.displayName));
}
app.avatarEl = avatarEl;

function renderHeader() {
  clear(ui.header);
  const brand = h('a.brand', { href: '#/bookmarks', title: S.status.appName },
    h('span.brand-mark', icon('bookmark')),
    h('span.brand-name', S.status.appName));
  const nav = h('nav.modnav', { 'aria-label': 'Sections' },
    ORDER.map((id) => {
      const m = MODULES[id];
      return h(`a.modnav-item${id === S.module ? '.active' : ''}`, { href: `#/${id}`, 'aria-current': id === S.module ? 'page' : null },
        h('span.modnav-circle', icon(m.icon)),
        h('span.modnav-label', m.label));
    }));
  const accountBtn = h('button.account-btn', {
    type: 'button',
    'aria-haspopup': 'menu',
    onclick: (e) => {
      e.stopPropagation();
      const desktop = S.status.desktop;
      // In the desktop app: its own window, or a browser opened from it.
      const appWindow = desktop && S.status.session === 'app';
      const inBrowser = desktop && S.status.session === 'browser';
      showMenu(accountBtn, [
        desktop ? { header: S.user.displayName } : { header: `Signed in as ${S.user.username}` },
        { label: 'Settings', icon: 'settings', onClick: () => dialogs.settingsDialog() },
        desktop
          ? { label: 'Sync between computers', icon: 'cloud', onClick: () => syncDialog() }
          : { label: 'Public page', icon: 'globe', onClick: () => dialogs.publicDialog() },
        { label: 'Import', icon: 'import', onClick: () => dialogs.importDialog() },
        { label: 'Export', icon: 'export', onClick: () => dialogs.exportDialog() },
        { label: 'Help', icon: 'help', onClick: () => dialogs.helpDialog() },
        ...(appWindow ? ['divider', { label: 'Open in browser', icon: 'external', onClick: () => browserDialog() }] : []),
        ...(inBrowser ? ['divider', { label: 'Sign out of this browser', icon: 'logout', onClick: signOut }] : []),
        ...(desktop ? [] : ['divider', { label: 'Sign out', icon: 'logout', onClick: signOut }]),
      ]);
    },
  }, avatarEl(40), h('span.account-name', S.user.displayName, icon('chevron-down', 'account-caret')));
  ui.header.append(brand, nav, h('div.topbar-spacer'), h('div.account', accountBtn));
}

async function signOut() {
  await api.post('/api/auth/logout').catch(() => {});
  location.hash = '';
  location.reload();
}

// ----------------------------------------------------------------- sidebar

function renderSidebar() {
  clear(ui.sidebar);
  const tabs = h('div.sb-tabs', { role: 'tablist' },
    h(`button.sb-tab${S.sidebarTab === 'folders' ? '.active' : ''}`, { type: 'button', role: 'tab', onclick: () => { S.sidebarTab = 'folders'; renderSidebar(); } }, 'Folders'),
    h(`button.sb-tab${S.sidebarTab === 'tags' ? '.active' : ''}`, { type: 'button', role: 'tab', onclick: () => { S.sidebarTab = 'tags'; renderSidebar(); } }, 'Tags'));
  const actions = S.sidebarTab === 'folders'
    ? h('div.sb-actions',
      iconButton('plus-square', 'New folder', () => dialogs.folderDialog({ parentId: app.currentFolderId() })),
      iconButton('pencil', 'Edit folder', () => {
        const f = app.folderById(app.currentFolderId());
        if (f) dialogs.folderDialog({ folder: f });
        else toast('Select a folder first');
      }),
      iconButton('trash', 'Delete folder', () => {
        const f = app.folderById(app.currentFolderId());
        if (f) deleteFolder(f);
        else toast('Select a folder first');
      }))
    : h('div.sb-actions',
      iconButton('pencil', 'Rename tag', () => (S.view.kind === 'tag' ? renameTag(S.view.tag) : toast('Select a tag first'))),
      iconButton('trash', 'Delete tag', () => (S.view.kind === 'tag' ? deleteTag(S.view.tag) : toast('Select a tag first'))));
  ui.sidebar.append(h('div.sb-head', tabs, actions));

  const scroll = h('div.sb-scroll');
  if (S.sidebarTab === 'folders') {
    scroll.append(sectionBlock('private'));
    if (S.publicSection) scroll.append(sectionBlock('public'));
  } else {
    scroll.append(tagList());
  }
  ui.sidebar.append(scroll);

  const trashCount = S.stats?.[S.module]?.trash || 0;
  ui.sidebar.append(h(`a.sb-trash${S.view.kind === 'trash' ? '.active' : ''}`, { href: app.hrefFor({ kind: 'trash' }) },
    icon('trash'), h('span', 'Trash'), trashCount ? h('span.badge', String(trashCount)) : null));
}

function sectionBlock(section) {
  const key = `${S.module}:${section}`;
  const collapsed = prefs.sections[key] ?? (section === 'public');
  const head = h(`div.sb-section-head.${section}`, {
    onclick: () => {
      prefs.sections[key] = !collapsed;
      savePrefs();
      renderSidebar();
    },
  },
  icon(collapsed ? 'caret-right' : 'caret-down', 'sb-caret'),
  h('span', section === 'private' ? 'Private' : 'Public'),
  h('button.sb-section-add', {
    type: 'button',
    title: `New ${section} folder`,
    'aria-label': `New ${section} folder`,
    onclick: (e) => {
      e.stopPropagation();
      dialogs.folderDialog({ parentId: null, section });
    },
  }, icon('plus')));
  if (section === 'public') {
    attachDrop(head, { kind: 'section', section });
  }
  const block = h('div.sb-section', head);
  if (collapsed) return block;
  const tree = h('ul.tree', { role: 'tree' });
  if (section === 'private') {
    const rootActive = S.view.kind === 'folder' && !S.view.folderId;
    const rootRow = h(`a.tree-row.root${rootActive ? '.active' : ''}`, { href: app.hrefFor({ kind: 'folder', folderId: null }), role: 'treeitem' },
      h('span.tree-caret-space'),
      icon(app.mod().rootIcon, 'tree-icon root-icon'),
      h('span.tree-label', app.mod().label));
    attachDrop(rootRow, { kind: 'root' });
    tree.append(h('li', rootRow, h('ul.tree', childrenOf(null, 'private').map((f) => treeNode(f, 1)))));
  } else {
    const top = childrenOf(null, 'public');
    if (!top.length) {
      tree.append(h('li.tree-hint', 'Folders here appear on your public page. Use + to add one.'));
    }
    top.forEach((f) => tree.append(treeNode(f, 0)));
  }
  block.append(tree);
  return block;
}

function treeNode(folder, depth) {
  const kids = childrenOf(folder.id, folder.section);
  const active = S.view.kind === 'folder' && S.view.folderId === folder.id;
  const caret = kids.length
    ? h('button.tree-caret', {
      type: 'button',
      'aria-label': folder.collapsed ? 'Expand' : 'Collapse',
      onclick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        folder.collapsed = !folder.collapsed;
        renderSidebar();
        api.patch(`/api/folders/${folder.id}`, { collapsed: folder.collapsed }).catch(app.notifyError);
      },
    }, icon(folder.collapsed ? 'caret-right' : 'caret-down'))
    : h('span.tree-caret-space');
  const row = h(`a.tree-row${active ? '.active' : ''}`, {
    href: app.hrefFor({ kind: 'folder', folderId: folder.id }),
    role: 'treeitem',
    draggable: 'true',
    style: { paddingLeft: `${6 + depth * 17}px` },
    oncontextmenu: (e) => {
      e.preventDefault();
      folderMenu(folder, { x: e.clientX, y: e.clientY });
    },
  },
  caret,
  icon(active ? 'folder-open' : 'folder', `tree-icon folder-color-${folder.color || 'default'}`),
  h('span.tree-label', folder.name));
  row.addEventListener('dragstart', (e) => {
    drag = { type: 'folder', folder };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', folder.name);
  });
  row.addEventListener('dragend', () => { drag = null; });
  attachDrop(row, { kind: 'folder', folder });
  return h('li', row, kids.length && !folder.collapsed ? h('ul.tree', kids.map((k) => treeNode(k, depth + 1))) : null);
}

function isInSubtree(folderId, ancestorId) {
  let f = app.folderById(folderId);
  let guard = 0;
  while (f && guard++ < 100) {
    if (f.id === ancestorId) return true;
    f = f.parentId ? app.folderById(f.parentId) : null;
  }
  return false;
}

function dropZone(e, el) {
  const r = el.getBoundingClientRect();
  const y = (e.clientY - r.top) / r.height;
  return y < 0.28 ? 'before' : y > 0.72 ? 'after' : 'into';
}

function attachDrop(el, target) {
  const clean = () => el.classList.remove('drop-into', 'drop-before', 'drop-after');
  el.addEventListener('dragover', (e) => {
    if (!drag) return;
    if (drag.type === 'items') {
      if (target.kind === 'section') return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      el.classList.add('drop-into');
      return;
    }
    if (drag.type === 'folder') {
      if (target.kind === 'folder' && isInSubtree(target.folder.id, drag.folder.id)) return;
      e.preventDefault();
      const zone = target.kind === 'folder' ? dropZone(e, el) : 'into';
      clean();
      el.classList.add(`drop-${zone}`);
    }
  });
  el.addEventListener('dragleave', clean);
  el.addEventListener('drop', async (e) => {
    clean();
    if (!drag) return;
    e.preventDefault();
    const payload = drag;
    drag = null;
    try {
      if (payload.type === 'items') {
        const folderId = target.kind === 'folder' ? target.folder.id : null;
        await api.post('/api/items/move', { ids: payload.ids, folderId });
        toast(`Moved ${payload.ids.length} item${payload.ids.length > 1 ? 's' : ''} to ${target.kind === 'folder' ? target.folder.name : app.mod().label}`);
        S.selection.clear();
        await app.reload({ structure: false });
      } else if (payload.type === 'folder') {
        const f = payload.folder;
        let body;
        if (target.kind === 'root') body = { parentId: null, section: 'private' };
        else if (target.kind === 'section') body = { parentId: null, section: target.section };
        else {
          const zone = dropZone(e, el);
          const t = target.folder;
          if (t.id === f.id) return;
          if (zone === 'into') body = { parentId: t.id };
          else {
            const siblings = childrenOf(t.parentId, t.section).filter((x) => x.id !== f.id);
            body = { parentId: t.parentId, section: t.section, index: siblings.indexOf(t) + (zone === 'after' ? 1 : 0) };
          }
        }
        await api.patch(`/api/folders/${f.id}`, body);
        await app.reload();
      }
    } catch (err) {
      app.notifyError(err);
    }
  });
}

function folderMenu(folder, at) {
  showMenu(at, [
    { label: 'Open', icon: 'folder-open', onClick: () => app.go({ kind: 'folder', folderId: folder.id }) },
    { label: 'New subfolder', icon: 'plus', onClick: () => dialogs.folderDialog({ parentId: folder.id }) },
    { label: 'Edit…', icon: 'pencil', onClick: () => dialogs.folderDialog({ folder }) },
    'divider',
    { header: 'Color' },
    ...FOLDER_COLORS.map((c) => ({
      label: c.label,
      swatch: c.css,
      checked: (folder.color || '') === c.id,
      onClick: async () => {
        await api.patch(`/api/folders/${folder.id}`, { color: c.id }).catch(app.notifyError);
        await app.reload({ structure: true });
      },
    })),
    'divider',
    { label: 'Sort contents A–Z', icon: 'sort', onClick: () => sortAlphabetically(folder.id) },
    { label: 'Delete folder', icon: 'trash', danger: true, onClick: () => deleteFolder(folder) },
  ]);
}

async function deleteFolder(folder) {
  const ok = await confirmDialog(`Delete the folder “${folder.name}” and all of its subfolders? Items inside will be moved to the trash.`, {
    title: 'Delete folder', okLabel: 'Delete', danger: true,
  });
  if (!ok) return;
  try {
    const res = await api.del(`/api/folders/${folder.id}`);
    toast(`Folder deleted${res.trashedItems ? ` — ${res.trashedItems} item(s) moved to trash` : ''}`);
    if (S.view.kind === 'folder' && S.view.folderId && isInSubtree(S.view.folderId, folder.id)) {
      app.go({ kind: 'folder', folderId: folder.parentId || null });
    }
    await app.reload();
  } catch (err) {
    app.notifyError(err);
  }
}

function tagList() {
  if (!S.tags.length) return h('div.sb-empty', 'No tags yet. Add tags when editing an item.');
  return h('ul.tag-list', S.tags.map((t) => {
    const active = S.view.kind === 'tag' && S.view.tag.toLowerCase() === t.tag.toLowerCase();
    return h('li', h(`a.tree-row${active ? '.active' : ''}`, {
      href: app.hrefFor({ kind: 'tag', tag: t.tag }),
      oncontextmenu: (e) => {
        e.preventDefault();
        showMenu({ x: e.clientX, y: e.clientY }, [
          { label: 'Rename tag', icon: 'pencil', onClick: () => renameTag(t.tag) },
          { label: 'Delete tag', icon: 'trash', danger: true, onClick: () => deleteTag(t.tag) },
        ]);
      },
    }, icon('tag', 'tree-icon tag-icon'), h('span.tree-label', t.tag), h('span.tree-count', String(t.count))));
  }));
}

async function renameTag(tag) {
  const to = await promptDialog('New name', { title: `Rename tag “${tag}”`, value: tag });
  if (!to || !to.trim() || to === tag) return;
  try {
    await api.post('/api/tags/rename', { module: S.module, from: tag, to: to.trim() });
    await loadStructure();
    app.go({ kind: 'tag', tag: to.trim() });
  } catch (err) {
    app.notifyError(err);
  }
}

async function deleteTag(tag) {
  if (!(await confirmDialog(`Remove the tag “${tag}” from every item? The items themselves are kept.`, { okLabel: 'Remove tag', danger: true }))) return;
  try {
    await api.post('/api/tags/rename', { module: S.module, from: tag, to: '' });
    await loadStructure();
    app.go({ kind: 'folder', folderId: null });
  } catch (err) {
    app.notifyError(err);
  }
}

// --------------------------------------------------------------- main area

function viewTitle() {
  const v = S.view;
  if (v.kind === 'folder') {
    if (!v.folderId) return [h('span.crumb.current', app.mod().label)];
    const path = app.folderPath(v.folderId);
    const parts = [];
    path.forEach((f, i) => {
      if (i) parts.push(h('span.crumb-sep', '›'));
      parts.push(i === path.length - 1
        ? h('span.crumb.current', f.name)
        : h('a.crumb', { href: app.hrefFor({ kind: 'folder', folderId: f.id }) }, f.name));
    });
    if (path[0]?.section === 'public') parts.unshift(h('span.public-pill', { title: 'Visible on your public page' }, icon('globe'), 'Public'));
    return parts;
  }
  if (v.kind === 'tag') return [icon('tag', 'crumb-icon'), h('span.crumb.current', v.tag)];
  if (v.kind === 'trash') return [icon('trash', 'crumb-icon'), h('span.crumb.current', `Trash — ${app.mod().label}`)];
  if (v.kind === 'search') {
    return [icon('search', 'crumb-icon'), h('span.crumb.current', `Results for “${v.q}”${v.scope === 'all' ? ' in everything' : ''}`)];
  }
  return [];
}

function renderMain() {
  clear(ui.main);
  ui.main.append(renderToolbar());
  const content = h('div.content', { tabindex: '-1' });
  setupContentDrop(content);
  ui.content = content;
  ui.main.append(content);
  renderContent();
}

function renderToolbar() {
  const mod = app.mod();
  const view = app.settings().views[S.module] || 'grid';
  const sel = S.selection.size;
  const inTrash = S.view.kind === 'trash';
  const left = h('div.tb-left',
    iconButton('menu', 'Toggle folders', toggleSidebar, 'tb-menu'),
    h('div.crumbs', viewTitle()),
    S.loading ? h('span.spinner', { 'aria-label': 'Loading' }) : null);

  const viewBtn = (id, iconName, label) => iconButton(iconName, label, async () => {
    S.user.settings.views[S.module] = id;
    renderMain();
    app.updateSettings({ views: { [S.module]: id } }).catch(app.notifyError);
  }, view === id ? 'active' : '');

  const right = h('div.tb-right');
  if (sel) {
    right.append(h('span.sel-count', `${sel} selected`),
      iconButton('x', 'Clear selection', () => { S.selection.clear(); renderMain(); }));
  }
  right.append(h('div.tb-group',
    viewBtn('list', 'list', 'List view'),
    viewBtn('details', 'details', 'Detailed list view'),
    viewBtn('grid', 'grid', 'Card view')));
  if (!inTrash) {
    right.append(h('div.tb-group',
      iconButton('sort', 'Sort order', (e) => sortMenu(e.currentTarget)),
      iconButton('tag', 'Tag selected items', () => withSelection((ids) => dialogs.tagItemsDialog(ids)))));
    right.append(h('div.tb-group',
      iconButton('plus-square', `New ${mod.singular}`, () => mod.create()),
      iconButton('pencil', 'Edit selected', () => {
        const ids = [...S.selection];
        if (ids.length !== 1) {
          toast(ids.length ? 'Select a single item to edit' : 'Select an item first');
          return;
        }
        const item = S.items.find((i) => i.id === ids[0]);
        if (item) MODULES[item.module].edit(item);
      }),
      iconButton('move', 'Move selected to folder', () => withSelection((ids) => dialogs.moveItemsDialog(ids))),
      iconButton('trash', 'Delete selected', () => withSelection((ids) => app.trashItems(ids)))));
  } else {
    right.append(h('div.tb-group',
      h('button.btn.btn-sm', { type: 'button', onclick: () => withSelection((ids) => app.restoreItems(ids)) }, icon('restore'), 'Restore'),
      h('button.btn.btn-sm', { type: 'button', onclick: () => withSelection((ids) => app.purgeItems(ids)) }, icon('trash'), 'Delete forever'),
      h('button.btn.btn-sm.btn-danger', { type: 'button', onclick: emptyTrash, disabled: !S.items.length }, 'Empty trash')));
  }
  right.append(iconButton('menu', 'Toggle tools panel', toggleTools, 'tb-tools'));
  return h('div.toolbar', left, right);
}

function withSelection(fn) {
  const ids = [...S.selection];
  if (!ids.length) {
    toast('Select one or more items first (click the checkbox on a card, or Ctrl/⌘-click)');
    return;
  }
  fn(ids);
}

function sortMenu(anchor) {
  const current = app.settings().sort[S.module] || 'manual';
  const set = (value) => async () => {
    S.user.settings.sort[S.module] = value;
    await app.updateSettings({ sort: { [S.module]: value } }).catch(app.notifyError);
    loadItems();
  };
  showMenu(anchor, [
    { header: 'Sort by' },
    { label: 'Manual order (drag & drop)', checked: current === 'manual', onClick: set('manual') },
    { label: 'Name', checked: current === 'name', onClick: set('name') },
    { label: 'Date added', checked: current === 'created', onClick: set('created') },
    { label: 'Last modified', checked: current === 'updated', onClick: set('updated') },
  ]);
}

function emptyState() {
  const mod = app.mod();
  const v = S.view;
  if (v.kind === 'trash') return h('div.empty', icon('trashcan', 'empty-icon'), h('p', 'The trash is empty.'));
  if (v.kind === 'search') return h('div.empty', icon('search', 'empty-icon'), h('p', `Nothing matches “${v.q}”.`));
  if (v.kind === 'tag') return h('div.empty', icon('tag', 'empty-icon'), h('p', 'No items with this tag.'));
  return h('div.empty', icon(mod.icon, 'empty-icon'),
    h('p', `No ${mod.label.toLowerCase()} here yet.`),
    h('p.empty-hint', mod.emptyHint || ''),
    h('button.btn.btn-primary', { type: 'button', onclick: () => mod.create() }, icon('plus'), `Add ${mod.singular}`));
}

function renderContent() {
  const content = ui.content;
  clear(content);
  if (S.loading && !S.items.length) {
    content.append(h('div.loading-block', h('span.spinner')));
    return;
  }
  if (!S.items.length) {
    content.append(emptyState());
    return;
  }
  if (S.view.kind === 'search' && S.view.scope === 'all') {
    for (const id of ORDER) {
      const group = S.items.filter((i) => i.module === id);
      if (!group.length) continue;
      content.append(h('h3.group-title', icon(MODULES[id].icon), `${MODULES[id].label} (${group.length})`));
      content.append(renderCollection(group, MODULES[id]));
    }
    return;
  }
  content.append(renderCollection(S.items, app.mod()));
}

function renderCollection(items, mod) {
  const mode = app.settings().views[mod.id] || 'grid';
  const container = h(`div.collection.view-${mode}.mod-${mod.id}`);
  for (const item of items) container.append(decorate(item, mod, mode));
  return container;
}

/** Wrap a module's rendering of an item with selection, drag & drop and menus. */
function decorate(item, mod, mode) {
  const el = mode === 'list' ? mod.row(item) : mode === 'details' ? mod.detail(item) : mod.card(item);
  el.dataset.id = String(item.id);
  el.classList.add('item');
  el.tabIndex = 0;
  el.addEventListener('keydown', (e) => {
    if (e.target !== el) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (item.deletedAt) toggleSelect(item, false);
      else mod.open(item, e);
    } else if (e.key === ' ') {
      e.preventDefault();
      toggleSelect(item, e.shiftKey);
    }
  });
  if (S.selection.has(item.id)) el.classList.add('selected');
  const check = h('label.item-check', { title: 'Select', onclick: (e) => e.stopPropagation() },
    h('input', {
      type: 'checkbox',
      checked: S.selection.has(item.id),
      'aria-label': `Select ${item.title}`,
      onchange: (e) => {
        if (e.target.checked) S.selection.add(item.id);
        else S.selection.delete(item.id);
        S.lastClicked = item.id;
        updateSelectionUi();
      },
    }));
  el.prepend(check);
  const inTrash = Boolean(item.deletedAt);
  const actions = inTrash
    ? h('div.item-actions',
      iconButton('restore', 'Restore', (e) => { e.stopPropagation(); app.restoreItems([item.id]); }),
      iconButton('trash', 'Delete forever', (e) => { e.stopPropagation(); app.purgeItems([item.id]); }))
    : h('div.item-actions',
      iconButton('pencil', 'Edit', (e) => { e.stopPropagation(); e.preventDefault(); mod.edit(item); }),
      iconButton('more', 'More actions', (e) => { e.stopPropagation(); e.preventDefault(); itemMenu(item, mod, e.currentTarget); }));
  el.append(actions);

  el.addEventListener('click', (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      toggleSelect(item, e.shiftKey);
      return;
    }
    if (inTrash) {
      // Items in the trash are only selectable, not opened.
      if (!e.target.closest('button, input, label')) {
        e.preventDefault();
        toggleSelect(item, false);
      }
      return;
    }
    if (e.target.closest('a, button, input, label')) return;
    mod.open(item, e);
  }, true);
  el.addEventListener('contextmenu', (e) => {
    if (inTrash) return;
    e.preventDefault();
    itemMenu(item, mod, { x: e.clientX, y: e.clientY });
  });

  if (!inTrash) {
    el.draggable = true;
    el.addEventListener('dragstart', (e) => {
      const ids = S.selection.has(item.id) ? [...S.selection] : [item.id];
      drag = { type: 'items', ids, module: mod.id };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', item.title || '');
      if (item.data.url) e.dataTransfer.setData('text/uri-list', item.data.url);
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => {
      drag = null;
      el.classList.remove('dragging');
      document.querySelectorAll('.drop-before, .drop-after').forEach((x) => x.classList.remove('drop-before', 'drop-after'));
    });
    // Reordering by dropping onto another item (manual sort, folder view only).
    el.addEventListener('dragover', (e) => {
      if (!canReorder() || !drag || drag.type !== 'items' || drag.ids.includes(item.id)) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const after = mode === 'grid' ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
      el.classList.toggle('drop-after', after);
      el.classList.toggle('drop-before', !after);
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-before', 'drop-after'));
    el.addEventListener('drop', async (e) => {
      if (!canReorder() || !drag || drag.type !== 'items') return;
      e.preventDefault();
      e.stopPropagation();
      const after = el.classList.contains('drop-after');
      el.classList.remove('drop-before', 'drop-after');
      const ids = drag.ids;
      drag = null;
      if (ids.includes(item.id)) return;
      const visible = S.items.filter((i) => !ids.includes(i.id));
      const idx = visible.findIndex((i) => i.id === item.id) + (after ? 1 : 0);
      const beforeId = visible[idx]?.id ?? null;
      try {
        await api.post('/api/items/move', { ids, folderId: app.currentFolderId(), beforeId });
        await loadItems();
      } catch (err) {
        app.notifyError(err);
      }
    });
  }
  return el;
}

function canReorder() {
  return S.view.kind === 'folder' && (app.settings().sort[S.module] || 'manual') === 'manual';
}

function toggleSelect(item, range) {
  if (range && S.lastClicked != null) {
    const ids = S.items.map((i) => i.id);
    const a = ids.indexOf(S.lastClicked);
    const b = ids.indexOf(item.id);
    if (a >= 0 && b >= 0) {
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) S.selection.add(ids[i]);
      updateSelectionUi();
      return;
    }
  }
  if (S.selection.has(item.id)) S.selection.delete(item.id);
  else S.selection.add(item.id);
  S.lastClicked = item.id;
  updateSelectionUi();
}

function updateSelectionUi() {
  ui.content?.querySelectorAll('.item').forEach((el) => {
    const on = S.selection.has(Number(el.dataset.id));
    el.classList.toggle('selected', on);
    const cb = el.querySelector('.item-check input');
    if (cb) cb.checked = on;
  });
  const toolbar = ui.main.querySelector('.toolbar');
  if (toolbar) toolbar.replaceWith(renderToolbar());
}

function itemMenu(item, mod, at) {
  const entries = [...(mod.menu ? mod.menu(item) : [])];
  entries.push(
    { label: 'Edit…', icon: 'pencil', onClick: () => mod.edit(item) },
    { label: 'Move to folder…', icon: 'move', onClick: () => dialogs.moveItemsDialog([item.id]) },
    { label: 'Tags…', icon: 'tag', onClick: () => dialogs.tagItemsDialog([item.id]) },
    'divider',
    { label: 'Delete', icon: 'trash', danger: true, onClick: () => app.trashItems([item.id]) },
  );
  showMenu(at, entries);
}

// Drop files / links from outside the app onto the content area.
function setupContentDrop(content) {
  content.addEventListener('dragover', (e) => {
    if (drag) return;
    const types = [...(e.dataTransfer?.types || [])];
    if (types.includes('Files') || types.includes('text/uri-list')) {
      e.preventDefault();
      content.classList.add('drop-target');
    }
  });
  content.addEventListener('dragleave', (e) => {
    if (!content.contains(e.relatedTarget)) content.classList.remove('drop-target');
  });
  content.addEventListener('drop', (e) => {
    content.classList.remove('drop-target');
    if (drag) return;
    e.preventDefault();
    const files = [...(e.dataTransfer?.files || [])];
    const mod = app.mod();
    if (mod.onExternalDrop) mod.onExternalDrop({ files, url: e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain') });
  });
}

// -------------------------------------------------------------- item ops

app.trashItems = async (ids) => {
  if (app.settings().confirmDelete && ids.length > 1) {
    if (!(await confirmDialog(`Move ${ids.length} items to the trash?`, { okLabel: 'Move to trash', danger: true }))) return;
  }
  try {
    await api.post('/api/items/trash', { ids });
    ids.forEach((id) => S.selection.delete(id));
    toast(`${ids.length} item${ids.length > 1 ? 's' : ''} moved to trash`, {
      action: { label: 'Undo', run: async () => { await api.post('/api/items/restore', { ids }); app.reload(); } },
    });
    await app.reload();
  } catch (err) {
    app.notifyError(err);
  }
};

app.restoreItems = async (ids) => {
  try {
    const { count } = await api.post('/api/items/restore', { ids });
    toast(`${count} item${count === 1 ? '' : 's'} restored`);
    ids.forEach((id) => S.selection.delete(id));
    await app.reload();
  } catch (err) {
    app.notifyError(err);
  }
};

app.purgeItems = async (ids) => {
  if (!(await confirmDialog(`Permanently delete ${ids.length} item${ids.length > 1 ? 's' : ''}? This cannot be undone.`, { okLabel: 'Delete forever', danger: true }))) return;
  try {
    await api.post('/api/items/purge', { ids });
    ids.forEach((id) => S.selection.delete(id));
    await app.reload();
  } catch (err) {
    app.notifyError(err);
  }
};

async function emptyTrash() {
  if (!(await confirmDialog(`Permanently delete everything in the ${app.mod().label} trash?`, { okLabel: 'Empty trash', danger: true }))) return;
  try {
    const { count } = await api.post('/api/trash/empty', { module: S.module });
    toast(`${count} item${count === 1 ? '' : 's'} deleted`);
    await app.reload();
  } catch (err) {
    app.notifyError(err);
  }
}

async function sortAlphabetically(folderId = app.currentFolderId()) {
  try {
    const res = await api.post('/api/items/sort', { module: S.module, folderId, includeFolders: true });
    if ((app.settings().sort[S.module] || 'manual') !== 'manual') {
      S.user.settings.sort[S.module] = 'manual';
      await app.updateSettings({ sort: { [S.module]: 'manual' } });
    }
    toast(`Sorted ${res.items} item(s) and ${res.folders} folder(s) alphabetically`);
    await app.reload();
  } catch (err) {
    app.notifyError(err);
  }
}
app.sortAlphabetically = sortAlphabetically;

// ------------------------------------------------------------- tools panel

function toolsSection(id, title, body) {
  const key = `tools:${id}`;
  const collapsed = Boolean(prefs.sections[key]);
  return h(`section.tools-section${collapsed ? '.collapsed' : ''}`,
    h('button.tools-section-head', {
      type: 'button',
      'aria-expanded': String(!collapsed),
      onclick: () => {
        prefs.sections[key] = !collapsed;
        savePrefs();
        renderTools();
      },
    }, icon(collapsed ? 'chevron-right' : 'chevron-down'), title),
    collapsed ? null : h('div.tools-section-body', body));
}

function toolLink(iconName, label, onClick) {
  return h('button.tool-link', { type: 'button', onclick: onClick }, icon(iconName), h('span', label));
}

function renderTools() {
  clear(ui.tools);
  const mod = app.mod();
  ui.tools.append(h('div.tools-title', h('span', 'Tools'), iconButton('x', 'Close tools', toggleTools, 'tools-close')));
  ui.tools.append(mod.quickBox());

  const scope = S.searchScope;
  const input = h('input.input.search-input', {
    type: 'search',
    placeholder: `Search ${scope === 'all' ? 'everything' : mod.label} …`,
    value: S.view.kind === 'search' ? S.view.q : '',
    'aria-label': 'Search',
  });
  ui.searchInput = input;
  const runSearch = (e) => {
    e.preventDefault();
    const q = input.value.trim();
    if (!q) return;
    app.go({ kind: 'search', q, scope: S.searchScope });
  };
  const radio = (value, label) => h('label.radio', h('input', {
    type: 'radio',
    name: 'search-scope',
    value,
    checked: scope === value,
    onchange: () => {
      S.searchScope = value;
      input.placeholder = `Search ${value === 'all' ? 'everything' : mod.label} …`;
    },
  }), label);
  ui.tools.append(toolsSection('search', 'Search', h('form.search-form', { onsubmit: runSearch },
    h('div.radios', radio('all', 'All'), radio('module', mod.label)),
    h('div.search-row', input, h('button.search-btn', { type: 'submit', 'aria-label': 'Search' }, icon('search'))))));

  const tools = [
    toolLink('help', 'Help', () => dialogs.helpDialog()),
    toolLink('settings', 'Settings', () => dialogs.settingsDialog()),
    ...(mod.tools ? mod.tools() : []),
    toolLink('sort', 'Apply alphabetical order', () => sortAlphabetically()),
  ];
  ui.tools.append(toolsSection('tools', 'Tools', h('div.tool-links', tools)));
  ui.tools.append(toolsSection('data', 'Data Exchange', h('div.tool-links',
    toolLink('import', 'Import', () => dialogs.importDialog()),
    toolLink('export', 'Export', () => dialogs.exportDialog()))));
  if (S.status.desktop) {
    ui.syncLine = h('span', syncSummary(S.sync));
    ui.tools.append(toolsSection('sync', 'Sync', h('div.tool-links',
      h('button.tool-link', { type: 'button', onclick: () => syncDialog() }, icon('cloud'), ui.syncLine))));
  }

  const st = S.stats;
  if (st) {
    ui.tools.append(h('div.tools-stats',
      ORDER.map((id) => h('a.stat', { href: `#/${id}` }, h('strong', String(st[id]?.items || 0)), h('span', MODULES[id].label)))));
  }
}

// ================================================================ keyboard

function isTyping(e) {
  const t = e.target;
  return t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName));
}

document.addEventListener('keydown', (e) => {
  if (!S.user) return;
  if (e.key === 'Escape') {
    closeMenu();
    if (closeTopModal()) return;
    if (document.body.classList.contains('sidebar-open') || document.body.classList.contains('tools-open')) {
      closeMobilePanels();
      return;
    }
    if (S.selection.size) {
      S.selection.clear();
      updateSelectionUi();
    }
    return;
  }
  if (hasOpenModal() || isTyping(e)) return;
  if (e.key === '/') {
    e.preventDefault();
    if (!app.settings().rightPanel && !window.matchMedia('(max-width: 1100px)').matches) toggleTools();
    if (window.matchMedia('(max-width: 1100px)').matches) document.body.classList.add('tools-open');
    ui.searchInput?.focus();
  } else if (e.key === 'n' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    app.mod().create();
  } else if (e.key === 'Delete' && S.selection.size) {
    e.preventDefault();
    if (S.view.kind === 'trash') app.purgeItems([...S.selection]);
    else app.trashItems([...S.selection]);
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    S.items.forEach((i) => S.selection.add(i.id));
    updateSelectionUi();
  } else if (/^[1-4]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
    location.hash = `#/${ORDER[Number(e.key) - 1]}`;
  }
});

// Paste a link anywhere (outside inputs) to add it as a bookmark.
document.addEventListener('paste', (e) => {
  if (!S.user || S.module !== 'bookmarks' || hasOpenModal() || isTyping(e)) return;
  const text = (e.clipboardData?.getData('text') || '').trim();
  if (/^https?:\/\/\S+$/i.test(text)) {
    e.preventDefault();
    bookmarksModule.create({ url: text });
  }
});

// ================================================================== boot

async function boot() {
  setUnauthorizedHandler(() => {
    if (S.user) location.reload();
  });
  try {
    S.status = await api.get('/api/auth/status');
  } catch (err) {
    clear($('#app')).append(h('div.boot-error', h('h1', 'Cannot reach the server'), h('p', err.message)));
    return;
  }
  document.title = S.status.appName;
  if (!S.status.user) {
    renderAuth(S.status, (user) => {
      S.user = user;
      start();
    });
    return;
  }
  S.user = S.status.user;
  start();
}

function start() {
  applyAppearance(S.user.settings);
  buildLayout();
  window.addEventListener('hashchange', onRoute);
  onRoute();
  if (S.status.desktop) watchSync();
}

/**
 * Desktop app: check the sync status every few seconds and reload when
 * another computer's changes arrive, but not while the user is typing or
 * has a dialog open (that would throw away what they are doing).
 */
function watchSync() {
  let seen = null;
  let seenChanges = null;
  let stale = false;
  const busy = () => {
    const el = document.activeElement;
    return hasOpenModal() || Boolean(drag)
      || Boolean(el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)));
  };
  const poll = async () => {
    try {
      S.sync = await api.get('/api/sync');
    } catch {
      return;
    }
    if (ui.syncLine) ui.syncLine.textContent = syncSummary(S.sync);
    if (seen !== null && S.sync.revision !== seen) stale = true;
    seen = S.sync.revision;
    // Edits made in another window on this computer (the app's own window or
    // a browser opened from it). This window's own edits don't count.
    const changes = S.sync.changes ?? 0;
    if (seenChanges !== null && changes !== seenChanges) {
      if (changes < seenChanges || !isOwnChange(seenChanges + 1, changes)) stale = true;
    }
    seenChanges = changes;
    if (stale && !busy()) {
      stale = false;
      await app.reload();
    }
  };
  poll();
  setInterval(poll, 4000);
}

app.refreshHeader = () => {
  renderHeader();
  applyToolsVisibility();
};
app.loadItems = loadItems;
app.renderMain = renderMain;

boot();
