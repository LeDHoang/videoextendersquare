import type { PackDetail } from '@/api/types';

/** An image has no length: the player shows it this long. */
const IMAGE_MS = 15_000;

/** How long the pack plays. `isPartial` when a video has no known length, so the sum is too small. */
export function packRuntime({ items }: Pick<PackDetail, 'items'>): { ms: number; isPartial: boolean } {
  let ms = 0;
  let isPartial = false;
  for (const { post } of items) {
    if (!post) continue;
    const length = post.media_type === 'image' ? (post.dwell_ms ?? IMAGE_MS) : post.duration_ms;
    if (length) ms += length;
    else isPartial = true;
  }
  return { ms, isPartial };
}

export type PlayFrom = { postId: string; /** Its place in the pack, from 1. */ number: number; seconds: number };

const start = ({ items }: PackDetail, index: number, seconds = 0): PlayFrom | null => {
  const { post, available } = items[index] ?? {};
  return post && available ? { postId: post.post_id, number: index + 1, seconds } : null;
};

/** The reel at `index`, or when that one is gone the next that is there. An index out of a link can be anything. */
export function playAt(pack: PackDetail, index = 0): PlayFrom | null {
  const from = Number.isFinite(index) ? Math.min(Math.max(0, Math.trunc(index)), pack.items.length - 1) : 0;
  const there = pack.items.findIndex((item, at) => at >= from && item.available);
  return start(pack, there >= 0 ? there : pack.items.findIndex((item) => item.available));
}

/** Where I left the pack. Null when I never played it, finished it, or that reel is gone. */
export function resumeAt(pack: PackDetail): PlayFrom | null {
  const { progress } = pack;
  if (progress?.phase !== 'playing') return null;
  return start(pack, pack.items.findIndex((item) => item.id === progress.current_item_id), Math.floor(progress.position_ms / 1000));
}
