import { InfiniteQueryObserver, QueryClient, QueryObserver } from '@tanstack/react-query';

import { ana, ME } from '../testing';
import { conversationsOf } from './boxes';
import { createMessaging } from './engine';
import { FakeServer } from './fakeServer';
import { boxQuery, threadQuery, unreadQuery } from './queries';
import { threadRows } from './thread';

const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);
let stops: (() => void)[] = [];

/** The app with the list and the thread on screen. */
async function start(server = new FakeServer()) {
  server.listen();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const values = new Map<string, string>();
  const messaging = createMessaging({
    queryClient,
    userId: ME,
    storage: { getItem: async (key) => values.get(key) ?? null, setItem: async (key, value) => { values.set(key, value); } },
    stream: server.stream,
  });
  let disconnect = messaging.connect(() => {});
  const thread = () => queryClient.getQueryData(threadQuery('c1').queryKey);
  const rows = () => threadRows(thread()?.messages ?? [], messaging.outbox.get(), ME);
  const app = {
    messaging, queryClient, thread, rows,
    texts: () => rows().map((row) => row.message.text),
    list: () => conversationsOf(queryClient.getQueryData(boxQuery('inbox').queryKey)!),
    unread: () => queryClient.getQueryData(unreadQuery.queryKey)?.total,
    background: () => disconnect(),
    foreground: () => { disconnect = messaging.connect(() => {}); },
  };
  stops.push(() => { disconnect(); messaging.stop(); queryClient.clear(); });
  await pass(100);
  await messaging.firstCheck;
  new InfiniteQueryObserver(queryClient, boxQuery('inbox')).subscribe(() => {});
  new QueryObserver(queryClient, threadQuery('c1')).subscribe(() => {});
  await pass(500);
  return { server, app };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => { stops.forEach((stop) => stop()); stops = []; jest.useRealTimers(); jest.restoreAllMocks(); });

test('a message from the other person arrives live, in the thread, the list and the badge', async () => {
  const { server, app } = await start();
  server.store(ana.id, 'hello');
  await pass(500);
  expect(app.texts()).toEqual(['hello']);
  expect(app.list()[0]).toMatchObject({ unread_count: 1, last_message: { text: 'hello' } });
  expect(app.unread()).toBe(1);
});

test('a burst of messages costs one read of the conversation', async () => {
  const { server, app } = await start();
  server.requests = [];
  for (let at = 0; at < 10; at += 1) server.store(ana.id, `text ${at}`);
  await pass(500);
  expect(app.texts()).toHaveLength(10);
  expect(server.requests).toEqual(['GET /api/messages/conversations/c1/messages', 'GET /api/messages/unread-count']);
});

test('an own message shows at once and once: sending, delivered, read', async () => {
  const { server, app } = await start();
  server.latency = () => 200;
  app.messaging.outbox.add('c1', { kind: 'text', text: 'hi' });
  const key = app.rows()[0]!.key;
  expect(app.rows()).toMatchObject([{ status: 'sending', message: { text: 'hi' } }]);
  await pass(5_000);
  expect(app.rows()).toMatchObject([{ key, status: 'sent', message: { text: 'hi', read_by_recipient: false } }]);
  expect(app.messaging.outbox.get()).toEqual([]);
  server.requests = [];
  server.markRead(ana.id, server.rows[0]!.id);
  expect(app.rows()[0]!.message.read_by_recipient).toBe(true);
  await pass(1_000);
  expect(server.requests).toEqual([]);
});

test('an answer that gets lost does not send twice or show twice', async () => {
  const { server, app } = await start();
  let answers = 0;
  server.loseAnswer = () => (answers += 1) === 1;
  app.messaging.outbox.add('c1', { kind: 'text', text: 'only once' });
  for (let at = 0; at < 100; at += 1) {
    await pass(50);
    expect(app.texts()).toEqual(['only once']);
  }
  expect(server.rows).toHaveLength(1);
  expect(app.rows()[0]!.status).toBe('sent');
});

