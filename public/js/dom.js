import { icon } from './icons.js';

/**
 * Hyperscript helper: h('div.card#id', { onclick, class, ... }, ...children)
 * Children may be strings (inserted as text), nodes, arrays, null/false.
 */
export function h(selector, attrs, ...children) {
  if (attrs && (attrs instanceof Node || typeof attrs !== 'object' || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  const [, tag = 'div', rest = ''] = /^([a-z0-9-]*)(.*)$/i.exec(selector);
  const el = document.createElement(tag || 'div');
  for (const part of rest.match(/[.#][^.#]+/g) || []) {
    if (part[0] === '.') el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key.startsWith('on') && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === 'class') {
        for (const c of String(value).split(/\s+/).filter(Boolean)) el.classList.add(c);
      } else if (key === 'style' && typeof value === 'object') {
        for (const [prop, v] of Object.entries(value)) {
          if (prop.startsWith('--')) el.style.setProperty(prop, v);
          else el.style[prop] = v;
        }
      } else if (key === 'dataset') {
        Object.assign(el.dataset, value);
      } else if (key === 'value' || key === 'checked' || key === 'selected' || key === 'disabled' || key === 'indeterminate') {
        el[key] = value;
      } else if (value === true) {
        el.setAttribute(key, '');
      } else {
        el.setAttribute(key, String(value));
      }
    }
  }
  append(el, children);
  return el;
}

export function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === true) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export const clear = (el) => {
  while (el.firstChild) el.firstChild.remove();
  return el;
};

export const $ = (sel, root = document) => root.querySelector(sel);

export function iconButton(name, title, onclick, cls = '') {
  return h(`button.icon-btn${cls ? `.${cls.split(' ').join('.')}` : ''}`, { type: 'button', title, 'aria-label': title, onclick }, icon(name));
}

// ------------------------------------------------------------------ format

export function formatDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;
}

export function formatDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${formatDate(iso)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url || '';
  }
}

/** Only allow navigation to schemes that cannot run script. */
export function safeHref(url) {
  try {
    const u = new URL(url);
    return ['http:', 'https:', 'ftp:', 'sftp:', 'mailto:', 'tel:', 'file:', 'magnet:', 'smb:'].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

export function hashHue(text) {
  let h = 0;
  for (const ch of String(text)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}

export function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

export function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

// ------------------------------------------------------------------ toasts

let toastHost;
export function toast(message, { type = 'info', action, timeout = 4000 } = {}) {
  if (!toastHost) {
    toastHost = h('div.toasts', { role: 'status', 'aria-live': 'polite' });
    document.body.append(toastHost);
  }
  const el = h(`div.toast.toast-${type}`, h('span', message));
  let timer;
  const close = () => {
    clearTimeout(timer);
    el.classList.add('out');
    setTimeout(() => el.remove(), 200);
  };
  if (action) {
    el.append(h('button.toast-action', { type: 'button', onclick: () => { close(); action.run(); } }, action.label));
  }
  el.append(h('button.toast-close', { type: 'button', 'aria-label': 'Dismiss', onclick: close }, icon('x')));
  toastHost.append(el);
  if (timeout) timer = setTimeout(close, timeout);
  return { close, update: (text) => { el.firstChild.textContent = text; } };
}

// ------------------------------------------------------------------ modals

const openModals = [];

export function closeTopModal() {
  const top = openModals[openModals.length - 1];
  if (top) top.close();
  return Boolean(top);
}

export const hasOpenModal = () => openModals.length > 0;

/**
 * Open a modal dialog. Returns { el, body, close }.
 * `onClose` runs once when closed by any means.
 */
export function modal({ title, content, footer, size = 'md', onClose, className = '' }) {
  const previousFocus = document.activeElement;
  const body = h('div.modal-body', content);
  const dialog = h(`div.modal.modal-${size}${className ? `.${className}` : ''}`, { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div.modal-head', h('h2', title), iconButton('x', 'Close', () => api.close(), 'modal-x')),
    body,
    footer ? h('div.modal-foot', footer) : null);
  const backdrop = h('div.modal-backdrop', dialog);
  let downOnBackdrop = false;
  backdrop.addEventListener('mousedown', (e) => { downOnBackdrop = e.target === backdrop; });
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop && downOnBackdrop) api.close();
  });
  let closed = false;
  const api = {
    el: dialog,
    body,
    close() {
      if (closed) return;
      closed = true;
      openModals.splice(openModals.indexOf(api), 1);
      backdrop.classList.add('out');
      setTimeout(() => backdrop.remove(), 120);
      if (onClose) onClose();
      if (previousFocus && previousFocus.focus) previousFocus.focus();
    },
  };
  openModals.push(api);
  document.body.append(backdrop);
  requestAnimationFrame(() => {
    const first = dialog.querySelector('[autofocus], input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea, select');
    (first || dialog.querySelector('.modal-x')).focus();
  });
  return api;
}

export function confirmDialog(message, { title = 'Please confirm', okLabel = 'OK', danger = false } = {}) {
  return new Promise((resolve) => {
    let result = false;
    const ok = h(`button.btn${danger ? '.btn-danger' : '.btn-primary'}`, { type: 'button', onclick: () => { result = true; m.close(); } }, okLabel);
    const m = modal({
      title,
      size: 'sm',
      content: h('p.confirm-text', message),
      footer: [h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'), ok],
      onClose: () => resolve(result),
    });
    setTimeout(() => ok.focus(), 30);
  });
}

export function promptDialog(label, { title = '', value = '', okLabel = 'Save', placeholder = '' } = {}) {
  return new Promise((resolve) => {
    let result = null;
    const input = h('input.input', { type: 'text', value, placeholder, autofocus: true });
    const form = h('form', {
      onsubmit: (e) => {
        e.preventDefault();
        result = input.value;
        m.close();
      },
    }, h('label.field', h('span.field-label', label), input));
    const m = modal({
      title: title || label,
      size: 'sm',
      content: form,
      footer: [
        h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'),
        h('button.btn.btn-primary', { type: 'button', onclick: () => form.requestSubmit() }, okLabel),
      ],
      onClose: () => resolve(result),
    });
    setTimeout(() => input.select(), 30);
  });
}

// ------------------------------------------------------------------- menus

let openMenu = null;
export function closeMenu() {
  if (openMenu) {
    openMenu.remove();
    openMenu = null;
  }
}

/**
 * Show a dropdown/context menu. items: [{ label, icon, onClick, checked, danger, disabled } | 'divider']
 * anchor: an element (menu placed below it) or {x, y}.
 */
export function showMenu(anchor, items) {
  closeMenu();
  const menu = h('div.menu', { role: 'menu' },
    items.map((item) => {
      if (item === 'divider') return h('div.menu-divider');
      if (item.header) return h('div.menu-header', item.header);
      return h(`button.menu-item${item.danger ? '.danger' : ''}`, {
        type: 'button',
        role: 'menuitem',
        disabled: item.disabled,
        onclick: (e) => {
          e.stopPropagation();
          closeMenu();
          item.onClick();
        },
      },
      h('span.menu-icon', item.checked ? icon('check') : item.icon ? icon(item.icon) : null),
      item.swatch ? h('span.swatch-dot', { style: { background: item.swatch } }) : null,
      h('span', item.label));
    }));
  document.body.append(menu);
  const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, bottom: anchor.y, top: anchor.y };
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let left = anchor instanceof Element ? rect.right - mw : rect.left;
  if (anchor instanceof Element && rect.left + mw < window.innerWidth - 8 && rect.left < window.innerWidth / 2) left = rect.left;
  let top = rect.bottom + 4;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 4);
  menu.style.left = `${Math.max(8, Math.min(left, window.innerWidth - mw - 8))}px`;
  menu.style.top = `${top}px`;
  openMenu = menu;
  menu.querySelector('.menu-item:not([disabled])')?.focus();
  return menu;
}

