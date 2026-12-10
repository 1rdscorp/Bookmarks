import { api, fileUrl } from '../api.js';
import {
  field, formatDate, h, hashHue, hiddenSubmit, iconButton, initials, modal, pickFiles, safeHref, tagInput, toast,
} from '../dom.js';
import { icon } from '../icons.js';
import { app } from '../state.js';
import { defaultFolder, selectedFolder, tagChips } from './common.js';

const EMAIL_LABELS = ['work', 'home', 'other'];
const PHONE_LABELS = ['mobile', 'work', 'home', 'main', 'fax', 'other'];

const fullName = (item) => item.title || [item.data.firstName, item.data.lastName].filter(Boolean).join(' ') || item.data.company || 'Unnamed';

function avatar(item, size = 72) {
  const d = item.data;
  const name = fullName(item);
  const style = { width: `${size}px`, height: `${size}px`, fontSize: `${Math.round(size * 0.38)}px` };
  if (d.photoFile) {
    const img = h('img.contact-avatar', { src: fileUrl(d.photoFile), alt: '', style });
    img.addEventListener('error', () => img.replaceWith(h('span.contact-avatar', { style: { ...style, background: `hsl(${hashHue(name)} 45% 50%)` } }, initials(name))));
    return img;
  }
  return h('span.contact-avatar', { style: { ...style, background: `hsl(${hashHue(name)} 45% 50%)` } }, initials(name));
}

const subtitle = (d, name = '') => [d.jobTitle, d.company].filter((v) => v && v !== name).join(' · ');

function contactLines(d, limit = 2) {
  const lines = [];
  for (const e of (d.emails || []).slice(0, limit)) {
    lines.push(h('li', icon('mail'), h('a', { href: `mailto:${e.value}`, onclick: (ev) => ev.stopPropagation() }, e.value)));
  }
  for (const p of (d.phones || []).slice(0, limit)) {
    lines.push(h('li', icon('phone'), h('a', { href: `tel:${p.value.replace(/[^\d+*#]/g, '')}`, onclick: (ev) => ev.stopPropagation() }, p.value)));
  }
  return lines.length ? h('ul.contact-lines', lines) : null;
}

function favButton(item) {
  const on = Boolean(item.data.favorite);
  return h(`button.fav-btn${on ? '.on' : ''}`, {
    type: 'button',
    title: on ? 'Remove from favorites' : 'Add to favorites',
    'aria-pressed': String(on),
    onclick: async (e) => {
      e.stopPropagation();
      try {
        await api.patch(`/api/items/${item.id}`, { data: { favorite: !on } });
        app.loadItems();
      } catch (err) {
        app.notifyError(err);
      }
    },
  }, icon(on ? 'star-filled' : 'star'));
}

function card(item) {
  const d = item.data;
  const hue = hashHue(fullName(item));
  return h('div.card.card-contact',
    h('div.contact-band', { style: { background: `linear-gradient(135deg, hsl(${hue} 50% 88%), hsl(${(hue + 30) % 360} 45% 80%))` } },
      avatar(item, 72), item.deletedAt ? null : favButton(item)),
    h('div.card-body',
      h('div.card-title', fullName(item)),
      subtitle(d, fullName(item)) ? h('div.contact-sub', subtitle(d, fullName(item))) : null,
      contactLines(d),
      tagChips(item.tags)));
}

function row(item) {
  const d = item.data;
  return h('div.row',
    h('span.row-icon', avatar(item, 28)),
    h('div.row-main', h('span.row-title', fullName(item)), h('span.row-sub', subtitle(d, fullName(item)))),
    h('span.row-col', d.emails?.[0]?.value || ''),
    h('span.row-col', d.phones?.[0]?.value || ''),
    tagChips(item.tags, 'row-tags'),
    item.deletedAt ? null : favButton(item));
}

function detail(item) {
  const d = item.data;
  return h('div.detail',
    h('div.detail-avatar', avatar(item, 64)),
    h('div.detail-main',
      h('span.detail-title', fullName(item)),
      subtitle(d, fullName(item)) ? h('span.contact-sub', subtitle(d, fullName(item))) : null,
      contactLines(d, 5),
      d.address ? h('p.detail-desc', icon('map-pin'), d.address) : null,
      tagChips(item.tags)),
    h('div.detail-meta', d.birthday ? h('span', icon('calendar'), d.birthday) : null, item.deletedAt ? null : favButton(item)));
}

// --------------------------------------------------------------- viewing

