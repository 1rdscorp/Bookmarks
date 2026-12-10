// Read-only public bookmarks page: /u/<username>
import { $, clear, domainOf, formatDate, h, hashHue, iconButton, initials, safeHref } from './dom.js';
import { icon } from './icons.js';

const username = decodeURIComponent(location.pathname.split('/')[2] || '');
const fileSrc = (id) => `/api/public/${encodeURIComponent(username)}/files/${encodeURIComponent(id)}`;
let data = null;
let current = null; // folder id or null for "everything"
let query = '';

function favicon(item) {
  if (item.data.iconFile) return h('img.favicon', { src: fileSrc(item.data.iconFile), alt: '', loading: 'lazy' });
  return icon('globe', 'favicon');
}

function thumb(item) {
  if (item.data.thumbFile) return h('img', { src: fileSrc(item.data.thumbFile), alt: '', loading: 'lazy' });
  const domain = domainOf(item.data.url);
  const hue = hashHue(domain);
  return h('div.thumb-ph', { style: { background: `linear-gradient(135deg, hsl(${hue} 55% 95%), hsl(${(hue + 40) % 360} 50% 88%))`, color: `hsl(${hue} 35% 35%)` } },
    item.data.iconFile ? h('img.ph-icon', { src: fileSrc(item.data.iconFile), alt: '' }) : h('span.ph-letter', { style: { background: `hsl(${hue} 45% 55%)` } }, domain.charAt(0).toUpperCase()),
    h('span.ph-domain', domain));
}

function card(item) {
  const href = safeHref(item.data.url);
  const link = { href, target: '_blank', rel: 'noopener noreferrer' };
  return h('div.card.card-bookmark',
    h('a.card-thumb', { ...link, tabindex: '-1' }, thumb(item)),
    h('div.card-body',
      h('a.card-title', link, item.title || domainOf(item.data.url)),
      item.data.description ? h('div.card-desc', item.data.description) : null,
      item.tags.length ? h('div.card-tags', item.tags.map((t) => h('span.chip.chip-sm', t))) : null),
    h('div.card-foot', favicon(item), h('span.card-date', formatDate(item.createdAt))));
}

function subtree(id) {
  const ids = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of data.folders) if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) { ids.add(f.id); grew = true; }
  }
  return ids;
}

function render() {
  const root = clear($('#app'));
  const u = data.user;
  const avatar = u.avatarFile
    ? h('img.avatar', { src: fileSrc(u.avatarFile), alt: '', style: { width: '40px', height: '40px' } })
    : h('span.avatar', { style: { width: '40px', height: '40px', fontSize: '15px', background: u.avatarColor } }, initials(u.displayName));
  const header = h('header.topbar',
    h('div.brand', h('span.brand-mark', icon('bookmark')), h('span.brand-name', `${u.displayName}’s bookmarks`)),
    h('div.topbar-spacer'),
    h('div.account', h('div.account-btn', avatar, h('span.account-name', u.displayName))));

  const children = (pid) => data.folders.filter((f) => (f.parentId ?? null) === pid);
  const node = (f, depth) => h('li',
    h(`a.tree-row${current === f.id ? '.active' : ''}`, {
      href: '#',
      style: { paddingLeft: `${6 + depth * 17}px` },
      onclick: (e) => { e.preventDefault(); current = f.id; document.body.classList.remove('sidebar-open'); render(); },
    }, h('span.tree-caret-space'), icon(current === f.id ? 'folder-open' : 'folder', `tree-icon folder-color-${f.color || 'default'}`), h('span.tree-label', f.name)),
    children(f.id).length ? h('ul.tree', children(f.id).map((c) => node(c, depth + 1))) : null);
  const sidebar = h('aside.sidebar',
    h('div.sb-head', h('div.sb-tabs', h('span.sb-tab.active', 'Folders'))),
    h('div.sb-scroll',
      h('div.sb-section-head.private', icon('globe', 'sb-caret'), h('span', 'Public')),
      h('ul.tree', { style: { paddingTop: '6px' } },
        h('li', h(`a.tree-row.root${current === null ? '.active' : ''}`, { href: '#', onclick: (e) => { e.preventDefault(); current = null; render(); } },
          h('span.tree-caret-space'), icon('bookmark', 'tree-icon root-icon'), h('span.tree-label', 'All bookmarks'))),
        children(null).map((f) => node(f, 1)))));

  let items = data.items;
  if (current !== null) {
    const ids = subtree(current);
    items = items.filter((i) => ids.has(i.folderId));
  }
  if (query) {
    const q = query.toLowerCase();
    items = items.filter((i) => `${i.title} ${i.data.url} ${i.data.description || ''} ${i.tags.join(' ')}`.toLowerCase().includes(q));
  }
  const folderName = current === null ? 'All bookmarks' : data.folders.find((f) => f.id === current)?.name;
  const search = h('input.input', {
    type: 'search', placeholder: 'Filter…', value: query, style: { width: '220px', height: '28px' },
    oninput: (e) => { query = e.target.value; renderGrid(); },
  });
  const grid = h('div.collection.view-grid');
  const content = h('div.content', grid);
  const renderGrid = () => {
    let list = items;
    if (query) {
      const q = query.toLowerCase();
      list = (current === null ? data.items : data.items.filter((i) => subtree(current).has(i.folderId)))
        .filter((i) => `${i.title} ${i.data.url} ${i.data.description || ''} ${i.tags.join(' ')}`.toLowerCase().includes(q));
    }
    grid.replaceChildren(...list.map(card));
    if (!list.length) grid.replaceWith(h('div.empty', icon('bookmark', 'empty-icon'), h('p', 'Nothing here yet.')));
  };
  const main = h('main.main',
    h('div.toolbar', h('div.tb-left',
      iconButton('menu', 'Folders', () => document.body.classList.toggle('sidebar-open'), 'tb-menu'),
      h('div.crumbs', h('span.crumb.current', folderName))), h('div.tb-right', search)),
    content);
  renderGrid();
  const scrim = h('div.scrim', { onclick: () => document.body.classList.remove('sidebar-open') });
  root.append(h('div.app', header, h('div.layout', sidebar, main, scrim)));
  document.title = `${u.displayName} — bookmarks`;
}

async function boot() {
  try {
    const res = await fetch(`/api/public/${encodeURIComponent(username)}`);
    if (!res.ok) throw new Error(res.status === 404 ? 'This page does not exist or is not public.' : 'Could not load this page.');
    data = await res.json();
    render();
  } catch (err) {
    clear($('#app')).append(h('div.boot-error', h('h1', 'Not found'), h('p', err.message)));
  }
}

boot();
