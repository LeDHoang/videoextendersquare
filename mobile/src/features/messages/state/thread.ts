import { replaceEqualDeep } from '@tanstack/react-query';

import type { Conversation, Message, ThreadPage } from '../types';
import type { OutboxEntry } from './outbox';

/** One conversation as far as it is loaded. */
export type Thread = {
  conversation: Conversation;
  /** Oldest first, with no gap: every message between the first and the last is here. */
  messages: Message[];
  /** Cursor for the page before the first message; null at the start of the conversation. */
  before: string | null;
};

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The server's order: time, then id. Times carry microseconds, which Date drops. */
export function inOrder(a: Message, b: Message): number {
  return Date.parse(a.created_at) - Date.parse(b.created_at) || compare(a.created_at, b.created_at) || compare(a.id, b.id);
}

/** The later state of a conversation. An answer that was overtaken on the way does not win. */
export function later(a: Conversation, b: Conversation): Conversation {
  return Date.parse(b.updated_at) >= Date.parse(a.updated_at) ? b : a;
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

/**
 * Joins what is loaded with what just arrived. The order of arrival does not matter, and joining twice changes nothing,
 * so a slow answer can never remove a message.
 */
export function joinThread(old: Thread | undefined, next: Thread): Thread {
  if (!old || old === next) return next;
  const conversation = later(old.conversation, next.conversation);
  if (!next.messages.length) return { ...old, conversation };
  if (!old.messages.length) return { ...next, conversation };
  const known = new Map(old.messages.map((message) => [message.id, message]));
  if (!next.messages.some((message) => known.has(message.id))) {
    // Nothing in common: there may be messages between the two that nobody has seen. Keep the newer
    // part only; scrolling back loads the rest again.
    const isNewer = inOrder(next.messages[next.messages.length - 1]!, old.messages[old.messages.length - 1]!) > 0;
    return isNewer ? next : { ...old, conversation };
  }
  for (const message of next.messages) known.set(message.id, joinMessage(known.get(message.id), message));
  const messages = [...known.values()].sort(inOrder);
  return { conversation, messages, before: messages[0]!.id === old.messages[0]!.id ? old.before : next.before };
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
    key: message.client_id ?? outbox.find((entry) => entry.message?.id === message.id)?.clientId ?? message.id,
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
  return {
    id: entry.clientId, conversation_id: entry.to, sender_id: me, kind: body.kind,
    content: body.kind === 'text' ? { text: body.text } : { emote: body.emote },
    text: body.kind === 'text' ? body.text : body.emote,
    post_id: null, post: null, pack_id: null, pack: null, attachment_unavailable: false, encryption_unavailable: false,
    deleted: false, can_delete: false, can_report: false, read_by_recipient: false,
    created_at: entry.createdAt, client_id: entry.clientId,
  };
}
