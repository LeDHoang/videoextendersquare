import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';

/** How the viewer wants reels to play. Kept on the phone, shared by the feed and Look around. */
export type PlayerSettings = {
  muted: boolean;
  /** Go on to the next reel at the end; off: play the reel again. */
  auto: boolean;
  captions: boolean;
  /** Look around follows the phone's own turns (gyroscope). */
  motion: boolean;
};

const KEY = 'echo.player';

// Muted until the viewer asks for sound: an app that plays video cannot see the phone's silent switch.
let settings: PlayerSettings = { muted: true, auto: true, captions: true, motion: true };
const listeners = new Set<() => void>();

function show(next: PlayerSettings) {
  settings = next;
  listeners.forEach((listener) => listener());
}

AsyncStorage.getItem(KEY)
  .then((saved) => saved && show({ ...settings, ...JSON.parse(saved) }))
  .catch(() => {});

export function setPlayerSettings(change: Partial<PlayerSettings>) {
  show({ ...settings, ...change });
  AsyncStorage.setItem(KEY, JSON.stringify(settings)).catch(() => {});
}

export function usePlayerSettings(): PlayerSettings {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => settings,
    () => settings,
  );
}
