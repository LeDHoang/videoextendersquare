import { RVEngagedIndicesTrackerImpl } from '@shopify/flash-list/dist/recyclerview/helpers/EngagedIndicesTracker';
import { RVMasonryLayoutManagerImpl } from '@shopify/flash-list/dist/recyclerview/layout-managers/MasonryLayoutManager';

import { HALF_GAP, columnCount, drawDistance, tileHeight } from '@/features/explore/gridLayout';

test('columns follow the width', () => {
  expect([360, 599, 600, 834, 1366].map(columnCount)).toEqual([2, 2, 2, 3, 4]);
});

test('a tile keeps the shape of its post, within limits', () => {
  expect(tileHeight(180, 0.75)).toBe(240);
  expect(tileHeight(180, 0.25)).toBe(320);
  expect(tileHeight(160, 3.5)).toBe(90);
  expect(tileHeight(180, null)).toBe(180);
});

/** Tiles that FlashList leaves out although a part of them is on screen, over a slow scroll through the grid. */
function vanished(distance: number): number {
  const width = 390;
  const height = 700;
  const column = width / 2;
  // One 9:16 post, then a run of 16:9 ones beside it: the worst order for the search.
  const heights = Array.from({ length: 200 }, (_, index) => tileHeight(column - 2 * HALF_GAP, index % 5 ? 16 / 9 : 9 / 16) + 2 * HALF_GAP);
  const layout = new RVMasonryLayoutManagerImpl({
    windowSize: { width, height },
    horizontal: false,
    maxColumns: 2,
    optimizeItemArrangement: true,
    getItemType: () => 'reel',
    overrideItemLayout: () => {},
  });
  layout.modifyLayout(
    heights.map((tall, index) => ({ index, dimensions: { width: column, height: tall } })),
    heights.length,
  );
  const tracker = new RVEngagedIndicesTrackerImpl();
  tracker.enableOffsetProjection = false;
  tracker.drawDistance = distance;
  let count = 0;
  for (let offset = 0; offset < layout.getLayoutSize().height - height; offset += 20) {
    tracker.updateScrollOffset(offset, { x: 0, y: 1 }, layout);
    const drawn = new Set(tracker.getEngagedIndices());
    heights.forEach((tall, index) => {
      const { y } = layout.getLayout(index);
      if (y < offset + height && y + tall > offset && !drawn.has(index)) count += 1;
    });
  }
  return count;
}

test('no tile vanishes while it is on screen', () => {
  expect(vanished(0)).toBeGreaterThan(0);
  expect(vanished(drawDistance(390 / 2 - 2 * HALF_GAP))).toBe(0);
});