test('without a connection what is loaded stays and a message waits; both catch up on return', async () => {
  const { server, app } = await start();
  server.store(ana.id, 'before');
  await pass(500);
  server.online = false;
  server.cutStreams();
  app.messaging.outbox.add('c1', { kind: 'text', text: 'mine' });
  await pass(120_000);
  expect(app.rows().map((row) => [row.message.text, row.status])).toEqual([['before', 'sent'], ['mine', 'waiting']]);
  server.store(ana.id, 'hers');
  server.online = true;
  await pass(35_000);
  expect(app.texts()).toEqual(['before', 'hers', 'mine']);
  expect(server.rows.map((row) => row.text)).toEqual(['before', 'hers', 'mine']);
});

test('back after hours: the newest messages show without a hidden gap, and scrolling back loads the rest', async () => {
  const { server, app } = await start();
  for (let at = 0; at < 10; at += 1) server.store(ana.id, `old ${at}`);
  await pass(500);
  app.background();
  await pass(1_000);
  for (let at = 0; at < 80; at += 1) server.store(ana.id, `new ${at}`);
  server.latency = () => 100;
  server.requests = [];
  await pass(4 * 3_600_000);
  expect(server.requests).toEqual([]);
  app.foreground();
  // Two requests: the check, then the newest page.
  await pass(400);
  expect(app.texts()[0]).toBe('new 50');
  expect(app.texts()).toHaveLength(30);
  while (app.thread()!.before) {
    const more = app.messaging.loadOlder('c1');
    await pass(200);
    await more;
  }
  expect(app.texts()).toEqual(server.rows.map((row) => row.text));
});

test('an event that the stream never delivered is found within a minute', async () => {
  const { server, app } = await start();
  server.listeners.clear();
  server.store(ana.id, 'missed');
  await pass(61_000);
  expect(app.texts()).toEqual(['missed']);
  expect(app.unread()).toBe(1);
});

test('a deleted message is gone at once, and an answer from before does not bring it back', async () => {
  const { server, app } = await start();
  const row = server.store(ana.id, 'secret');
  await pass(500);
  // A read of the old state is on its way while the message is deleted.
  server.latency = () => 300;
  app.queryClient.refetchQueries({ queryKey: threadQuery('c1').queryKey });
  await pass(310);
  server.deleteRow(row.id);
  expect(app.texts()).toEqual(['']);
  await pass(5_000);
  expect(app.rows()).toMatchObject([{ message: { deleted: true, text: '' } }]);
  expect(app.unread()).toBe(0);
});

test('a message that was deleted while the app was away is gone on return, also far back in the loaded history', async () => {
  const server = new FakeServer();
  for (let at = 0; at < 100; at += 1) server.store(ana.id, `old ${at}`);
  const { app } = await start(server);
  const more = app.messaging.loadOlder('c1');
  await pass(100);
  await more;
  expect(app.texts()).toHaveLength(80);
  app.background();
  server.deleteRow(server.rows[25]!.id);
  app.foreground();
  await pass(500);
  expect(app.rows()[5]!.message).toMatchObject({ deleted: true, text: '' });
  expect(app.texts()).toHaveLength(80);
});

test('blocked: the conversation leaves the list and the open thread at once, and nothing asks for it in a loop', async () => {
  const { server, app } = await start();
  server.store(ana.id, 'hello');
  await pass(500);
  server.gone = true;
  server.rows = [];
  server.requests = [];
  server.emit('conversation.blocked', null);
  expect(app.thread()).toBeUndefined();
  expect(app.list()).toEqual([]);
  await pass(50_000);
  expect(app.queryClient.getQueryState(threadQuery('c1').queryKey)?.error?.message).toBe('Conversation not found.');
  expect(server.requests.filter((request) => request.endsWith('/messages'))).toHaveLength(1);
});

test('a read mark covers what was on screen, once, and survives a lost connection', async () => {
  const { server, app } = await start();
  server.store(ana.id, 'one');
  server.store(ana.id, 'two');
  await pass(500);
  const { conversation, messages } = app.thread()!;
  server.online = false;
  server.cutStreams();
  app.messaging.markRead(conversation, messages[1]!);
  expect(app.list()[0]!.unread_count).toBe(0);
  await pass(1_000);
  expect(server.unread()).toBe(2);
  server.online = true;
  await pass(35_000);
  expect(server.unread()).toBe(0);
  expect(app.unread()).toBe(0);
  server.requests = [];
  app.messaging.markRead(conversation, messages[0]!);
  app.messaging.markRead(conversation, messages[1]!);
  await pass(1_000);
  expect(server.requests).toEqual([]);
});

