import { useInfiniteQuery, useMutation, type InfiniteData } from '@tanstack/react-query';

import { ApiError, api } from '@/api/client';
import { queryClient, writeCached } from '@/api/query';
import type { FeedPage, FeedParams, Pack, Reel } from '@/api/types';

/** Which reels a player goes through: a surface, a list behind one reel, or a Reel Pack. */
export type FeedScope = Pick<FeedParams, 'surface' | 'sort' | 'search' | 'tag' | 'location' | 'author' | 'post'> & { pack_id?: string };

export type PostedReel = Reel & {
  post_id: string;
  /** In a pack only. */
  pack_item_id?: string;
};
type Page = Omit<FeedPage, 'items'> & { items: PostedReel[]; pack?: Pack };
type Pages = InfiniteData<Page, string | null>;

const PATH = '/api/reels/feed';
const PAGE_SIZE = 12;
/** How many pages may hold nothing new before the feed counts as finished. */
const TRIES = 3;

const ids = (pages: Page[] = []) => new Set(pages.flatMap((page) => page.items.map((reel) => reel.post_id)));

/**
 * The page at `cursor` without the reels in `seen`. A session that ended on the server starts over, and then its first
 * pages repeat what was shown: those are passed over.
 */
export async function loadPage(scope: FeedScope, cursor: string | null, seen: Set<string>, signal?: AbortSignal): Promise<Page> {
  const ask = (at: string | null) => api.get<Page>(PATH, { ...scope, codec: 'hevc', limit: PAGE_SIZE, cursor: at }, { signal });
  let next = cursor;
  for (let tries = 1; ; tries++) {
    const page = await ask(next).catch((error) => {
      if (next && error instanceof ApiError && error.code === 'INVALID_CURSOR') return ask(null);
      throw error;
    });
    // A pack keeps a place for a reel that is gone; it has no post.
    const items = page.items.filter((reel) => reel.post_id && !seen.has(reel.post_id));
    next = page.has_more ? page.next_cursor : null;
    if (items.length || !next || tries === TRIES) return { ...page, items, next_cursor: items.length ? next : null };
  }
}

export function useReelFeed(scope: FeedScope, enabled = true) {
  const queryKey = [PATH, scope];
  const query = useInfiniteQuery({
    queryKey,
    enabled,
    queryFn: ({ pageParam, signal }) => loadPage(scope, pageParam, ids(queryClient.getQueryData<Pages>(queryKey)?.pages), signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_cursor,
    // The reels on screen never change by themselves: only `restart` begins a new session.
    staleTime: Infinity,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const restart = useMutation({
    mutationFn: async () => {
      await queryClient.cancelQueries({ queryKey });
      const page = await loadPage(scope, null, new Set());
      queryClient.setQueryData<Pages>(queryKey, { pages: [page], pageParams: [null] });
    },
  });
  const pages = query.data?.pages;
  return { query, restart, reels: pages?.flatMap((page) => page.items) ?? [], session: pages?.[0].request_id ?? '', pack: pages?.[0].pack };
}

/** Takes reels out of every loaded feed. */
export function dropFromFeeds(gone: (reel: PostedReel) => boolean) {
  for (const query of queryClient.getQueryCache().findAll({ queryKey: [PATH] })) {
    const feed = query.state.data as Pages | undefined;
    if (feed) writeCached(query, { ...feed, pages: feed.pages.map((page) => ({ ...page, items: page.items.filter((reel) => !gone(reel)) })) });
  }
}

/** Forgets the loaded reels of a pack that was changed: its player reads them again. */
export function forgetPackFeed(id: string) {
  queryClient.removeQueries({ queryKey: [PATH, { pack_id: id }] });
}
