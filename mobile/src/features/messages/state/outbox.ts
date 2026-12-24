import { uuid } from 'expo';

import { ApiError } from '@/api/client';

import { isTemporary, retryDelay } from '../live/live';
import type { Conversation, Message, MessageBody } from '../types';

const DAY_MS = 24 * 60 * 60 * 1000;
// The phone's fetch has no time limit. Sending again is safe: the server knows the client id.
const SEND_LIMIT_MS = 30_000;
// A server that answers but keeps failing. Without a connection the message waits for as long as it takes.
const SERVER_FAILURES = 5;

export type OutboxEntry = {
  /** Given once. Every attempt carries it, so the server stores the message once. */
  clientId: string;
  /** A conversation id, or `user:<name>` until the first message creates the conversation. */
  to: string;
  body: MessageBody;
  createdAt: string;
  /** waiting: goes out by itself when it can. failed: needs a tap. */
  status: 'sending' | 'waiting' | 'failed';
  error?: string;
  /** The server's copy. The entry stays until the loaded thread contains it. */
  message?: Message;
};

export type SendResult = { message: Message; conversation?: Conversation };

type Storage = { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void> };

type Options = {
  userId: string;
  storage: Storage;
  post: (entry: OutboxEntry) => Promise<SendResult>;
  /** The server has the message. */
  onSent: (conversationId: string, message: Message) => void;
  /** The server said no. An earlier attempt may have arrived all the same. */
  onRefused: (to: string) => void;
};

export const outboxKey = (userId: string) => `echo:outbox:${userId}`;

/** Messages on their way out. They survive a restart, go out in order, one at a time per conversation. */
export function createOutbox({ userId, storage, post, onSent, onRefused }: Options) {
  let entries: OutboxEntry[] = [];
  let stopped = false;
  const listeners = new Set<() => void>();
  const running = new Set<string>();
  const wake = new Map<string, () => void>();

  const change = (next: OutboxEntry[]) => {
    entries = next;
    saved = saved.then(save).catch(() => {});
    listeners.forEach((listener) => listener());
  };
  const save = () => storage.setItem(outboxKey(userId), JSON.stringify(entries.filter((entry) => !entry.message)));
  const update = (clientId: string, patch: Partial<OutboxEntry>) => {
    change(entries.map((entry) => (entry.clientId === clientId ? { ...entry, ...patch } : entry)));
  };

  const loaded = storage.getItem(outboxKey(userId)).then((text) => {
    const old = (JSON.parse(text ?? '[]') as OutboxEntry[]).map((entry): OutboxEntry => (
      // Written long ago: the moment may have passed, so it waits for a tap.
      entry.status !== 'failed' && Date.now() - Date.parse(entry.createdAt) > DAY_MS
        ? { ...entry, status: 'failed', error: 'Not sent yet.' }
        : entry
    ));
    if (old.length) change([...old, ...entries]);
  }).catch(() => {});
  // Nothing is written before the stored messages have been read.
  let saved: Promise<unknown> = loaded;

  const next = (to: string) => entries.find((entry) => entry.to === to && !entry.message && entry.status !== 'failed');

  const run = async (to: string) => {
    await loaded;
    if (running.has(to)) return;
    running.add(to);
    let failures = 0;
    let serverFailures = 0;
    for (let entry = next(to); entry && !stopped; entry = next(to)) {
      const { clientId } = entry;
      if (entry.status !== 'sending') update(clientId, { status: 'sending', error: undefined });
      try {
        const { message, conversation } = await limited(post(entry));
        if (stopped) break;
        failures = serverFailures = 0;
        const conversationId = conversation?.id ?? message.conversation_id;
        // The first message created the conversation: the rest go there.
        change(entries.map((row) => {
          const moved = row.to === to ? { ...row, to: conversationId } : row;
          return row.clientId === clientId ? { ...moved, message, error: undefined } : moved;
        }));
        onSent(conversationId, message);
        if (conversationId !== to) {
          run(conversationId);
          break;
        }
      } catch (error) {
        if (stopped) break;
        if (error instanceof ApiError && error.status) serverFailures += 1;
        if (!isTemporary(error) || serverFailures >= SERVER_FAILURES) {
          update(clientId, { status: 'failed', error: error instanceof ApiError ? error.message : 'Not sent.' });
          failures = serverFailures = 0;
          onRefused(to);
          continue;
        }
        update(clientId, { status: 'waiting' });
        const wait = error instanceof ApiError && error.retryAfter ? error.retryAfter * 1000 : retryDelay(failures);
        failures += 1;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait);
          wake.set(to, () => { clearTimeout(timer); resolve(); });
        });
        wake.delete(to);
      }
    }
    running.delete(to);
  };

  return {
    get: () => entries,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Adds a message and sends it. Returns its client id. */
    add(to: string, body: MessageBody): string {
      const entry: OutboxEntry = { clientId: uuid.v4(), to, body, createdAt: new Date().toISOString(), status: 'sending' };
      change([...entries, entry]);
      run(to);
      return entry.clientId;
    },
    retry(clientId: string) {
      const entry = entries.find((row) => row.clientId === clientId);
      if (!entry || entry.message) return;
      update(clientId, { status: 'waiting', error: undefined });
      wake.get(entry.to)?.();
      run(entry.to);
    },
    /** Gives up on a message that was not sent. */
    remove(clientId: string) {
      change(entries.filter((entry) => entry.clientId !== clientId || entry.message));
    },
    /** The connection is back: send what waits, now. */
    resume() {
      loaded.then(() => {
        for (const to of new Set(entries.map((entry) => entry.to))) {
          wake.get(to)?.();
          run(to);
        }
      });
    },
    /** These messages are in the loaded thread now. */
    settle(messages: Message[]) {
      const ids = new Set(messages.map((message) => message.id));
      const clientIds = new Set(messages.map((message) => message.client_id));
      const left = entries.filter((entry) => !(entry.message && ids.has(entry.message.id)) && !clientIds.has(entry.clientId));
      if (left.length !== entries.length) change(left);
    },
    stop() {
      stopped = true;
      wake.forEach((resolve) => resolve());
    },
  };
}

export type Outbox = ReturnType<typeof createOutbox>;

function limited<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('No answer from the server.')), SEND_LIMIT_MS);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}
