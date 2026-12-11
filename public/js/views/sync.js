import { api } from '../api.js';
import {
  confirmDialog, field, formatDateTime, h, modal, toast,
} from '../dom.js';
import { icon } from '../icons.js';
import { app } from '../state.js';

const S = app.state;
/** Bridge to the Windows app (desktop/preload.cjs); absent in a browser. */
const desktop = () => window.bookmarksDesktop || null;

function ago(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s} seconds ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return formatDateTime(iso);
}

/** One line for the Tools panel. */
export function syncSummary(sync) {
  if (!sync) return 'Checking…';
  if (!sync.enabled) return 'Off';
  if (sync.lastError) return 'Can\'t reach the sync folder';
  const others = sync.devices.filter((d) => !d.me).length;
  return `On · ${others ? `${others + 1} computers` : 'only this computer so far'} · ${ago(sync.lastSync)}`;
}

async function chooseFolder(pathInput) {
  const bridge = desktop();
  if (!bridge) return pathInput.value.trim();
  return (await bridge.chooseFolder()) || '';
}

/** Ask how to join a folder that already holds a library. */
function joinChoice(look) {
  return new Promise((resolve) => {
    let choice = null;
    const names = look.devices.filter((d) => d.hasData).map((d) => d.name).join(', ');
    const option = (mode, title, text, primary) => h(`button.btn.sync-choice${primary ? '.btn-primary' : ''}`, {
      type: 'button',
      onclick: () => {
        choice = mode;
        m.close();
      },
    }, h('strong', title), h('span', text));
    const m = modal({
      title: 'This folder already has a library',
      size: 'sm',
      content: h('div.sync-join',
        h('p', `It is shared by: ${names || 'another computer'}. How should this computer join?`),
        option('replace', 'Use the shared library', 'Recommended for a new computer. What is on this computer now is replaced.', true),
        option('merge', 'Combine', 'Add this computer\'s folders and items to the shared library.')),
      footer: [h('span.spacer'), h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel')],
      onClose: () => resolve(choice),
    });
  });
}

export async function syncDialog() {
  const body = h('div.sync-dialog');
  const m = modal({
    title: 'Sync between computers',
    size: 'md',
    content: body,
    footer: [h('span.spacer'), h('button.btn', { type: 'button', onclick: () => m.close() }, 'Close')],
    onClose: () => clearInterval(timer),
  });
  const timer = setInterval(() => refresh(), 3000);

  async function turnOn(pathInput) {
    try {
      const folder = await chooseFolder(pathInput);
      if (!folder) return;
      const look = await api.post('/api/sync/inspect', { folder });
      let mode = null;
      if (look.hasLibrary) {
        mode = await joinChoice(look);
        if (!mode) return;
      }
      S.sync = await api.post('/api/sync/enable', { folder, mode });
      toast(look.hasLibrary ? 'Joined the shared library.' : 'Sync is on. Now choose the same folder on your other computers.');
      await app.reload();
      render();
    } catch (err) {
      app.notifyError(err);
    }
  }

  async function turnOff() {
    const ok = await confirmDialog('This computer stops sending and receiving changes. Your library stays as it is here, and the shared folder is left alone.', {
      title: 'Turn off sync?', okLabel: 'Turn off', danger: true,
    });
    if (!ok) return;
    try {
      S.sync = await api.post('/api/sync/disable');
      render();
    } catch (err) {
      app.notifyError(err);
    }
  }

  async function refresh() {
    try {
      S.sync = await api.get('/api/sync');
      render();
    } catch {
      // the next refresh will try again
    }
  }

  // replaceChildren() would print "null" for the parts that are left out.
  const show = (...parts) => body.replaceChildren(...parts.filter(Boolean));

  function render() {
    const sync = S.sync;
    if (!sync) {
      show(h('p', 'Loading…'));
      return;
    }
    if (!sync.enabled) {
      const pathInput = h('input.input', { type: 'text', placeholder: 'C:\\Users\\you\\Google Drive\\My Drive' });
      show(
        h('p', 'Keep the same library on several computers. Choose a folder in Google Drive, OneDrive, Dropbox or a network drive, then choose the same folder on each of your other computers.'),
        h('ul.sync-points',
          h('li', 'Everyone can use the app at the same time: each computer keeps its own copy and they swap changes through the folder.'),
          h('li', 'Uploaded documents and pictures are copied into the folder too, so make sure it has room.'),
          h('li', 'The app makes a folder called ', h('strong', 'Bookmarks Sync'), ' inside the one you choose. Don\'t edit its files.')),
        desktop() ? null : field('Folder', pathInput, 'Full path of a folder on this computer'),
        h('div.sync-actions',
          h('button.btn.btn-primary', { type: 'button', onclick: () => turnOn(pathInput) }, icon('cloud'), desktop() ? 'Choose folder…' : 'Turn on sync')),
      );
      return;
    }
    show(
      h('div.sync-state',
        h(`span.sync-dot${sync.lastError ? '.bad' : '.good'}`),
        h('div',
          h('strong', sync.lastError ? 'Sync can\'t reach the folder' : 'Sync is on'),
          h('div.sync-sub', sync.lastError || `Last checked ${ago(sync.lastSync)}`))),
      field('Shared folder', h('div.sync-path', h('code', sync.folder),
        desktop() ? h('button.btn.btn-sm', { type: 'button', onclick: () => desktop().openFolder() }, 'Open') : null)),
      h('div.field', h('span.field-label', 'Computers using this library'),
        h('ul.sync-devices', sync.devices.map((d) => h('li',
          icon('computer'),
          h('span.sync-device-name', d.name, d.me ? h('em', ' (this computer)') : null),
          h('span.sync-sub', d.me ? '' : `seen ${ago(d.lastSeen)}`))))),
      sync.unsent || sync.waiting
        ? h('p.sync-sub', [
          sync.unsent ? `${sync.unsent} change${sync.unsent === 1 ? '' : 's'} still to send.` : '',
          sync.waiting ? ` ${sync.waiting} change${sync.waiting === 1 ? ' is' : 's are'} waiting for files or folders that haven't synced yet.` : '',
        ].join(' ').trim())
        : null,
      h('div.sync-actions',
        h('button.btn', {
          type: 'button',
          onclick: async () => {
            S.sync = await api.post('/api/sync/run').catch((err) => { app.notifyError(err); return S.sync; });
            render();
          },
        }, icon('refresh'), 'Sync now'),
        h('button.btn.btn-ghost', { type: 'button', onclick: turnOff }, 'Turn off sync')),
    );
  }

  render();
  refresh();
  return m;
}
