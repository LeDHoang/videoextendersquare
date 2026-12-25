// Answers of the ECHO API, written from the server's serializers. Times are ISO strings: read them
// with `parseTime` from '@/lib/format'. Paths that start with '/' need `mediaUrl` from '@/api/client'.

/* People */

export type PublicUser = {
  id: string;
  username: string;
  display_name: string;
  bio: string;
  website: string;
  avatar_url: string | null;
  avatar_color: string;
  account_type: string;
  post_count: number;
  follower_count: number;
  following_count: number;
  is_me: boolean;
  is_following: boolean;
  created_at: string | null;
};

/** The signed-in account. */
export type Me = PublicUser & {
  email: string;
  role: 'user' | 'moderator' | 'admin';
  can_moderate: boolean;
  /** Missing in the answer to verify-email. */
  unread_notices?: number;
  /** What this person still has to accept or confirm; null or missing when nothing. Nothing is refused over it. */
  terms_notice?: { version: string; accept_terms: boolean; confirm_age: boolean } | null;
};

/** One sign-in of the account. GET /api/users/me/sessions answers `{ sessions: Device[] }`, this one first. */
export type Device = { id: string; device: string; current: boolean; signed_in_at: string; last_used_at: string };

/** GET /api/users/{username} answers `{ user: Profile }`. */
export type Profile = PublicUser & { is_blocked_by_me: boolean; like_count: number };

/** GET /api/users/me/blocked answers `{ users: BlockedUser[] }`. */
export type BlockedUser = Pick<PublicUser, 'id' | 'username' | 'display_name' | 'avatar_url'>;

/** GET /api/users/{username}/followers and /following. */
export type UserPage = { users: PublicUser[]; next_cursor: string | null };

/* Posts */

export type StereoLayout = 'mono' | 'sbs' | 'tb';
export type Projection = 'flat' | 'equirect180' | 'equirect360';

/** Lens facts of a 180 or 360 post that differ from the defaults. */
export type Geometry = {
  eye_order?: 'rl';
  pixel_aspect?: number;
  tilt?: { pitch: number; roll: number };
  lens?:
    | { kind: 'eac' }
    | { kind: 'fisheye'; arrangement: 'sbs' | 'tb' | 'mono' | '360'; fov: number; circle: number; top?: true };
};

/** Every field can be missing: a post without a place has `{}`. */
export type Location = {
  city?: string;
  country?: string;
  display_name?: string;
  lat?: number | null;
  lon?: number | null;
  osm_id?: string | number | null;
};

/** One picture of an image post, in 2D and stereo. */
export type ImageEntry = {
  path: string;
  url: string;
  poster_url: string | null;
  display_url: string | null;
  vr_url: string | null;
  width: number | null;
  height: number | null;
  aspect: number;
  stereo_layout: StereoLayout;
  stereo_url: string | null;
  /** True: `url` is the raw stereo file, so 2D must crop it to the left eye. */
  stereo_crop: boolean;
  depth_url: string | null;
};

export type PostViewerState = { liked: boolean; saved: boolean; following_creator: boolean; can_edit: boolean };

/** What a feed reel and a post card share. */
type PostFields = {
  path: string;
  title: string;
  caption: string;
  tags: string[];
  location: Location;
  source: string;
  likes: number;
  views: number;
  saves: number;
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  aspect: number;
  stereo_layout: StereoLayout;
  /** True when each eye holds half the picture's width or height; null when unknown. */
  stereo_half: boolean | null;
  stereo_url: string | null;
  stereo_crop: boolean;
  depth_url: string | null;
  projection: Projection;
  geometry: Geometry | null;
  author_name: string;
  liked_by_me: boolean;
  saved_by_me: boolean;
  viewer_state: PostViewerState;
  created_at: string | null;
};

