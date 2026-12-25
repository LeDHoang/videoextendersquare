import type { TilePost } from '@/features/explore/feedItems';
import { choosePlaying, clipOf, createPlayingStore } from '@/features/explore/previews';

const tile = (key: string, share: number, distance = 0) => ({ key, share, distance });
const playing = (...keys: string[]) => new Set(keys);

test('a tile starts at 60 % and keeps its place down to 40 %', () => {
  expect(choosePlaying([tile('a', 0.59)], playing(), 2)).toEqual(playing());
  expect(choosePlaying([tile('a', 0.6)], playing(), 2)).toEqual(playing('a'));
  expect(choosePlaying([tile('a', 0.41)], playing('a'), 2)).toEqual(playing('a'));
  expect(choosePlaying([tile('a', 0.39)], playing('a'), 2)).toEqual(playing());
});

test('free places go to the tiles nearest the middle, and a playing one is not pushed out', () => {
  const tiles = [tile('far', 1, 300), tile('near', 1, 10), tile('next', 1, 50)];
  expect(choosePlaying(tiles, playing(), 2)).toEqual(playing('near', 'next'));
  expect(choosePlaying(tiles, playing('far'), 2)).toEqual(playing('far', 'near'));
  expect(choosePlaying(tiles, playing('far', 'next'), 1)).toEqual(playing('next'));
});

test('nothing starts while the list moves, and nothing plays without a place', () => {
  expect(choosePlaying([tile('a', 1), tile('b', 1)], playing('a'), 2, true)).toEqual(playing('a'));
  expect(choosePlaying([tile('a', 1)], playing('a'), 0)).toEqual(playing());
});

test('listeners hear a change of the set, not a repeat', () => {
  const store = createPlayingStore();
  const listener = jest.fn();
  const stop = store.subscribe(listener);
  store.set(playing('a'));
  store.set(playing('a'));
  expect(listener).toHaveBeenCalledTimes(1);
  stop();
  store.set(playing());
  expect(listener).toHaveBeenCalledTimes(1);
});

test('only a real clip plays: not the original, not an image, not both eyes at once', () => {
  const post = (more: Partial<TilePost>) => ({ media_type: 'video', url: '/a.mp4', preview_url: '/a_preview.mp4', stereo_crop: false, ...more }) as TilePost;
  expect(clipOf(post({}))).toBe('/a_preview.mp4');
  expect(clipOf(post({ preview_url: '/a.mp4' }))).toBeNull();
  expect(clipOf(post({ preview_url: null }))).toBeNull();
  expect(clipOf(post({ media_type: 'image' }))).toBeNull();
  expect(clipOf(post({ stereo_crop: true }))).toBeNull();
});
