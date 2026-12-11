import { HttpError, normalizeUrl, str } from './util.js';

const S = (max) => ({ type: 'string', max });
const URL_FIELD = { type: 'url' };
const NUM = { type: 'number' };
const BOOL = { type: 'bool' };
const FILE = { type: 'file' };
const LABELLED = { type: 'labelled' }; // [{ label, value }]

export const MODULES = {
  bookmarks: {
    fields: {
      url: URL_FIELD,
      description: S(4000),
      notes: S(20000),
      thumbFile: FILE,
      // The picture is a screenshot of the site (desktop app), not the page's own image.
      thumbShot: BOOL,
      iconFile: FILE,
      visits: NUM,
      lastVisited: S(40),
    },
    search: (d) => [d.url, d.description, d.notes],
  },
  contacts: {
    fields: {
      firstName: S(200),
      lastName: S(200),
      company: S(200),
      jobTitle: S(200),
      emails: LABELLED,
      phones: LABELLED,
      address: S(2000),
      website: URL_FIELD,
      birthday: S(20),
      notes: S(20000),
      photoFile: FILE,
      favorite: BOOL,
    },
    search: (d) => [
      d.firstName, d.lastName, d.company, d.jobTitle, d.address, d.website, d.notes,
      ...(d.emails || []).map((e) => e.value),
      ...(d.phones || []).map((p) => p.value),
    ],
  },
  notes: {
    fields: {
      body: S(500000),
      color: S(20),
      pinned: BOOL,
    },
    search: (d) => [d.body],
  },
  docs: {
    fields: {
      fileId: FILE,
      filename: S(255),
      mime: S(255),
      size: NUM,
      description: S(4000),
    },
    search: (d) => [d.filename, d.description],
  },
};

export const MODULE_NAMES = Object.keys(MODULES);
/** Modules whose folders can live in the "public" section. */
export const PUBLIC_MODULES = new Set(['bookmarks']);

export function assertModule(name) {
  if (!MODULES[name]) throw new HttpError(400, `Unknown module "${name}"`);
  return name;
}

/**
 * Validate the module specific `data` object of an item. Unknown keys are
 * dropped; `null` values are kept so a PATCH can clear a field.
 */
export function sanitizeData(module, input) {
  const spec = MODULES[module].fields;
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, def] of Object.entries(spec)) {
    if (!(key in input)) continue;
    const value = input[key];
    if (value === null) {
      out[key] = null;
      continue;
    }
    switch (def.type) {
      case 'string':
        out[key] = str(value, def.max);
        break;
      case 'url': {
        const url = normalizeUrl(value);
        if (url === null) throw new HttpError(400, `"${value}" is not a valid or allowed URL`);
        out[key] = url;
        break;
      }
      case 'number': {
        const n = Number(value);
        out[key] = Number.isFinite(n) ? n : 0;
        break;
      }
      case 'bool':
        out[key] = Boolean(value);
        break;
      case 'file':
        out[key] = typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value) ? value : null;
        break;
      case 'labelled':
        out[key] = Array.isArray(value)
          ? value
              .slice(0, 20)
              .map((v) => ({ label: str(v?.label, 40), value: str(v?.value, 300).trim() }))
              .filter((v) => v.value)
          : [];
        break;
    }
  }
  return out;
}

export function mergeData(module, oldData, patch) {
  const merged = { ...oldData, ...sanitizeData(module, patch) };
  for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
  return merged;
}

export function fileRefs(module, data) {
  const refs = [];
  for (const [key, def] of Object.entries(MODULES[module].fields)) {
    if (def.type === 'file' && data[key]) refs.push(data[key]);
  }
  return refs;
}

export function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of tags.slice(0, 50)) {
    const tag = str(raw, 60).trim().replace(/\s+/g, ' ');
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
  }
  return out;
}

export function buildSearchText(module, title, tags, data) {
  return [title, ...tags, ...MODULES[module].search(data)]
    .filter(Boolean)
    .join('\n')
    .toLowerCase()
    .slice(0, 200000);
}
