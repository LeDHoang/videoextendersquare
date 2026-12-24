import { ApiError } from '@/api/client';

import { conversation, ME, message } from '../testing';
import type { MessageBody } from '../types';
import { createOutbox, outboxKey, type OutboxEntry, type SendResult } from './outbox';

const text = (value: string): MessageBody => ({ kind: 'text', text: value });
const offline = () => new TypeError('Network request failed');

function memory(initial: OutboxEntry[] = []) {
  const values = new Map([[outboxKey(ME), JSON.stringify(initial)]]);
  return {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => { values.set(key, value); },
    entries: () => JSON.parse(values.get(outboxKey(ME))!) as OutboxEntry[],
  };
}

/** A server that stores each client id once and answers what the test says. */
function setup({ storage = memory(), answer }: { storage?: ReturnType<typeof memory>; answer?: (attempt: number, entry: OutboxEntry) => void } = {}) {
  const stored: string[] = [];
  const attempts: OutboxEntry[] = [];
  const onSent = jest.fn();
  const onRefused = jest.fn();
  const outbox = createOutbox({
    userId: ME,
    storage,
    onSent,
    onRefused,
    post: jest.fn(async (entry: OutboxEntry): Promise<SendResult> => {
      attempts.push(entry);
      await new Promise((resolve) => setTimeout(resolve, 10));
      answer?.(attempts.length, entry);
      if (!stored.includes(entry.clientId)) stored.push(entry.clientId);
      const conversationId = entry.to.startsWith('user:') ? 'c9' : entry.to;
      return {
        message: message(`server-${entry.clientId}`, stored.length, { conversation_id: conversationId, sender_id: ME }),
        conversation: entry.to.startsWith('user:') ? conversation({ id: conversationId }) : undefined,
      };
    }),
  });
  const shown = () => outbox.get().map((entry) => [entry.body.kind === 'text' ? entry.body.text : '', entry.message ? 'sent' : entry.status]);
  return { outbox, stored, attempts, onSent, onRefused, shown, storage };
}

const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

beforeEach(() => { jest.useFakeTimers(); jest.spyOn(Math, 'random').mockReturnValue(0.5); });
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

test('sends in order, one at a time', async () => {
  const { outbox, attempts, shown, onSent } = setup();
  outbox.add('c1', text('one'));
  jest.setSystemTime(Date.now() + 5);
  outbox.add('c1', text('two'));
  await pass(5);
  expect(attempts).toHaveLength(1);
  expect(shown()).toEqual([['one', 'sending'], ['two', 'sending']]);
  await pass(20);
  expect(shown()).toEqual([['one', 'sent'], ['two', 'sent']]);
  expect(onSent.mock.calls.map(([to]) => to)).toEqual(['c1', 'c1']);
});

test('a lost answer: the message goes again with the same id and is stored once', async () => {
  const { outbox, stored, attempts, shown } = setup({ answer: (attempt) => { if (attempt < 3) throw offline(); } });
  const id = outbox.add('c1', text('one'));
  await pass(15);
  expect(shown()).toEqual([['one', 'waiting']]);
  await pass(5_000);
  expect(attempts.map((entry) => entry.clientId)).toEqual([id, id, id]);
  expect(stored).toEqual([id]);
  expect(shown()).toEqual([['one', 'sent']]);
});

test('no answer at all counts as no connection', async () => {
  const outbox = createOutbox({ userId: ME, storage: memory(), post: () => new Promise(() => {}), onSent: jest.fn(), onRefused: jest.fn() });
  outbox.add('c1', text('one'));
  await pass(29_000);
  expect(outbox.get()[0]!.status).toBe('sending');
  await pass(1_000);
  expect(outbox.get()[0]!.status).toBe('waiting');
  outbox.stop();
});

test('without a connection a message waits as long as it takes, and leaves at once when the connection is back', async () => {
  let online = false;
  const { outbox, shown, attempts } = setup({ answer: () => { if (!online) throw offline(); } });
  outbox.add('c1', text('one'));
  await pass(60 * 60_000);
  expect(shown()).toEqual([['one', 'waiting']]);
  online = true;
  const before = attempts.length;
  outbox.resume();
  await pass(10);
  expect(attempts.length).toBe(before + 1);
  expect(shown()).toEqual([['one', 'sent']]);
});

