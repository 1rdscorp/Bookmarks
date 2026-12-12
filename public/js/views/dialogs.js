import { api } from '../api.js';
import {
  FOLDER_ICON_SIZES, FONTS, TEXT_SIZES, applyAppearance,
} from '../appearance.js';
import {
  confirmDialog, download, field, h, hiddenSubmit, modal, pickFiles, tagInput, toast,
} from '../dom.js';
import { icon } from '../icons.js';
import { parseNetscapeBookmarks, parseVcards } from '../importers.js';
import { FOLDER_COLORS, app } from '../state.js';
import { refreshPreviews, refreshingPreviews } from './bookmarks.js';
import { selectedFolder } from './common.js';

const S = app.state;

// ------------------------------------------------------------------ folder

export function folderDialog({ folder = null, parentId = null, section = null } = {}) {
  const isNew = !folder;
  const name = h('input.input', { type: 'text', value: folder?.name || '', placeholder: 'Folder name', required: true, autofocus: true });
  let color = folder?.color || '';
  const swatches = h('div.swatches', FOLDER_COLORS.map((c) => h(`button.swatch.swatch-folder${c.id === color ? '.active' : ''}`, {
    type: 'button',
    title: c.label,
    'aria-label': c.label,
    onclick: (e) => {
      color = c.id;
      swatches.querySelectorAll('.swatch').forEach((s) => s.classList.remove('active'));
      e.currentTarget.classList.add('active');
    },
  }, h('span', { style: { color: c.css } }, icon('folder')))));

  // Parent selector: private root, private folders, public root, public folders.
  const parentSelect = h('select.input');
  const initialSection = folder ? folder.section : section || (parentId ? app.folderById(parentId)?.section : 'private') || 'private';
  const initialParent = folder ? folder.parentId : parentId;
  const opts = app.folderOptions(S.folders, { includeRoot: false, excludeSubtreeOf: folder?.id });
  parentSelect.append(h('option', { value: 'private:', selected: !initialParent && initialSection === 'private' }, `${app.mod().label} (top level)`));
  for (const o of opts.filter((x) => x.section === 'private')) {
    parentSelect.append(h('option', { value: `private:${o.value}`, selected: String(initialParent) === o.value }, ` ${o.label}`));
  }
  if (S.publicSection) {
    parentSelect.append(h('option', { value: 'public:', selected: !initialParent && initialSection === 'public' }, 'Public (top level)'));
    for (const o of opts.filter((x) => x.section === 'public')) {
      parentSelect.append(h('option', { value: `public:${o.value}`, selected: String(initialParent) === o.value }, ` ${o.label.trim()}`));
    }
  }

  const form = h('form.form', {
    onsubmit: async (e) => {
      e.preventDefault();
      if (!name.value.trim()) {
        name.focus();
        return;
      }
      const [sec, pid] = parentSelect.value.split(':');
      const body = { name: name.value.trim(), color, parentId: pid ? Number(pid) : null, section: sec };
      try {
        if (isNew) {
          const { folder: created } = await api.post('/api/folders', { module: S.module, ...body });
          m.close();
          await app.reload();
          app.go({ kind: 'folder', folderId: created.id });
        } else {
          const moved = body.parentId !== folder.parentId || sec !== folder.section;
          const patch = { name: body.name, color };
          if (moved) Object.assign(patch, { parentId: body.parentId, section: sec });
          await api.patch(`/api/folders/${folder.id}`, patch);
          m.close();
          await app.reload();
        }
      } catch (err) {
        app.notifyError(err);
      }
    },
  },
  field('Name', name),
  h('div.field', h('span.field-label', 'Color'), swatches),
  field('Location', parentSelect, S.publicSection ? 'Folders under “Public” are shown on your public page when it is enabled.' : null),
  hiddenSubmit());

  const m = modal({
    title: isNew ? 'New folder' : 'Edit folder',
    size: 'sm',
    content: form,
    footer: [
      h('span.spacer'),
      h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'),
      h('button.btn.btn-primary', { type: 'button', onclick: () => form.requestSubmit() }, isNew ? 'Create folder' : 'Save'),
    ],
  });
}

// ---------------------------------------------------------- move / tagging

export function moveItemsDialog(ids) {
  const select = app.folderSelect(app.currentFolderId());
  const m = modal({
    title: `Move ${ids.length} item${ids.length > 1 ? 's' : ''}`,
    size: 'sm',
    content: field('Destination folder', select),
    footer: [
      h('span.spacer'),
      h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'),
      h('button.btn.btn-primary', {
        type: 'button',
        onclick: async () => {
          try {
            await api.post('/api/items/move', { ids, folderId: selectedFolder(select) });
            m.close();
            S.selection.clear();
            toast('Moved');
            app.reload({ structure: false });
          } catch (err) {
            app.notifyError(err);
          }
        },
      }, 'Move'),
    ],
  });
}

