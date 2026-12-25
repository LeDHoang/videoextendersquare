import type { QueryClient } from '@tanstack/react-query';

import { ApiError, api } from '@/api/client';

import { retryDelay, startLive, type LiveOptions, type LiveStatus } from '../live/live';
import type { SseEvent } from '../live/sse';
import type { Box, BoxData, Conversation, Message } from '../types';
import { putConversation, removeConversation } from './boxes';
import { createOutbox, usernameOf, type OutboxEntry, type SendResult } from './outbox';
import { boxQuery, isBoxKey, readThread, threadOf, threadQuery, unreadQuery, withQuery } from './queries';
import { addOlder, covers, deleteMessage, fromPage, inOrder, joinThread, markReadUpTo, type Thread } from './thread';

// Events come in bursts (a message, a read mark, a second device). One read answers them together.
const GATHER_MS = 100;

const isGone = (error: unknown) => error instanceof ApiError && error.status === 404;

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
  let settleFirst = () => {};
  const firstCheck = new Promise<void>((resolve) => { settleFirst = resolve; });
  let stopped = false;
  let gathering: ReturnType<typeof setTimeout> | undefined;
  let again: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  /** Conversations to read again. */
  const changes = new Set<string>();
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

  /** What this phone marked as read counts at once, also when an answer from before the mark comes in late. */
  const withMark = (conversation: Conversation): Conversation => {
    const mark = marked.get(conversation.id);
    const last = conversation.last_message;
    return mark && last && inOrder(last, mark) <= 0 ? { ...conversation, unread_count: 0 } : conversation;
  };

  /** The state of a conversation, as the server just told it. */
  const known = (conversation: Conversation) => {
    editBoxes((data, box) => putConversation(data, withMark(conversation), box));
    queryClient.setQueryData(withQuery(conversation.participant.username).queryKey, { conversation });
  };

  // Whoever read a conversation, its row in the lists and the outbox follow.
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated') return;
    const id = threadOf(event.query.queryKey);
    if (!id) return;
    if (event.action.type === 'success') {
      const thread = event.query.state.data as Thread;
      outbox.settle((entry) => covers(thread, entry));
      known(thread.conversation);
    } else if (event.action.type === 'error' && isGone(event.action.error)) {
      forget(id);
    }
  });

  const refresh = async (id: string) => {
    try {
      // Not through the query: a read that is already on its way may be older than the event.
      const page = await readThread(id, null);
      queryClient.setQueryData(threadQuery(id).queryKey, (thread: Thread | undefined) => joinThread(thread, fromPage(page)));
    } catch (error) {
      if (!isGone(error)) throw error;
      forget(id);
    }
  };

  const flush = async () => {
    clearTimeout(gathering);
    gathering = undefined;
    const ids = [...changes];
    changes.clear();
    const reads = await Promise.allSettled([...ids.map(refresh), readUnread()]);
    if (stopped || reads.every((read) => read.status === 'fulfilled')) {
      failures = 0;
      return;
    }
    // Again when a check gets through: soon, or as soon as the connection is back.
    ids.forEach((id) => changes.add(id));
    failures += 1;
    again ??= setTimeout(() => {
      again = undefined;
      check(false).catch(() => {});
    }, retryDelay(failures));
  };

  const changed = (id: string) => {
    changes.add(id);
    gathering ??= setTimeout(flush, GATHER_MS);
  };

  const outbox = createOutbox({
    userId,
    storage,
    async post({ to, body, clientId }: OutboxEntry) {
      const username = usernameOf(to);
      if (!username) return api.post<SendResult>(`/api/messages/conversations/${encodeURIComponent(to)}/messages`, { ...body, client_id: clientId });
      const result = await api.post<SendResult>('/api/messages/direct', { ...body, username, client_id: clientId });
      if (result.conversation) known(result.conversation);
      return result;
    },
    onSent: changed,
    onRefused: (to) => { if (!usernameOf(to)) changed(to); },
  });

  const onEvent = ({ event: type, data }: SseEvent) => {
    const { id, conversation_id: conversationId, message_id: messageId } = JSON.parse(data) as {
      id?: number; conversation_id?: string | null; message_id?: string | null;
    };
    // The server announces the end of a stream as an event without an id.
    if (!id || !conversationId) return;
    cursor = Math.max(cursor, id);
    if (type === 'conversation.blocked') {
      forget(conversationId);
      readUnread().catch(() => { behind = true; });
      return;
    }
    const thread = queryClient.getQueryData(threadQuery(conversationId).queryKey);
    const isLoaded = thread?.messages.some((message) => message.id === messageId);
    if (isLoaded && messageId) {
      if (type === 'message.created') return;
      if (type === 'conversation.read') {
        editThread(conversationId, (current) => markReadUpTo(current, messageId));
        return;
      }
      // Gone from the screen at once; the unread count and the list follow with the answer.
      if (type === 'message.deleted') editThread(conversationId, (current) => deleteMessage(current, messageId));
    }
    changed(conversationId);
  };

  const sendMark = async (conversationId: string, message: Message) => {
    try {
      await api.post(`/api/messages/conversations/${encodeURIComponent(conversationId)}/read`, { message_id: message.id });
      if (marks.get(conversationId) === message) marks.delete(conversationId);
      await readUnread();
      // The count of what is left may have been read before the mark arrived.
      const last = queryClient.getQueryData(threadQuery(conversationId).queryKey)?.conversation.last_message;
      if (last && inOrder(last, message) > 0) changed(conversationId);
    } catch (error) {
      // Kept for the next check, unless the server refuses it for good.
      if (isGone(error)) marks.delete(conversationId);
    }
  };

  /** Catches up on whatever was missed. Returns the newest event id. */
  const check = async (missed: boolean) => {
    const before = queryClient.getQueryData(unreadQuery.queryKey);
    const now = await readUnread().finally(settleFirst);
    if (missed || behind || now.event_cursor > cursor || now.inbox !== before?.inbox || now.requests !== before.requests) {
      behind = false;
      cursor = Math.max(cursor, now.event_cursor);
      queryClient.invalidateQueries({ predicate: ({ queryKey }) => isBoxKey(queryKey) || threadOf(queryKey) !== null }, { throwOnError: true })
        .catch((error) => { behind ||= !isGone(error); });
    }
    if (changes.size) flush();
    outbox.resume();
    marks.forEach((message, conversationId) => { sendMark(conversationId, message); });
    return now.event_cursor;
  };

  return {
    outbox,

    /** Settles when the newest event id is known, or could not be read. A list read earlier could miss a message for good. */
    firstCheck,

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
      editBoxes((data, box) => putConversation(data, withMark(conversation), box));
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
      known(conversation);
      changed(conversationId);
    },

    async remove(message: Message) {
      await api.delete(`/api/messages/${encodeURIComponent(message.id)}`);
      editThread(message.conversation_id, (thread) => deleteMessage(thread, message.id));
      changed(message.conversation_id);
    },

    /** A reel or pack went out from the share sheet. */
    changed,

    /** The other person was just blocked. */
    forget,

    stop() {
      stopped = true;
      clearTimeout(gathering);
      clearTimeout(again);
      unsubscribe();
      outbox.stop();
    },
  };
}

export type Messaging = ReturnType<typeof createMessaging>;
