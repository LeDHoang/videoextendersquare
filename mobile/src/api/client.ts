import { API_ORIGIN } from '@/config';

/** A failed request. `code` and `field` come from the server's `detail` object. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string = 'REQUEST_FAILED',
    readonly field: string | null = null,
    readonly detail: unknown = null,
    /** Seconds from the Retry-After header; null when absent. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type Params = Record<string, string | number | boolean | null | undefined>;

function csrfToken(): string {
  if (typeof document === 'undefined') return '';
  const row = document.cookie.split('; ').find((part) => part.startsWith('echo_csrf='));
  return row ? decodeURIComponent(row.slice('echo_csrf='.length)) : '';
}

function seconds(value: string | null): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) return Number(value);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

async function read<T>(res: Response): Promise<T> {
  if (res.status === 204) return null as T;
  const body = await res.json().catch(() => null);
  if (res.ok) return body as T;
  let detail = body?.detail ?? body;
  // Request validation (422) answers with a list of field errors: surface the first.
  if (Array.isArray(detail) && detail[0]?.msg) {
    detail = { message: detail[0].msg, field: detail[0].loc?.at(-1) ?? null, errors: detail };
  }
  const message = detail?.message || (typeof detail === 'string' && detail) || res.statusText || 'Request failed';
  throw new ApiError(message, res.status, detail?.code, detail?.field ?? null, detail, seconds(res.headers.get('Retry-After')));
}

async function request<T>(method: string, path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (method !== 'GET') headers.set('X-CSRF-Token', csrfToken());
  return read<T>(await fetch(API_ORIGIN + path, { ...init, method, headers, credentials: 'include' }));
}

function json(body: unknown): RequestInit {
  return body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export const api = {
  get<T>(path: string, params: Params = {}, options: { signal?: AbortSignal } = {}): Promise<T> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== null && value !== undefined) query.set(key, String(value));
    }
    const text = query.toString();
    return request<T>('GET', text ? `${path}?${text}` : path, options);
  },
  post: <T>(path: string, body: unknown = {}) => request<T>('POST', path, json(body)),
  put: <T>(path: string, body: unknown = {}) => request<T>('PUT', path, json(body)),
  patch: <T>(path: string, body: unknown = {}) => request<T>('PATCH', path, json(body)),
  delete: <T>(path: string, body?: unknown) => request<T>('DELETE', path, json(body)),
  form: <T>(path: string, body: FormData) => request<T>('POST', path, { body }),
};

/** Absolute URL of a server path (`/media/...`, `/avatars/...`) or of an already absolute media URL. */
export function mediaUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.startsWith('/') ? API_ORIGIN + value : value;
}