export function tagItemsDialog(ids) {
  const items = S.items.filter((i) => ids.includes(i.id));
  const common = items.length ? items[0].tags.filter((t) => items.every((i) => i.tags.some((x) => x.toLowerCase() === t.toLowerCase()))) : [];
  const input = tagInput(common, app.tagSuggestions());
  const m = modal({
    title: ids.length > 1 ? `Tags for ${ids.length} items` : 'Tags',
    size: 'sm',
    content: h('div.form',
      h('div.field', h('span.field-label', ids.length > 1 ? 'Tags shared by all selected items' : 'Tags'), input.el),
      ids.length > 1 ? h('p.field-hint', 'Tags you add are added to every selected item; tags you remove are removed from all of them.') : null),
    footer: [
      h('span.spacer'),
      h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'),
      h('button.btn.btn-primary', {
        type: 'button',
        onclick: async () => {
          const next = input.value;
          const lower = next.map((t) => t.toLowerCase());
          const add = next.filter((t) => !common.some((c) => c.toLowerCase() === t.toLowerCase()));
          const remove = common.filter((c) => !lower.includes(c.toLowerCase()));
          try {
            await api.post('/api/items/tag', { ids, add, remove });
            m.close();
            app.reload();
          } catch (err) {
            app.notifyError(err);
          }
        },
      }, 'Apply'),
    ],
  });
}

// ---------------------------------------------------------------- settings

