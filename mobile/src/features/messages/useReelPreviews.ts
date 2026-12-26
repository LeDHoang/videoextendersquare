import { useEffect, useState } from 'react';

import { clipOf, createPlayingStore } from '@/features/explore/previews';
import { usePreviewLimit } from '@/features/explore/usePreviews';

import type { ThreadItem } from './display';

/** Of the reels on screen the newest play, as many as may play at once. */
export function createReelPreviews() {
  const playing = createPlayingStore();
  let seen: string[] = [];
  let limit = 0;
  const settle = () => playing.set(new Set(seen.slice(0, limit)));
  return {
    playing,
    setLimit(next: number) {
      limit = next;
      settle();
    },
    /** For the list, which names its rows from the newest on. */
    onViewableItemsChanged({ viewableItems }: { viewableItems: { item: ThreadItem }[] }) {
      seen = viewableItems.flatMap(({ item: { key, message } }) => (message.kind === 'reel' && message.post && clipOf(message.post) ? [key] : []));
      settle();
    },
  };
}

/** Plays the reels of a conversation that are on screen, silent, while it is open. */
export function useReelPreviews(isOpen: boolean) {
  const [previews] = useState(createReelPreviews);
  const limit = usePreviewLimit(isOpen);
  useEffect(() => previews.setLimit(limit), [previews, limit]);
  return previews;
}

/** Most of a message is on screen, and the list is not flying past. */
export const MOSTLY_SEEN = { itemVisiblePercentThreshold: 60, minimumViewTime: 140 };
