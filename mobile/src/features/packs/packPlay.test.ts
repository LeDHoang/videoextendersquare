import type { PackDetail } from '@/api/types';
import { packRuntime, playAt, resumeAt } from '@/features/packs/packPlay';

const item = (id: string, post: object | null = {}) => ({ id: `i${id}`, available: post !== null, post: post && { post_id: id, media_type: 'video', duration_ms: 60_000, ...post } });
const pack = (items: ReturnType<typeof item>[], progress: object | null = null) => ({ items, progress }) as unknown as PackDetail;
const three = [item('a'), item('b', null), item('c')];

test('a play link opens its reel, the next one when that is gone, and the first for anything else', () => {
  expect([0, 1, 2, 99, -3, NaN].map((index) => playAt(pack(three), index)?.postId)).toEqual(['a', 'c', 'c', 'c', 'a', 'a']);
  expect(playAt(pack([item('a'), item('b', null)]), 1)?.postId).toBe('a');
  expect(playAt(pack([item('b', null)]))).toBeNull();
});

test('resumes where it was left, but not a finished pack or a reel that is gone', () => {
  const progress = { current_item_id: 'ic', position_ms: 12_900, phase: 'playing' };
  expect(resumeAt(pack(three, progress))).toEqual({ postId: 'c', number: 3, seconds: 12 });
  expect(resumeAt(pack(three, { ...progress, phase: 'complete' }))).toBeNull();
  expect(resumeAt(pack(three, { ...progress, current_item_id: 'ib' }))).toBeNull();
  expect(resumeAt(pack(three))).toBeNull();
});

test('the runtime counts images as shown, and says when a video has no length', () => {
  expect(packRuntime(pack([item('a'), item('b', { media_type: 'image', dwell_ms: null }), item('c', null)]))).toEqual({ ms: 75_000, isPartial: false });
  expect(packRuntime(pack([item('a'), item('b', { duration_ms: null })]))).toEqual({ ms: 60_000, isPartial: true });
});
