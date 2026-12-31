// Fetch wrapper shared by development (Vite proxy) and production.
import { serverMessage } from '../i18n/serverErrors.js';

export class ApiError extends Error {
  constructor(message, status, code, detail, retryAfter = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code || 'REQUEST_FAILED';
    this.detail = detail;
    // Seconds from the Retry-After header (429 QUEUE_FULL, rate limits); null when absent.
    this.retryAfter = retryAfter;
  }
}

// Retry-After is either delta-seconds or an HTTP date; normalise both to whole seconds.
export function parseRetryAfter(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

function cookie(name) {
  if (typeof document === 'undefined') return '';
  const prefix = name + '=';
  const row = document.cookie.split('; ').find((part) => part.startsWith(prefix));
  return row ? decodeURIComponent(row.slice(prefix.length)) : '';
}

// The CSRF cookie comes with a session, so it says the visitor is probably signed in before /api/auth/me answers.
export const hasSessionHint = () => cookie('echo_csrf') !== '';

async function handle(res) {
  if (res.status === 204) return null;
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    let detail = body?.detail ?? body;
    // Request validation (422) sends a list of field errors; surface the first one like our own errors.
    if (Array.isArray(detail) && detail[0]?.msg) {
      const first = detail[0];
      detail = { message: first.msg, field: Array.isArray(first.loc) ? first.loc[first.loc.length - 1] : null, errors: detail };
    }
    const message =
      (detail && typeof detail === 'object' && detail.message) ||
      (typeof detail === 'string' ? detail : '') ||
      res.statusText ||
      'Request failed';
    const code = detail && typeof detail === 'object' ? detail.code : null;
    const retryAfter =
      parseRetryAfter(res.headers?.get?.('Retry-After')) ??
      (detail && typeof detail === 'object' ? parseRetryAfter(detail.retry_after) : null);
    // The server words its errors in English; known ones show in the viewer's language.
    throw new ApiError(serverMessage(message), res.status, code, detail, retryAfter);
  }
  return body;
}

function request(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const csrf = cookie('echo_csrf');
    if (csrf) headers.set('X-CSRF-Token', csrf);
  }
  return fetch(path, {
    ...options,
    method,
    headers,
    credentials: 'include',
  }).then(handle);
}

// fetch cannot report how much of a request body has gone out; XMLHttpRequest can.
// `onProgress` gets the share sent (0 to 1); the reply is read as `request` reads it.
// `timeoutMs`: give up on a request still going after this long (0: never).
// `stallMs`: give up when the body has made no progress for this long (0: never).
// `ownSite: false` keeps the CSRF token off a request to another host.
function send(path, method, body, onProgress, { timeoutMs = 0, stallMs = 0, contentType, ownSite = true } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, path);
    xhr.timeout = timeoutMs;
    const csrf = ownSite ? cookie('echo_csrf') : '';
    if (csrf) xhr.setRequestHeader('X-CSRF-Token', csrf);
    if (contentType) xhr.setRequestHeader('Content-Type', contentType);
    let stall = null;
    const watch = () => {
      clearTimeout(stall);
      if (stallMs) stall = setTimeout(() => xhr.abort(), stallMs);
    };
    xhr.upload.onprogress = (e) => {
      watch();
      if (e.lengthComputable && e.total) onProgress(e.loaded / e.total);
    };
    // The last byte sent: the reply must still come within stallMs.
    xhr.upload.onload = () => {
      watch();
      onProgress(1);
    };
    xhr.onloadend = () => clearTimeout(stall);
    xhr.onload = () => {
      const retryAfter = xhr.getResponseHeader('Retry-After');
      const res = new Response(xhr.status === 204 ? null : xhr.responseText, {
        status: xhr.status,
        statusText: xhr.statusText,
        headers: retryAfter ? { 'Retry-After': retryAfter } : {},
      });
      handle(res).then(resolve, reject);
    };
    xhr.onerror = () => reject(new TypeError('Failed to fetch'));
    xhr.onabort = xhr.onerror;
    xhr.ontimeout = () => reject(new TypeError('The request timed out'));
    xhr.send(body);
    watch();
  });
}

export const api = {
  get(path, params) {
    const q = params
      ? '?' + new URLSearchParams(
          Object.entries(params).filter(([, value]) => value !== undefined && value !== null),
        ).toString()
      : '';
    return request(path + q);
  },
  post(path, body, options) {
    return request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      ...options,
    });
  },
  put(path, body) {
    return request(path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  },
  patch(path, body) {
    return request(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  },
  delete(path, body) {
    return request(path, {
      method: 'DELETE',
      ...(body === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
  },
  form(path, formData, method = 'POST', { onProgress } = {}) {
    if (onProgress) return send(path, method, formData, onProgress);
    return request(path, { method, body: formData });
  },
  // One piece of a file sent in parts (sendFile.js), as the raw body.
  sendPart(path, blob, { onProgress = () => {}, timeoutMs } = {}) {
    return send(path, 'PUT', blob, onProgress, { timeoutMs, contentType: 'application/octet-stream' });
  },
  // A whole file PUT to a signed storage link (sendFile.js): another host, so no CSRF token or cookies.
  putDirect(url, blob, { onProgress = () => {}, stallMs } = {}) {
    return send(url, 'PUT', blob, onProgress, { stallMs, ownSite: false });
  },
  upload(path, file, field = 'file', options) {
    const formData = new FormData();
    formData.append(field, file);
    return api.form(path, formData, 'POST', options);
  },
};
