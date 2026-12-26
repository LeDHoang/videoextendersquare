import type { FlashListRef } from '@shopify/flash-list';
import { NetworkStateType, useNetworkState } from 'expo-network';
import { useIsFocused } from 'expo-router';
import { useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react';
import { AppState } from 'react-native';

import type { GridItem } from '@/features/explore/feedItems';
import { trackPack } from '@/features/explore/trackPack';
import { choosePlaying, clipOf, createPlayingStore, type OnScreen } from '@/features/explore/previews';
import { useReduceMotion } from '@/ui';

// No scroll event for this long: the list stands still.
const STILL_MS = 140;

/** How many clips may play at once on a page that is open. */
export function usePreviewLimit(isOpen: boolean): number {
  const reduceMotion = useReduceMotion();
  const { type } = useNetworkState();
  return !isOpen || reduceMotion ? 0 : type === NetworkStateType.CELLULAR ? 1 : 2;
}

/** Plays the clips nearest the middle of a grid that stands still, and counts the packs that were seen. */
export function usePreviews(list: RefObject<FlashListRef<GridItem> | null>, items: GridItem[], source: string) {
  const [playing] = useState(createPlayingStore);
  const isFocused = useIsFocused();
  const [isActive, setActive] = useState(AppState.currentState !== 'background');
  useEffect(() => {
    const change = AppState.addEventListener('change', (state) => setActive(state === 'active'));
    return () => change.remove();
  }, []);
  const isOpen = isFocused && isActive;
  const limit = usePreviewLimit(isOpen);

  const seen = useRef(new Set<string>());
  const settle = () => {
    const grid = list.current;
    if (!grid || !isOpen || !items.length) return playing.set(new Set());
    const { height } = grid.getWindowSize();
    const offset = grid.getAbsoluteLastScrollOffset() - grid.getFirstItemOffset();
    const { startIndex, endIndex } = grid.computeVisibleIndices();
    const tiles: OnScreen[] = [];
    items.slice(Math.max(0, startIndex), endIndex + 1).forEach((item, index) => {
      const place = grid.getLayout(Math.max(0, startIndex) + index);
      if (!place) return;
      const top = place.y - offset;
      const share = (Math.min(height, top + place.height) - Math.max(0, top)) / place.height;
      if (item.kind === 'pack' && share >= 0.35 && !seen.current.has(item.key)) {
        seen.current.add(item.key);
        trackPack('pack_impression', item.pack.id, source);
      }
      if (item.kind === 'reel' && clipOf(item.post)) tiles.push({ key: item.key, share, distance: Math.abs(top + place.height / 2 - height / 2) });
    });
    playing.set(choosePlaying(tiles, playing.get(), limit));
  };

  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onScroll = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(settle, STILL_MS);
  };
  const settleNow = useEffectEvent(settle);
  useEffect(() => {
    // The cells take their place after the first draw.
    if (limit) timer.current = setTimeout(settleNow, STILL_MS);
    else settleNow();
    return () => clearTimeout(timer.current);
  }, [items, limit, isOpen]);
  return { playing, onScroll };
}
