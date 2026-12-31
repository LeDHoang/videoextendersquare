import { tNow } from '../i18n/translate.js';
import { ASPECT_TOLERANCE } from './aspect.js';

/** Whole seconds as "0:29", "1:05", "1:02:03" (0 -> "0:00"). */
export function formatClock(totalSeconds) {
  const seconds = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const two = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** "0:29", "1:05", "1:02:03" — empty when the runtime is unknown. */
export function formatDuration(ms) {
  const total = Number(ms);
  if (!Number.isFinite(total) || total <= 0) return '';
  return formatClock(Math.max(1, Math.round(total / 1000)));
}

/** "3840×3840" — empty unless both sides are known. */
export function formatResolution(width, height) {
  const w = Math.trunc(Number(width));
  const h = Math.trunc(Number(height));
  return w > 0 && h > 0 ? `${w}×${h}` : '';
}

// User-facing names for the format filter (HEVC master / H.264 rendition / both),
// shared so Reels, Explore, tag and location pages say the same thing.
// reels.html names PLAYS EVERYWHERE in its unsupported-format message.
export const FORMAT_FILTER_LABELS = {
  hevc: 'BEST QUALITY',
  h264: 'PLAYS EVERYWHERE',
  all: 'ALL FORMATS',
};

// Image posts stay on screen this long in the player unless they set dwell_ms.
export const IMAGE_POST_DWELL_MS = 15000;

/** How long an image post plays in the Reels player. */
export function imageDwellMs(post) {
  const ms = Number(post?.dwell_ms);
  return Number.isFinite(ms) && ms >= 1000 ? ms : IMAGE_POST_DWELL_MS;
}

/** "IMAGE" for a one-image post, "IMAGES · 3" for a slideshow, '' for video. */
export function imagePostLabel(post) {
  if (post?.media_type !== 'image') return '';
  const count = post.images?.length || 1;
  return count > 1 ? tNow('common.imagesTag', { count }) : tNow('common.imageTag');
}

/**
 * Combined play time of a pack: video runtimes plus each image post's dwell.
 * `complete` is false when some available video has no known runtime, so the
 * total is a lower bound.
 */
export function packRuntime(items) {
  let ms = 0;
  let known = 0;
  let unknown = 0;
  for (const item of items || []) {
    const post = item?.available ? item.post : null;
    if (!post) continue;
    if (post.media_type === 'image') {
      ms += imageDwellMs(post);
      known += 1;
      continue;
    }
    const duration = Number(post.duration_ms);
    if (Number.isFinite(duration) && duration > 0) {
      ms += duration;
      known += 1;
    } else {
      unknown += 1;
    }
  }
  return { ms, known, complete: unknown === 0 };
}

// ─── Stereoscopic 3D posts (docs/stereo-3d-reels.md) ─────────────────────

/** 'sbs' | 'tb' for a 3D post (or a staged upload's chosen layout), else 'mono'. */
export function stereoLayout(item) {
  const layout = item?.stereo_layout;
  return layout === 'sbs' || layout === 'tb' ? layout : 'mono';
}

// The six frame shapes a stereo pair comes in (two 1:1, 16:9 or 9:16 eyes), as
// w:h, with the layout each holds. 9:8 (two 9:16 eyes side by side)
// and 8:9 (two 16:9 eyes stacked) also pass for a plain near-square picture, so
// they are never picked automatically: the person turns 3D on and says SBS or TB.
const STEREO_FRAMES = [
  ['2:1', 'sbs', false], ['32:9', 'sbs', false], ['9:8', 'sbs', true],
  ['1:2', 'tb', false], ['9:32', 'tb', false], ['8:9', 'tb', true],
].map(([shape, layout, manual]) => [shape.split(':').reduce((a, b) => a / b), layout, manual, shape]);

/** { layout: 'sbs' | 'tb', manual, shape: '2:1' ... } for a stereo frame shape (within 1%), else null. */
export function stereoFrame(width, height) {
  const w = Math.trunc(Number(width));
  const h = Math.trunc(Number(height));
  if (!(w > 0 && h > 0)) return null;
  const hit = STEREO_FRAMES.find(([ratio]) => Math.abs(w / h / ratio - 1) <= ASPECT_TOLERANCE);
  return hit ? { layout: hit[1], manual: hit[2], shape: hit[3] } : null;
}

/** The stereo layout a 2:1 / 32:9 (SBS) or 1:2 / 9:32 (TB) frame could hold, else null. */
export function stereoCandidate(width, height) {
  const frame = stereoFrame(width, height);
  return frame && !frame.manual ? frame.layout : null;
}

/** { layout, shape } of a 360° stereo frame, one 2:1 panorama per eye: square TB or 4:1 SBS; else null. */
export function sphereStereoFrame(width, height) {
  const w = Math.trunc(Number(width));
  const h = Math.trunc(Number(height));
  if (!(w > 0 && h > 0)) return null;
  if (w === h) return { layout: 'tb', shape: '1:1' };
  if (w === 4 * h) return { layout: 'sbs', shape: '4:1' };
  return null;
}

/** One eye of a stereo frame: half the width (SBS) or half the height (TB). */
export function stereoEyeSize(layout, width, height) {
  const w = Math.trunc(Number(width)) || 0;
  const h = Math.trunc(Number(height)) || 0;
  if (layout === 'sbs') return { width: Math.round(w / 2), height: h };
  if (layout === 'tb') return { width: w, height: Math.round(h / 2) };
  return { width: w, height: h };
}

/**
 * Aspect (w/h) one eye is shown at, as pipeline/utils.py eye_aspect.
 * A flat SBS/TB file in a 16:9 or 9:16 frame is half-width (half-SBS /
 * half-TB): each eye was squeezed to half and is shown at the frame's
 * aspect. A stereo 360° eye is shown 2:1 and a stereo 180° eye 1:1.
 * *halfCall* is the uploader's call (Post.stereo_half): true half width,
 * false full width, null the frame rule.
 * tests/fixtures/eye_aspect_vectors.json keeps the two in step.
 */
export function eyeAspect(width, height, layout = 'mono', projection = 'flat', halfCall = null) {
  const w = Number(width);
  const h = Number(height);
  if (!(w > 0 && h > 0)) return 1;
  const stereo = layout === 'sbs' || layout === 'tb';
  if (stereo && projection === 'equirect360') return 2;
  if (stereo && projection === 'equirect180') return 1;
  const half = stereo && projection === 'flat' && (halfCall === true || halfCall === false
    ? halfCall
    : isHalfFrame(w, h));
  if (half) return w / h;
  if (layout === 'sbs') return w / 2 / h;
  if (layout === 'tb') return w / (h / 2);
  return w / h;
}

/**
 * Size of the 2D left-eye view of a stereo frame, as server/media.py
 * left_eye_size: the cropped eye, stretched to the shape eyeAspect shows it
 * at (its shorter side grows). A mono frame keeps its size.
 */
// The frame rule: a 16:9 or 9:16 stereo frame is half-width.
export const isHalfFrame = (width, height) => [16 / 9, 9 / 16].some((ratio) => Math.abs(width / height / ratio - 1) <= ASPECT_TOLERANCE);

export function leftEyeSize(layout, width, height, projection = 'flat', halfCall = null) {
  const w = Math.trunc(Number(width)) || 0;
  const h = Math.trunc(Number(height)) || 0;
  if (layout !== 'sbs' && layout !== 'tb') return { width: w, height: h };
  const eyeW = layout === 'sbs' ? Math.trunc(w / 2) : w;
  const eyeH = layout === 'tb' ? Math.trunc(h / 2) : h;
  if (!(eyeW > 0 && eyeH > 0)) return { width: eyeW, height: eyeH };
  const want = eyeAspect(w, h, layout, projection, halfCall);
  if (Math.abs(eyeW / eyeH / want - 1) <= ASPECT_TOLERANCE) return { width: eyeW, height: eyeH };
  if (eyeW / eyeH < want) return { width: Math.round(eyeH * want), height: eyeH };
  return { width: eyeW, height: Math.round(eyeW / want) };
}

export const STEREO_LABELS = { sbs: 'SIDE-BY-SIDE', tb: 'TOP-BOTTOM' };

/**
 * The 3D layout a width x height frame suggests under this VR view: the eye
 * pair of a square (TB) or 4:1 (SBS) 360° frame (a 2:1 one is a plain
 * panorama); else a 2:1 / 32:9 (SBS) or 1:2 / 9:32 (TB) frame; else null (also
 * when its eyes would be too small). 9:8 / 8:9 frames are never suggested.
 * Only a suggestion: any layout can be picked.
 */
export function suggestedStereo(width, height, projection) {
  const layout = projection === 'equirect360' ? sphereStereoFrame(width, height)?.layout : stereoCandidate(width, height);
  return layout && !eyeTooSmall(layout, width, height) ? layout : null;
}

// The smallest eye a 3D post may have (the server rejects smaller ones).
export const MIN_EYE_SIDE = 64;

/** The eye { width, height } a layout gives that is under 64×64, or null. Unknown sizes pass. */
export function eyeTooSmall(layout, width, height) {
  if (layout !== 'sbs' && layout !== 'tb') return null;
  const w = Math.trunc(Number(width));
  const h = Math.trunc(Number(height));
  if (!(w > 0 && h > 0)) return null;
  // Floored like the server's check (127 px wide SBS gives 63 px eyes).
  const eye = layout === 'sbs' ? { width: Math.floor(w / 2), height: h } : { width: w, height: Math.floor(h / 2) };
  return eye.width < MIN_EYE_SIDE || eye.height < MIN_EYE_SIDE ? eye : null;
}

// Whether the server can convert a raw fisheye frame of this size posted in
// `layout`: two circles side by side (a wide frame, 'sbs') or stacked (a tall
// one, 'tb'), or one circle in a frame of any shape ('mono'), each cropped
// eye at least 64×64; or two back-to-back circles either way ('360'), each
// at least 64×64 (server/fisheye.py output_size, uploads.py
// _check_fisheye_frame).
export function fisheyeFrameOk(width, height, layout = 'sbs') {
  const w = Math.trunc(Number(width));
  const h = Math.trunc(Number(height));
  if (!(w > 0 && h > 0)) return false;
  if (layout === 'mono') return Math.min(w, h) >= MIN_EYE_SIDE;
  if (layout === '360') return w !== h && Math.min(Math.floor(Math.max(w, h) / 2), Math.min(w, h)) >= MIN_EYE_SIDE;
  if (w === h || (layout !== 'sbs' && layout !== 'tb') || (layout === 'sbs') !== (w > h)) return false;
  const even = (value) => value - (value % 2);
  const [half, across, circle] = w > h ? [Math.floor(w / 2), h, 0.979] : [Math.floor(h / 2), w, 1.021];
  const eye = even(Math.min(2880, even(Math.min(Math.round(circle * half), across))));
  return eye >= MIN_EYE_SIDE;
}

/** "2048×2048 ×2 · 3D" for a stereo post, the plain resolution otherwise. */
export function formatPostResolution(post) {
  const layout = stereoLayout(post);
  if (layout === 'mono') return formatResolution(post?.width, post?.height);
  const eye = stereoEyeSize(layout, post?.width, post?.height);
  const res = formatResolution(eye.width, eye.height);
  return res ? `${res} ×2 · 3D` : '3D';
}

/**
 * CSS class that crops a raw stereo file to its left eye ('' when not
 * needed). Only legacy 3D posts without a 2D rendition serve the raw file.
 */
export function stereoCropClass(post) {
  const layout = stereoLayout(post);
  return layout !== 'mono' && post?.stereo_crop ? `sx-stereo-crop-${layout}` : '';
}
