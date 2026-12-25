import type { Pack, PostCard, Reel, ReelsPage } from '@/api/types';

/** What a tile needs, whether the post comes from `/api/reels` or as a post card. */
export type TilePost = Pick<PostCard, 'post_id' | 'media_type' | 'title' | 'creator' | 'likes' | 'views' | 'aspect'> &
  Pick<PostCard, 'url' | 'preview_url' | 'poster_url' | 'stereo_layout' | 'stereo_crop' | 'projection' | 'source' | 'viewer_state'> &
  Partial<Pick<PostCard, 'visibility' | 'images' | 'saved_by_me'>>;

export type GridItem = { kind: 'reel'; key: string; post: TilePost } | { kind: 'pack'; key: string; pack: Pack };

export type ReelsListPage = ReelsPage & {
  /** The cursor was dead, so the server's list starts again with this page. */
  restarted?: boolean;
};

export const postItem = (post: TilePost): GridItem => ({ kind: 'reel', key: post.post_id, post });
export const packItem = (pack: Pack): GridItem => ({ kind: 'pack', key: `pack ${pack.id}`, pack });

/** A file without a post (a development server has some) cannot be opened. */
const isPost = (reel: Reel): reel is Reel & Pick<PostCard, 'post_id' | 'creator'> => Boolean(reel.post_id && reel.creator);

/**
 * The reels of all loaded pages with the Reel Packs between them. The server puts a pack before the reel at `slot`,
 * counted over the whole list, and the last page carries every pack that is left.
 */
export function feedItems(pages: ReelsListPage[]): GridItem[] {
  const items: GridItem[] = [];
  let base = 0;
  for (const page of pages) {
    if (page.restarted) base = 0;
    const packs = [...(page.packs ?? [])].sort((a, b) => a.slot - b.slot);
    page.videos.forEach((reel, index) => {
      while (packs.length && packs[0].slot <= base + index) items.push(packItem(packs.shift()!));
      if (isPost(reel)) items.push(postItem(reel));
    });
    items.push(...packs.map(packItem));
    base += page.videos.length;
  }
  return unique(items, (item) => item.key);
}

/** Lists sorted by likes or views can repeat a row on the next page. */
export function unique<T>(rows: T[], key: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => !seen.has(key(row)) && seen.add(key(row)));
}
