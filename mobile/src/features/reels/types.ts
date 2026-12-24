/**
 * The parts of a feed item (server/routers/reels.py `_build_payload`) the player reads.
 * Goes away when `@/api/types` has Reel.
 */
export type StereoLayout = 'mono' | 'sbs' | 'tb';

export type ReelImage = {
  url: string;
  poster_url: string | null;
  display_url: string | null;
  vr_url: string | null;
  width: number | null;
  height: number | null;
  aspect: number;
  stereo_layout: StereoLayout;
  stereo_url: string | null;
  stereo_crop: boolean;
};

export type Reel = {
  post_id: string;
  title: string;
  caption: string | null;
  author_name: string;
  author_avatar_url: string | null;
  views: number;
  likes: number;
  saves: number;
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  /** Shown width over height of one eye; 1 when unknown. */
  aspect: number;
  media_type: 'video' | 'image' | 'static';
  projection: 'flat' | 'equirect180' | 'equirect360';
  geometry?: object | null;
  stereo_layout: StereoLayout;
  stereo_url: string | null;
  stereo_crop: boolean;
  /** What 2D plays: the original of a flat post, the left eye of a 3D one. */
  url: string | null;
  /** The small H.264 copy of a flat post, once made. */
  display_url?: string | null;
  /** The copy with all of a 180° or 360° frame, up to 2048 px an eye. */
  vr2k_url?: string | null;
  poster_url: string | null;
  captions_url?: string | null;
  master_codec?: string | null;
  master_mbps?: number | null;
  images?: ReelImage[];
  dwell_ms?: number;
  recommendation?: { impression_id: string; position: number; reason_key: string | null } | null;
};
