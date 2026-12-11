import { api } from '../api.js';
import { confirmDialog, h, modal, toast } from '../dom.js';
import { icon } from '../icons.js';
import { app } from '../state.js';

/** The port the desktop app normally uses (server/desktop.js DESKTOP_PORT). */
const USUAL_PORT = '47231';

/** Bridge to the Windows app (desktop/preload.cjs); absent in a browser. */
const desktop = () => window.bookmarksDesktop || null;

const copy = (text, message) => navigator.clipboard.writeText(text)
  .then(() => toast(message))
  .catch(() => toast('Couldn\'t copy. Select the text and press Ctrl+C.'));

/**
 * Desktop app: sign a web browser (Firefox, Chrome, Edge, ...) in to this
 * library with a one-time link, and see or sign out browsers signed in.
 */
export async function browserDialog() {
  const body = h('div.browser-dialog', h('p', 'Loading…'));
  const m = modal({
    title: 'Open in browser',
    size: 'md',
    content: body,
    footer: [h('span.spacer'), h('button.btn', { type: 'button', onclick: () => m.close() }, 'Close')],
  });

  let info;
  const newLink = async () => (await api.post('/api/desktop/browser-link')).url;

  async function openInDefault() {
    try {
      const url = await newLink();
      const bridge = desktop();
      if (bridge?.openInBrowser) await bridge.openInBrowser(url);
      else window.open(url, '_blank', 'noopener');
      toast('Opening your browser…');
      setTimeout(load, 3000);
    } catch (err) {
      app.notifyError(err);
    }
  }

  async function copyLink() {
    try {
      await copy(await newLink(), `Link copied. Paste it into your browser within ${info.linkMinutes} minutes.`);
      setTimeout(load, 3000);
    } catch (err) {
      app.notifyError(err);
    }
  }

  async function signOutBrowsers() {
    const ok = await confirmDialog('Browsers that were opened from this app will need a new link to open your library again.', {
      title: 'Sign out browsers?', okLabel: 'Sign out', danger: true,
    });
    if (!ok) return;
    try {
      await api.post('/api/desktop/sign-out-browsers');
      toast('Browsers signed out');
      load();
    } catch (err) {
      app.notifyError(err);
    }
  }

  function render() {
    const { address, count, linkMinutes } = info;
    const unusualPort = new URL(address).port !== USUAL_PORT;
    body.replaceChildren(...[
      h('p', 'Use this library in Firefox, Chrome or Edge on this computer, as well as in this window. Changes show up in both.'),
      h('div.sync-actions',
        h('button.btn.btn-primary', { type: 'button', onclick: openInDefault }, icon('external'), 'Open in default browser'),
        h('button.btn', { type: 'button', onclick: copyLink }, icon('copy'), 'Copy sign-in link')),
      h('p.sync-sub', `Each link signs one browser in, once, within ${linkMinutes} minutes. Paste a copied link into the address bar of the browser you want.`),
      h('div.field', h('span.field-label', 'Address for a shortcut or bookmark'),
        h('div.sync-path', h('code', address),
          h('button.btn.btn-sm', { type: 'button', onclick: () => copy(address, 'Address copied') }, icon('copy'), 'Copy')),
        h('ol',
          h('li', 'Sign the browser in first, with one of the buttons above.'),
          h('li', 'Firefox shortcuts: open a new tab, hover over an empty spot in the Shortcuts row, click ', h('strong', '+'), ' and paste this address as the URL.'),
          h('li', 'Or bookmark the page with Ctrl+D once it is open.'))),
      unusualPort
        ? h('p.browser-warning', 'Another program is using this app\'s usual address, so this one only works until the app is closed.')
        : null,
      h('p.sync-sub', 'The browser can open your library only while this app is running, even if its window is minimized.'),
      h('div.browser-signed-in',
        icon('computer'),
        h('span', count ? `${count} browser${count === 1 ? ' is' : 's are'} signed in.` : 'No browser is signed in.'),
        count ? h('button.btn.btn-sm.btn-ghost', { type: 'button', onclick: signOutBrowsers }, 'Sign them out') : null),
    ].filter(Boolean));
  }

  async function load() {
    try {
      info = await api.get('/api/desktop/browsers');
      render();
    } catch (err) {
      body.replaceChildren(h('p', err.message));
    }
  }

  await load();
  return m;
}