export function settingsDialog() {
  const user = S.user;
  const s = user.settings;
  const displayName = h('input.input', { type: 'text', value: user.displayName });
  const avatarColor = h('input.input.color-input', { type: 'color', value: s.avatarColor || '#1f4f3f' });
  const newTab = h('input', { type: 'checkbox', checked: s.openInNewTab });
  const confirmDel = h('input', { type: 'checkbox', checked: s.confirmDelete });

  // Appearance: shown right away, kept only when the settings are saved.
  const choice = (options, selected, style) => h('select.input', options.map((o) => h('option', {
    value: String(o.value ?? o.id),
    selected: String(o.value ?? o.id) === String(selected),
    style: style ? style(o) : null,
  }, o.label)));
  const fontSel = choice(FONTS, s.fontFamily, (f) => (f.stack ? { fontFamily: f.stack } : null));
  const sizeSel = choice(TEXT_SIZES.map((t) => ({ ...t, label: t.value === 100 ? `${t.label} (100%)` : `${t.label} (${t.value}%)` })), s.fontSize);
  const iconSel = choice(FOLDER_ICON_SIZES, s.folderIconSize);
  const appearance = () => ({
    fontFamily: fontSel.value,
    fontSize: Number(sizeSel.value),
    folderIconSize: Number(iconSel.value),
  });
  // Sized by the --folder-icon variable, so it follows the preview.
  const iconPreview = h('span.folder-icon-preview', ['yellow', 'blue', 'green'].map((c) => icon('folder', `folder-color-${c}`)));
  for (const sel of [fontSel, sizeSel, iconSel]) sel.addEventListener('change', () => applyAppearance({ ...S.user.settings, ...appearance() }));

  // Refresh every bookmark's preview.
  const keepUploaded = h('input', { type: 'checkbox', checked: true });
  const refreshAll = async () => {
    if (refreshingPreviews()) {
      toast('Previews are already being refreshed');
      return;
    }
    let items;
    try {
      ({ items } = await api.get('/api/items?module=bookmarks&folder=all'));
    } catch (err) {
      app.notifyError(err);
      return;
    }
    const targets = items.filter((i) => /^https?:/i.test(i.data.url || ''));
    if (!targets.length) {
      toast('There are no bookmarks to refresh');
      return;
    }
    const ok = await confirmDialog(
      `${S.status.screenshots ? 'Each site is opened again and a new picture of it is taken' : 'Each site is loaded again for its preview image and icon'}. `
      + `With ${targets.length} bookmark${targets.length === 1 ? '' : 's'} this can take ${targets.length > 30 ? 'several minutes' : 'a minute or two'}; `
      + 'you can keep working, and stop it from the message at the bottom of the window.',
      { title: `Refresh previews of ${targets.length} bookmark${targets.length === 1 ? '' : 's'}?`, okLabel: 'Refresh all' },
    );
    if (ok) refreshPreviews(targets, { keepUploaded: keepUploaded.checked });
  };
  let avatarFile = s.avatarFile;
  let avatarChanged = false;
  const avatarBox = h('div.avatar-edit');
  const renderAvatar = () => {
    avatarBox.replaceChildren(
      avatarFile ? h('img.avatar', { src: `/api/files/${avatarFile}`, alt: '', style: { width: '64px', height: '64px' } })
        : h('span.avatar', { style: { width: '64px', height: '64px', fontSize: '24px', background: avatarColor.value } }, (displayName.value || '?').trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase()),
      h('div.photo-actions',
        h('button.btn.btn-sm', {
          type: 'button',
          onclick: async () => {
            const [file] = await pickFiles({ accept: 'image/*' });
            if (!file) return;
            try {
              avatarFile = (await api.upload('/api/files', file)).file.id;
              avatarChanged = true;
              renderAvatar();
            } catch (err) {
              app.notifyError(err);
            }
          },
        }, icon('upload'), 'Upload picture'),
        avatarFile ? h('button.btn.btn-sm.btn-ghost', { type: 'button', onclick: () => { avatarFile = null; avatarChanged = true; renderAvatar(); } }, 'Remove') : null,
        h('label.inline-field', 'Color', avatarColor)));
  };
  avatarColor.addEventListener('input', renderAvatar);
  renderAvatar();

  const current = h('input.input', { type: 'password', autocomplete: 'current-password' });
  const next = h('input.input', { type: 'password', autocomplete: 'new-password', minlength: 8 });
  const pwForm = h('form.form', {
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api.post('/api/me/password', { currentPassword: current.value, newPassword: next.value });
        current.value = '';
        next.value = '';
        toast('Password changed. Other devices were signed out.');
      } catch (err) {
        app.notifyError(err);
      }
    },
  },
  h('div.form-cols', field('Current password', current), field('New password', next, 'At least 8 characters')),
  h('div', h('button.btn', { type: 'submit' }, icon('lock'), 'Change password')));

  const stats = S.stats || {};
  const m = modal({
    title: 'Settings',
    size: 'md',
    // Drop a previewed appearance that wasn't saved.
    onClose: () => applyAppearance(S.user.settings),
    content: h('div.settings',
      h('h3.settings-h', 'Profile'),
      h('div.form', avatarBox, field('Display name', displayName), S.status.desktop ? null : h('p.field-hint', `Username: ${user.username}`)),
      h('h3.settings-h', 'Preferences'),
      h('div.form',
        h('label.check', newTab, 'Open bookmarks in a new tab'),
        h('label.check', confirmDel, 'Ask before moving several items to the trash')),
      h('h3.settings-h', 'Appearance'),
      h('div.form',
        h('div.form-cols', field('Font', fontSel), field('Text size', sizeSel)),
        h('div.form-cols', field('Folder icon size', iconSel, 'Folders in the left sidebar'), h('div.field', h('span.field-label', 'Preview'), iconPreview))),
      h('h3.settings-h', 'Bookmark previews'),
      h('div.form',
        h('p.field-hint.settings-text', S.status.screenshots
          ? 'Take a new picture of every bookmark\'s site and fetch its icon again, for example after sites have changed.'
          : 'Fetch the preview image and icon of every bookmark again, for example after sites have changed.'),
        h('label.check', keepUploaded, 'Keep pictures I uploaded myself'),
        h('div', h('button.btn', { type: 'button', onclick: refreshAll }, icon('refresh'), 'Refresh all previews'))),
      ...(S.status.desktop
        ? [h('h3.settings-h', 'Sync between computers'),
          h('div', h('button.btn', { type: 'button', onclick: () => import('./sync.js').then((x) => x.syncDialog()) }, icon('cloud'), 'Sync settings…'))]
        : [h('h3.settings-h', 'Security'), pwForm]),
      h('h3.settings-h', 'Storage'),
      h('div.stats-grid', app.order.map((id) => h('div.stat-box',
        h('strong', String(stats[id]?.items || 0)),
        h('span', app.modules[id].label),
        h('small', `${stats[id]?.folders || 0} folders · ${stats[id]?.trash || 0} in trash`))))),
    footer: [
      h('span.spacer'),
      h('button.btn', { type: 'button', onclick: () => m.close() }, 'Close'),
      h('button.btn.btn-primary', {
        type: 'button',
        onclick: async () => {
          try {
            const body = {
              displayName: displayName.value,
              settings: {
                openInNewTab: newTab.checked, confirmDelete: confirmDel.checked, avatarColor: avatarColor.value, ...appearance(),
              },
            };
            if (avatarChanged) body.avatarFile = avatarFile;
            const { user: updated } = await api.patch('/api/me', body);
            S.user = updated;
            app.refreshHeader();
            app.renderMain();
            m.close();
            toast('Settings saved');
          } catch (err) {
            app.notifyError(err);
          }
        },
      }, 'Save settings'),
    ],
  });
}

