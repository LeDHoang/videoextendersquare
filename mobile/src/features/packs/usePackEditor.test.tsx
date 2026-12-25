import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';

import { api, ApiError } from '@/api/client';
import type { PackDetail, PackItem, PostCard } from '@/api/types';
import { draftOf, emptyDraft, isDirty } from '@/features/packs/packDraft';
import { usePackEditor } from '@/features/packs/usePackEditor';

const pack = (revision: number, more: Partial<PackDetail> = {}) =>
  ({ id: 'k1', title: 'Nights', description: '', visibility: 'public', tags: [], location: {}, cover_post_id: null, status: 'draft', revision, items: [], creator: { username: 'alice' }, ...more }) as unknown as PackDetail;
const conflict = new ApiError('Reload it.', 409, 'PACK_REVISION_CONFLICT');

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
});
afterEach(() => {
  client.clear();
  jest.restoreAllMocks();
});

test('publishes with the revision of the save, and a second try after a failed publish makes no second pack', async () => {
  const post = jest.spyOn(api, 'post');
  post.mockResolvedValueOnce({ pack: pack(1) });
  post.mockRejectedValueOnce(new ApiError('Publishing requires 3–30 available reels.', 422, 'PACK_SIZE_INVALID'));
  const { result } = await renderHook(() => usePackEditor({ ...emptyDraft, title: 'Nights' }), { wrapper });
  await act(async () => result.current.save.mutate({ publish: true }));
  await waitFor(() => expect(result.current.save.isError).toBe(true));
  expect(result.current.notice).toMatch(/saved but could not be published/);

  post.mockResolvedValueOnce({ pack: pack(2, { status: 'published' }) });
  await act(async () => result.current.save.mutate({ publish: true }));
  await waitFor(() => expect(result.current.save.data?.status).toBe('published'));
  expect(result.current.notice).toBeNull();
  expect(post.mock.calls.map(([path, body]) => [path, (body as { expected_revision?: number }).expected_revision])).toEqual([
    ['/api/packs', undefined],
    ['/api/packs/k1/publish', 1],
    ['/api/packs/k1/publish', 1],
  ]);
});

test('a change from another device is taken over, and mine is sent again only when I save again', async () => {
  const patch = jest.spyOn(api, 'patch').mockRejectedValueOnce(conflict);
  jest.spyOn(api, 'get').mockResolvedValue({ pack: pack(5, { description: 'Theirs', items: [{ id: 'i', position: 0, available: true, post: { post_id: 'a' } as PostCard } as PackItem] }) });
  const { result } = await renderHook(() => usePackEditor(draftOf(pack(1))), { wrapper });
  await act(async () => result.current.dispatch({ type: 'set', fields: { title: 'Mine' } }));
  await act(async () => result.current.save.mutate({ publish: false }));
  await waitFor(() => expect(result.current.notice).toMatch(/another device/));
  expect(result.current.draft).toMatchObject({ title: 'Mine', description: 'Theirs' });
  expect(patch).toHaveBeenCalledTimes(1);

  patch.mockResolvedValueOnce({ pack: pack(6, { title: 'Mine', description: 'Theirs' }) });
  await act(async () => result.current.save.mutate({ publish: false }));
  await waitFor(() => expect(isDirty(result.current.draft)).toBe(false));
  expect(patch).toHaveBeenLastCalledWith('/api/packs/k1', { title: 'Mine', expected_revision: 5 });
});
