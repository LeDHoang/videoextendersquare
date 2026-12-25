import { QueryClientProvider, useInfiniteQuery } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { api } from '@/api/client';
import { patchCached, useBlock, useFollow, useLike, useSave } from '@/api/engagement';
import { queryClient } from '@/api/query';

const mina = () => ({ id: 'u1', username: 'mina', is_following: false, follower_count: 7 });
const post = (id: string, more = {}) => ({
  post_id: id,
  liked_by_me: false,
  likes: 3,
  saved_by_me: false,
  saves: 0,
  creator: mina(),
  viewer_state: { liked: false, saved: false, following_creator: false, can_edit: false },
  ...more,
});
const comment = (id: string, more = {}) => ({ id, post_id: 'p1', author_id: 'u1', author_name: 'mina', likes: 1, liked_by_me: false, ...more });

const FEED = ['/api/reels/feed', { surface: 'for_you' }];
const POST = ['/api/posts/p1'];
const CHAT = ['/api/messages/conversations/c1/messages'];
const COMMENTS = ['/api/posts/p1/comments'];

let answers: { resolve: (body: unknown) => void; reject: () => void }[];
const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
 
const cached = (key: unknown[]) => queryClient.getQueryData<any>(key);
const calls = () => jest.mocked(fetch).mock.calls.map(([url, init]) => `${init?.method} ${new URL(String(url)).pathname}`);

beforeEach(() => {
  queryClient.clear();
  answers = [];
  globalThis.fetch = jest.fn(
    () =>
      new Promise<Response>((resolve, reject) => {
        answers.push({
          resolve: (body) => resolve(new Response(JSON.stringify(body))),
          reject: () => reject(new TypeError('offline')),
        });
      }),
  );
  queryClient.setQueryData(FEED, { pages: [{ items: [post('p1'), post('p2')] }, { items: [post('p3', { creator: null })] }] });
  queryClient.setQueryData(POST, post('p1', { id: 'p1', likes: 4 }));
  queryClient.setQueryData(CHAT, { messages: [{ id: 'm1', post_id: 'p1', post: post('p1', { id: 'p1' }) }] });
  queryClient.setQueryData(COMMENTS, { post_id: 'p1', comments: [comment('k1'), comment('k2', { author_id: 'u9', author_name: 'omar' })] });
});
afterEach(() => answers.forEach(({ reject }) => reject()));
afterAll(() => queryClient.clear());

test('a like shows in every copy at once, then takes the count of the server', async () => {
  const { result } = await renderHook(() => useLike(), { wrapper });
  const untouched = cached(FEED).pages[0].items[1];
  await act(async () => result.current.mutate({ id: 'p1', on: true, impressionId: 'i1' }));

  expect(cached(FEED).pages[0].items[0]).toMatchObject({ liked_by_me: true, likes: 4, viewer_state: { liked: true } });
  expect(cached(POST)).toMatchObject({ liked_by_me: true, likes: 5 });
  expect(cached(CHAT).messages[0].post).toMatchObject({ liked_by_me: true });
  // The comments carry the same post_id and a like of their own.
  expect(cached(COMMENTS).comments[0]).toMatchObject({ liked_by_me: false, likes: 1 });
  expect(cached(FEED).pages[0].items[1]).toBe(untouched);
  await waitFor(() => expect(calls()).toEqual(['PUT /api/posts/p1/like']));
  expect(jest.mocked(fetch).mock.calls[0][1]?.headers).toMatchObject({ 'X-Recommendation-Impression-Id': 'i1' });

  await act(async () => answers[0].resolve({ post_id: 'p1', likes: 12, liked: true, liked_by_me: true }));
  await waitFor(() => expect(cached(FEED).pages[0].items[0].likes).toBe(12));
  expect(cached(POST).likes).toBe(12);
});

test('a refused save is taken back everywhere', async () => {
  const { result } = await renderHook(() => useSave(), { wrapper });
  await act(async () => result.current.mutate({ id: 'p1', on: true }));
  expect(cached(POST)).toMatchObject({ saved_by_me: true, saves: 1 });
  await waitFor(() => expect(answers).toHaveLength(1));
  await act(async () => answers[0].reject());
  await waitFor(() => expect(cached(POST)).toMatchObject({ saved_by_me: false, saves: 0, viewer_state: { saved: false } }));
  expect(cached(FEED).pages[0].items[0].saved_by_me).toBe(false);
});

