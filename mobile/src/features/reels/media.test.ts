import { parseCaptions } from './captions';
import { contain, formatLabel, photos, videoSources } from './media';
import { aReel } from './testing';

test('a video plays its H.264 copy first and falls back to the original', () => {
  expect(videoSources(aReel('a')).map((url) => url.replace(/^https?:\/\/[^/]+/, ''))).toEqual(['/media/a-mono.mp4', '/media/a.mp4']);
  expect(videoSources(aReel('a', { display_url: null }))).toHaveLength(1);
});

test('one eye is cut only out of a file that holds both', () => {
  const photo = { url: '/media/x.jpg', aspect: 1.5, stereo_layout: 'sbs' as const, stereo_crop: true };
  const reel = aReel('a', { media_type: 'image', images: [photo, { ...photo, stereo_crop: false }] as never });
  expect(photos(reel).map((entry) => entry.crop)).toEqual(['sbs', 'mono']);
});

test('the whole picture fits, whatever its shape', () => {
  const room = { width: 390, height: 700 };
  expect(contain(16 / 9, room)).toEqual({ width: 390, height: 219.375 });
  expect(contain(0.5, room)).toEqual({ width: 350, height: 700 });
});

test('the format is named only when it is special', () => {
  expect(formatLabel(aReel('a'))).toBe('');
  expect(formatLabel(aReel('a', { projection: 'equirect180', stereo_layout: 'sbs' }))).toBe('180° · 3D');
});

test('captions: cues with ids, settings, tags and hours', () => {
  const file = 'WEBVTT\r\n\r\nNOTE hi\r\n\r\n1\r\n00:01.500 --> 00:03.000 line:90%\r\n<v Ann>Tea &amp; rain</v>\r\nagain\r\n\r\n01:00:00.000 --> 01:00:02.000\r\nLate';
  expect(parseCaptions(file)).toEqual([{ start: 1.5, end: 3, text: 'Tea & rain\nagain' }, { start: 3600, end: 3602, text: 'Late' }]);
});
