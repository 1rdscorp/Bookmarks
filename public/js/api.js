export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let onUnauthorized = () => {};

// Revisions (the server's X-Changes header) of edits this window made, so the
// desktop app can tell them from edits made in another window.
const ownChanges = new Set();
function noteChange(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return;
  ownChanges.add(n);
  if (ownChanges.size > 500) ownChanges.delete(ownChanges.values().next().value);
}

/** True if every revision from `from` to `to` is an edit made in this window. */
export function isOwnChange(from, to) {
  if (to - from > 500) return false;
  for (let n = from; n <= to; n += 1) if (!ownChanges.has(n)) return false;
  return true;
}
export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

async function request(method, path, body, { raw = false, headers = {} } = {}) {
  const opts = { method, headers: { 'X-Requested-With': 'BookmarksHub', ...headers }, credentials: 'same-origin' };
  if (body !== undefined) {
    if (raw) {
      opts.body = body;
    } else {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    throw new ApiError(0, 'Network error — is the server running?');
  }
  noteChange(res.headers.get('x-changes'));
  let data = null;
  const type = res.headers.get('content-type') || '';
  if (type.includes('application/json')) data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/')) onUnauthorized();
    throw new ApiError(res.status, data?.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body = {}) => request('POST', path, body),
  patch: (path, body = {}) => request('PATCH', path, body),
  put: (path, body = {}) => request('PUT', path, body),
  del: (path) => request('DELETE', path),

  /** Upload a File/Blob as the raw request body. */
  upload(path, file, { onProgress, method = 'POST' } = {}) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const sep = path.includes('?') ? '&' : '?';
      xhr.open(method, `${path}${sep}filename=${encodeURIComponent(file.name || 'file')}`);
      xhr.setRequestHeader('X-Requested-With', 'BookmarksHub');
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      xhr.responseType = 'json';
      if (onProgress) xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => {
        noteChange(xhr.getResponseHeader('X-Changes'));
        if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response);
        else reject(new ApiError(xhr.status, xhr.response?.error || `Upload failed (${xhr.status})`));
      };
      xhr.onerror = () => reject(new ApiError(0, 'Network error during upload'));
      xhr.send(file);
    });
  },
};

export const fileUrl = (id, { download = false } = {}) => `/api/files/${encodeURIComponent(id)}${download ? '?dl=1' : ''}`;