test('a refusal stays on screen with the reason, and the next message still goes out', async () => {
  let blocked = true;
  const { outbox, shown, attempts, onRefused } = setup({
    answer: (_attempt, entry) => {
      if (blocked && entry.body.kind === 'text' && entry.body.text === 'one') throw new ApiError('Too long.', 422, 'MESSAGE_TOO_LONG');
    },
  });
  const id = outbox.add('c1', text('one'));
  outbox.add('c1', text('two'));
  await pass(100);
  expect(shown()).toEqual([['one', 'failed'], ['two', 'sent']]);
  expect(outbox.get()[0]!.error).toBe('Too long.');
  expect(onRefused).toHaveBeenCalledWith('c1');
  await pass(600_000);
  expect(attempts).toHaveLength(2);
  blocked = false;
  outbox.retry(id);
  await pass(20);
  expect(attempts[2]!.clientId).toBe(id);
  expect(shown()).toEqual([['one', 'sent'], ['two', 'sent']]);
});

test('a server that keeps failing ends in a failed message; "slow down" waits as long as the server says', async () => {
  const failing = setup({ answer: () => { throw new ApiError('Oops', 500); } });
  failing.outbox.add('c1', text('one'));
  await pass(120_000);
  expect(failing.attempts).toHaveLength(5);
  expect(failing.shown()).toEqual([['one', 'failed']]);

  const busy = setup({ answer: (attempt) => { if (attempt === 1) throw new ApiError('Slow down', 429, 'RATE_LIMITED', null, null, 20); } });
  busy.outbox.add('c1', text('one'));
  await pass(20_000);
  expect(busy.attempts).toHaveLength(1);
  await pass(20);
  expect(busy.shown()).toEqual([['one', 'sent']]);
});

test('unsent messages survive a restart and keep their ids', async () => {
  const storage = memory();
  const first = setup({ storage, answer: () => { throw offline(); } });
  const id = first.outbox.add('c1', text('one'));
  await pass(20);
  first.outbox.stop();
  expect(storage.entries().map((entry) => entry.clientId)).toEqual([id]);

  const second = setup({ storage });
  second.outbox.add('c1', text('two'));
  second.outbox.resume();
  await pass(100);
  expect(second.attempts.map((entry) => entry.body)).toEqual([text('one'), text('two')]);
  expect(second.attempts[0]!.clientId).toBe(id);
  expect(storage.entries()).toEqual([]);
});

test('a message from days ago does not go out by itself', async () => {
  const old: OutboxEntry = { clientId: 'old-message', to: 'c1', body: text('see you tonight'), createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), status: 'waiting' };
  const { outbox, attempts, shown } = setup({ storage: memory([old]) });
  outbox.resume();
  await pass(60_000);
  expect(attempts).toHaveLength(0);
  expect(shown()).toEqual([['see you tonight', 'failed']]);
  outbox.retry('old-message');
  await pass(20);
  expect(shown()).toEqual([['see you tonight', 'sent']]);
});

test('the first message to a person creates the conversation, and the next ones go there', async () => {
  const { outbox, attempts, onSent } = setup();
  outbox.add('user:ana', text('one'));
  outbox.add('user:ana', text('two'));
  await pass(100);
  expect(attempts.map((entry) => entry.to)).toEqual(['user:ana', 'c9']);
  expect(outbox.get().map((entry) => entry.to)).toEqual(['c9', 'c9']);
  expect(onSent.mock.calls.map(([to]) => to)).toEqual(['c9', 'c9']);
});

test('a waiting message can be given up', async () => {
  const { outbox, shown, attempts } = setup({ answer: () => { throw offline(); } });
  const id = outbox.add('c1', text('one'));
  await pass(20);
  outbox.remove(id);
  const before = attempts.length;
  await pass(120_000);
  expect(shown()).toEqual([]);
  expect(attempts).toHaveLength(before);
});

test('an entry leaves when the loaded thread covers it, also while it waits for another try', async () => {
  const { outbox, attempts, storage } = setup({ answer: () => { throw offline(); } });
  const one = outbox.add('c1', text('one'));
  await pass(20);
  outbox.settle((entry) => entry.clientId === one);
  await pass(60_000);
  expect(outbox.get()).toEqual([]);
  expect(storage.entries()).toEqual([]);
  expect(attempts).toHaveLength(1);
});

test('nothing goes out after sign-out', async () => {
  const { outbox, attempts } = setup({ answer: () => { throw offline(); } });
  outbox.add('c1', text('one'));
  await pass(15);
  outbox.stop();
  await pass(600_000);
  expect(attempts).toHaveLength(1);
});
