/** The reel on screen. `id` is null on the last page, which is no reel. */
export type At = { index: number; id: string | null };

/**
 * Where the pager stands after the list changed. It follows its reel when rows above went away; when that reel itself
 * left (blocked, reported, not interested) the next one takes its place.
 */
export function follow(at: At, ids: string[]): At {
  const found = at.id === null ? -1 : ids.indexOf(at.id);
  const index = found >= 0 ? found : Math.min(at.index, ids.length);
  return { index, id: ids[index] ?? null };
}

/**
 * The reels that hold a player: the one on screen, and its neighbours once that one runs, so they do not compete for the
 * network. A neighbour that has one keeps it. Never more than three: a phone has few decoders.
 */
export function toLoad(before: string[], ids: string[], index: number, settled: boolean, focused: boolean): string[] {
  if (!focused) return before.filter((id) => id === ids[index]);
  return ids.slice(Math.max(0, index - 1), index + 2).filter((id) => id === ids[index] || settled || before.includes(id));
}
