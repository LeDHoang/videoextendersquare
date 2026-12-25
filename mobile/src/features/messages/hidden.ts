import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';

const KEY = 'echo.messages.hidden';
const KEEP = 500;

/** Messages the person has reported. They do not see them again on this device. */
let hidden: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function show(ids: Iterable<string>) {
  hidden = new Set(ids);
  listeners.forEach((listener) => listener());
}

const loaded = AsyncStorage.getItem(KEY).then((stored) => show([...(stored ? (JSON.parse(stored) as string[]) : []), ...hidden])).catch(() => {});

export function hideMessage(id: string): void {
  show([...hidden, id]);
  void loaded.then(() => AsyncStorage.setItem(KEY, JSON.stringify([...hidden].slice(-KEEP)))).catch(() => {});
}

/** The account is deleted: nothing of it stays. */
export function forgetHidden(): void {
  show([]);
  void loaded.then(() => AsyncStorage.removeItem(KEY)).catch(() => {});
}

export function useHidden(): ReadonlySet<string> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => hidden,
    () => hidden,
  );
}
