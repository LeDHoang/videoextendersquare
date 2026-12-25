import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { ApiError, api } from '@/api/client';
import { queryClient } from '@/api/query';
import { usePagedList } from '@/features/explore/usePagedList';
import { useSuggestions } from '@/features/explore/useSuggestions';
import { usePending } from '@/features/profile/usePending';
import { useProfile } from '@/features/profile/useProfile';

let mockFocused = true;
jest.mock('expo-router', () => ({ useIsFocused: () => mockFocused }));
jest.mock('@/session', () => ({ useSession: () => ({ status: 'signedIn' }) }));

const get = jest.spyOn(api, 'get');
const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
const params = () => get.mock.calls.map(([, sent]) => sent);

beforeEach(() => {
  mockFocused = true;
  queryClient.clear();
  get.mockReset();
});
afterEach(() => jest.useRealTimers());
afterAll(() => queryClient.clear());

type Rows = { rows: string[]; next_cursor?: string | null; next_offset?: number | null };
const rows = (pages: Rows[] | undefined) => pages?.flatMap((page) => page.rows);

describe('usePagedList', () => {
  const list = (path = '/api/reels') => renderHook(() => usePagedList<Rows>(path, { sort: 'newest' }), { wrapper });

  it('loads page after page, by cursor and by offset, to the end', async () => {
    get.mockResolvedValueOnce({ rows: ['a'], next_cursor: 'c1' }).mockResolvedValueOnce({ rows: ['b'], next_offset: 24 }).mockResolvedValueOnce({ rows: ['c'], next_cursor: null });
    const { result } = await list();
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    await act(async () => result.current.loadMore());
    await waitFor(() => expect(rows(result.current.pages)).toEqual(['a', 'b']));
    await act(async () => result.current.loadMore());
    await waitFor(() => expect(rows(result.current.pages)).toEqual(['a', 'b', 'c']));
    await act(async () => result.current.loadMore());
    expect(params()).toEqual([{ sort: 'newest' }, { sort: 'newest', cursor: 'c1' }, { sort: 'newest', offset: 24 }]);
  });

  it('refreshes with one request, however long the list is', async () => {
    get.mockResolvedValueOnce({ rows: ['a'], next_cursor: 'c1' }).mockResolvedValueOnce({ rows: ['b'], next_cursor: 'c2' });
    const { result } = await list();
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    await act(async () => result.current.loadMore());
    get.mockResolvedValueOnce({ rows: ['new'], next_cursor: null });
    await act(async () => result.current.refresh());
    await waitFor(() => expect(rows(result.current.pages)).toEqual(['new']));
    expect(get).toHaveBeenCalledTimes(3);
    expect(result.current.refreshing).toBe(false);
  });

  it('loads on after a refresh when the list came to its end meanwhile', async () => {
    get.mockResolvedValueOnce({ rows: ['a'], next_cursor: 'c1' });
    const { result } = await list();
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    let answer: (page: Rows) => void = () => {};
    get.mockReturnValueOnce(new Promise((resolve) => (answer = resolve))).mockResolvedValueOnce({ rows: ['b'], next_cursor: null });
    await act(async () => result.current.refresh());
    await act(async () => result.current.loadMore());
    await act(async () => answer({ rows: ['a2'], next_cursor: 'c2' }));
    await waitFor(() => expect(rows(result.current.pages)).toEqual(['a2', 'b']));
  });

  it('keeps the rows when the next page fails, waits for a tap, and then asks for that page', async () => {
    get.mockResolvedValueOnce({ rows: ['a'], next_cursor: 'c1' }).mockRejectedValueOnce(new ApiError('No', 400));
    const { result } = await list();
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    await act(async () => result.current.loadMore());
    await waitFor(() => expect(result.current.error?.status).toBe(400));
    await act(async () => result.current.loadMore());
    expect(get).toHaveBeenCalledTimes(2);
    get.mockResolvedValueOnce({ rows: ['b'], next_cursor: null });
    await act(async () => result.current.retry());
    await waitFor(() => expect(rows(result.current.pages)).toEqual(['a', 'b']));
    expect(params().at(-1)).toEqual({ sort: 'newest', cursor: 'c1' });
  });

  it('reads a list again that changed while another screen was open, not before it is back', async () => {
    get.mockResolvedValueOnce({ rows: ['a'], next_cursor: null });
    const { result, rerender } = await list('/api/users/me/saved');
    await waitFor(() => expect(result.current.pages).toBeDefined());
    mockFocused = false;
    await rerender(undefined);
    await act(async () => void queryClient.invalidateQueries({ refetchType: 'none' }));
    expect(get).toHaveBeenCalledTimes(1);
    get.mockResolvedValueOnce({ rows: ['b', 'a'], next_cursor: null });
    mockFocused = true;
    await rerender(undefined);
    await waitFor(() => expect(rows(result.current.pages)).toEqual(['b', 'a']));
  });
});

