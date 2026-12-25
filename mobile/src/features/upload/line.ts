import { addNetworkStateListener, getNetworkStateAsync, type NetworkState } from 'expo-network';
import { AppState } from 'react-native';

import { isCut } from './errors';

// The way to the server: whether there is one, and when to try again after a cut.

/** ok: things move. weak: several tries in a row failed. offline: the phone has no connection. */
export type LineState = 'ok' | 'weak' | 'offline';

export const WAIT = { firstMs: 1000, maxMs: 30_000, weakAfter: 4 };

let connected = true;
let state: LineState = 'ok';
const listeners = new Set<() => void>();
const wakers = new Set<() => void>();

function show(next: LineState) {
  if (next === state) return;
  state = next;
  listeners.forEach((listener) => listener());
}

const wake = () => [...wakers].forEach((waker) => waker());

function onNetwork({ isConnected }: NetworkState) {
  const now = isConnected !== false;
  if (now === connected) return;
  connected = now;
  show(now ? 'ok' : 'offline');
  wake();
}

/** Watches the network and the app. Returns the stop function. */
export function watchLine(): () => void {
  const network = addNetworkStateListener(onNetwork);
  getNetworkStateAsync().then(onNetwork, () => {});
  const app = AppState.addEventListener('change', (next) => {
    if (next === 'active') tryNow();
  });
  return () => {
    network.remove();
    app.remove();
  };
}

export const line = {
  state: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
};

const free = () => connected && AppState.currentState !== 'background';

/** Resolves after `ms`, or at the next change of the network or the app. */
export function pause(ms: number | null, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = ms === null ? undefined : setTimeout(done, ms);
    function end() {
      clearTimeout(timer);
      wakers.delete(done);
      signal.removeEventListener('abort', stop);
    }
    function done() {
      end();
      resolve();
    }
    function stop() {
      end();
      reject(signal.reason);
    }
    if (signal.aborted) return stop();
    wakers.add(done);
    signal.addEventListener('abort', stop);
  });
}

/** Waits until the phone is online and the app is in front. True when it had to wait. */
export async function whenFree(signal: AbortSignal): Promise<boolean> {
  const waits = !free();
  while (!free()) await pause(null, signal);
  return waits;
}

/** Waits after the `cuts`-th failure in a row. True when the phone was offline or the app was away: that failure does not count. */
export async function afterCut(cuts: number, signal: AbortSignal): Promise<boolean> {
  if (await whenFree(signal)) return true;
  if (cuts >= WAIT.weakAfter) show('weak');
  await pause(Math.min(WAIT.maxMs, WAIT.firstMs * 2 ** (cuts - 1)), signal);
  return false;
}

/**
 * Repeats `work` until the server answers it. There is no limit: a connection can be away for hours.
 * `quiet`: an answer does not mean that the line is good again.
 */
export async function steady<T>(work: () => Promise<T>, signal: AbortSignal, quiet = false): Promise<T> {
  for (let cuts = 0; ; ) {
    signal.throwIfAborted();
    try {
      const answer = await work();
      if (!quiet) moved();
      return answer;
    } catch (error) {
      signal.throwIfAborted();
      if (!isCut(error)) throw error;
      cuts = (await afterCut(cuts + 1, signal)) ? 0 : cuts + 1;
    }
  }
}

/** Something arrived. */
export function moved(): void {
  if (connected) show('ok');
}

/** Tries now, and asks the phone again: it does not tell of every change of the network. */
export function tryNow(): void {
  getNetworkStateAsync().then(onNetwork, () => {});
  wake();
}
