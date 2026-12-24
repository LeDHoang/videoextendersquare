import { createSseParser, type SseEvent } from './sse';

// The server sends a keep-alive every 15 seconds. Longer silence means that the connection is dead,
// and the phone's fetch has no time limit of its own.
const SILENCE_MS = 40_000;

type Listener = {
  onOpen: () => void;
  onEvent: (event: SseEvent) => void;
  signal: AbortSignal;
};

/**
 * Reads a server-sent event stream until it ends. React Native has no EventSource; its fetch streams,
 * and so does the browser's, so the simulation runs this same code.
 */
export async function readEventStream(url: string, init: RequestInit, { onOpen, onEvent, signal }: Listener): Promise<void> {
  // The request ends only through its signal: cancelling the reader leaves the connection open on iOS.
  const request = new AbortController();
  const stop = () => request.abort();
  let silence = setTimeout(stop, SILENCE_MS);
  signal.addEventListener('abort', stop);
  try {
    const response = await fetch(url, { ...init, signal: request.signal });
    if (!response.ok || !response.body) throw new Error(`Live updates answered ${response.status}`);
    onOpen();
    const feed = createSseParser(onEvent);
    const reader = response.body.getReader();
    const text = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      clearTimeout(silence);
      silence = setTimeout(stop, SILENCE_MS);
      feed(text.decode(value, { stream: true }));
    }
  } finally {
    clearTimeout(silence);
    signal.removeEventListener('abort', stop);
    stop();
  }
}
