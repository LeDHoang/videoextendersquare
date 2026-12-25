import { mediaUrl } from '@/api/client';
import type { Reel, StereoLayout } from '@/api/types';

/** The files to play in turn: the H.264 copy that every phone decodes, then the original. */
export function videoSources(reel: Pick<Reel, 'url' | 'display_url'>): string[] {
  const urls = [reel.display_url, reel.url].map(mediaUrl).filter((url) => url !== null);
  return [...new Set(urls)];
}

export type Photo = { url: string; aspect: number; crop: StereoLayout };

/** The photos of an image post, each as one eye. */
export function photos(reel: Reel): Photo[] {
  const entries = reel.images?.length ? reel.images : [reel];
  return entries.flatMap((entry) => {
    const url = mediaUrl(entry.display_url ?? entry.url);
    return url ? [{ url, aspect: entry.aspect, crop: cropOf(entry) }] : [];
  });
}

/** The layout to cut one eye out of. 'mono' when the file already is one eye: the server makes that copy after a while. */
export const cropOf = (media: Pick<Reel, 'stereo_crop' | 'stereo_layout'>): StereoLayout => (media.stereo_crop ? media.stereo_layout : 'mono');

type Size = { width: number; height: number };

/** The largest box of that shape inside `room`. */
export function contain(aspect: number, room: Size): Size {
  const width = Math.min(room.width, room.height * (aspect || 1));
  return { width, height: width / (aspect || 1) };
}

/** 180° or 360°: what Look around can open. */
export const isSphere = (reel: Pick<Reel, 'projection'>) => reel.projection === 'equirect180' || reel.projection === 'equirect360';

/** The server's own label for reels made or changed with AI (`source` in server/social/services.py). */
export const isAiEdited = (reel: Pick<Reel, 'source'>) => reel.source === 'extended' || reel.source === 'converted';

/** What the picture is, when it is not a flat 2D one: "360° · 3D". */
export function formatLabel(reel: Pick<Reel, 'projection' | 'stereo_layout'>): string {
  const field = { flat: null, equirect180: '180°', equirect360: '360°' }[reel.projection];
  return [field, reel.stereo_layout === 'mono' ? null : '3D'].filter(Boolean).join(' · ');
}
