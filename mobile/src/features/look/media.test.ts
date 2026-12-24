import { API_ORIGIN } from '@/config';
import type { Reel } from '@/features/reels/types';
import { canLookAround, lookMedia } from './media';

const reel = (fields: Partial<Reel>): Reel => ({
  post_id: 'p', title: 't', caption: null, author_name: 'a', author_avatar_url: null, views: 0, likes: 0, saves: 0,
  duration_ms: 1000, width: 5760, height: 2880, aspect: 2, media_type: 'video', projection: 'equirect360',
  stereo_layout: 'mono', stereo_url: null, stereo_crop: false, url: '/media/o.mp4', display_url: '/media/o-mono.mp4',
  vr2k_url: '/media/o-2k.mp4', poster_url: null, master_codec: 'hevc', ...fields,
});
const files = (value: Reel, slide?: number) =>
  lookMedia(value, slide)?.sources.map(({ url, layout }) => `${url.replace(API_ORIGIN, '')} ${layout}`);

test('a flat post has no look around', () => {
  expect(canLookAround(reel({ projection: 'flat' }))).toBe(false);
  expect(lookMedia(reel({ projection: 'flat' }))).toBeNull();
});

test('a video plays the copy with the whole frame, and the 2D copy when that fails', () => {
  expect(files(reel({}))).toEqual(['/media/o-2k.mp4 mono', '/media/o-mono.mp4 mono']);
  const pair = reel({ stereo_layout: 'sbs', url: '/media/o-mono.mp4', stereo_url: '/media/o.mp4', display_url: undefined });
  expect(files(pair)).toEqual(['/media/o-2k.mp4 sbs', '/media/o-mono.mp4 mono']);
});

test('the original is tried only when there is no copy and a phone can decode it', () => {
  expect(files(reel({ vr2k_url: null }))).toEqual(['/media/o-mono.mp4 mono']);
  expect(files(reel({ vr2k_url: null, width: 3840, height: 1920 }))).toEqual(['/media/o.mp4 mono', '/media/o-mono.mp4 mono']);
  expect(files(reel({ vr2k_url: null, width: 3840, height: 1920, master_codec: 'mvhevc' }))).toEqual(['/media/o-mono.mp4 mono']);
});

test('a 3D post without its left-eye copy is cropped from the pair', () => {
  const pair = reel({ stereo_layout: 'tb', stereo_crop: true, url: '/media/o.mp4', stereo_url: '/media/o.mp4', vr2k_url: null, width: 3840, height: 2160, master_codec: 'h264' });
  expect(files(pair)).toEqual(['/media/o.mp4 tb']);
});

test('a photo shows its large copy of the slide on screen, then the original', () => {
  const photo = (n: number, fields = {}) => ({
    url: `/media/${n}.jpg`, poster_url: null, display_url: null, vr_url: `/media/${n}-vr.webp`, width: 8192, height: 4096, aspect: 2,
    stereo_layout: 'mono' as const, stereo_url: null, stereo_crop: false, ...fields,
  });
  const post = reel({ media_type: 'image', images: [photo(1), photo(2, { stereo_layout: 'sbs', stereo_url: '/media/2-pair.jpg' })] });
  expect(files(post)).toEqual(['/media/1-vr.webp mono', '/media/1.jpg mono']);
  expect(files(post, 1)).toEqual(['/media/2-vr.webp mono', '/media/2-pair.jpg sbs']);
  expect(lookMedia(post)).toMatchObject({ kind: 'image', windowAspect: 2 });
});

test('the eye shape comes from the post itself, not from the copy', () => {
  const shape = (fields: Partial<Reel>) => lookMedia(reel(fields))?.windowAspect;
  expect(shape({ stereo_layout: 'sbs', width: 5760, height: 2880 })).toBe(1);
  expect(shape({ stereo_layout: 'tb', width: 3840, height: 3840 })).toBe(2);
  expect(shape({ width: null })).toBe(0);
});
