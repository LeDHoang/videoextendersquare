import { useIsFocused } from 'expo-router';
import { useCallback, useEffect, useImperativeHandle, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { AccessibilityInfo, AppState, FlatList, Platform, StyleSheet, View, type ListViewToken } from 'react-native';
import { useSession } from '@/session';
import { useTheme } from '@/theme';
import { ErrorState, Loading, Refresh, useReduceMotion } from '@/ui';
import { setEventOwner } from './events';
import type { PostedReel, useReelFeed } from './feed';
import { follow, toLoad, type At } from './paging';
import { ReelPage, type Stage } from './ReelPage';
import { usePlayerSettings } from './settings';
import { usePack } from './usePack';
import { useReelWindows } from './useReelWindows';

export type PagerHandle = { toTop: () => void };

type PagerProps = {
  ref?: Ref<PagerHandle>;
  feed: ReturnType<typeof useReelFeed>;
  room: { width: number; height: number };
  /** Remembers the reel on screen while the pager is away. */
  place: { get: () => string | null; set: (postId: string | null) => void };
  /** Seconds to start the first reel at. */
  start?: number;
  bottomInset: number;
  packId?: string;
  /** The page after the last reel. */
  end: ReactNode;
};

/** A neighbour gets its player when the reel on screen runs, or after this long. */
const SETTLE_MS = 1500;
const MORE_AT = 5;

const watchApp = (listener: () => void) => {
  const change = AppState.addEventListener('change', listener);
  return () => change.remove();
};
/** Also true while a call banner or the control centre lies over the app: the reel stays on screen then. */
const useAppOpen = () => useSyncExternalStore(watchApp, () => AppState.currentState !== 'background', () => true);

function useScreenReader(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    // A browser does not tell, and react-native-web then answers yes.
    if (Platform.OS === 'web') return;
    AccessibilityInfo.isScreenReaderEnabled().then(setOn, () => {});
    const change = AccessibilityInfo.addEventListener('screenReaderChanged', setOn);
    return () => change.remove();
  }, []);
  return on;
}

type Row = { key: string; reel: PostedReel | null };
const END: Row = { key: 'end', reel: null };

/** One reel a screen. Only the one on screen plays. */
export function Pager({ ref, feed, room, place, start = 0, bottomInset, packId, end }: PagerProps) {
  const { color } = useTheme();
  const focused = useIsFocused();
  const open = useAppOpen();
  const still = useReduceMotion();
  const reading = useScreenReader();
  const { auto } = usePlayerSettings();
  const { user, status } = useSession();
  const { reels, query, restart } = feed;
  const ids = reels.map((reel) => reel.post_id);
  const rows = [...reels.map((reel) => ({ key: reel.post_id, reel })), END];

  const list = useRef<FlatList<Row>>(null);
  const stage = useRef<Stage>(null);
  const offset = useRef(0);
  const reason = useRef('unload');
  const [first] = useState<At>(() => follow({ index: 0, id: place.get() }, ids));
  const [at, setAt] = useState(first);
  const now = follow(at, ids);
  if (now.index !== at.index || now.id !== at.id) setAt(now);

  const [settledId, setSettledId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<string[]>([]);
  const wanted = toLoad(loaded, ids, now.index, settledId === now.id, focused);
  if (wanted.join() !== loaded.join()) setLoaded(wanted);

  const viewer = status === 'loading' ? undefined : (user?.id ?? null);
  useEffect(() => {
    if (viewer !== undefined) setEventOwner(viewer);
  }, [viewer]);

  const { id } = now;
  useEffect(() => {
    place.set(id);
    const timer = setTimeout(() => setSettledId(id), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [place, id]);

  // The list moved under the viewer, or the screen changed its size: stay on the reel.
  const height = room.height;
  const lastHeight = useRef(height);
  useEffect(() => {
    const target = now.index * height;
    if (lastHeight.current !== height || Math.abs(offset.current - target) > height / 2) {
      list.current?.scrollToOffset({ offset: target, animated: false });
      offset.current = target;
    }
    lastHeight.current = height;
  }, [now.index, height]);

  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;
  const left = ids.length - now.index;
  useEffect(() => {
    if (hasNextPage && left <= MORE_AT && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, left, isFetching, isFetchNextPageError, fetchNextPage]);

  usePack({ packId, reel: reels[now.index] ?? null, index: now.index, count: ids.length, resumed: start > 0, stage });

  const goTo = (index: number) => {
    if (index >= 0 && index < rows.length) list.current?.scrollToOffset({ offset: index * room.height, animated: !still });
  };
  useImperativeHandle(ref, () => ({ toTop: () => (now.index ? goTo(0) : restart.mutate()) }));

  const windows = useReelWindows({ reels, stage, packId, onDismiss: (action) => (reason.current = action) });
  const isLast = now.index === ids.length - 1;
  const onEnd = () => {
    if (!auto || reading || (isLast && hasNextPage)) return false;
    goTo(now.index + 1);
    return true;
  };

  const onViewable = useCallback(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    const seen = viewableItems[0];
    if (seen?.index == null) return;
    const next = { index: seen.index, id: seen.item.reel?.post_id ?? null };
    setAt((old) => {
      if (old.index !== next.index) reason.current = next.index > old.index ? 'skip' : 'manual_previous';
      return next;
    });
  }, []);
  const leaveReason = () => {
    const why = reason.current;
    reason.current = 'unload';
    return why;
  };

  return (
    <View style={StyleSheet.absoluteFill}>
      <FlatList
        ref={list}
        data={rows}
        extraData={[now, loaded, focused, open, room, windows.open, auto, query.status]}
        keyExtractor={(row) => row.key}
        renderItem={({ item: { reel }, index }) =>
          reel ? (
            <ReelPage
              reel={reel}
              index={index}
              room={room}
              current={index === now.index}
              loaded={wanted.includes(reel.post_id)}
              live={focused && open && !windows.open}
              start={reel.post_id === first.id ? start : 0}
              bottomInset={bottomInset}
              packId={packId}
              stage={index === now.index ? stage : null}
              leaveReason={leaveReason}
              onSettled={() => setSettledId(reel.post_id)}
              onEnd={onEnd}
              onStep={(step) => goTo(now.index + step)}
              onWindow={(name) => windows.show(name, reel)}
            />
          ) : (
            <View style={{ ...room, justifyContent: 'center', backgroundColor: color.bg }}>
              {isFetchNextPageError ? (
                <ErrorState error={query.error} title="The next reels did not load." onRetry={() => void fetchNextPage()} retrying={isFetching} />
              ) : hasNextPage ? (
                <Loading label="Loading more reels" />
              ) : (
                end
              )}
            </View>
          )
        }
        pagingEnabled
        decelerationRate="fast"
        showsVerticalScrollIndicator={false}
        getItemLayout={(_, index) => ({ length: height, offset: height * index, index })}
        initialScrollIndex={first.index}
        initialNumToRender={1}
        maxToRenderPerBatch={2}
        windowSize={3}
        onScroll={({ nativeEvent }) => {
          offset.current = nativeEvent.contentOffset.y;
        }}
        scrollEventThrottle={16}
        onViewableItemsChanged={onViewable}
        viewabilityConfig={VIEWABLE}
        refreshControl={packId ? undefined : <Refresh refreshing={restart.isPending} onRefresh={() => restart.mutate()} />}
        scrollsToTop={false}
      />
      {windows.element}
    </View>
  );
}
const VIEWABLE = { itemVisiblePercentThreshold: 80, minimumViewTime: 0 };
