import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './client.js';

function respond(status, statusText, body) {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: false,
    status,
    statusText,
    headers: new Headers(),
    json: async () => body,
  })));
}

describe('api errors', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the first field error from a request validation list', async () => {
    respond(422, 'Unprocessable Content', {
      detail: [{
        type: 'value_error',
        loc: ['body', 'email'],
        msg: 'value is not a valid email address: The part after the @-sign is a special-use or reserved name that cannot be used with email.',
      }],
    });

    const error = await api.post('/api/auth/register', {}).catch((caught) => caught);

    expect(error.status).toBe(422);
    expect(error.message).toBe('value is not a valid email address: The part after the @-sign is a special-use or reserved name that cannot be used with email.');
    expect(error.detail.field).toBe('email');
  });

  it('keeps the message and field of a structured error', async () => {
    respond(409, 'Conflict', { detail: { code: 'EMAIL_TAKEN', message: 'An account already uses this email.', field: 'email' } });

    const error = await api.post('/api/auth/register', {}).catch((caught) => caught);

    expect(error.code).toBe('EMAIL_TAKEN');
    expect(error.message).toBe('An account already uses this email.');
    expect(error.detail.field).toBe('email');
  });
});

// A stand-in XMLHttpRequest: records what was sent and lets the test drive the upload.
class FakeXhr {
  static last = null;
  constructor() {
    this.headers = {};
    this.upload = {};
    FakeXhr.last = this;
  }
  open(method, path) { this.method = method; this.path = path; }
  setRequestHeader(name, value) { this.headers[name] = value; }
  send(body) { this.body = body; }
  getResponseHeader(name) { return (this.responseHeaders || {})[name] ?? null; }
  finish(status, body, responseHeaders = {}) {
    this.status = status;
    this.statusText = '';
    this.responseText = JSON.stringify(body);
    this.responseHeaders = responseHeaders;
    this.onload();
  }
}

describe('api.upload with progress', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports the share of bytes sent and returns the reply', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    document.cookie = 'echo_csrf=t0k';
    const seen = [];
    const file = new File(['abc'], 'a.jpg', { type: 'image/jpeg' });
    const done = api.upload('/api/image/upload', file, 'file', { onProgress: (share) => seen.push(share) });
    const xhr = FakeXhr.last;
    expect(xhr.method).toBe('POST');
    expect(xhr.path).toBe('/api/image/upload');
    expect(xhr.headers['X-CSRF-Token']).toBe('t0k');
    expect(xhr.body.get('file')).toBe(file);
    xhr.upload.onprogress({ lengthComputable: true, loaded: 25, total: 100 });
    xhr.upload.onprogress({ lengthComputable: false, loaded: 50, total: 0 });
    xhr.upload.onload();
    xhr.finish(200, { stage_id: 's1' });
    await expect(done).resolves.toEqual({ stage_id: 's1' });
    expect(seen).toEqual([0.25, 1]);
  });

  it('throws the same error a plain request would', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const form = new FormData();
    const done = api.form('/api/video/upload', form, 'POST', { onProgress: () => {} });
    FakeXhr.last.finish(429, { detail: { code: 'RATE_LIMITED', message: 'Too many uploads.' } }, { 'Retry-After': '30' });
    const error = await done.catch((caught) => caught);
    expect(error.status).toBe(429);
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.message).toBe('Too many uploads.');
    expect(error.retryAfter).toBe(30);
  });

  it('fails like fetch when the connection drops', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const done = api.upload('/api/image/upload', new File(['a'], 'a.jpg'), 'file', { onProgress: () => {} });
    FakeXhr.last.onerror();
    await expect(done).rejects.toThrow(TypeError);
  });
});

describe('api.sendPart', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends the piece as the raw body and gives up when it hangs', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const blob = new Blob(['piece']);
    const done = api.sendPart('/api/uploads/parts/u1?offset=0', blob, { timeoutMs: 90000 });
    const xhr = FakeXhr.last;
    expect([xhr.method, xhr.timeout, xhr.body]).toEqual(['PUT', 90000, blob]);
    expect(xhr.headers['Content-Type']).toBe('application/octet-stream');
    xhr.ontimeout();
    await expect(done).rejects.toThrow('timed out');
  });
});