// ------------------------------------------------------------- public page

export function publicDialog() {
  const s = S.user.settings;
  const url = `${location.origin}/u/${encodeURIComponent(S.user.username)}`;
  const enabled = h('input', { type: 'checkbox', checked: s.publicPage });
  const link = h('input.input', { type: 'text', value: url, readonly: true });
  const m = modal({
    title: 'Public page',
    size: 'sm',
    content: h('div.form',
      h('p', 'Share a read-only page with the bookmarks you keep in folders under the ', h('strong', 'Public'), ' section of the Bookmarks sidebar. Everything else stays private.'),
      h('label.check', enabled, 'Enable my public page'),
      h('div.field', h('span.field-label', 'Address'),
        h('div.input-row', link,
          h('button.btn', { type: 'button', onclick: () => navigator.clipboard.writeText(url).then(() => toast('Link copied')) }, icon('copy'), 'Copy'),
          h('a.btn', { href: url, target: '_blank', rel: 'noopener' }, icon('external'), 'Open')))),
    footer: [
      h('span.spacer'),
      h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'),
      h('button.btn.btn-primary', {
        type: 'button',
        onclick: async () => {
          try {
            await app.updateSettings({ publicPage: enabled.checked });
            m.close();
            toast(enabled.checked ? 'Public page enabled' : 'Public page disabled');
          } catch (err) {
            app.notifyError(err);
          }
        },
      }, 'Save'),
    ],
  });
}

// -------------------------------------------------------------------- help

export function helpDialog() {
  const key = (k) => h('kbd', k);
  const row = (keys, text) => h('tr', h('td', keys), h('td', text));
  const m = modal({
    title: 'Help',
    size: 'md',
    content: h('div.help',
      h('h3.settings-h', 'Getting around'),
      h('ul.help-list',
        h('li', 'Switch between ', h('strong', 'Bookmarks, Contacts, Notes and Docs'), ' with the round buttons at the top.'),
        h('li', 'Organise items into folders in the left sidebar. Right-click a folder for more options (color, subfolder, sort, delete).'),
        h('li', 'Drag cards onto a folder to move them, or drag folders to nest and reorder them.'),
        h('li', 'With “Manual order” sorting, drag cards onto each other to reorder them.'),
        h('li', 'Select several items with the checkbox on each card, Ctrl/⌘-click or Shift-click, then use the toolbar to move, tag or delete them.'),
        h('li', 'Deleted items go to the Trash (bottom of the sidebar), where they can be restored.'),
        S.status.desktop ? null : h('li', 'Folders in the ', h('strong', 'Public'), ' section can be shared on your public page (Tools → Public settings).')),
      h('h3.settings-h', 'Keyboard shortcuts'),
      h('table.kbd-table',
        row([key('/')], 'Search'),
        row([key('N')], 'New item'),
        row([key('1'), '–', key('4')], 'Switch section'),
        row([key('Ctrl'), '+', key('A')], 'Select all'),
        row([key('Delete')], 'Move selection to trash'),
        row([key('Esc')], 'Close dialog / clear selection'),
        row([key('Ctrl'), '+', key('V')], 'Paste a link to add a bookmark'))),
    footer: [h('span.spacer'), h('button.btn.btn-primary', { type: 'button', onclick: () => m.close() }, 'Got it')],
  });
}

// ------------------------------------------------------------ import/export

async function readFileText(file) {
  return file.text();
}

