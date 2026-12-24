import type { QueryClient } from '@tanstack/react-query';

import { ApiError, api } from '@/api/client';

import { startLive, type LiveOptions, type LiveStatus } from '../live/live';
import type { SseEvent } from '../live/sse';
import type { Box, BoxData, Conversation, Message, MessageEvent } from '../types';
import { putConversation, removeConversation } from './boxes';
import { createOutbox, type OutboxEntry, type SendResult } from './outbox';
import { boxQuery, isBoxKey, readThread, threadOf, threadQuery, unreadQuery } from './queries';
import { addOlder, deleteMessage, inOrder, markReadUpTo, type Thread } from './thread';

// Events come in bursts (a message, a read mark, a second device). One read answers them together.
const GATHER_MS = 100;

type Options = {
  queryClient: QueryClient;
  userId: string;
  storage: Parameters<typeof createOutbox>[0]['storage'];
  stream: LiveOptions<SseEvent>['stream'];
};

/**
 * Keeps the cached conversations of one signed-in person right. An event only says that something changed: the app then
 * reads that conversation again, and what the server answers is what the screen shows.
 */
export function createMessaging({ queryClient, userId, storage, stream }: Options) {
  let cursor = 0;
  // Something may have been missed: the next check reads everything on screen again.
  let behind = true;
  let gathering: ReturnType<typeof setTimeout> | undefined;
  /** Conversations to read again, each with the messages that must be there afterwards. */
  const changes = new Map<string, Set<string>>();
  /** Read marks the server does not have yet. */
  const marks = new Map<string, Message>();
  const marked = new Map<string, Message>();

  const editThread = (id: string, change: (thread: Thread) => Thread) => (
    queryClient.setQueryData(threadQuery(id).queryKey, (thread: Thread | undefined) => thread && change(thread))
  );

  const editBoxes = (change: (data: BoxData, box: Box) => BoxData) => {
    for (const box of ['inbox', 'requests'] as const) {
      const query = boxQuery(box);
      const apply = () => queryClient.setQueryData(query.queryKey, (data: BoxData | undefined) => data && change(data, box));
      apply();
      // The list is being read right now, and that answer may be older than this change.
      if (queryClient.isFetching({ queryKey: query.queryKey, exact: true })) {
        queryClient.fetchInfiniteQuery({ ...query, staleTime: 0 }).then(apply, () => {});
      }
    }
  };

  const readUnread = () => queryClient.fetchQuery({ ...unreadQuery, staleTime: 0, retry: false });

  /** Blocked, or the other account is closed: nothing of the conversation stays on screen. */
  const forget = (id: string) => {
    editBoxes((data) => removeConversation(data, id));
    const { queryKey } = threadQuery(id);
    if (queryClient.getQueryData(queryKey)) queryClient.resetQueries({ queryKey, exact: true });
  };

  // Whoever read a conversation, its row in the lists and the outbox follow.
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated') return;
    const id = threadOf(event.query.queryKey);
    if (!id) return;
    if (event.action.type === 'success') {
      const thread = event.query.state.data as Thread;
      outbox.settle(thread.messages);
      editBoxes((data, box) => putConversation(data, thread.conversation, box));
    } else if (event.action.type === 'error' && event.action.error instanceof ApiError && event.action.error.status === 404) {
      forget(id);
    }
  });

  const refresh = async (id: string, expected: Set<string>) => {
    const query = threadQuery(id);
    // Twice at most: the first answer may come from a request that left before the message existed.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await queryClient.fetchQuery({ ...query, staleTime: 0 });
      const ids = new Set(queryClient.getQueryData(query.queryKey)?.messages.map((message) => message.id));
      if ([...expected].every((messageId) => ids.has(messageId))) return;
    }
  };

  const flush = async () => {
    gathering = undefined;
    const work = [...changes];
    changes.clear();
    try {
      await Promise.all(work.map(([id, expected]) => refresh(id, expected)));
      await readUnread();
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) behind = true;
    }
  };

  const changed = (id: string, messageId?: string | null) => {
    const expected = changes.get(id) ?? new Set();
    if (messageId) expected.add(messageId);
    changes.set(id, expected);
    gathering ??= setTimeout(flush, GATHER_MS);
  };

  const outbox = createOutbox({
    userId,
    storage,
    post: ({ to, body, clientId }: OutboxEntry) => (to.startsWith('user:')
      ? api.post<SendResult>('/api/messages/direct', { ...body, username: to.slice('user:'.length), client_id: clientId })
      : api.post<SendResult>(`/api/messages/conversations/${encodeURIComponent(to)}/messages`, { ...body, client_id: clientId })),
    onSent: (id, message) => changed(id, message.id),
    onRefused: (to) => { if (!to.startsWith('user:')) changed(to); },
  });

  const onEvent = ({ event: type, data }: SseEvent) => {
    let event: MessageEvent;
    try {
      event = { ...JSON.parse(data), type };
    } catch {
      return;
    }
    // The server announces the end of a stream as an event without an id.
    const { id, conversation_id: conversationId, message_id: messageId } = event;
    if (!id || !conversationId) return;
    cursor = Math.max(cursor, id);
    if (type === 'conversation.blocked') {
      forget(conversationId);
      readUnread().catch(() => { behind = true; });
      return;
    }
    const thread = queryClient.getQueryData(threadQuery(conversationId).queryKey);
    const known = thread?.messages.some((message) => message.id === messageId);
    if (known && messageId) {
      if (type === 'message.created') return;
      if (type === 'conversation.read') {
        editThread(conversationId, (current) => markReadUpTo(current, messageId));
        return;
      }
      // Gone from the screen at once; the unread count and the list follow with the answer.
      if (type === 'message.deleted') editThread(conversationId, (current) => deleteMessage(current, messageId));
    }
    changed(conversationId, type === 'message.created' ? messageId : null);
  };

  const sendMark = async (conversationId: string, message: Message) => {
    try {
      const { unread_count } = await api.post<{ unread_count: number }>(
        `/api/messages/conversations/${encodeURIComponent(conversationId)}/read`, { message_id: message.id },
      );
      if (marks.get(conversationId) === message) marks.delete(conversationId);
      editThread(conversationId, (thread) => ({ ...thread, conversation: { ...thread.conversation, unread_count } }));
      await readUnread();
    } catch (error) {
      // Kept for the next check, unless the server refuses it for good.
      if (error instanceof ApiError && error.status === 404) marks.delete(conversationId);
    }
  };

  /** Catches up on whatever was missed. Returns the newest event id. */
  const check = async () => {
    const before = queryClient.getQueryData(unreadQuery.queryKey);
    const now = await readUnread();
    if (behind || now.event_cursor > cursor || now.inbox !== before?.inbox || now.requests !== before.requests) {
      behind = false;
      cursor = Math.max(cursor, now.event_cursor);
      queryClient.invalidateQueries({ predicate: ({ queryKey }) => isBoxKey(queryKey) || threadOf(queryKey) !== null });
    }
    outbox.resume();
    marks.forEach((message, conversationId) => { sendMark(conversationId, message); });
    return now.event_cursor;
  };

  return {
    outbox,

    /** Stays connected until the returned function is called. */
    connect(onStatus: (status: LiveStatus) => void) {
      return startLive({ check, stream, onEvent, onStatus });
    },

    /** The person has this message on screen. */
    markRead(conversation: Conversation, message: Message) {
      // A request stays unread until it is accepted: opening one must not tell a stranger.
      if (conversation.state !== 'active' || message.sender_id === userId) return;
      const last = marked.get(conversation.id);
      if (last ? inOrder(message, last) <= 0 : !conversation.unread_count) return;
      marked.set(conversation.id, message);
      marks.set(conversation.id, message);
      sendMark(conversation.id, message);
    },

    async loadOlder(conversationId: string) {
      const before = queryClient.getQueryData(threadQuery(conversationId).queryKey)?.before;
      if (!before) return;
      const page = await readThread(conversationId, before);
      editThread(conversationId, (thread) => addOlder(thread, page, before));
    },

    async decide(conversationId: string, answer: 'accept' | 'decline') {
      const { conversation } = await api.post<{ conversation: Conversation }>(`/api/messages/conversations/${encodeURIComponent(conversationId)}/${answer}`);
      editBoxes((data, box) => putConversation(data, conversation, box));
      changed(conversationId);
    },

    async remove(message: Message) {
      await api.delete(`/api/messages/${encodeURIComponent(message.id)}`);
      editThread(message.conversation_id, (thread) => deleteMessage(thread, message.id));
      changed(message.conversation_id);
    },

    /** A reel or pack went out from the share sheet. */
    changed,

    stop() {
      clearTimeout(gathering);
      unsubscribe();
      outbox.stop();
    },
  };
}

export type Messaging = ReturnType<typeof createMessaging>;