test('like and unlike in a hurry reach the server in order, and the first answer does not flicker', async () => {
  const { result } = await renderHook(() => useLike(), { wrapper });
  await act(async () => result.current.mutate({ id: 'p1', on: true }));
  await act(async () => result.current.mutate({ id: 'p1', on: false }));
  await waitFor(() => expect(calls()).toEqual(['PUT /api/posts/p1/like']));
  await act(async () => answers[0].resolve({ likes: 9, liked: true }));
  await waitFor(() => expect(calls()).toEqual(['PUT /api/posts/p1/like', 'DELETE /api/posts/p1/like']));
  expect(cached(POST)).toMatchObject({ liked_by_me: false, likes: 4 });
  await act(async () => answers[1].resolve({ likes: 8, liked: false }));
  await waitFor(() => expect(cached(POST).likes).toBe(8));
});

test('a comment like touches that comment only', async () => {
  const { result } = await renderHook(() => useLike('comment'), { wrapper });
  await act(async () => result.current.mutate({ id: 'k1', on: true }));
  expect(cached(COMMENTS).comments.map((row: { likes: number }) => row.likes)).toEqual([2, 1]);
  expect(cached(POST).liked_by_me).toBe(false);
});

test('a follow shows on the person and on their reels', async () => {
  const { result } = await renderHook(() => useFollow(), { wrapper });
  await act(async () => result.current.mutate({ username: 'mina', on: true }));
  expect(cached(FEED).pages[0].items[1]).toMatchObject({
    creator: { is_following: true, follower_count: 8 },
    viewer_state: { following_creator: true },
  });
  expect(cached(FEED).pages[1].items[0].viewer_state.following_creator).toBe(false);
});

test('a block empties the lists at once and puts them back when it fails', async () => {
  const before = cached(FEED);
  const { result } = await renderHook(() => useBlock(), { wrapper });
  await act(async () => result.current.mutate({ username: 'mina', on: true }));
  expect(cached(FEED).pages.map((page: { items: unknown[] }) => page.items.length)).toEqual([0, 1]);
  expect(cached(COMMENTS).comments.map((row: { id: string }) => row.id)).toEqual(['k2']);
  // The open post stays until its screen is left.
  expect(cached(POST).post_id).toBe('p1');

  await waitFor(() => expect(answers).toHaveLength(1));
  await act(async () => answers[0].reject());
  await waitFor(() => expect(cached(FEED)).toEqual(before));
});

const pack = (id: string, more = {}) => ({
  id,
  kind: 'pack',
  liked_by_me: false,
  likes: 2,
  saved_by_me: false,
  saves: 5,
  cover_items: [post('p1', { id: 'p1' })],
  viewer_state: { saved: false, liked: false, can_edit: false },
  ...more,
});

test('a pack is liked and saved in the grid, in a message and on its own page', async () => {
  const GRID = ['/api/reels', { packs: true }];
  const PACK = ['/api/packs/k9'];
  queryClient.setQueryData(GRID, { pages: [{ videos: [post('p1')], packs: [{ ...pack('k9'), slot: 0 }, { ...pack('k8'), slot: 1 }] }] });
  queryClient.setQueryData(PACK, { pack: pack('k9') });
  queryClient.setQueryData(CHAT, { messages: [{ id: 'm2', pack_id: 'k9', pack: pack('k9') }] });
  const like = await renderHook(() => useLike('pack'), { wrapper });
  const save = await renderHook(() => useSave('pack'), { wrapper });
  await act(async () => like.result.current.mutate({ id: 'k9', on: true }));
  await act(async () => save.result.current.mutate({ id: 'k9', on: true }));

  const both = { liked_by_me: true, likes: 3, saved_by_me: true, saves: 6, viewer_state: { liked: true, saved: true } };
  expect(cached(GRID).pages[0].packs).toMatchObject([both, { likes: 2, saves: 5 }]);
  expect(cached(PACK).pack).toMatchObject(both);
  expect(cached(CHAT).messages[0].pack).toMatchObject(both);
  expect(cached(PACK).pack.cover_items[0].liked_by_me).toBe(false);

  await waitFor(() => expect(calls()).toEqual(['PUT /api/packs/k9/like']));
  await act(async () => answers[0].resolve({ pack_id: 'k9', likes: 40, liked_by_me: true }));
  await waitFor(() => expect(calls()).toEqual(['PUT /api/packs/k9/like', 'PUT /api/packs/k9/save']));
  await act(async () => answers[1].reject());
  await waitFor(() => expect(cached(PACK).pack).toMatchObject({ likes: 40, saves: 5, saved_by_me: false }));
});

