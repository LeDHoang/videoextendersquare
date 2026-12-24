import { QueryClient, focusManager } from '@tanstack/react-query';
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

// The browser tells TanStack Query when the page is visible again; a phone has to be asked.
if (Platform.OS !== 'web') {
  AppState.addEventListener('change', (state) => focusManager.setFocused(state === 'active'));
}
