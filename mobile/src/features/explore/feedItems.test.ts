import { feedItems, type ReelsListPage } from '@/features/explore/feedItems';

const reel = (id: string | null) => ({ post_id: id, creator: { username: 'mina' } });
const pack = (id: string, slot: number) => ({ id, slot });
const page = (reels: (string | null)[], packs: ReturnType<typeof pack>[] = [], more = {}) =>
  ({ videos: reels.map(reel), packs, ...more }) as unknown as ReelsListPage;
const keys = (pages: ReelsListPage[]) => feedItems(pages).map((item) => item.key.replace('pack ', '#'));

test('a pack stands before the reel of its slot, counted over all pages', () => {
  expect(keys([page(['a', 'b', 'c'], [pack('1', 2)]), page(['d', 'e', 'f'], [pack('2', 4)])])).toEqual(['a', 'b', '#1', 'c', 'd', '#2', 'e', 'f']);
});

test('packs with a slot past the end close the list', () => {
  expect(keys([page(['a'], [pack('2', 118), pack('1', 9)])])).toEqual(['a', '#1', '#2']);
});

test('after a dead cursor the slots count from the new start, and what was shown is not shown again', () => {
  const pages = [page(['a', 'b'], [pack('1', 1)]), page(['b', 'a', 'c', 'd'], [pack('1', 1), pack('2', 3)], { restarted: true }), page(['e'], [pack('3', 4)])];
  expect(keys(pages)).toEqual(['a', '#1', 'b', 'c', '#2', 'd', '#3', 'e']);
});

test('a file without a post is left out but keeps its place in the count', () => {
  expect(keys([page([null, 'a', 'b'], [pack('1', 2)])])).toEqual(['a', '#1', 'b']);
});