document.addEventListener('mousedown', (e) => {
  if (openMenu && !openMenu.contains(e.target)) closeMenu();
});
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);

// -------------------------------------------------------------- tag input

/** Token input for tags. Returns { el, get value() } */
export function tagInput(initial = [], suggestions = []) {
  const tags = [...initial];
  const listId = `tags-${Math.random().toString(36).slice(2)}`;
  const input = h('input.tag-entry', { type: 'text', placeholder: 'Add tag…', list: listId, 'aria-label': 'Add tag' });
  const box = h('div.tag-input', { onclick: () => input.focus() });
  const datalist = h('datalist', { id: listId }, suggestions.map((s) => h('option', { value: s })));
  const render = () => {
    box.querySelectorAll('.chip').forEach((c) => c.remove());
    tags.forEach((tag, i) => {
      box.insertBefore(h('span.chip', tag, h('button', {
        type: 'button',
        'aria-label': `Remove tag ${tag}`,
        onclick: (e) => {
          e.stopPropagation();
          tags.splice(i, 1);
          render();
        },
      }, icon('x'))), input);
    });
  };
  const commit = () => {
    for (const raw of input.value.split(',')) {
      const t = raw.trim();
      if (t && !tags.some((x) => x.toLowerCase() === t.toLowerCase())) tags.push(t);
    }
    input.value = '';
    render();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      if (input.value.trim()) {
        e.preventDefault();
        commit();
      } else if (e.key === ',') e.preventDefault();
    } else if (e.key === 'Backspace' && !input.value && tags.length) {
      tags.pop();
      render();
    }
  });
  input.addEventListener('blur', commit);
  input.addEventListener('change', () => {
    if (suggestions.includes(input.value)) commit();
  });
  box.append(input, datalist);
  render();
  return {
    el: box,
    get value() {
      commit();
      return [...tags];
    },
  };
}

/** Invisible submit button so Enter submits multi-field forms. */
export const hiddenSubmit = () => h('button.visually-hidden', { type: 'submit', tabindex: '-1', 'aria-hidden': 'true' }, 'Submit');

/** Labelled form field wrapper. */
export function field(label, control, hint) {
  return h('label.field', h('span.field-label', label), control, hint ? h('span.field-hint', hint) : null);
}

/** Pick files with the browser file dialog. */
export function pickFiles({ accept = '', multiple = false } = {}) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, multiple, style: { display: 'none' } });
    input.addEventListener('change', () => {
      resolve([...input.files]);
      input.remove();
    });
    input.addEventListener('cancel', () => {
      resolve([]);
      input.remove();
    });
    document.body.append(input);
    input.click();
  });
}

/** Trigger a browser download of a same-origin URL. */
export function download(url) {
  const a = h('a', { href: url, download: '' });
  document.body.append(a);
  a.click();
  a.remove();
}
