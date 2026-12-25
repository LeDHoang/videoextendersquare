import type * as Client from '@/api/client';
import type * as Events from './events';
import type * as WatchModule from './watch';
import { aReel } from './testing';

const mockStorage = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: async (key: string) => mockStorage.get(key) ?? null,
    setItem: async (key: string, value: string) => void mockStorage.set(key, value),
  },
}));

let post: jest.SpyInstance;
let events: typeof Events;
let client: typeof Client;
let watch: typeof WatchModule;

/** A start of the app: the modules are new, the phone's storage is not. */
function start() {
  jest.resetModules();
  client = jest.requireActual('@/api/client');
  post = jest.spyOn(client.api, 'post').mockResolvedValue({});
  events = jest.requireActual('./events');
  watch = jest.requireActual('./watch');
}
const sent = () => post.mock.calls.map(([, body]) => body.event_type ?? 'view');
const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  jest.useFakeTimers();
  mockStorage.clear();
  start();
});
afterEach(() => jest.useRealTimers());

describe('the queue', () => {
  test('waits as long as the server asks, also when an event came in meanwhile', async () => {
    events.setEventOwner('me');
    post.mockImplementationOnce(async () => {
      events.record('/api/events', { event_type: 'b' });
      throw new client.ApiError('Slow down.', 429, 'RATE_LIMITED', null, null, 40);
    });
    events.record('/api/events', { event_type: 'a' });
    await wait(30_000);
    expect(sent()).toEqual(['a']);
    await wait(16_000);
    expect(sent()).toEqual(['a', 'a', 'b']);
  });

  test('sends what gathered in one go, in order', async () => {
    events.setEventOwner('me');
    events.record('/api/events', { event_type: 'a' });
    events.record('/api/events', { event_type: 'b' });
    await wait(4000);
    expect(sent()).toEqual([]);
    await wait(1500);
    expect(sent()).toEqual(['a', 'b']);
    await wait(60_000);
    expect(post).toHaveBeenCalledTimes(2);
  });

  test('keeps events without a network, over a restart too, under the same id', async () => {
    events.setEventOwner(null);
    post.mockRejectedValue(new client.ApiError('', 0));
    events.record('/api/events', { event_type: 'a' });
    await wait(6000);
    expect(sent()).toEqual(['a']);
    const id = post.mock.calls[0][1].client_event_id;

    start();
    events.setEventOwner(null);
    await wait(6000);
    expect(post.mock.calls[0][1].client_event_id).toBe(id);
    expect(post).toHaveBeenCalledTimes(1);
  });

  test('waits as long as the server asks, and drops only what it refuses for good', async () => {
    events.setEventOwner(null);
    post.mockRejectedValueOnce(new client.ApiError('', 429, 'RATE_LIMITED', null, null, 30));
    events.record('/api/events', { event_type: 'a' });
    await wait(6000);
    await wait(20_000);
    expect(post).toHaveBeenCalledTimes(1);
    jest.spyOn(console, 'warn').mockImplementation();
    post.mockRejectedValueOnce(new client.ApiError('', 404));
    events.record('/api/events', { event_type: 'b' });
    await wait(20_000);
    expect(sent()).toEqual(['a', 'a', 'b']);
  });

  test('never sends the events of one account in the name of another', async () => {
    events.setEventOwner('anna');
    events.record('/api/events', { event_type: 'a' });
    events.setEventOwner('ben');
    events.record('/api/events', { event_type: 'b' });
    await wait(6000);
    expect(sent()).toEqual(['b']);
    events.setEventOwner('anna');
    await wait(6000);
    expect(sent()).toEqual(['b', 'a']);
  });
});

describe('watching', () => {
  const clock = { time: 0, duration: 8 };
  const play = (it: InstanceType<typeof WatchModule.Watch>, ms: number, playing = true) => {
    for (let at = 0; at < ms; at += 250) {
      jest.advanceTimersByTime(250);
      it.tick(playing);
    }
  };
  const all = async () => {
    await wait(6000);
    return post.mock.calls.map(([path, body]) => ({ path, ...body }));
  };
  beforeEach(() => events.setEventOwner(null));

  test('a reel left after four seconds: impression, view, skip', async () => {
    const it = new watch.Watch(aReel('p1'), { index: 2 }, clock);
    play(it, 4000);
    play(it, 5000, false);
    it.leave('skip');
    expect(await all()).toMatchObject([
      { event_type: 'impression', post_id: 'p1', source: 'reels', recommendation_impression_id: 'imp-p1', context: { index: 2, position: 0 } },
      { path: '/api/posts/p1/view', watch_ms: 3000, completed: false, recommendation_impression_id: 'imp-p1' },
      { event_type: 'skip', watch_ms: 4000, duration_ms: 8000, watch_ratio: 0.5, navigation_reason: 'skip', context: { qualified_view_sent: true } },
    ]);
  });

  test('a short reel seen to the end is a view; its loops are one replay', async () => {
    const it = new watch.Watch(aReel('p2'), { index: 0, packId: 'k' }, clock);
    play(it, 1000);
    it.complete();
    play(it, 9000);
    it.complete();
    it.complete();
    it.leave('skip');
    expect((await all()).map((event) => [event.event_type ?? 'view', event.source, event.pack_id])).toEqual([
      ['impression', 'pack', 'k'], ['view', 'pack', 'k'], ['complete', 'pack', 'k'], ['replay', 'pack', 'k'],
    ]);
  });

  test('a reel that never ran is no skip', async () => {
    const it = new watch.Watch(aReel('p3'), { index: 0 }, clock);
    play(it, 2000, false);
    it.leave('skip');
    expect((await all()).map((event) => event.event_type)).toEqual(['impression']);
  });

  test('the background parks the skip: sent only when the app never came back', async () => {
    const it = new watch.Watch(aReel('p4'), { index: 0 }, clock);
    play(it, 1000);
    it.park();
    expect((await all()).map((event) => event.event_type)).toEqual(['impression']);
    it.resume();
    play(it, 1000);
    it.park();
    await wait(0);

    start();
    events.setEventOwner(null);
    await wait(6000);
    expect(post.mock.calls.map(([, body]) => [body.event_type, body.navigation_reason, body.watch_ms])).toEqual([['skip', 'background', 2000]]);
  });
});
