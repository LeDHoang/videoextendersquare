import { useSyncExternalStore } from 'react';
import { AccessibilityInfo } from 'react-native';

let reduce = false;
const listeners = new Set<() => void>();

function set(next: boolean) {
  if (next === reduce) return;
  reduce = next;
  listeners.forEach((listener) => listener());
}
AccessibilityInfo.isReduceMotionEnabled().then(set, () => {});
AccessibilityInfo.addEventListener('reduceMotionChanged', set);

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The phone's Reduce Motion setting, also when it changes while the app runs. Movement becomes a fade; nothing plays by itself. */
export function useReduceMotion() {
  return useSyncExternalStore(subscribe, () => reduce, () => false);
}
