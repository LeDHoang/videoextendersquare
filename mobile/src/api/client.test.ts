import { ApiError, api, mediaUrl, onSessionLost } from '@/api/client';
import { absorb, dropSession, hasSession, ready } from '@/session/jar';

const SESSION = 'echo_session=s1; Max-Age=60; Path=/, echo_csrf=c1; Max-Age=60; Path=/';

function answer(status: number, body: unknown, headers: Record<string, string> = {}) {
  globalThis.fetch = jest.fn(async () => new Response(status === 204 ? null : JSON.stringify(body), { status, headers }));
}

const lastCall = () => jest.mocked(fetch).mock.calls.at(-1) as [string, RequestInit & { headers: Record<string, string> }];

beforeEach(async () => {
  dropSession(await ready());
});

test('names the app, for the list of signed-in devices', async () => {
  answer(200, {});
  await api.post('/api/auth/login', {});
  expect(lastCall()[1].headers['User-Agent']).toMatch(/^ECHO\/\S+ \(iPhone\)$/);
});

test('leaves empty params out of the query', async () => {
  answer(200, { items: [] });
  await api.get('/api/reels/feed', { surface: 'for_you', cursor: null, tag: undefined, limit: 12 });
  expect(lastCall()[0]).toBe('https://echomultiverse.com/api/reels/feed?surface=for_you&limit=12');
});

test('carries the cookies by hand, and never to another host or across a redirect', async () => {
  answer(200, { user: {} }, { 'Set-Cookie': SESSION });
  await api.post('/api/auth/login', { identifier: 'mina' });
  answer(200, { liked: true });
  await api.put('/api/posts/1/like');
  expect(lastCall()[1]).toMatchObject({
    credentials: 'omit',
    redirect: 'error',
    headers: { Cookie: 'echo_session=s1; echo_csrf=c1', 'X-CSRF-Token': 'c1' },
  });
  await expect(api.get('.example.org/steal')).rejects.toThrow('Not an API path');
  await expect(api.form('https://example.org/', new FormData())).rejects.toThrow('Not an API path');
});

test('bytes go as they are, objects as JSON', async () => {
  answer(200, { received: 3 });
  const bytes = new Uint8Array([1, 2, 3]);
  await api.put('/api/uploads/parts/1?offset=0', bytes);
  expect(lastCall()[1]).toMatchObject({ body: bytes, headers: { 'Content-Type': 'application/octet-stream' } });
  await api.post('/api/events', { events: [] });
  expect(lastCall()[1]).toMatchObject({ body: '{"events":[]}', headers: { 'Content-Type': 'application/json' } });
});

test('a refusal carries the server code, field and retry delay', async () => {
  answer(429, { detail: { code: 'RATE_LIMITED', message: 'Too many requests.', field: 'text' } }, { 'Retry-After': '30' });
  const failure = await api.post('/api/events').catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ApiError);
  expect(failure).toMatchObject({ status: 429, code: 'RATE_LIMITED', field: 'text', message: 'Too many requests.', retryAfter: 30 });
});

test('a validation list surfaces its first field', async () => {
  answer(422, { detail: [{ msg: 'title is required', loc: ['body', 'title'] }] });
  await expect(api.post('/api/uploads/publish')).rejects.toMatchObject({ message: 'title is required', field: 'title' });
});

test('no answer, or one that is not from ECHO, is a network error', async () => {
  globalThis.fetch = jest.fn(async () => Promise.reject(new TypeError('Failed to fetch')));
  await expect(api.get('/api/auth/me')).rejects.toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
  globalThis.fetch = jest.fn(async () => new Response('<html>Sign in to Wi-Fi</html>'));
  await expect(api.get('/api/auth/me')).rejects.toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
});

test('a stopped request keeps its own error', async () => {
  const stop = new AbortController();
  globalThis.fetch = jest.fn(async () => {
    stop.abort();
    throw new Error('aborted');
  });
  await expect(api.get('/api/auth/me', {}, { signal: stop.signal })).rejects.toThrow('aborted');
});

