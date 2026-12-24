import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query';

import { api } from '@/api/client';

import type { Box, BoxPage, ThreadPage, Unread } from '../types';
import { fromPage, joinThread, type Thread } from './thread';

// The live connection says when something changed, so nothing here goes stale with time.
const staleTime = Infinity;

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

export const threadQuery = (conversationId: string) => queryOptions({
  queryKey: [threadPath(conversationId)],
  queryFn: async ({ signal }) => fromPage(await readThread(conversationId, null, signal)),
  // Every write to the cache is a join, so an answer that arrives late cannot remove a message.
  structuralSharing: (old, next) => joinThread(old as Thread | undefined, next as Thread),
  staleTime,
});

/** The newest messages, or the page before a cursor. */
export function readThread(conversationId: string, before: string | null, signal?: AbortSignal): Promise<ThreadPage> {
  return api.get<ThreadPage>(threadPath(conversationId), { limit: 30, before }, { signal });
}