test('an edited post changes in every list, a deleted one leaves them', () => {
  const PACK = ['/api/packs/k9'];
  const item = (id: string, position: number) => ({ id: `i${position}`, position, post: post(id, { id }) });
  queryClient.setQueryData(PACK, { pack: pack('k9', { cover_items: [], items: [item('p1', 0), item('p2', 1)] }) });

  patchCached('post', 'p1', { title: 'New' });
  expect(cached(FEED).pages[0].items.map((row: { title?: string }) => row.title)).toEqual(['New', undefined]);
  expect(cached(POST).title).toBe('New');
  expect(cached(COMMENTS).comments[0]).not.toHaveProperty('title');

  patchCached('post', 'p1', null);
  expect(cached(FEED).pages[0].items.map((row: { post_id: string }) => row.post_id)).toEqual(['p2']);
  expect(cached(PACK).pack.items.map((row: { id: string }) => row.id)).toEqual(['i1']);
  expect(cached(COMMENTS).comments).toHaveLength(2);
  expect(cached(CHAT).messages).toHaveLength(1);
  expect(cached(POST).title).toBe('New');

  patchCached('pack', 'k9', { title: 'Trip' });
  expect(cached(PACK).pack.title).toBe('Trip');
});

test('a block holds when the next page of the feed was on its way', async () => {
  queryClient.setQueryData(FEED, { ...cached(FEED), pageParams: [1, 2] });
  const load = ({ pageParam, signal }: { pageParam: number; signal: AbortSignal }) => api.get<{ items: unknown[] }>('/api/reels/feed', { page: pageParam }, { signal });
  const feed = await renderHook(() => useInfiniteQuery({ queryKey: FEED, queryFn: load, initialPageParam: 1, getNextPageParam: (_page, all) => all.length + 1, staleTime: Infinity }), { wrapper });
  const { result } = await renderHook(() => useBlock(), { wrapper });
  await act(async () => void feed.result.current.fetchNextPage());
  await act(async () => result.current.mutate({ username: 'mina', on: true }));
  const pages = jest.mocked(fetch).mock.calls.flatMap(([url], index) => (String(url).includes('/feed') ? [index] : []));
  expect(pages).toHaveLength(2);
  await act(async () => pages.forEach((index) => answers[index].resolve({ items: [post('p4', { creator: null })] })));
  await waitFor(() => expect(cached(FEED).pages.flatMap((page: any) => page.items.map((item: any) => item.post_id))).toEqual(['p3', 'p4']));
});

test('a follow empties only a Following feed that had nothing to show', async () => {
  const following = (sort: string) => ['/api/reels/feed', { surface: 'following', sort }];
  queryClient.setQueryData(following('a'), { pages: [{ items: [] }] });
  queryClient.setQueryData(following('b'), { pages: [{ items: [post('p1')] }] });
  const { result } = await renderHook(() => useFollow(), { wrapper });
  await act(async () => result.current.mutate({ username: 'mina', on: true }));
  await waitFor(() => expect(answers).toHaveLength(1));
  await act(async () => answers[0].resolve({ following: true, follower_count: 8 }));
  await waitFor(() => expect(cached(following('a'))).toBeUndefined());
  expect(cached(following('b'))).toBeDefined();
  expect(cached(FEED)).toBeDefined();
});
