import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useIsFocused } from 'expo-router';
import { useEffect, useEffectEvent, useRef, useState } from 'react';

import { api, type ApiError } from '@/api/client';

type Page = { next_cursor?: string | null; next_offset?: number | null };
type Next = { cursor?: string; offset?: number };
type Params = Record<string, string | number | boolean | undefined>;

export type PagedList<P> = {
  /** Undefined until the first page is here. */
  pages: P[] | undefined;
  /** Without pages: why the list is empty. With pages: why the last step (the next page, or a refresh) failed. */
  error: ApiError | null;
  hasMore: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  refreshing: boolean;
  refresh: () => void;
  /** Tries again what failed. */
  retry: () => void;
  retrying: boolean;
};

/** A list of the server that comes in pages, by cursor or by offset. */
export function usePagedList<P extends Page>(path: string, params: Params = {}, enabled = true): PagedList<P> {
  const client = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const queryKey = [path, params];
  const query = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) => api.get<P>(path, { ...params, ...pageParam }, { signal }),
    initialPageParam: {} as Next,
    getNextPageParam: (last): Next | undefined => {
      if (last.next_cursor) return { cursor: last.next_cursor };
      return last.next_offset ? { offset: last.next_offset } : undefined;
    },
    // Reading a list again asks for every page that is loaded, so only a change (a save, a block) or a pull does it.
    staleTime: Infinity,
    enabled,
    // A list behind another screen catches up when that one is left.
    subscribed: useIsFocused(),
  });

  const refresh = () => {
    setRefreshing(true);
    client.setQueryData<typeof query.data>(queryKey, (old) => old && { pages: old.pages.slice(0, 1), pageParams: old.pageParams.slice(0, 1) });
    void query.refetch().finally(() => setRefreshing(false));
  };
  const loadMore = () => {
    // The list asks again on every small change of its rows.
    if (query.isFetching) wanted.current = !query.isFetchingNextPage;
    else if (query.hasNextPage && !query.error) void query.fetchNextPage();
  };
  // The list came to its end while it was read again, and does not ask a second time.
  const wanted = useRef(false);
  const catchUp = useEffectEvent(() => {
    if (wanted.current) loadMore();
    wanted.current = false;
  });
  useEffect(() => {
    if (!query.isFetching) catchUp();
  }, [query.isFetching]);

  return {
    pages: query.data?.pages,
    error: query.error,
    hasMore: query.hasNextPage,
    loadingMore: query.isFetchingNextPage,
    loadMore,
    refreshing,
    refresh,
    retry: () => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch()),
    retrying: query.isFetching,
  };
}
