import type { SseEvent } from './sse';
import { readEventStream } from './stream';

const encoder = new TextEncoder();

/** A server's side of one streaming response. */
function openResponse(status = 200) {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const signals: AbortSignal[] = [];
  globalThis.fetch = jest.fn(async (_url: string, init: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => { body = controller; } });
    init.signal!.addEventListener('abort', () => { try { body.error(new Error('aborted')); } catch { /* already closed */ } });
    signals.push(init.signal!);
    return { ok: status < 400, status, body: stream } as unknown as Response;
  }) as unknown as typeof fetch;
  return { send: (text: string) => body.enqueue(encoder.encode(text)), end: () => body.close(), signals };
}

const realFetch = globalThis.fetch;
beforeEach(() => jest.useFakeTimers());
afterEach(() => { jest.useRealTimers(); globalThis.fetch = realFetch; });

function listen() {
  const events: SseEvent[] = [];
  const caller = new AbortController();
  const onOpen = jest.fn();
  const ended = readEventStream('http://server/events', { headers: { Cookie: 'echo_session=x' } }, {
    onOpen, onEvent: (event) => events.push(event), signal: caller.signal,
  }).then(() => 'ended', () => 'failed');
  return { events, caller, onOpen, ended };
}

test('delivers events until the server ends the stream, then closes the request', async () => {
  const server = openResponse();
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
  const server = openResponse();
  const { caller, ended } = listen();
  await jest.advanceTimersByTimeAsync(0);
  caller.abort();
  expect(await ended).toBe('failed');
  expect(server.signals[0]!.aborted).toBe(true);
});

test('keep-alives hold the stream open; 40 seconds of silence end it', async () => {
  const server = openResponse();
  const { ended } = listen();
  await jest.advanceTimersByTimeAsync(39_000);
  server.send(': keep-alive\n\n');
  await jest.advanceTimersByTimeAsync(39_000);
  expect(server.signals[0]!.aborted).toBe(false);
  await jest.advanceTimersByTimeAsync(1_000);
  expect(await ended).toBe('failed');
});

test('a refusal is a failure, not an open stream', async () => {
  openResponse(429);
  const { onOpen, ended } = listen();
  expect(await ended).toBe('failed');
  expect(onOpen).not.toHaveBeenCalled();
});