export function importDialog() {
  const folderSel = () => app.folderSelect(app.currentFolderId());
  const bmFolder = S.module === 'bookmarks' ? folderSel() : null;
  const skipDupes = h('input', { type: 'checkbox', checked: true });
  const status = h('p.import-status');
  const setStatus = (text, type = '') => {
    status.textContent = text;
    status.className = `import-status ${type}`;
  };

  const importBookmarks = async () => {
    const [file] = await pickFiles({ accept: '.html,.htm,text/html' });
    if (!file) return;
    setStatus('Reading file…');
    try {
      const { tree, count } = parseNetscapeBookmarks(await readFileText(file));
      if (!count.bookmarks) {
        setStatus('No bookmarks found in that file. Export them from your browser as an HTML file.', 'error');
        return;
      }
      setStatus(`Importing ${count.bookmarks} bookmarks in ${count.folders} folders…`);
      const res = await api.post('/api/import/bookmarks', {
        folderId: bmFolder ? selectedFolder(bmFolder) : null,
        tree,
        skipDuplicates: skipDupes.checked,
        intoNewFolder: `Imported ${new Date().toLocaleDateString()}`,
      });
      setStatus(`Imported ${res.bookmarks} bookmarks and ${res.folders} folders.${res.duplicates ? ` ${res.duplicates} duplicates skipped.` : ''}${res.skipped ? ` ${res.skipped} unsupported links skipped.` : ''}`, 'ok');
      if (S.module !== 'bookmarks') location.hash = '#/bookmarks';
      app.reload();
    } catch (err) {
      setStatus(err.message, 'error');
    }
  };

  const contactFolder = S.module === 'contacts' ? folderSel() : null;
  const importContacts = async () => {
    const [file] = await pickFiles({ accept: '.vcf,text/vcard,text/x-vcard' });
    if (!file) return;
    setStatus('Reading file…');
    try {
      const contacts = parseVcards(await readFileText(file));
      if (!contacts.length) {
        setStatus('No contacts found in that file.', 'error');
        return;
      }
      setStatus(`Importing ${contacts.length} contacts…`);
      const res = await api.post('/api/import/contacts', { folderId: contactFolder ? selectedFolder(contactFolder) : null, contacts });
      setStatus(`Imported ${res.contacts} contacts.${res.skipped ? ` ${res.skipped} empty entries skipped.` : ''}`, 'ok');
      if (S.module !== 'contacts') location.hash = '#/contacts';
      app.reload();
    } catch (err) {
      setStatus(err.message, 'error');
    }
  };

  const importBackup = async () => {
    const [file] = await pickFiles({ accept: '.json,application/json' });
    if (!file) return;
    setStatus('Reading backup…');
    try {
      const backup = JSON.parse(await readFileText(file));
      const res = await api.post('/api/import/backup', { backup });
      setStatus(`Restored ${res.items} items and ${res.folders} folders.${res.skipped ? ` ${res.skipped} skipped.` : ''}`, 'ok');
      app.reload();
    } catch (err) {
      setStatus(err instanceof SyntaxError ? 'That file is not valid JSON.' : err.message, 'error');
    }
  };

  const card = (iconName, title, text, controls, action, label) => h('div.io-card',
    h('div.io-icon', icon(iconName)),
    h('div.io-main', h('strong', title), h('p', text), controls),
    h('button.btn.btn-primary', { type: 'button', onclick: action }, icon('upload'), label));

  const m = modal({
    title: 'Import',
    size: 'md',
    content: h('div.io',
      card('bookmark', 'Browser bookmarks', 'An HTML bookmarks file exported from Chrome, Firefox, Edge or Safari. Folders are kept.',
        h('div.io-controls', bmFolder ? h('label.inline-field', 'Into', bmFolder) : null, h('label.check', skipDupes, 'Skip links I already have')),
        importBookmarks, 'Choose file…'),
      card('contacts', 'Contacts (vCard)', 'A .vcf file exported from your phone, Google Contacts, Outlook or iCloud.',
        contactFolder ? h('div.io-controls', h('label.inline-field', 'Into', contactFolder)) : null,
        importContacts, 'Choose file…'),
      card('restore', 'Backup', 'A JSON backup made with Export → Full backup. Items are added next to what you already have.', null, importBackup, 'Choose file…'),
      status),
    footer: [h('span.spacer'), h('button.btn', { type: 'button', onclick: () => m.close() }, 'Close')],
  });
}

export function exportDialog() {
  const card = (iconName, title, text, url) => h('div.io-card',
    h('div.io-icon', icon(iconName)),
    h('div.io-main', h('strong', title), h('p', text)),
    h('button.btn.btn-primary', { type: 'button', onclick: () => download(url) }, icon('download'), 'Download'));
  const st = S.stats || {};
  const m = modal({
    title: 'Export',
    size: 'md',
    content: h('div.io',
      card('bookmark', 'Bookmarks (HTML)', `${st.bookmarks?.items || 0} bookmarks in the standard format every browser can import.`, '/api/export/bookmarks.html'),
      card('contacts', 'Contacts (vCard)', `${st.contacts?.items || 0} contacts as a .vcf file for phones and mail apps.`, '/api/export/contacts.vcf'),
      card('inbox', 'Full backup (JSON)', 'All folders, bookmarks, contacts, notes and document details. Document files themselves are not included — back up the server’s data folder for those.', '/api/export/backup.json')),
    footer: [h('span.spacer'), h('button.btn', { type: 'button', onclick: () => m.close() }, 'Close')],
  });
}

