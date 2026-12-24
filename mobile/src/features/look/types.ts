import type { Geometry, StereoLayout } from '@/api/types';

/** What the page draws. Made by lookMedia. */
export type LookMedia = {
  kind: 'video' | 'image';
  /** Best first: the page takes the next one when a file does not play. `layout` is the layout of that file. */
  sources: { url: string; layout: StereoLayout }[];
  projection: 'equirect180' | 'equirect360';
  /** The post's lens labels, read by ui/assets/vr_lens.js inside the page. */
  geometry: Geometry | null;
  /** Width over height of one eye in the post's own file; 0 when unknown. */
  windowAspect: number;
};

/** From the page to the app. */
export type LookMessage =
  | { type: 'hello' }
  /** The first picture is on screen. */
  | { type: 'shown' }
  /** A video ran out of data, and runs again. */
  | { type: 'waiting' }
  | { type: 'playing' }
  | { type: 'time'; seconds: number; duration: number }
  /** A call or another app stopped the video. */
  | { type: 'paused' }
  /** The system starts this video only after a touch on the page (iOS in Low Power Mode). */
  | { type: 'blocked' }
  /** The first finger came down. */
  | { type: 'touched' }
  | { type: 'failed'; reason: 'media' | 'webgl' };

/** From the app to the page. */
export type LookCommand =
  | { type: 'state'; muted: boolean; paused: boolean }
  /** Where the back of the phone points, in degrees. */
  | { type: 'phone'; yaw: number; pitch: number }
  | { type: 'phoneOff' }
  | { type: 'recentre' };

export type LookPage = { send: (command: LookCommand) => void };

export type LookViewProps = {
  ref: React.Ref<LookPage>;
  media: LookMedia;
  /** Where a video starts, in seconds. */
  start: number;
  muted: boolean;
  paused: boolean;
  /** No drift, glide or easing (the system's Reduce Motion). */
  still: boolean;
  onMessage: (message: LookMessage) => void;
  /** The web view died. Mount a new LookView to go on. */
  onGone: () => void;
};