test('a call without an answer ends after 30 seconds, a piece of an upload does not', async () => {
  jest.useFakeTimers();
  globalThis.fetch = jest.fn(
    (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
  );
  const call = api.get('/api/reels/feed').catch((error: unknown) => error);
  const done = jest.fn();
  void api.put('/api/uploads/parts/1?offset=0', new Uint8Array([1])).catch(done);
  await jest.advanceTimersByTimeAsync(30_000);
  await expect(call).resolves.toMatchObject({ status: 0, code: 'NETWORK_ERROR' });
  expect(done).not.toHaveBeenCalled();
  jest.useRealTimers();
});

test('a session the server refuses is dropped and announced once; a wrong password is not', async () => {
  const lost = jest.fn();
  const stop = onSessionLost(lost);
  absorb(SESSION, await ready());

  answer(401, { detail: { code: 'INVALID_CREDENTIALS', message: 'Wrong password.' } });
  await expect(api.post('/api/auth/login')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  answer(403, '<html>Just a moment...</html>');
  await expect(api.get('/api/auth/me')).rejects.toMatchObject({ status: 403 });
  expect(lost).not.toHaveBeenCalled();
  expect(await hasSession()).toBe(true);

  answer(401, { detail: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
  await expect(api.get('/api/messages/bootstrap')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(lost).toHaveBeenCalledTimes(1);
  expect(await hasSession()).toBe(false);
  stop();
});

test('a refusal for an older session leaves the new one alone', async () => {
  const lost = jest.fn();
  const stop = onSessionLost(lost);
  absorb(SESSION, await ready());
  globalThis.fetch = jest.fn(async () => {
    const old = await ready();
    dropSession(old);
    absorb('echo_session=s2; Max-Age=60, echo_csrf=c2; Max-Age=60', await ready());
    return new Response(JSON.stringify({ detail: { code: 'AUTH_REQUIRED', message: '' } }), { status: 401 });
  });
  await expect(api.get('/api/messages/bootstrap')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(lost).not.toHaveBeenCalled();
  expect(await hasSession()).toBe(true);
  stop();
});

test('a form reports its progress and takes over cookies like any answer', async () => {
  const headers: Record<string, string> = {};
  const xhr = {
    upload: {} as { onprogress?: (event: unknown) => void },
    open: jest.fn(),
    setRequestHeader: (name: string, value: string) => void (headers[name] = value),
    getResponseHeader: (name: string) => (name === 'Set-Cookie' ? 'echo_anon=a.b; Max-Age=60' : null),
    status: 200,
    responseText: '{"stage_id":"s"}',
    withCredentials: true,
    onload: () => {},
    send() {
      this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 4 });
      this.onload();
    },
  };
  globalThis.XMLHttpRequest = jest.fn(() => xhr) as unknown as typeof XMLHttpRequest;
  absorb(SESSION, await ready());

  const onProgress = jest.fn();
  await expect(api.form('/api/image/upload', new FormData(), { onProgress })).resolves.toEqual({ stage_id: 's' });
  expect(xhr.open).toHaveBeenCalledWith('POST', 'https://echomultiverse.com/api/image/upload');
  expect(xhr.withCredentials).toBe(false);
  expect(headers).toEqual({ Cookie: 'echo_session=s1; echo_csrf=c1', 'X-CSRF-Token': 'c1' });
  expect(onProgress).toHaveBeenCalledWith(0.25);
  expect(Object.keys(await ready())).toContain('echo_anon');
});

test('a form that was stopped before it started is never sent', async () => {
  const stop = new AbortController();
  stop.abort();
  globalThis.XMLHttpRequest = jest.fn() as unknown as typeof XMLHttpRequest;
  await expect(api.form('/api/image/upload', new FormData(), { signal: stop.signal })).rejects.toBeTruthy();
  expect(XMLHttpRequest).not.toHaveBeenCalled();
});

test('media paths resolve against the server, absolute URLs stay', () => {
  expect(mediaUrl('/avatars/a.webp')).toBe('https://echomultiverse.com/avatars/a.webp');
  expect(mediaUrl('https://media.echomultiverse.com/uploads/a.mp4')).toBe('https://media.echomultiverse.com/uploads/a.mp4');
  expect(mediaUrl(null)).toBeNull();
});
