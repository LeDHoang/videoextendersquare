import type { Pack } from '@/api/types';
import type { TilePost } from '@/features/explore/feedItems';
import { formatCount } from '@/lib/format';

type KindPost = Pick<TilePost, 'media_type' | 'stereo_layout' | 'projection' | 'source' | 'images'>;

/** What is special about a post, in the words of the badges on its tile: "3D", "180°", "3 images", "AI edited". */
export function kindLabels({ media_type, stereo_layout, projection, source, images }: KindPost): string[] {
  return [
    projection === 'equirect180' && '180°',
    projection === 'equirect360' && '360°',
    stereo_layout !== 'mono' && '3D',
    media_type === 'image' && images && images.length > 1 && `${images.length} images`,
    (source === 'extended' || source === 'converted') && 'AI edited',
  ].filter((label) => typeof label === 'string');
}

/** "1 like", "1.2K likes". */
export const many = (count: number, one: string) => `${formatCount(count)} ${one}${count === 1 ? '' : 's'}`;

/** What a screen reader says for a tile. */
export function postLabel(post: TilePost, hideCreator = false): string {
  const kind = [...kindLabels(post), post.media_type === 'image' ? 'photo' : 'video'].join(' ');
  return [kind, post.title || 'Untitled', !hideCreator && `by ${post.creator.display_name || post.creator.username}`, post.visibility === 'private' && 'private', many(post.likes, 'like')]
    .filter(Boolean)
    .join(', ');
}

export function packLabel(pack: Pack, hideCreator = false): string {
  return ['Reel Pack', pack.title, !hideCreator && `by ${pack.creator.display_name || pack.creator.username}`, packState(pack), many(pack.reel_count, 'reel'), many(pack.likes, 'like')]
    .filter(Boolean)
    .join(', ');
}

/** Why only some people, or nobody else, can see a pack. */
export function packState(pack: Pick<Pack, 'status' | 'visibility' | 'needs_repair'>): string | null {
  if (pack.status === 'draft') return 'Draft';
  if (pack.needs_repair) return 'Hidden';
  return pack.visibility === 'unlisted' ? 'Unlisted' : null;
}
