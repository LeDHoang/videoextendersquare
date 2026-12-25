import { formatRelativeTime, parseTime } from '@/lib/format';

import { nameOf, type Person } from './people';
import { usernameOf, type OutboxEntry } from './state/outbox';
import type { ThreadRow } from './state/thread';
import type { Conversation, Message } from './types';

// Messages of one person this close together read as one: the time stands under the last of them.
const TOGETHER_MS = 5 * 60_000;

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

const startOfDay = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();

/** "Today", "Yesterday", "Wednesday 3 December", or with the year when it is another one. */
export function dayLabel(at: Date, now = new Date()): string {
  const days = Math.round((startOfDay(now) - startOfDay(at)) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return (at.getFullYear() === now.getFullYear() ? weekday : date).format(at);
}

export type ThreadItem = ThreadRow & {
  mine: boolean;
  /** Stands above the first message of a day. */
  day?: string;
  /** Under the last message of a group. */
  time?: string;
  /** Under the newest own message that arrived, the newest that was read, and the last of those that wait. */
  receipt?: 'Sent' | 'Read' | 'Waiting for a connection';
  /** The message above belongs to the same group. */
  joined: boolean;
};

/** The rows of a thread as the list shows them: newest first. */
export function threadItems(rows: ThreadRow[], me: string, now = new Date()): ThreadItem[] {
  // Messages go out in order: behind one that waits, the others wait too.
  const firstWaiting = rows.findIndex((row) => row.status === 'waiting');
  const waits = (row: ThreadRow, index: number) => firstWaiting >= 0 && index >= firstWaiting && row.status !== 'failed';
  const times = rows.map(({ message }) => (message.created_at ? parseTime(message.created_at) : now));
  const newDay = (index: number) => index === 0 || startOfDay(times[index]!) !== startOfDay(times[index - 1]!);
  const joined = (index: number) => index > 0 && !newDay(index)
    && rows[index]!.message.sender_id === rows[index - 1]!.message.sender_id
    && times[index]!.getTime() - times[index - 1]!.getTime() < TOGETHER_MS;
  const lastWhere = (test: (row: ThreadRow, index: number) => boolean) => (
    rows.findLastIndex((row, index) => row.message.sender_id === me && !row.message.deleted && test(row, index))
  );
  const sent = lastWhere((row) => row.status === 'sent');
  const read = lastWhere((row) => row.message.read_by_recipient);
  const waiting = lastWhere(waits);

  return rows.map((row, index): ThreadItem => ({
    ...row,
    mine: row.message.sender_id === me,
    day: newDay(index) ? dayLabel(times[index]!, now) : undefined,
    time: index === rows.length - 1 || !joined(index + 1) || index === read ? clock.format(times[index]!) : undefined,
    receipt: index === read ? 'Read' : index === sent ? 'Sent' : index === waiting ? 'Waiting for a connection' : undefined,
    joined: joined(index),
  })).reverse();
}

/** A message in a few words, for the list and for a screen reader. */
export function describe(message: Message): string {
  if (message.deleted) return 'Message deleted';
  if (message.kind === 'reel') return message.post ? `Reel: ${message.post.title || 'Untitled'}` : 'A reel that is gone';
  if (message.kind === 'pack') return message.pack ? `Reel Pack: ${message.pack.title}` : 'A Reel Pack that is gone';
  if (message.kind === 'gif') return message.content.title ? `GIF: ${message.content.title}` : 'GIF';
  return message.text;
}

export type InboxRow = {
  key: string;
  /** For the route /messages/:address: a conversation id, or @name before the first message has arrived. */
  address: string;
  person: Pick<Person, 'username' | 'display_name'> & Partial<Person>;
  preview: string;
  time: string;
  unread: number;
  failed: boolean;
};

/** The conversations, each with its newest message, also one that did not go out yet. */
export function inboxRows(conversations: Conversation[], outbox: OutboxEntry[], me: string, hidden: ReadonlySet<string> = new Set()): InboxRow[] {
  const waiting = new Map(outbox.filter((entry) => !entry.message).map((entry) => [entry.to, entry]));
  const row = (key: string, person: InboxRow['person'], entry: OutboxEntry | undefined, last: Message | null, unread: number): InboxRow => {
    const words = entry ? (entry.body.kind === 'text' ? entry.body.text : entry.body.kind === 'emote' ? entry.body.emote : 'GIF') : !last ? '' : hidden.has(last.id) ? 'Reported message' : describe(last);
    const failed = entry?.status === 'failed';
    const mine = entry !== undefined || (last?.sender_id === me && !last.deleted);
    return {
      key,
      address: usernameOf(key) ? `@${usernameOf(key)}` : key,
      person,
      preview: failed ? `Not sent: ${words}` : mine ? `You: ${words}` : words,
      time: formatRelativeTime(entry?.createdAt ?? last?.created_at),
      unread,
      failed,
    };
  };
  const first = [...waiting].flatMap(([to, entry]) => {
    const username = usernameOf(to);
    const isKnown = conversations.some(({ participant }) => participant.username === username);
    return username && !isKnown ? [row(to, { username, display_name: '' }, entry, null, 0)] : [];
  });
  return [
    ...first,
    ...conversations.map((conversation) => row(
      conversation.id,
      conversation.participant,
      waiting.get(conversation.id) ?? waiting.get(`user:${conversation.participant.username}`),
      conversation.last_message,
      conversation.unread_count,
    )),
  ];
}

export const rowLabel = ({ person, preview, time, unread }: InboxRow) => (
  [nameOf(person), unread ? `${unread} unread` : '', preview, time].filter(Boolean).join(', ')
);

/** The parts of a text; every second one is a link. */
export const linkParts = (text: string) => text.split(/(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)\]'])/i);
