import type { Geometry, PendingPost, PostCard, Projection, StereoLayout } from '@/api/types';

export type Kind = 'image' | 'video';

/** What a person writes about a post. */
export type Form = { title: string; caption: string; tags: string[]; place: string; visibility: 'public' | 'private'; noComments?: boolean };

/** How a post plays: on a flat screen or around the viewer, and which half belongs to which eye. */
export type View = { projection: Projection; stereo: StereoLayout };

type Frame = { width: number; height: number };

/** What the server found in a file: the answer of POST /api/image/upload, and of GET /api/video/upload/{stage_id}. */
export type StageResult = Frame & {
  stage_id: string;
  filename: string | null;
  size_bytes: number;
  /** Seconds. Video only. */
  duration?: number;
  stereo: { candidate: 'sbs' | 'tb' | null; detected: boolean; method: string | null };
  projection: { projection: Projection; method: string | null };
  /** Raw lens circles: one or two of the same scene, or two back to back. */
  fisheye: boolean;
  fisheye360: boolean;
  geometry: Geometry;
  /** An Apple spatial video. `width` counts both eyes; `base` is one, for a post in 2D. */
  spatial?: { converted: boolean; base?: Frame } | null;
  /** The JPEG or MP4 the server made of a file that not every phone shows. */
  preview_url?: string;
  /** False: two whole photos side by side, out of a spatial photo or an MPO file. */
  stereo_half?: false;
};

/** The body of POST /api/uploads/publish. */
export type PublishBody = {
  kind: Kind;
  stage_id: string;
  extra_stage_ids?: string[];
  title: string;
  caption: string;
  tags: string[];
  visibility: Form['visibility'];
  comments_enabled?: false;
  location?: { city: string };
  stereo_layout?: StereoLayout;
  stereo_half?: boolean;
  projection?: Projection;
  eye_order?: 'lr' | 'rl';
  fisheye?: true;
};

export type Published = { post_id: string; processing: boolean; meta: PostCard | PendingPost };

/** A file on the phone, as it was picked. */
export type LocalFile = {
  key: string;
  uri: string;
  name: string;
  size: number;
  kind: Kind;
  /** 0 when the picker did not say. */
  width: number;
  height: number;
};

export type UploadFile = LocalFile & {
  /**
   * waiting: nothing sent yet. sending: pieces are on their way. claiming: all of it was sent, and the server is asked
   * to take it. processing: the server reads a video. gone: neither the phone nor the server has it any more.
   */
  phase: 'waiting' | 'sending' | 'claiming' | 'processing' | 'ready' | 'failed' | 'gone';
  uploadId: string | null;
  /** Bytes the server confirmed. */
  received: number;
  stageId: string | null;
  result: StageResult | null;
  /** How often sending started over by itself. */
  restarts: number;
  /** Why it failed, in words for the person. */
  problem: string | null;
  /** It failed for good: only another file can help. */
  final: boolean;
};

export type Problem = { message: string; field: keyof Form | null };

export type UploadPost = {
  key: string;
  files: UploadFile[];
  form: Form;
  /** The person's own choice; null follows what the server found. */
  view: View | null;
  /** queued: the person pressed Post, and it goes out when its files are ready. */
  phase: 'editing' | 'queued' | 'publishing' | 'posted';
  /** What was sent. It stays the same until the server answers, because repeating it gives the same post. */
  body: PublishBody | null;
  /** Why the server did not take the post. */
  problem: Problem | null;
  postId: string | null;
  /** After posting: whether it can be seen. */
  live: 'preparing' | 'live' | 'failed' | null;
  /** The server's picture of a live post. */
  posterUrl: string | null;
};