/** A post outside the player: profiles, saved, packs, messages. GET /api/posts/{id} answers `{ post: PostCard }`. */
export type PostCard = PostFields & {
  id: string;
  post_id: string;
  media_type: 'image' | 'video';
  visibility: 'public' | 'private';
  creator: PublicUser;
  comments_count: number;
  /** False when the creator turned comments off: there are none to read, and none can be written. */
  comments_enabled: boolean;
  url: string;
  /** For a video this is a short MP4 clip, not a picture. */
  preview_url: string | null;
  poster_url: string | null;
  images: ImageEntry[];
  dwell_ms: number | null;
  /** Missing inside packs and messages. */
  filename?: string;
  folder?: string;
  size?: string;
  codec?: string;
};

/** An own post that is still being prepared, or failed. It has no media yet. */
export type PendingPost = Omit<PostCard, 'url'> & { url: string | null; status: 'processing' | 'failed'; processing: boolean };

/** One item of GET /api/reels and GET /api/reels/feed. */
export type Reel = PostFields & {
  /** Null for a file without a post: it cannot be liked, saved, opened or reported. */
  post_id: string | null;
  media_type: 'image' | 'video';
  creator: PublicUser | null;
  author_avatar: string;
  author_avatar_url: string | null;
  filename: string;
  folder: string;
  size: string;
  /** What 2D plays. HEVC when `codec` is the master's: use `display_url` where that does not decode. */
  url: string;
  /** H.264 2D copy of a mono video; null when `url` already is one or none exists. */
  display_url?: string | null;
  preview_url: string | null;
  poster_url: string | null;
  vr2k_url: string | null;
  captions_url: string | null;
  codec: string;
  is_proxy: boolean;
  master_codec: string | null;
  master_mbps: number | null;
  stream_tag: string;
  tunnel_url: string;
  comments_count: number;
  /** False when the creator turned comments off: there are none to read, and none can be written. */
  comments_enabled: boolean;
  /** Player feed only: the first page of comments, and the cursor for the next one at GET /api/posts/{id}/comments. */
  comments?: Comment[];
  comments_next_cursor?: string | null;
  /** Image posts only. */
  images?: ImageEntry[];
  dwell_ms?: number;
  /** Feed only. Send `impression_id` as X-Recommendation-Impression-Id with a like, save, follow or comment. */
  recommendation?: { impression_id: string; position: number; reason_key: string };
};

export type FeedParams = {
  surface?: 'for_you' | 'following' | 'related';
  sort?: string;
  media?: string;
  search?: string;
  tag?: string;
  location?: string;
  author?: string;
  /** Start with this post. */
  post?: string;
  codec?: string;
  limit?: number;
  cursor?: string | null;
  restart?: boolean;
};

/** GET /api/reels/feed. A 422 with code INVALID_CURSOR means: start again without a cursor. */
export type FeedPage = {
  surface: string;
  session_id: string | null;
  request_id: string | null;
  algorithm_version: string;
  items: Reel[];
  next_cursor: string | null;
  has_more: boolean;
  restarted: boolean;
  total_eligible: number;
  feed_params: Record<string, unknown>;
};

/** One page of reels without their comments: 48, or `limit` (at most 100). `count` is the length of the whole list. */
type ListPage = { total: number; count: number; folders: string[]; videos: Reel[]; next_cursor: string | null };

/** GET /api/reels. `packs` comes only when asked for with `packs=true` and `sort=for_you`. */
export type ReelsPage = ListPage & {
  active_tag: string | null;
  packs?: (Pack & { slot: number })[];
};

/** GET /api/users/{username}/posts. `pending` is only filled on the own profile. */
export type PostPage = { items: PostCard[]; next_cursor: string | null; pending: PendingPost[] };

/** GET /api/users/me/saved. */
export type SavedPage = { items: PostCard[]; next_cursor: string | null };

/** GET /api/posts/{id}/share. */
export type ShareInfo = { post_id: string; canonical_url: string; title: string; share_text: string };

