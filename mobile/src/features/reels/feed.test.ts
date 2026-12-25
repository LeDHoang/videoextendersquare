import { ApiError, api } from '@/api/client';
import { loadPage } from './feed';
import { aReel } from './testing';

const get = jest.spyOn(api, 'get');
const page = (ids: string[], next: string | null) => ({ items: ids.map((id) => aReel(id)), next_cursor: next, has_more: next !== null });
const cursors = () => get.mock.calls.map(([, params]) => params?.cursor);
const shown = (loaded: Awaited<ReturnType<typeof loadPage>>) => [loaded.items.map((reel) => reel.post_id), loaded.next_cursor];

beforeEach(() => get.mockReset());

test('a page leaves out the reels that were shown', async () => {
  get.mockResolvedValueOnce(page(['b', 'c'], 'two'));
  expect(shown(await loadPage({}, 'one', new Set(['a', 'b'])))).toEqual([['c'], 'two']);
});

test('a session that started over is passed over until something new comes', async () => {
  get.mockResolvedValueOnce(page(['a', 'b'], 'two')).mockResolvedValueOnce(page(['c'], null));
  expect(shown(await loadPage({}, 'old', new Set(['a', 'b'])))).toEqual([['c'], null]);
  expect(cursors()).toEqual(['old', 'two']);
});

test('a dead cursor starts a new session', async () => {
  get.mockRejectedValueOnce(new ApiError('', 422, 'INVALID_CURSOR')).mockResolvedValueOnce(page(['a', 'c'], 'two'));
  expect(shown(await loadPage({}, 'dead', new Set(['a'])))).toEqual([['c'], 'two']);
  expect(cursors()).toEqual(['dead', null]);
});

test('a feed that only repeats itself ends', async () => {
  get.mockResolvedValue(page(['a'], 'again'));
  expect(shown(await loadPage({}, 'one', new Set(['a'])))).toEqual([[], null]);
  expect(get).toHaveBeenCalledTimes(3);
});

test('a reel that left a pack is passed over, and other errors are thrown', async () => {
  get.mockResolvedValueOnce({ ...page(['a'], null), items: [{ ...aReel('x'), post_id: null }, aReel('a')] });
  expect(shown(await loadPage({ pack_id: 'p' }, null, new Set()))).toEqual([['a'], null]);
  get.mockRejectedValueOnce(new ApiError('', 500));
  await expect(loadPage({}, 'one', new Set())).rejects.toThrow(ApiError);
});