function view(item) {
  const d = item.data;
  const line = (iconName, content) => (content ? h('div.view-line', icon(iconName), h('div', content)) : null);
  const website = safeHref(d.website);
  const m = modal({
    title: fullName(item),
    size: 'md',
    content: h('div.contact-view',
      h('div.contact-view-head', avatar(item, 88), h('div',
        h('h3', fullName(item)),
        subtitle(d, fullName(item)) ? h('p.contact-sub', subtitle(d, fullName(item))) : null,
        tagChips(item.tags))),
      h('div.view-lines',
        (d.emails || []).map((e) => line('mail', [h('a', { href: `mailto:${e.value}` }, e.value), e.label ? h('span.view-label', e.label) : null])),
        (d.phones || []).map((p) => line('phone', [h('a', { href: `tel:${p.value.replace(/[^\d+*#]/g, '')}` }, p.value), p.label ? h('span.view-label', p.label) : null])),
        line('map-pin', d.address ? h('span.pre', d.address) : null),
        line('link', website ? h('a', { href: website, target: '_blank', rel: 'noopener noreferrer' }, d.website) : null),
        line('calendar', d.birthday ? `Birthday: ${d.birthday}` : null),
        line('note', d.notes ? h('span.pre', d.notes) : null)),
      h('p.view-meta', `Added ${formatDate(item.createdAt)} · Updated ${formatDate(item.updatedAt)}`)),
    footer: [
      h('button.btn.btn-danger-ghost', { type: 'button', onclick: () => { m.close(); app.trashItems([item.id]); } }, icon('trash'), 'Delete'),
      h('span.spacer'),
      h('button.btn', { type: 'button', onclick: () => m.close() }, 'Close'),
      h('button.btn.btn-primary', { type: 'button', onclick: () => { m.close(); edit(item); } }, icon('pencil'), 'Edit'),
    ],
  });
}

// ---------------------------------------------------------------- editing

function multiRows(values, labels, { type, placeholder, addLabel }) {
  const list = h('div.multi-list');
  const addRow = (v = { label: labels[0], value: '' }) => {
    const select = h('select.input.multi-label', labels.map((l) => h('option', { value: l, selected: l === v.label }, l)));
    if (v.label && !labels.includes(v.label)) select.append(h('option', { value: v.label, selected: true }, v.label));
    const input = h('input.input', { type, value: v.value, placeholder });
    const rowEl = h('div.multi-row', select, input, iconButton('x', 'Remove', () => rowEl.remove()));
    list.append(rowEl);
    return input;
  };
  (values.length ? values : [{ label: labels[0], value: '' }]).forEach((v) => addRow(v));
  const el = h('div.multi', list, h('button.btn.btn-sm.btn-ghost', { type: 'button', onclick: () => addRow().focus() }, icon('plus'), addLabel));
  return {
    el,
    get value() {
      return [...list.querySelectorAll('.multi-row')]
        .map((r) => ({ label: r.querySelector('select').value, value: r.querySelector('input').value.trim() }))
        .filter((v) => v.value);
    },
  };
}