export type LikeResult = { post_id: string; likes: number; liked: boolean; liked_by_me: boolean };
export type SaveResult = { post_id: string; saves: number; saved: boolean; saved_by_me: boolean };
export type FollowResult = { following: boolean; follower_count: number };

/* Comments */

export type Comment = {
  id: string;
  post_id: string;
  /** The top-level comment this one answers. */
  parent_id: string | null;
  video_path: string | null;
  /** Seconds into the video the comment is pinned to. */
  timestamp: number | null;
  author_id: string;
  author_name: string;
  author_display_name: string;
  /** The author's initial, for an avatar without a picture. */
  author_avatar: string;
  author_avatar_url: string | null;
  avatar_color: string;
  text: string;
  likes: number;
  liked_by_me: boolean;
  /** Its author can, and the creator of the post. Whether to offer a report depends on `author_id` instead. */
  can_delete: boolean;
  created_at: string | null;
};

/** GET /api/posts/{id}/comments: oldest first, 30 a page, or `limit` (at most 100). */
export type CommentList = { post_id: string; comments_enabled: boolean; comments: Comment[]; next_cursor: string | null };

/* Tags, places and search */

export type Tag = {
  name: string;
  slug: string;
  reel_count: number;
  views: number;
  likes: number;
  image_count: number;
  video_count: number;
  score: number;
  reason: string;
  related_tags: RelatedTag[];
};

export type RelatedTag = { name: string; slug: string; shared_reels: number; reel_count: number };

export type Place = {
  name: string;
  slug: string;
  city: string;
  country: string;
  reel_count: number;
  views: number;
  likes: number;
};

export type RelatedPlace = { name: string; slug: string; reel_count: number; same_country: boolean; distance_km?: number };

/** GET /api/reels/tags/{tag}. */
export type TagPage = ListPage & { tag: Omit<Tag, 'score' | 'reason' | 'related_tags'>; related_tags: RelatedTag[] };

/** GET /api/reels/locations/{key}. */
export type PlacePage = ListPage & {
  location: Place & { image_count: number; video_count: number; lat: number | null; lon: number | null };
  related_locations: RelatedPlace[];
};

/** GET /api/search/suggestions. */
export type Suggestions = {
  query: string;
  strategy: string;
  users: PublicUser[];
  tags: Tag[];
  locations: Place[];
  posts: PostCard[];
};

/** GET /api/recommendations/creators. */
export type CreatorPage = {
  session_id: string | null;
  request_id: string | null;
  algorithm_version: string;
  items: { creator: PublicUser; recommendation: { impression_id: string; position: number; reason_key: string } }[];
  next_cursor: string | null;
  has_more: boolean;
  restarted: boolean;
};

/* Reel Packs */

export type Pack = {
  id: string;
  kind: 'pack';
  title: string;
  description: string;
  status: 'draft' | 'published' | 'hidden';
  visibility: 'public' | 'unlisted';
  creator: PublicUser;
  cover_post_id: string | null;
  cover_url: string | null;
  cover_items: PostCard[];
  location: Location;
  tags: string[];
  reel_count: number;
  playable_count: number;
  needs_repair: boolean;
  saves: number;
  saved_by_me: boolean;
  likes: number;
  views: number;
  /** How many comments its reels have together. */
  comments: number;
  liked_by_me: boolean;
  viewer_state: { saved: boolean; liked: boolean; can_edit: boolean };
  /** Send it back as `expected_revision` with every change; 409 PACK_REVISION_CONFLICT means it moved on. */
  revision: number;
  created_at: string | null;
  updated_at: string | null;
};

export type PackItem = {
  id: string;
  position: number;
  available: boolean;
  created_at: string | null;
  updated_at: string | null;
  post: PostCard | null;
};

export type PackProgress = {
  current_item_id: string | null;
  item_index: number;
  position_ms: number;
  phase: string;
  updated_at: string | null;
};

/** GET /api/packs/{id} answers `{ pack: PackDetail }`, and so does every route that changes a pack. */
export type PackDetail = Pack & { items: PackItem[]; progress: PackProgress | null };

