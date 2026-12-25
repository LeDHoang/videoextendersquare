import { nativeApplicationVersion } from 'expo-application';
import { Platform } from 'react-native';

import { API_ORIGIN } from '@/config';
import type { Cookies } from '@/session/cookies';
import { absorb, apiHeaders, dropSession, ready, transport } from '@/session/jar';

/** A failed request. `code` and `field` come from the server's `detail` object. */
export class ApiError extends Error {
  constructor(
    message: string,
    /** HTTP status; 0 when no answer came back (offline, or the connection was cut). */
    readonly status: number,
    readonly code: string = 'REQUEST_FAILED',
    readonly field: string | null = null,
    readonly detail: unknown = null,
    /** Seconds to wait before the next try; null when the server did not say. */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type Params = Record<string, string | number | boolean | null | undefined>;
type Options = { signal?: AbortSignal; headers?: Record<string, string>; /** How long the whole answer may take. */ limitMs?: number };
type FormOptions = Options & {
  /** Called with the share of the body that was sent, from 0 to 1. */
  onProgress?: (share: number) => void;
};

// Answers that mean the session a request carried is gone. A failed login is also a 401, but has another code.
const SESSION_GONE = new Set(['AUTH_REQUIRED', 'CSRF_FAILED']);
const listeners = new Set<() => void>();

// The native fetch waits for ever, and a later read of the same query would join the one that hangs.
const ANSWER_LIMIT_MS = 30_000;

/** Calls `listener` when the server no longer accepts the session. Returns the unsubscribe function. */
export function onSessionLost(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function seconds(value: unknown): number | null {
  if (!value) return null;
  if (/^\d+$/.test(String(value).trim())) return Number(value);
  const at = Date.parse(String(value));
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

function unreachable(): ApiError {
  return new ApiError('Could not reach ECHO. Check your connection and try again.', 0, 'NETWORK_ERROR');
}

// The server names the sign-in after it, in the list of signed-in devices (server/routers/account_security.py).
// A browser sends its own.
const APP: Record<string, string> = Platform.OS === 'web' ? {} : { 'User-Agent': `ECHO/${nativeApplicationVersion} (${Platform.OS === 'ios' ? 'iPhone' : 'Android'})` };

function url(path: string): string {
  // The cookies go along, so the host must be the API's and nothing else.
  if (!path.startsWith('/')) throw new Error(`Not an API path: ${path}`);
  return API_ORIGIN + path;
}

/** Takes the cookies of an answer and turns a refusal into an ApiError. */
async function accept(res: Response, sent: Cookies): Promise<Response> {
  absorb(res.headers.get('set-cookie'), sent);
  if (res.ok) return res;
  const body = await res.json().catch(() => null);
  let detail = body?.detail ?? body;
  // Request validation (422) answers with a list of field errors: surface the first.
  if (Array.isArray(detail) && detail[0]?.msg) {
    detail = { message: detail[0].msg, field: detail[0].loc?.at(-1) ?? null, errors: detail };
  }
  if (SESSION_GONE.has(detail?.code) && dropSession(sent)) listeners.forEach((listener) => listener());
  const message = detail?.message || (typeof detail === 'string' && detail) || res.statusText || 'Request failed';
  const retryAfter = seconds(res.headers.get('Retry-After')) ?? seconds(detail?.retry_after);
  throw new ApiError(message, res.status, detail?.code, detail?.field ?? null, detail, retryAfter);
}

async function send(method: string, path: string, init: RequestInit): Promise<Response> {
  const target = url(path);
  const sent = await ready();
  const headers = { ...APP, ...(init.headers as Record<string, string>), ...apiHeaders(method, sent) };
  let res: Response;
  try {
    res = await fetch(target, { ...init, ...transport, method, headers });
  } catch (error) {
    throw init.signal?.aborted ? error : unreachable();
  }
  return accept(res, sent);
}

async function read<T>(res: Response): Promise<T> {
  if (res.status === 204) return null as T;
  try {
    return (await res.json()) as T;
  } catch {
    // Cut off on the way, or not an answer from ECHO.
    throw unreachable();
  }
}

async function request<T>(method: string, path: string, { limitMs = ANSWER_LIMIT_MS, ...init }: RequestInit & Pick<Options, 'limitMs'>): Promise<T> {
  const { signal, body } = init;
  const stop = new AbortController();
  const abort = () => stop.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort);
  // A piece of an upload takes as long as the connection needs: its sender decides when to give up.
  const timer = !body || typeof body === 'string' ? setTimeout(abort, limitMs) : undefined;
  try {
    return await read<T>(await send(method, path, { ...init, signal: stop.signal }));
  } catch (error) {
    throw stop.signal.aborted && !signal?.aborted ? unreachable() : error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** Objects go as JSON; bytes (a piece of an upload) go as they are. */
function withBody(body: unknown, { headers, signal }: Options): RequestInit {
  if (body === undefined) return { headers, signal };
  const raw = body instanceof Uint8Array || body instanceof Blob;
  return {
    headers: { 'Content-Type': raw ? 'application/octet-stream' : 'application/json', ...headers },
    body: raw ? (body as BodyInit) : JSON.stringify(body),
    signal,
  };
}

// XMLHttpRequest, because fetch reports no upload progress and on iOS and Android cannot send a
// `{ uri, name, type }` file part.
async function form<T>(path: string, body: FormData, { onProgress, signal, headers }: FormOptions = {}): Promise<T> {
  const target = url(path);
  const sent = await ready();
  const stopped = () => signal?.reason ?? new Error('Upload stopped');
  if (signal?.aborted) throw stopped();
  const res = await new Promise<Response>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', target);
    xhr.withCredentials = transport.credentials !== 'omit';
    for (const [name, value] of Object.entries({ ...headers, ...apiHeaders('POST', sent) })) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded / event.total);
    };
    xhr.onload = () => {
      const answer = new Headers();
      for (const name of ['Set-Cookie', 'Retry-After']) {
        const value = xhr.getResponseHeader(name);
        if (value) answer.set(name, value);
      }
      resolve(new Response(xhr.responseText || null, { status: xhr.status, statusText: xhr.statusText, headers: answer }));
    };
    xhr.onerror = () => reject(unreachable());
    xhr.onabort = () => reject(stopped());
    signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(body);
  });
  return read<T>(await accept(res, sent));
}

export const api = {
  get<T>(path: string, params: Params = {}, options: Options = {}): Promise<T> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== null && value !== undefined) query.set(key, String(value));
    }
    const text = query.toString();
    return request<T>('GET', text ? `${path}?${text}` : path, options);
  },
  post: <T>(path: string, body: unknown = {}, options: Options = {}) => request<T>('POST', path, withBody(body, options)),
  put: <T>(path: string, body: unknown = {}, options: Options = {}) => request<T>('PUT', path, withBody(body, options)),
  patch: <T>(path: string, body: unknown = {}, options: Options = {}) => request<T>('PATCH', path, withBody(body, options)),
  delete: <T>(path: string, body?: unknown, options: Options = {}) => request<T>('DELETE', path, withBody(body, options)),
  form,
  /** The open answer to a GET, for an event stream: read `response.body`. */
  stream: (path: string, options: Options = {}) => send('GET', path, options),
};

/** Absolute URL of a server path (`/media/...`, `/avatars/...`) or of an already absolute media URL. */
export function mediaUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.startsWith('/') ? API_ORIGIN + value : value;
}
