import { ApiError } from '@/api/client';

import { retryDelay, startLive, type LiveStatus } from './live';

type Attempt = { cursor: number; onOpen: () => void; onEvent: (event: string) => void; signal: AbortSignal; end: () => void; fail: () => void };

function setup(check: (missed: boolean) => Promise<number> = async () => 5) {
  const attempts: Attempt[] = [];
  const events: string[] = [];
  const statuses: LiveStatus[] = [];
  const checked = jest.fn(check);
  const stop = startLive<string>({
    check: checked,
    stream: (cursor, on) => new Promise((resolve, reject) => {
      on.signal.addEventListener('abort', () => reject(new Error('aborted')));
      attempts.push({ cursor, ...on, end: resolve, fail: () => reject(new TypeError('Network request failed')) });
    }),
    onEvent: (event) => events.push(event),
    onStatus: (status) => statuses.push(status),
  });
  return { attempts, events, statuses, checked, stop, last: () => attempts[attempts.length - 1]! };
}

const pass = (ms: number) => jest.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Math, 'random').mockReturnValue(1);
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

test('checks first, then streams from the cursor the check returned', async () => {
  const { attempts, events, statuses, stop } = setup();
  await pass(0);
  expect(attempts.map((attempt) => attempt.cursor)).toEqual([5]);
  attempts[0]!.onOpen();
  attempts[0]!.onEvent('message.created');
  expect(events).toEqual(['message.created']);
  expect(statuses).toEqual(['live']);
  stop();
});

test('waits longer after each failure, up to 30 seconds, and starts over once a stream has worked', async () => {
  const { attempts, last, stop } = setup();
  await pass(0);
  for (const wait of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    const before = attempts.length;
    last().fail();
    await pass(wait - 1);
    expect(attempts).toHaveLength(before);
    await pass(1);
    expect(attempts).toHaveLength(before + 1);
  }
  last().onOpen();
  await pass(5_000);
  last().end();
  const before = attempts.length;
  await pass(1_000);
  expect(attempts).toHaveLength(before + 1);
  stop();
});

test('the wait is spread over the whole interval', () => {
  jest.mocked(Math.random).mockReturnValue(0.25);
  expect(retryDelay(0)).toBe(250);
  expect(retryDelay(20)).toBe(7_500);
});

test('without a connection the check keeps polling, and the stream opens when it returns', async () => {
  let offline = true;
  const { attempts, checked, stop } = setup(async () => {
    if (offline) throw new TypeError('Network request failed');
    return 9;
  });
  await pass(60_000);
  expect(attempts).toHaveLength(0);
  expect(checked.mock.calls.length).toBeGreaterThan(3);
  offline = false;
  await pass(30_000);
  expect(attempts.map((attempt) => attempt.cursor)).toEqual([9]);
  stop();
});

test('checks once a minute beside a healthy stream, and not after it ended', async () => {
  const { checked, last, stop } = setup();
  await pass(0);
  last().onOpen();
  await pass(180_000);
  expect(checked).toHaveBeenCalledTimes(4);
  stop();
  await pass(180_000);
  expect(checked).toHaveBeenCalledTimes(4);
});

test('says when events may have been missed: at the start and after a stream, not at a minute check or a repeated try', async () => {
  const { checked, last, stop } = setup();
  await pass(0);
  last().fail();
  await pass(2_000);
  last().onOpen();
  await pass(60_000);
  last().end();
  await pass(1_000);
  expect(checked.mock.calls).toEqual([[true], [false], [false], [true]]);
  stop();
});

test('stopping closes the stream and nothing starts again', async () => {
  const { attempts, last, stop } = setup();
  await pass(0);
  last().onOpen();
  stop();
  expect(last().signal.aborted).toBe(true);
  await pass(600_000);
  expect(attempts).toHaveLength(1);
});

test('stopping during a wait or a check starts nothing', async () => {
  const waiting = setup(async () => { throw new TypeError('Network request failed'); });
  await pass(0);
  waiting.stop();
  await pass(600_000);
  expect(waiting.checked).toHaveBeenCalledTimes(1);

  let answer!: (cursor: number) => void;
  const checking = setup(() => new Promise((resolve) => { answer = resolve; }));
  checking.stop();
  answer(1);
  await pass(600_000);
  expect(checking.attempts).toHaveLength(0);
});

test('a signed-out answer ends the loop; a busy server does not', async () => {
  const signedOut = setup(async () => { throw new ApiError('Sign in', 401, 'AUTH_REQUIRED'); });
  await pass(600_000);
  expect(signedOut.checked).toHaveBeenCalledTimes(1);

  const busy = setup(async () => { throw new ApiError('Slow down', 429, 'RATE_LIMITED'); });
  await pass(60_000);
  expect(busy.checked.mock.calls.length).toBeGreaterThan(3);
  busy.stop();
});
