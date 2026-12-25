import { ApiError } from '@/api/client';

const CHECK_EVERY_MS = 60_000;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 30_000;
// A stream that lasted this long worked: the next attempt starts from the shortest wait again.
const HEALTHY_MS = 5_000;

export type LiveStatus = 'connecting' | 'live';

export type LiveOptions<Event> = {
  /**
   * One cheap request: catch up and return the newest event id. Throws without a connection.
   * `missed` is true when events may have passed unseen: at the start, and after a stream has ended.
   */
  check: (missed: boolean) => Promise<number>;
  /** Read events after `cursor` until the stream ends. */
  stream: (cursor: number, on: { onOpen: () => void; onEvent: (event: Event) => void; signal: AbortSignal }) => Promise<void>;
  onEvent: (event: Event) => void;
  onStatus: (status: LiveStatus) => void;
};

/** Worth another try: no connection, a busy server, or a server error. Everything else is an answer. */
export function isTemporary(error: unknown): boolean {
  return !(error instanceof ApiError) || !error.status || error.status === 408 || error.status === 429 || error.status >= 500;
}

/** A wait that doubles with each failure, spread out so that phones do not all return at the same moment. */
export function retryDelay(failures: number): number {
  return Math.random() * Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** failures);
}

/**
 * Keeps the app up to date until the returned function is called: check, then stream, and again after a wait.
 * `check` runs at every attempt and once a minute beside a healthy stream, so it is also the fallback when no
 * stream can be opened, and it finds an event that the stream did not deliver.
 */
export function startLive<Event>({ check, stream, onEvent, onStatus }: LiveOptions<Event>): () => void {
  const stopped = new AbortController();
  let wake = () => {};

  const sleep = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    wake = () => { clearTimeout(timer); resolve(); };
  });

  const run = async () => {
    let failures = 0;
    let missed = true;
    while (!stopped.signal.aborted) {
      let openedAt = Infinity;
      let checking: ReturnType<typeof setInterval> | undefined;
      try {
        const cursor = await check(missed);
        missed = false;
        if (stopped.signal.aborted) return;
        await stream(cursor, {
          onOpen: () => {
            openedAt = Date.now();
            missed = true;
            checking = setInterval(() => { check(false).catch(() => {}); }, CHECK_EVERY_MS);
            onStatus('live');
          },
          onEvent,
          signal: stopped.signal,
        });
      } catch (error) {
        // Signed out, or not allowed to message: asking again cannot help.
        if (!isTemporary(error)) return;
      } finally {
        clearInterval(checking);
      }
      if (stopped.signal.aborted) return;
      onStatus('connecting');
      failures = Date.now() - openedAt >= HEALTHY_MS ? 0 : failures + 1;
      await sleep(retryDelay(failures));
    }
  };
  run();

  return () => {
    stopped.abort();
    wake();
  };
}