/**
 * GET /api/packs, and /api/users/me/saved-packs, which has no `total`. The packs of one person
 * (/api/users/me/packs, /api/users/{username}/packs) come all at once, with `items` alone.
 */
export type PackPage = { items: Pack[]; next_offset?: number | null; total?: number };

/* Messages */

export type Participant = Pick<PublicUser, 'id' | 'username' | 'display_name' | 'avatar_url' | 'avatar_color' | 'account_type' | 'is_me'> &
  Partial<PublicUser> & {
    /** Anything but 'active': the account is closed or suspended, and only the picked fields are there. */
    status: string;
  };

export type Conversation = {
  id: string;
  kind: 'direct';
  state: 'active' | 'pending' | 'declined';
  box: 'inbox' | 'requests' | null;
  requester_id: string;
  /** A request that waits for my answer. */
  is_request: boolean;
  can_accept: boolean;
  can_decline: boolean;
  participant: Participant;
  blocked: boolean;
  can_message: boolean;
  unread_count: number;
  last_message: Message | null;
  created_at: string | null;
  updated_at: string | null;
  accepted_at: string | null;
  declined_at: string | null;
};

export type MessageKind = 'text' | 'emote' | 'gif' | 'reel' | 'pack';

export type Message = {
  id: string;
  conversation_id: string;
  sender_id: string;
  kind: MessageKind | 'deleted';
  content: { text?: string; emote?: string; url?: string; preview_url?: string; title?: string; provider?: string };
  text: string;
  post_id: string | null;
  post: PostCard | null;
  pack_id: string | null;
  pack: Pack | null;
  /** The shared reel or pack is gone or hidden from me. */
  attachment_unavailable: boolean;
  encryption_unavailable: boolean;
  deleted: boolean;
  can_delete: boolean;
  can_report: boolean;
  read_by_recipient: boolean;
  /** The `client_id` I sent it with; null on a message of the other person. */
  client_id: string | null;
  created_at: string | null;
};

export type UnreadCounts = { inbox: number; requests: number; total: number };

/** GET /api/messages/bootstrap. */
export type MessagesBootstrap = {
  box: string;
  conversations: Conversation[];
  unread: UnreadCounts;
  event_cursor: number;
  next_cursor: string | null;
};

/** GET /api/messages/with/{username}: finds the conversation with one person and creates none. */
export type ConversationWith = { conversation: Conversation | null };

/** GET /api/messages/conversations/{id}/messages. */
export type MessagePage = {
  conversation: Conversation;
  messages: Message[];
  next_before: string | null;
  encryption: unknown;
};

export type SentMessage = { message: Message; duplicate: boolean };

/* Notices and support */

export type Notice = {
  id: string;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  link_label: string | null;
  created_at: string | null;
  read: boolean;
};

/** GET /api/support/mine answers `{ requests: SupportRequest[] }`. */
export type SupportRequest = {
  id: string;
  category: 'appeal' | 'copyright' | 'privacy' | 'account' | 'bug' | 'report_content' | 'intimate_image' | 'other';
  status: string;
  subject: string;
  created_at: string | null;
  replies: { body: string; created_at: string | null }[];
};

/** GET /api/users/me/storage. A publish past the limit answers 413 STORAGE_QUOTA_EXCEEDED. */
export type StorageUsage = { used_bytes: number; limit_bytes: number | null };

/* Server settings */

/** GET /api/config. */
export type Config = {
  /** Empty: the server asks for no Turnstile token. */
  turnstile_site_key: string;
  upload_limits: { image_mb: number; video_mb: number; image_pixels: number };
  /** The oldest app version the server works with, like "1.2.0"; empty means every version. See `useUpdateRequired`. */
  mobile_min_version: string;
  processing: { free: boolean; paid: boolean };
  models: unknown;
  features: Record<string, unknown> & { reel_packs: { creation: boolean; discovery: boolean; immersive: boolean } };
};
