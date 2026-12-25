import { QueryClient, focusManager, type Query } from '@tanstack/react-query';
import { AppState, Platform } from 'react-native';

import { ApiError, api } from '@/api/client';

declare module '@tanstack/react-query' {
  interface Register {
    defaultError: ApiError;
  }
}

/** Tries worth repeating: no answer, a server error (a deploy, say) and a rate limit. */
function retry(failures: number, error: ApiError): boolean {
  return failures < 3 && (error.status === 0 || error.status === 429 || error.status >= 500);
}

/** 1 s, 2 s, 4 s, and never sooner than the server asks. */
function retryDelay(failures: number, error: ApiError): number {
  return Math.max(1000 * 2 ** failures, (error.retryAfter ?? 0) * 1000);
}

/**
 * Query keys start with the API path, then its params: `['/api/reels/feed', { surface: 'for_you' }]`.
 * A key like that needs no queryFn. Without the rule one feature could not refresh what another one shows.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: ({ queryKey, signal }) => api.get(queryKey[0] as string, queryKey[1] as Record<string, string>, { signal }),
      staleTime: 30_000,
      retry,
      retryDelay,
    },
  },
});

/**
 * Changes a cached answer. A next page on its way would be put behind the pages as they were when it was asked for,
 * and the change would be lost: it is asked for again.
 */
export function writeCached(query: Query, data: unknown): unknown {
  const { fetchStatus, fetchMeta, dataUpdatedAt } = query.state;
  const more = fetchStatus !== 'idle' && fetchMeta?.fetchMore;
  if (more) void query.cancel({ revert: true });
  // The time stays: a changed copy is no fresher than it was.
  const written = queryClient.setQueryData(query.queryKey, data, { updatedAt: dataUpdatedAt });
  if (more) query.fetch(undefined, { meta: { fetchMore: more } }).catch(() => {});
  return written;
}

// The browser tells TanStack Query when the page is visible again; a phone has to be asked.
if (Platform.OS !== 'web') {
  AppState.addEventListener('change', (state) => focusManager.setFocused(state === 'active'));
}
