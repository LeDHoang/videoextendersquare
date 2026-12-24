import { ApiError, api, mediaUrl } from '@/api/client';

function answer(status: number, body: unknown, headers: Record<string, string> = {}) {
  globalThis.fetch = jest.fn(async () => new Response(status === 204 ? null : JSON.stringify(body), { status, headers }));
}

test('leaves empty params out of the query', async () => {
  answer(200, { items: [] });
  await api.get('/api/reels/feed', { surface: 'for_you', cursor: null, tag: undefined, limit: 12 });
  expect(jest.mocked(fetch).mock.calls[0][0]).toBe('https://echomultiverse.com/api/reels/feed?surface=for_you&limit=12');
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

test('media paths resolve against the server, absolute URLs stay', () => {
  expect(mediaUrl('/avatars/a.webp')).toBe('https://echomultiverse.com/avatars/a.webp');
  expect(mediaUrl('https://media.echomultiverse.com/uploads/a.mp4')).toBe('https://media.echomultiverse.com/uploads/a.mp4');
  expect(mediaUrl(null)).toBeNull();
});
