import { useSyncExternalStore } from 'react';

/** Where a reel is, in seconds. Outside React, so that four ticks a second draw only what shows them. */
export class Clock {
  time = 0;
  duration = 0;
  /** Whether the reel moves right now: not paused, and not waiting for data. */
  running = false;
  private listeners = new Set<() => void>();

  set(time: number, duration: number) {
    this.time = Number.isFinite(time) ? time : 0;
    this.duration = Number.isFinite(duration) ? duration : 0;
    this.listeners.forEach((listener) => listener());
  }

  run(running: boolean) {
    this.running = running;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
}

/** Renders again only when `read` gives another value. */
export function useClock<T extends string | number | null>(clock: Clock, read: (clock: Clock) => T): T {
  return useSyncExternalStore(clock.subscribe, () => read(clock), () => read(clock));
}
