import { replaceEqualDeep } from '@tanstack/react-query';

import { parseTime } from '@/lib/format';

import type { Conversation, Message, ThreadPage } from '../types';
import type { OutboxEntry } from './outbox';

/** One conversation as far as it is loaded. */
export type Thread = {
  conversation: Conversation;
  /** Oldest first, with no gap: every message between the first and the last is here. */
  messages: Message[];
  /** Cursor for the page before the first message; null at the start of the conversation. */
  before: string | null;
  /** On an answer that read everything again: what is older than its first message goes. */
  whole?: boolean;
};

const timeOf = (iso: string | null) => (iso ? parseTime(iso).getTime() : 0);
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Compares two server times. They carry microseconds, which Date drops. */
export function compareTimes(a: string | null, b: string | null): number {
  return timeOf(a) - timeOf(b) || compare(a ?? '', b ?? '');
}

/** The server's order: time, then id. */
export function inOrder(a: Message, b: Message): number {
  return compareTimes(a.created_at, b.created_at) || compare(a.id, b.id);
}

/** The later state of a conversation. An answer that was overtaken on the way does not win. */
export function later(a: Conversation, b: Conversation): Conversation {
  const order = compareTimes(a.updated_at, b.updated_at);
  // Reading leaves the time as it is, and it can only make the count smaller.
  return order > 0 ? a : order < 0 ? b : { ...b, unread_count: Math.min(a.unread_count, b.unread_count) };
}

/** Two copies of one message. Deleted and read are final, whichever copy says so. */
function joinMessage(old: Message | undefined, next: Message): Message {
  if (!old) return next;
  if (old.deleted && !next.deleted) return old;
  return replaceEqualDeep(old, old.read_by_recipient ? { ...next, read_by_recipient: true } : next);
}

export function fromPage(page: ThreadPage): Thread {
  return { conversation: page.conversation, messages: page.messages, before: page.next_before };
}

/** Two loaded parts fit together when they share a message. Otherwise there may be messages between them that nobody has seen. */
export function meets(old: Thread | undefined, next: Thread): boolean {
  return Boolean(old?.messages.some((message) => next.messages.some((other) => other.id === message.id)));
}

/**
 * Joins what is loaded with what just arrived. The order of arrival does not matter, and joining twice changes nothing,
 * so a slow answer can never remove a message.
 */
export function joinThread(old: Thread | undefined, next: Thread): Thread {
  const { whole, ...read } = next;
  if (!old) return read;
  const conversation = later(old.conversation, next.conversation);
  if (!next.messages.length) return { ...old, conversation };
  if (!old.messages.length) return { ...read, conversation };
  if (!meets(old, next)) {
    // Never show a hidden gap. Keep the newer part; scrolling back loads the rest again.
    const isNewer = inOrder(next.messages[next.messages.length - 1]!, old.messages[old.messages.length - 1]!) > 0;
    return isNewer ? read : { ...old, conversation };
  }
  const known = new Map(old.messages.map((message) => [message.id, message]));
  for (const message of next.messages) known.set(message.id, joinMessage(known.get(message.id), message));
  let messages = [...known.values()].sort(inOrder);
  if (whole) messages = messages.slice(messages.findIndex((message) => message.id === next.messages[0]!.id));
  return { conversation, messages, before: messages[0]!.id === next.messages[0]!.id ? next.before : old.before };
}

/** Adds the page that was asked for with `cursor`. */
export function addOlder(thread: Thread, page: ThreadPage, cursor: string): Thread {
  // The thread was replaced while the page was on its way: the page does not fit any more.
  if (thread.before !== cursor) return thread;
  const known = new Set(thread.messages.map((message) => message.id));
  return {
    ...thread,
    messages: [...page.messages.filter((message) => !known.has(message.id)), ...thread.messages],
    before: page.next_before,
  };
}

export function tombstone(message: Message): Message {
  return {
    ...message, kind: 'deleted', content: {}, text: '', post_id: null, post: null, pack_id: null, pack: null,
    attachment_unavailable: false, deleted: true, can_delete: false, can_report: false,
  };
}

export function deleteMessage(thread: Thread, messageId: string): Thread {
  return { ...thread, messages: thread.messages.map((row) => (row.id === messageId ? tombstone(row) : row)) };
}

/** The other person has read everything up to this message. */
export function markReadUpTo(thread: Thread, messageId: string): Thread {
  const last = thread.messages.find((row) => row.id === messageId);
  if (!last) return thread;
  const other = thread.conversation.participant.id;
  return {
    ...thread,
    messages: thread.messages.map((row) => (
      row.sender_id !== other && !row.read_by_recipient && inOrder(row, last) <= 0 ? { ...row, read_by_recipient: true } : row
    )),
  };
}

/** The loaded thread answers for this message: it contains it, or it starts after it. */
export function covers({ conversation, messages, before }: Thread, { to, clientId, message }: OutboxEntry): boolean {
  if (to !== conversation.id) return false;
  return messages.some((row) => row.client_id === clientId)
    || Boolean(before && message && inOrder(message, messages[0]!) < 0);
}

export type ThreadRow = {
  /** Stays the same from the moment of sending until the message is deleted. */
  key: string;
  message: Message;
  status: 'sent' | 'sending' | 'waiting' | 'failed';
  error?: string;
};

/** What the screen shows: the server's messages, then the ones still on their way out, in the order they were written. */
export function threadRows(messages: Message[], outbox: OutboxEntry[], me: string): ThreadRow[] {
  const rows: ThreadRow[] = messages.map((message) => ({
    key: message.client_id ?? message.id,
    message,
    status: 'sent',
  }));
  const shown = new Set(rows.map((row) => row.key));
  for (const entry of outbox) {
    if (shown.has(entry.clientId)) continue;
    rows.push({
      key: entry.clientId,
      message: entry.message ?? unsent(entry, me),
      status: entry.message ? 'sent' : entry.status,
      error: entry.error,
    });
  }
  return rows;
}

function unsent(entry: OutboxEntry, me: string): Message {
  const { body } = entry;
  const text = body.kind === 'text' ? body.text : body.kind === 'emote' ? body.emote : '';
  return {
    id: entry.clientId, conversation_id: entry.to, sender_id: me, kind: body.kind,
    content: body.kind === 'gif' ? { url: body.gif_url, preview_url: body.gif_preview_url, title: body.gif_title } : { [body.kind]: text },
    text,
    post_id: null, post: null, pack_id: null, pack: null, attachment_unavailable: false, encryption_unavailable: false,
    deleted: false, can_delete: false, can_report: false, read_by_recipient: false,
    created_at: entry.createdAt, client_id: entry.clientId,
  };
}
