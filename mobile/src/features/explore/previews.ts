import type { TilePost } from '@/features/explore/feedItems';

/** The short clip of a video, or null. Without a copy the server sends the full original here, and a grid never plays that. */
export function clipOf(post: TilePost): string | null {
  // Until the left-eye copy exists, the clip still shows both eyes.
  if (post.media_type !== 'video' || post.stereo_crop) return null;
  return post.preview_url && post.preview_url !== post.url ? post.preview_url : null;
}

/** A tile with a clip, where it is on screen now. */
export type OnScreen = {
  key: string;
  /** Part of the tile that is on screen, from 0 to 1. */
  share: number;
  /** From the middle of the tile to the middle of the screen. */
  distance: number;
};

/**
 * Which clips play. A tile starts when most of it is on screen and keeps its place until most of it is gone; free places
 * go to the tiles nearest the middle. While the list moves nothing starts, so a fling loads no clips.
 */
export function choosePlaying(tiles: OnScreen[], playing: ReadonlySet<string>, limit: number, moving = false): Set<string> {
  const near = [...tiles].sort((a, b) => a.distance - b.distance);
  const kept = near.filter(({ key, share }) => playing.has(key) && share >= 0.4);
  const starting = moving ? [] : near.filter(({ key, share }) => !playing.has(key) && share >= 0.6);
  return new Set([...kept, ...starting].slice(0, limit).map(({ key }) => key));
}

/** The keys that play now. A cell reads its own, so a change renders two cells and not the list. */
export function createPlayingStore() {
  let playing: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  return {
    get: () => playing,
    set(next: ReadonlySet<string>) {
      if (next.size === playing.size && [...next].every((key) => playing.has(key))) return;
      playing = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type PlayingStore = ReturnType<typeof createPlayingStore>;
