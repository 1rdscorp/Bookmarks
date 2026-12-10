import { h } from '../dom.js';
import { app } from '../state.js';

export function tagChips(tags, cls = 'card-tags') {
  if (!tags || !tags.length) return null;
  return h(`div.${cls}`, tags.map((t) => h('a.chip.chip-sm', {
    href: app.hrefFor({ kind: 'tag', tag: t }),
    onclick: (e) => e.stopPropagation(),
  }, t)));
}

/** Read the folder <select> of an editor form. */
export function selectedFolder(select) {
  const v = select.value;
  return v && v !== '__public' ? Number(v) : null;
}

/** Folder to use for a new item: the folder being viewed, if any. */
export function defaultFolder() {
  return app.currentFolderId();
}

export function moduleTitleCase(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
