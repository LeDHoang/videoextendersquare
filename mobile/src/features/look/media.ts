import { mediaUrl } from '@/api/client';
import type { Reel, StereoLayout } from '@/api/types';
import type { LookMedia } from './types';

/** H.264 level 5.2's frame. Phones do not decode anything larger dependably. */
const LARGEST_FRAME = 4096 * 2304;

/**
 * What the look-around page shows for a 180° or 360° post, or null for a flat one. A phone shows one eye of a
 * 3D post. `slide` is the photo of an image post that is on screen.
 */
export function lookMedia(reel: Reel, slide = 0): LookMedia | null {
  if (reel.projection !== 'equirect180' && reel.projection !== 'equirect360') return null;
  const photo = reel.media_type === 'image' ? reel.images?.[slide] : undefined;
  const own = photo ?? reel;
  const layout = own.stereo_layout;
  // The 2D file: the left eye of a 3D post, unless the server has not made it yet (stereo_crop).
  const flat: [string | null | undefined, StereoLayout] = [layout === 'mono' ? (own.display_url ?? own.url) : own.url, 'mono'];
  const full: [string | null | undefined, StereoLayout] = [layout === 'mono' ? own.url : own.stereo_url, layout];
  const files = photo
    ? [[photo.stereo_crop ? null : photo.vr_url, 'mono'] as typeof flat, full]
    : [[reel.vr2k_url, layout] as typeof flat, ...(reel.vr2k_url || !fitsPhone(reel) ? [] : [full]), ...(own.stereo_crop ? [] : [flat])];
  const sources = files.flatMap(([file, fileLayout]) => {
    const url = mediaUrl(file);
    return url ? [{ url, layout: fileLayout }] : [];
  });
  if (!sources.length) return null;
  return {
    kind: photo ? 'image' : 'video',
    sources: sources.filter((source, i) => sources.findIndex((other) => other.url === source.url) === i),
    projection: reel.projection,
    geometry: reel.geometry,
    windowAspect: windowAspect(own.width, own.height, layout),
  };
}

/** The original is a last resort: only where the server knows a phone can decode it. */
function fitsPhone(reel: Reel): boolean {
  return (reel.master_codec === 'h264' || reel.master_codec === 'hevc') && (reel.width ?? 0) * (reel.height ?? 0) <= LARGEST_FRAME;
}

function windowAspect(width: number | null | undefined, height: number | null | undefined, layout: StereoLayout): number {
  if (!width || !height) return 0;
  if (layout === 'sbs') return width / 2 / height;
  if (layout === 'tb') return width / (height / 2);
  return width / height;
}
