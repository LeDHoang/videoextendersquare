import { useInfiniteQuery, useMutation, type InfiniteData } from '@tanstack/react-query';

import { api } from '@/api/client';
import { patchCached } from '@/api/engagement';
import { queryClient } from '@/api/query';
import type { Comment, CommentList } from '@/api/types';
import type { PostedReel } from '@/features/reels/feed';
import { useSession } from '@/session';
import { thread } from './thread';

type Pages = InfiniteData<CommentList, string | null>;
export type Draft = { text: string; timestamp: number | null; parentId: string | null };

export const isSending = (comment: Comment) => comment.id.startsWith('sending ');

/** The comments of a reel. An own one shows at once and goes again when it is refused; one to delete stays, pale, until it is gone. */
export function useComments(reel: PostedReel, open: boolean) {
  const { user } = useSession();
  const path = `/api/posts/${encodeURIComponent(reel.post_id)}/comments`;
  const queryKey = [path];
  const query = useInfiniteQuery({
    queryKey,
    enabled: open,
    queryFn: ({ pageParam, signal }) => api.get<CommentList>(path, { cursor: pageParam }, { signal }),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_cursor,
    // The feed brings the first page along. It can be old, so it is only shown until the answer comes.
    initialData: reel.comments && { pages: [{ post_id: reel.post_id, comments_enabled: reel.comments_enabled, comments: reel.comments, next_cursor: reel.comments_next_cursor ?? null }], pageParams: [null] },
    initialDataUpdatedAt: 0,
  });

  /** The comments are in two places: in the list here, and the first ones on the reel, with their number. */
  const edit = (change: (comments: Comment[]) => Comment[], step = 0) => {
    queryClient.setQueryData<Pages>(queryKey, (data) => data && { ...data, pages: data.pages.map((page) => ({ ...page, comments: change(page.comments) })) });
    patchCached('post', reel.post_id, { comments_count: Math.max(0, reel.comments_count + step), ...(reel.comments && { comments: change(reel.comments) }) });
  };
  const drop = (id: string) => edit((comments) => comments.filter((one) => one.id !== id), -1);

  const post = useMutation({
    mutationFn: ({ text, timestamp, parentId }: Draft) =>
      api.post<Comment>(path, { text, timestamp, parent_id: parentId }, { headers: reel.recommendation ? { 'X-Recommendation-Impression-Id': reel.recommendation.impression_id } : undefined }),
    onMutate: async ({ text, timestamp, parentId }) => {
      // The comments that were on their way are asked for again after the own one is there.
      const loading = queryClient.isFetching({ queryKey }) > 0;
      await queryClient.cancelQueries({ queryKey });
      const id = `sending ${Date.now()}`;
      const mine: Comment = {
        id, post_id: reel.post_id, parent_id: parentId, video_path: null, timestamp, text,
        author_id: user!.id, author_name: user!.username, author_display_name: user!.display_name, author_avatar: '', author_avatar_url: user!.avatar_url, avatar_color: user!.avatar_color,
        likes: 0, liked_by_me: false, can_delete: false, created_at: new Date().toISOString(),
      };
      const last = queryClient.getQueryData<Pages>(queryKey)?.pages.at(-1)?.comments;
      edit((comments) => (comments === last || comments === reel.comments ? [...comments, mine] : comments), 1);
      return { id, loading };
    },
    onSuccess: (comment, _draft, { id }) => edit((comments) => comments.map((one) => (one.id === id ? comment : one))),
    onError: (_error, _draft, sent) => sent && drop(sent.id),
    onSettled: (_comment, _error, _draft, sent) => void (sent?.loading && queryClient.invalidateQueries({ queryKey })),
  });

  const remove = useMutation({
    mutationFn: (comment: Comment) => api.delete(`/api/comments/${encodeURIComponent(comment.id)}`),
    onSuccess: (_answer, comment) => drop(comment.id),
  });

  // The newest answer knows best: the creator can turn comments off while the reel is on the screen.
  const off = !(query.data?.pages[0]?.comments_enabled ?? reel.comments_enabled);

  return { query, post, remove, off, comments: thread(query.data?.pages.map((page) => page.comments) ?? []) };
}