test('an unanswered request is never marked as read', async () => {
  const server = new FakeServer();
  server.state = 'pending';
  server.store(ana.id, 'hello stranger');
  const { app } = await start(server);
  server.requests = [];
  app.messaging.markRead(app.thread()!.conversation, app.thread()!.messages[0]!);
  await pass(1_000);
  expect(server.requests).toEqual([]);
});

// Made-up evenings of bad network. The seed is in the test name, so a failure can be repeated.
describe.each([true, false])('events, losses and pauses in any order (the server returns client ids: %s)', (returnsClientId) => {
  test.each(Array.from({ length: 25 }, (_, seed) => seed))('seed %i', async (seed) => {
    let state = seed + 1;
    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    jest.spyOn(Math, 'random').mockImplementation(random);

    const server = new FakeServer();
    server.returnsClientId = returnsClientId;
    for (let at = 0; at < 45; at += 1) server.store(random() < 0.5 ? ME : ana.id, `history ${at}`);
    const { app } = await start(server);
    server.latency = () => random() * 400;
    server.loseAnswer = () => random() < 0.15;
    let mine = 0;
    let hers = 0;
    const newest = () => server.rows[server.rows.length - 1]!;
    const steps: [share: number, step: () => void | Promise<void>][] = [
      [0.3, () => { app.messaging.outbox.add('c1', { kind: 'text', text: `mine ${(mine += 1)}` }); }],
      [0.25, () => { server.store(ana.id, `hers ${(hers += 1)}`); }],
      [0.03, () => { for (let at = 0; at < 40; at += 1) server.store(ana.id, `hers ${(hers += 1)}`); }],
      [0.06, () => server.markRead(ana.id, newest().id)],
      [0.06, () => { const row = server.rows[Math.floor(random() * server.rows.length)]!; if (!row.deleted) server.deleteRow(row.id); }],
      [0.06, () => { server.online = !server.online; if (!server.online) server.cutStreams(); }],
      [0.04, () => server.cutStreams()],
      [0.04, async () => { app.background(); await pass(random() * 60_000); app.foreground(); }],
      [0.06, () => { app.messaging.loadOlder('c1').catch(() => {}); }],
      // An event that the stream skips.
      [0.03, () => { const listeners = [...server.listeners]; server.listeners.clear(); server.store(ana.id, `hers ${(hers += 1)}`); listeners.forEach((one) => server.listeners.add(one)); }],
      [0.07, () => { const { conversation, messages } = app.thread()!; app.messaging.markRead(conversation, messages[messages.length - 1]!); }],
    ];

    for (let count = 0; count < 60; count += 1) {
      let pick = random();
      await steps.find(([share]) => (pick -= share) < 0)?.[1]();
      await pass(random() * 1_500);
      const rows = app.rows();
      expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
      if (returnsClientId) {
        const texts = rows.map((row) => row.message.text).filter(Boolean);
        expect(new Set(texts).size).toBe(texts.length);
      }
    }
    server.online = true;
    server.loseAnswer = () => false;
    await pass(180_000);

    // Every message was stored once, in the order it was written.
    const stored = server.rows.filter((row) => row.client_id);
    expect(stored).toHaveLength(mine);
    const kept = stored.filter((row) => !row.deleted).map((row) => Number(row.text.slice('mine '.length)));
    expect(kept).toEqual([...kept].sort((a, b) => a - b));
    // The screen shows the server's newest messages, in its order and without a gap.
    const shown = app.rows();
    const expected = server.rows.slice(-shown.length);
    expect(shown.length).toBeGreaterThanOrEqual(30);
    expect(shown.map((row) => [row.message.id, row.message.text, row.status])).toEqual(expected.map((row) => [row.id, row.text, 'sent']));
    expect(app.messaging.outbox.get()).toEqual([]);
    expect(app.unread()).toBe(server.unread());
    expect(app.list()[0]).toMatchObject({ unread_count: server.unread(), last_message: { id: newest().id } });
  });
});
