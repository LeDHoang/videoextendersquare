import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useRouter, useScrollToTop } from 'expo-router';
import { useRef, type ReactElement } from 'react';
import { ActivityIndicator, View, useWindowDimensions } from 'react-native';

import type { GridItem } from '@/features/explore/feedItems';
import { HALF_GAP, columnCount, drawDistance, tileHeight } from '@/features/explore/gridLayout';
import { PackTile, ReelTile } from '@/features/explore/Tile';
import type { PagedList } from '@/features/explore/usePagedList';
import { usePreviews } from '@/features/explore/usePreviews';
import { useTileMenu } from '@/features/explore/useTileMenu';
import { useTheme } from '@/theme';
import { ErrorState, Loading, Notice, Refresh, Skeleton, errorText, useBottomInset } from '@/ui';

/** The page's margin, less the half gap that every cell brings. */
const SIDE = 16 - HALF_GAP;

/** Grids use the whole width of a tablet: pass it to `Screen`. */
export const FULL_WIDTH = { maxWidth: '100%' } as const;

type GridProps = {
  list: Pick<PagedList<unknown>, 'pages' | 'error' | 'loadingMore' | 'loadMore' | 'refreshing' | 'refresh' | 'retry' | 'retrying'>;
  items: GridItem[];
  /** Scrolls away with the tiles. It brings its own side margins of 16. */
  header?: ReactElement | null;
  /** Shown when the server has nothing. */
  empty: ReactElement;
  errorTitle: string;
  /** Where the player goes on from: the web's query parameters on `/reels/<id>`. */
  from?: { tag?: string; location?: string; author?: string };
  /** For the statistics of the packs. */
  source: 'explore' | 'tag_explore' | 'location_explore' | 'profile_packs' | 'saved_packs';
  hideCreator?: boolean;
  /** What a pull does beside loading this list again. */
  onRefresh?: () => void;
};

/** Reels and Reel Packs as tiles in columns, with everything a list needs: loading, empty, error, more, refresh. */
export function Grid({ list, items, header, empty, errorTitle, from, source, hideCreator, onRefresh }: GridProps) {
  const router = useRouter();
  const { width: windowWidth } = useWindowDimensions();
  const { color } = useTheme();
  const bottom = useBottomInset();
  const ref = useRef<FlashListRef<GridItem>>(null);
  useScrollToTop(useRef({ scrollToTop: () => ref.current?.scrollToOffset({ offset: 0, animated: true }) }));
  const { playing, onScroll } = usePreviews(ref, items, source);
  const { openMenu, menu } = useTileMenu(hideCreator);

  const columns = columnCount(windowWidth);
  const width = (windowWidth - 2 * SIDE) / columns - 2 * HALF_GAP;

  const renderItem = ({ item }: { item: GridItem }) => {
    const frame = { width, hideCreator, onMenu: () => openMenu(item) };
    return (
      <View style={{ padding: HALF_GAP }}>
        {item.kind === 'pack' ? (
          <PackTile {...frame} height={tileHeight(width, 1)} pack={item.pack} onOpen={() => router.push({ pathname: '/packs/[packId]', params: { packId: item.pack.id } })} />
        ) : (
          <ReelTile
            {...frame}
            height={tileHeight(width, item.post.aspect)}
            post={item.post}
            playing={playing}
            onOpen={() => router.push({ pathname: '/reels/[postId]', params: { postId: item.post.post_id, ...from } })}
          />
        )}
      </View>
    );
  };

  const nothing = list.pages ? (
    empty
  ) : list.error ? (
    <ErrorState title={errorTitle} error={list.error} onRetry={list.retry} retrying={list.retrying} />
  ) : (
    <GridSkeleton columns={columns} width={width} />
  );
  const footer = !list.pages ? null : list.error ? (
    <Notice tone="warn" action={{ label: 'Try again', onPress: list.retry }} style={{ margin: 16 }}>
      {errorText(list.error)}
    </Notice>
  ) : list.loadingMore ? (
    <ActivityIndicator accessibilityLabel="Loading more" color={color.accent} style={{ margin: 24 }} />
  ) : null;

  return (
    <>
      <FlashList
        ref={ref}
        data={items}
        renderItem={renderItem}
        keyExtractor={(item) => item.key}
        getItemType={(item) => item.kind}
        masonry
        numColumns={columns}
        drawDistance={drawDistance(width)}
        // It would scroll after the old first tile when a refresh puts new ones above it.
        maintainVisibleContentPosition={{ disabled: true }}
        onEndReached={list.loadMore}
        onEndReachedThreshold={1.5}
        onScroll={onScroll}
        ListHeaderComponent={header}
        // The header reaches the edges of the screen.
        ListHeaderComponentStyle={{ marginHorizontal: -SIDE, marginBottom: 12 }}
        ListEmptyComponent={nothing}
        ListFooterComponent={footer}
        refreshControl={
          <Refresh
            refreshing={list.refreshing}
            onRefresh={() => {
              list.refresh();
              onRefresh?.();
            }}
          />
        }
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingHorizontal: SIDE, paddingBottom: bottom + 24 }}
      />
      {menu}
    </>
  );
}

const SHAPES = [9 / 16, 1, 16 / 9, 9 / 16, 4 / 5, 1, 1, 9 / 16];

function GridSkeleton({ columns, width }: { columns: number; width: number }) {
  return (
    <Loading label="Loading reels" style={{ flexDirection: 'row' }}>
      {Array.from({ length: columns }, (_, column) => (
        <View key={column} style={{ padding: HALF_GAP, gap: 2 * HALF_GAP }}>
          {SHAPES.filter((_shape, index) => index % columns === column).map((shape, index) => (
            <Skeleton key={index} width={width} height={tileHeight(width, shape)} />
          ))}
        </View>
      ))}
    </Loading>
  );
}
