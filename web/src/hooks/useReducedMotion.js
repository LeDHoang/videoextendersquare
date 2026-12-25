import { useSyncExternalStore } from 'react';

const query = () => window.matchMedia?.('(prefers-reduced-motion: reduce)');

function subscribe(onChange) {
  const media = query();
  media?.addEventListener?.('change', onChange);
  return () => media?.removeEventListener?.('change', onChange);
}

/** The reader's reduced-motion setting, live: it changes when they switch it with the page open. */
export default function useReducedMotion() {
  return useSyncExternalStore(subscribe, () => Boolean(query()?.matches), () => false);
}