test('fast typing asks once, for the last text, and the old rows stay until then', async () => {
  jest.useFakeTimers();
  get.mockImplementation(async (_path, sent) => ({ query: sent?.q, users: [] }));
  const { result, rerender } = await renderHook(({ typed }: { typed: string }) => useSuggestions(typed), { wrapper, initialProps: { typed: '' } });
  await act(async () => void (await jest.advanceTimersByTimeAsync(300)));
  for (const typed of ['h', 'ha', 'han']) await rerender({ typed });
  expect(result.current).toMatchObject({ isOld: true, data: { query: '' } });
  await act(async () => void (await jest.advanceTimersByTimeAsync(300)));
  await act(async () => void (await jest.advanceTimersByTimeAsync(10)));
  expect(result.current).toMatchObject({ isOld: false, data: { query: 'han' } });
  expect(params()).toEqual([{ q: '', limit: 6 }, { q: 'han', limit: 6 }]);
});

test('a missing profile that I blocked says so', async () => {
  get.mockImplementation(async (path) => {
    if (path === '/api/users/me/blocked') return { users: [{ id: 'u3', username: 'carol' }] };
    throw new ApiError('Profile not found.', 404, 'USER_NOT_FOUND');
  });
  const carol = await renderHook(() => useProfile('@Carol'), { wrapper });
  await waitFor(() => expect(carol.result.current.isPending).toBe(false));
  expect(carol.result.current).toMatchObject({ isGone: true, blocked: { username: 'carol' } });
  const nobody = await renderHook(() => useProfile('nobody'), { wrapper });
  await waitFor(() => expect(nobody.result.current.isPending).toBe(false));
  expect(nobody.result.current).toMatchObject({ isGone: true, blocked: undefined });
});

test('a person seen before who is gone now does not show from the cache', async () => {
  queryClient.setQueryData(['/api/users/carol'], { user: { id: 'u3', username: 'carol' } }, { updatedAt: 1 });
  get.mockImplementation(async (path) => {
    if (path === '/api/users/me/blocked') return { users: [] };
    throw new ApiError('Not here', 404);
  });
  const { result } = await renderHook(() => useProfile('carol'), { wrapper });
  await waitFor(() => expect(result.current.isGone).toBe(true));
  expect(result.current.data).toBeUndefined();
});

test('asks for posts on their way until none is, then the lists load again', async () => {
  jest.useFakeTimers();
  const lists = jest.spyOn(queryClient, 'invalidateQueries');
  const page = (...pending: { id: string; processing: boolean }[]) => ({ items: [], pending });
  get.mockResolvedValueOnce(page({ id: 'a', processing: true }, { id: 'f', processing: false })).mockResolvedValue(page({ id: 'f', processing: false }));
  const { result } = await renderHook(() => usePending('alice', true), { wrapper });
  await act(async () => void (await jest.advanceTimersByTimeAsync(100)));
  expect(result.current).toHaveLength(2);
  await act(async () => void (await jest.advanceTimersByTimeAsync(3100)));
  expect(result.current.map((post) => post.id)).toEqual(['f']);
  expect(lists).toHaveBeenCalledWith({ queryKey: ['/api/users/alice/posts'] });
  const calls = get.mock.calls.length;
  await act(async () => void (await jest.advanceTimersByTimeAsync(30_000)));
  expect(get.mock.calls.length).toBe(calls);
});
