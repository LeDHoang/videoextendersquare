import { ApiError, api } from '@/api/client';

import type { SseEvent } from './sse';
import { readEventStream } from './stream';

const encoder = new TextEncoder();

/** A server's side of one streaming answer. */
function openAnswer() {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const signals: AbortSignal[] = [];
  jest.spyOn(api, 'stream').mockImplementation(async (_path, { signal } = {}) => {
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => { body = controller; } });
    signal!.addEventListener('abort', () => { try { body.error(new Error('aborted')); } catch { /* already closed */ } });
    signals.push(signal!);
    return { body: stream } as Response;
  });
  return { send: (text: string) => body.enqueue(encoder.encode(text)), end: () => body.close(), signals };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

function listen() {
  const events: SseEvent[] = [];
  const caller = new AbortController();
  const onOpen = jest.fn();
  const ended = readEventStream('/api/messages/events?after=2', {
    onOpen, onEvent: (event) => events.push(event), signal: caller.signal,
  }).then(() => 'ended', () => 'failed');
  return { events, caller, onOpen, ended };
}

test('delivers events until the server ends the stream, then closes the request', async () => {
  const server = openAnswer();
  const { events, onOpen, ended } = listen();
  await jest.advanceTimersByTimeAsync(0);
  expect(onOpen).toHaveBeenCalledTimes(1);
  server.send('id: 3\nevent: message.cre');
  server.send('ated\ndata: {}\n\n');
  await jest.advanceTimersByTimeAsync(0);
  expect(events).toEqual([{ event: 'message.created', id: '3', data: '{}' }]);
  server.end();
  expect(await ended).toBe('ended');
  expect(server.signals[0]!.aborted).toBe(true);
});

test('stopping aborts the request itself', async () => {
  const server = openAnswer();
  const { caller, ended } = listen();
  await jest.advanceTimersByTimeAsync(0);
  caller.abort();
  expect(await ended).toBe('failed');
  expect(server.signals[0]!.aborted).toBe(true);
});

test('keep-alives hold the stream open; 40 seconds of silence end it', async () => {
  const server = openAnswer();
  const { ended } = listen();
  await jest.advanceTimersByTimeAsync(39_000);
  server.send(': keep-alive\n\n');
  await jest.advanceTimersByTimeAsync(39_000);
  expect(server.signals[0]!.aborted).toBe(false);
  await jest.advanceTimersByTimeAsync(1_000);
  expect(await ended).toBe('failed');
});

test('a refusal is a failure, not an open stream', async () => {
  jest.spyOn(api, 'stream').mockRejectedValue(new ApiError('Too many live message streams.', 429, 'RATE_LIMITED'));
  const { onOpen, ended } = listen();
  expect(await ended).toBe('failed');
  expect(onOpen).not.toHaveBeenCalled();
});
