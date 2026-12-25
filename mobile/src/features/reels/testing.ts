import type { PostedReel } from './feed';

/** A video reel as the feed sends it, with what a test needs to change. */
export function aReel(id: string, more: Partial<PostedReel> = {}): PostedReel {
  return {
    post_id: id,
    title: `Reel ${id}`,
    caption: '',
    tags: [],
    location: {},
    source: 'upload',
    media_type: 'video',
    url: `/media/${id}.mp4`,
    display_url: `/media/${id}-mono.mp4`,
    poster_url: null,
    captions_url: null,
    aspect: 0.5625,
    projection: 'flat',
    stereo_layout: 'mono',
    stereo_crop: false,
    likes: 1,
    saves: 0,
    comments_count: 0,
    comments_enabled: true,
    comments: [],
    liked_by_me: false,
    saved_by_me: false,
    viewer_state: { liked: false, saved: false, following_creator: false, can_edit: false },
    creator: { id: 'u1', username: 'mina', display_name: 'Mina', avatar_color: '#c2250e', avatar_url: null, is_me: false },
    recommendation: { impression_id: `imp-${id}`, position: 0, reason_key: 'popular_now' },
    ...more,
  } as PostedReel;
}