function edit(item, defaults = {}) {
  const isNew = !item;
  const d = item ? item.data : {};
  let photoFile = d.photoFile || null;
  const first = h('input.input', { type: 'text', value: d.firstName || '', autofocus: true });
  const last = h('input.input', { type: 'text', value: d.lastName || '' });
  const company = h('input.input', { type: 'text', value: d.company || '' });
  const job = h('input.input', { type: 'text', value: d.jobTitle || '' });
  const emails = multiRows(d.emails || [], EMAIL_LABELS, { type: 'email', placeholder: 'name@example.com', addLabel: 'Add email' });
  const phones = multiRows(d.phones || [], PHONE_LABELS, { type: 'tel', placeholder: '+1 555 123 4567', addLabel: 'Add phone' });
  const address = h('textarea.input', { rows: 2 }, d.address || '');
  const website = h('input.input', { type: 'text', value: d.website || '', placeholder: 'https://' });
  const birthday = h('input.input', { type: 'date', value: /^\d{4}-\d{2}-\d{2}$/.test(d.birthday || '') ? d.birthday : '' });
  const notes = h('textarea.input', { rows: 3 }, d.notes || '');
  const folder = app.folderSelect(item ? item.folderId : (defaults.folderId ?? defaultFolder()));
  const tags = tagInput(item?.tags || [], app.tagSuggestions());
  const photoBox = h('div.photo-box');
  const renderPhoto = () => {
    const name = `${first.value} ${last.value}`.trim() || company.value || '?';
    photoBox.replaceChildren(photoFile
      ? h('img.contact-avatar', { src: fileUrl(photoFile), alt: '', style: { width: '88px', height: '88px' } })
      : h('span.contact-avatar', { style: { width: '88px', height: '88px', fontSize: '32px', background: `hsl(${hashHue(name)} 45% 50%)` } }, initials(name)),
    h('div.photo-actions',
      h('button.btn.btn-sm', {
        type: 'button',
        onclick: async () => {
          const [file] = await pickFiles({ accept: 'image/*' });
          if (!file) return;
          try {
            photoFile = (await api.upload('/api/files', file)).file.id;
            renderPhoto();
          } catch (err) {
            app.notifyError(err);
          }
        },
      }, icon('upload'), photoFile ? 'Change photo' : 'Add photo'),
      photoFile ? h('button.btn.btn-sm.btn-ghost', { type: 'button', onclick: () => { photoFile = null; renderPhoto(); } }, 'Remove') : null));
  };
  renderPhoto();
  first.addEventListener('input', () => !photoFile && renderPhoto());

  const form = h('form.form', {
    onsubmit: async (e) => {
      e.preventDefault();
      const data = {
        firstName: first.value.trim(),
        lastName: last.value.trim(),
        company: company.value.trim(),
        jobTitle: job.value.trim(),
        emails: emails.value,
        phones: phones.value,
        address: address.value.trim(),
        website: website.value.trim() || null,
        birthday: birthday.value,
        notes: notes.value,
        photoFile: photoFile || null,
      };
      const title = [data.firstName, data.lastName].filter(Boolean).join(' ') || data.company || data.emails[0]?.value || data.phones[0]?.value;
      if (!title) {
        toast('Enter at least a name, company, email or phone', { type: 'error' });
        first.focus();
        return;
      }
      saveBtn.disabled = true;
      try {
        const payload = { title, tags: tags.value, folderId: selectedFolder(folder), data };
        if (isNew) await api.post('/api/items', { module: 'contacts', ...payload });
        else await api.patch(`/api/items/${item.id}`, payload);
        m.close();
        toast(isNew ? 'Contact added' : 'Contact updated');
        app.reload();
      } catch (err) {
        app.notifyError(err);
        saveBtn.disabled = false;
      }
    },
  },
  h('div.contact-edit-head', photoBox, h('div.contact-edit-names',
    h('div.form-cols', field('First name', first), field('Last name', last)),
    h('div.form-cols', field('Company', company), field('Job title', job)))),
  h('div.form-cols',
    h('div.field', h('span.field-label', 'Email'), emails.el),
    h('div.field', h('span.field-label', 'Phone'), phones.el)),
  field('Address', address),
  h('div.form-cols', field('Website', website), field('Birthday', birthday)),
  h('div.form-cols', field('Folder', folder), h('div.field', h('span.field-label', 'Tags'), tags.el)),
  field('Notes', notes),
  hiddenSubmit());

  const saveBtn = h('button.btn.btn-primary', { type: 'button', onclick: () => form.requestSubmit() }, isNew ? 'Add contact' : 'Save');
  const m = modal({
    title: isNew ? 'New contact' : 'Edit contact',
    size: 'lg',
    content: form,
    footer: [h('span.spacer'), h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'), saveBtn],
  });
}

function quickBox() {
  return h('div.quick-box',
    h('p.quick-text', 'Keep phone numbers, emails and addresses together.'),
    h('button.btn-orange', { type: 'button', onclick: () => edit(null) }, 'New contact'),
    h('button.quick-secondary', { type: 'button', onclick: () => import('./dialogs.js').then((dl) => dl.importDialog()) }, 'Import from vCard (.vcf)'));
}

export const contactsModule = {
  id: 'contacts',
  label: 'Contacts',
  singular: 'contact',
  icon: 'contacts',
  rootIcon: 'contacts',
  emptyHint: 'Add contacts one by one, or import a .vcf file exported from your phone, Google or Outlook.',
  card,
  row,
  detail,
  open: (item) => view(item),
  edit: (item) => edit(item),
  create: (defaults = {}) => edit(null, defaults),
  quickBox,
  menu: (item) => [
    { label: 'View', icon: 'eye', onClick: () => view(item) },
    item.data.emails?.[0] ? { label: 'Send email', icon: 'mail', onClick: () => { location.href = `mailto:${item.data.emails[0].value}`; } } : null,
    'divider',
  ].filter(Boolean),
};
