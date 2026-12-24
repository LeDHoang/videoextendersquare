/** Half of the space between two tiles: every cell carries it as padding, because FlashList has no gap. */
export const HALF_GAP = 4;

const TALLEST = 9 / 16;
const WIDEST = 16 / 9;

/** Two columns on a phone, up to four on a tablet. */
export function columnCount(width: number): number {
  return width < 600 ? 2 : Math.min(4, Math.floor(width / 240));
}

export function tileHeight(width: number, aspect: number | null | undefined): number {
  return Math.round(width / Math.min(WIDEST, Math.max(TALLEST, aspect || 1)));
}

/**
 * FlashList finds the first cell to draw with a binary search over the cells' lower edges, which are not in order in a
 * masonry: a tall tile could vanish while its lower part is still on screen. It cannot when the cells behind the
 * scroll, 0.6 of this distance, cover the difference between the tallest and the shortest tile.
 */
export function drawDistance(tileWidth: number): number {
  return Math.ceil((tileHeight(tileWidth, TALLEST) - tileHeight(tileWidth, WIDEST)) / 0.6);
}
