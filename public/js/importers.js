// Client-side parsers for import files.

/**
 * Parse a Netscape bookmark file (exported by Chrome, Firefox, Edge, Safari…)
 * into { folders: [{ name, folders, bookmarks }], bookmarks: [...] }.
 */
export function parseNetscapeBookmarks(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const rootDl = doc.querySelector('dl');
  const count = { bookmarks: 0, folders: 0 };
  if (!rootDl) return { tree: { folders: [], bookmarks: [] }, count };

  const walk = (dl, depth = 0) => {
    const node = { folders: [], bookmarks: [] };
    if (depth > 40) return node;
    // Children are <dt> elements; their nesting differs between browsers,
    // so look at direct <dt> descendants that are not inside a nested <dl>.
    const dts = [...dl.querySelectorAll('dt')].filter((dt) => dt.closest('dl') === dl);
    for (const dt of dts) {
      const h3 = [...dt.children].find((c) => c.tagName === 'H3');
      const a = [...dt.children].find((c) => c.tagName === 'A');
      if (h3) {
        let sub = [...dt.children].find((c) => c.tagName === 'DL');
        if (!sub) {
          let next = dt.nextElementSibling;
          while (next && next.tagName === 'P') next = next.nextElementSibling;
          if (next && next.tagName === 'DL') sub = next;
        }
        const child = sub ? walk(sub, depth + 1) : { folders: [], bookmarks: [] };
        count.folders += 1;
        node.folders.push({ name: h3.textContent.trim() || 'Folder', ...child });
      } else if (a) {
        const href = a.getAttribute('href') || '';
        if (!href || /^(javascript|data|place):/i.test(href)) continue;
        let description = '';
        const dd = dt.nextElementSibling;
        if (dd && dd.tagName === 'DD') description = dd.textContent.trim();
        count.bookmarks += 1;
        node.bookmarks.push({
          title: a.textContent.trim(),
          url: href,
          addDate: a.getAttribute('add_date') || '',
          tags: (a.getAttribute('tags') || '').split(',').map((t) => t.trim()).filter(Boolean),
          description,
          icon: (a.getAttribute('icon') || '').startsWith('data:image/') ? a.getAttribute('icon') : '',
        });
      }
    }
    return node;
  };
  return { tree: walk(rootDl), count };
}

// ------------------------------------------------------------------ vCard

function unfold(text) {
  return text.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '');
}

function unescapeValue(v) {
  return v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
}

function splitUnescaped(value, sep) {
  const parts = [];
  let cur = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length) {
      cur += ch + value[i + 1];
      i += 1;
    } else if (ch === sep) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

function decodeQuotedPrintable(value, charset = 'utf-8') {
  const bytes = [];
  const clean = value.replace(/=\n/g, '');
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === '=' && /^[0-9A-F]{2}$/i.test(clean.slice(i + 1, i + 3))) {
      bytes.push(parseInt(clean.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(clean.charCodeAt(i) & 0xff);
    }
  }
  try {
    return new TextDecoder(charset).decode(new Uint8Array(bytes));
  } catch {
    return new TextDecoder().decode(new Uint8Array(bytes));
  }
}

const LABELS = { cell: 'mobile', mobile: 'mobile', work: 'work', home: 'home', fax: 'fax', main: 'main', pref: '', internet: '', voice: '', other: 'other' };

function labelFrom(params) {
  const types = [];
  for (const [k, v] of Object.entries(params)) {
    if (k === 'type') types.push(...v.toLowerCase().split(','));
    else if (!v) types.push(k.toLowerCase());
  }
  for (const t of types) if (LABELS[t]) return LABELS[t];
  return '';
}

/** Parse a .vcf file (vCard 2.1 / 3.0 / 4.0) into contact objects. */
export function parseVcards(text) {
  const contacts = [];
  const lines = unfold(text).split('\n');
  let cur = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^BEGIN:VCARD$/i.test(line)) {
      cur = { emails: [], phones: [], tags: [] };
      continue;
    }
    if (/^END:VCARD$/i.test(line)) {
      if (cur) contacts.push(cur);
      cur = null;
      continue;
    }
    if (!cur) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const head = line.slice(0, idx);
    let value = line.slice(idx + 1);
    const [nameRaw, ...paramParts] = head.split(';');
    const name = nameRaw.replace(/^item\d+\./i, '').toUpperCase();
    const params = {};
    for (const p of paramParts) {
      const [k, v] = p.split('=');
      params[k.toLowerCase()] = v === undefined ? '' : v.replace(/"/g, '');
    }
    if ((params.encoding || '').toLowerCase() === 'quoted-printable' || 'quoted-printable' in params) {
      value = decodeQuotedPrintable(value, params.charset || 'utf-8');
    }
    switch (name) {
      case 'N': {
        const [last = '', first = ''] = splitUnescaped(value, ';').map(unescapeValue);
        cur.lastName = last.trim();
        cur.firstName = first.trim();
        break;
      }
      case 'FN':
        cur.title = unescapeValue(value).trim();
        break;
      case 'ORG':
        cur.company = splitUnescaped(value, ';').map(unescapeValue).filter(Boolean).join(', ');
        break;
      case 'TITLE':
        cur.jobTitle = unescapeValue(value);
        break;
      case 'EMAIL':
        cur.emails.push({ label: labelFrom(params) || 'other', value: unescapeValue(value).trim() });
        break;
      case 'TEL':
        cur.phones.push({ label: labelFrom(params) || 'mobile', value: unescapeValue(value).replace(/^tel:/i, '').trim() });
        break;
      case 'ADR': {
        const parts = splitUnescaped(value, ';').map(unescapeValue).map((s) => s.trim()).filter(Boolean);
        const addr = parts.join(', ');
        cur.address = cur.address ? `${cur.address}\n${addr}` : addr;
        break;
      }
      case 'URL':
        if (!cur.website) cur.website = unescapeValue(value).trim();
        break;
      case 'BDAY': {
        const v = value.trim();
        const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(v);
        cur.birthday = m ? `${m[1]}-${m[2]}-${m[3]}` : v.slice(0, 20);
        break;
      }
      case 'NOTE':
        cur.notes = unescapeValue(value);
        break;
      case 'CATEGORIES':
        cur.tags.push(...splitUnescaped(value, ',').map(unescapeValue).map((t) => t.trim()).filter(Boolean));
        break;
      case 'PHOTO': {
        const enc = (params.encoding || '').toLowerCase();
        if (enc === 'b' || enc === 'base64' || 'base64' in params) {
          const type = (params.type || 'jpeg').toLowerCase();
          cur.photo = `data:image/${type === 'jpg' ? 'jpeg' : type};base64,${value.replace(/\s/g, '')}`;
        } else if (/^data:image\//i.test(value)) {
          cur.photo = value;
        }
        break;
      }
      default:
        break;
    }
  }
  return contacts;
}
