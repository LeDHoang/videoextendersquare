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

/** The comments of a reel, and what a person can do with them. Changes show at once and are taken back when they fail. */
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
    initialData: reel.comments && { pages: [{ post_id: reel.post_id, comments: reel.comments, next_cursor: reel.comments_next_cursor ?? null }], pageParams: [null] },
    initialDataUpdatedAt: 0,
  });

  type Copy = { pages?: Pages; count: number; onReel?: Comment[] };
  const copy = (): Copy => ({ pages: queryClient.getQueryData<Pages>(queryKey), count: reel.comments_count, onReel: reel.comments });
  /** The comments are in two places: in the list here, and the first ones on the reel, with their number. */
  const show = ({ pages, count, onReel }: Copy) => {
    queryClient.setQueryData<Pages>(queryKey, pages);
    patchCached('post', reel.post_id, { comments_count: count, ...(onReel && { comments: onReel }) });
  };
  const change = ({ pages, count, onReel }: Copy, edit: (comments: Comment[]) => Comment[], step = 0): Copy => ({
    pages: pages && { ...pages, pages: pages.pages.map((page) => ({ ...page, comments: edit(page.comments) })) },
    count: Math.max(0, count + step),
    onReel: onReel && edit(onReel),
  });
  const without = (from: Copy, id: string) => change(from, (comments) => comments.filter((one) => one.id !== id), -1);

  const post = useMutation({
    mutationFn: ({ text, timestamp, parentId }: Draft) =>
      api.post<Comment>(path, { text, timestamp, parent_id: parentId }, { headers: reel.recommendation ? { 'X-Recommendation-Impression-Id': reel.recommendation.impression_id } : undefined }),
    onMutate: async ({ text, timestamp, parentId }) => {
      await queryClient.cancelQueries({ queryKey });
      const before = copy();
      const id = `sending ${Date.now()}`;
      const mine: Comment = {
        id, post_id: reel.post_id, parent_id: parentId, video_path: null, timestamp, text,
        author_id: user!.id, author_name: user!.username, author_display_name: user!.display_name, author_avatar: '', author_avatar_url: user!.avatar_url, avatar_color: user!.avatar_color,
        likes: 0, liked_by_me: false, can_delete: false, created_at: new Date().toISOString(),
      };
      const last = before.pages?.pages.at(-1)?.comments;
      const sending = change(before, (comments) => (comments === last || comments === before.onReel ? [...comments, mine] : comments), 1);
      show(sending);
      return { before, sending, id };
    },
    onSuccess: (comment, _draft, { sending, id }) => show(change(sending, (comments) => comments.map((one) => (one.id === id ? comment : one)))),
    onError: (_error, _draft, kept) => kept && show(kept.before),
  });

  const remove = useMutation({
    mutationFn: (comment: Comment) => api.delete(`/api/comments/${encodeURIComponent(comment.id)}`),
    onMutate: async (comment) => {
      await queryClient.cancelQueries({ queryKey });
      const before = copy();
      show(without(before, comment.id));
      return before;
    },
    onError: (_error, _comment, before) => before && show(before),
  });

  return { query, post, remove, comments: thread(query.data?.pages.map((page) => page.comments) ?? []) };
}
