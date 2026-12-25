import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';

import { api } from '@/api/client';

import type { Box, BoxPage, ConversationWith, ThreadPage, Unread } from '../types';
import { addOlder, fromPage, inOrder, joinThread, meets, type Thread } from './thread';

// The live connection says when something changed, so nothing here goes stale with time.
const staleTime = Infinity;

// Reading a very long history again is not worth it: scrolling back loads it.
const MOST_OLDER_PAGES = 4;

const BOXES_PATH = '/api/messages/bootstrap';
const THREADS_PATH = '/api/messages/conversations/';
const threadPath = (conversationId: string) => `${THREADS_PATH}${encodeURIComponent(conversationId)}/messages`;

export const isBoxKey = (key: readonly unknown[]) => key[0] === BOXES_PATH;
/** The conversation a query reads, or null for any other query. */
export function threadOf(key: readonly unknown[]): string | null {
  const path = String(key[0]);
  return path.startsWith(THREADS_PATH) ? decodeURIComponent(path.slice(THREADS_PATH.length, -'/messages'.length)) : null;
}

export const unreadQuery = queryOptions({
  queryKey: ['/api/messages/unread-count'],
  queryFn: ({ signal }) => api.get<Unread>('/api/messages/unread-count', {}, { signal }),
  staleTime,
});

export const boxQuery = (box: Box) => infiniteQueryOptions({
  queryKey: [BOXES_PATH, { box }],
  queryFn: ({ pageParam, signal }) => api.get<BoxPage>(BOXES_PATH, { box, cursor: pageParam, limit: 30 }, { signal }),
  initialPageParam: null as string | null,
  getNextPageParam: (last) => last.next_cursor,
  staleTime,
});

/** The conversation with one person, or null when there is none yet. */
export const withQuery = (username: string) => queryOptions({
  queryKey: [`/api/messages/with/${encodeURIComponent(username.toLowerCase())}`],
  queryFn: ({ queryKey, signal }) => api.get<ConversationWith>(queryKey[0]!, {}, { signal }),
});

export const threadQuery = (conversationId: string) => queryOptions({
  queryKey: [threadPath(conversationId)],
  queryFn: async ({ client, queryKey, signal }): Promise<Thread> => {
    let thread = fromPage(await readThread(conversationId, null, signal));
    const loaded = () => client.getQueryData<Thread>(queryKey);
    // The newest messages show at once. The rest of what is loaded is read again behind them: a message may have been
    // deleted while no event could arrive. After too long an absence nothing fits together, and the thread starts anew.
    if (meets(loaded(), thread)) {
      client.setQueryData<Thread>(queryKey, (old) => joinThread(old, thread));
      for (let page = 0; page < MOST_OLDER_PAGES && thread.before && inOrder(loaded()!.messages[0]!, thread.messages[0]!) < 0; page += 1) {
        thread = addOlder(thread, await readThread(conversationId, thread.before, signal), thread.before);
      }
    }
    return { ...thread, whole: true };
  },
  // Every write to the cache is a join, so an answer that arrives late cannot remove a message.
  structuralSharing: (old, next) => joinThread(old as Thread | undefined, next as Thread),
  staleTime,
});

/** The newest messages, or the page before a cursor. */
export function readThread(conversationId: string, before: string | null, signal?: AbortSignal): Promise<ThreadPage> {
  return api.get<ThreadPage>(threadPath(conversationId), { limit: before ? 50 : 30, before }, { signal });
}
