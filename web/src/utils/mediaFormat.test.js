import { describe, expect, it } from 'vitest';
import vectors from '../../../tests/fixtures/eye_aspect_vectors.json';
import {
  eyeAspect,
  eyeTooSmall,
  fisheyeFrameOk,
  formatClock,
  formatDuration,
  formatPostResolution,
  formatResolution,
  imagePostLabel,
  leftEyeSize,
  packRuntime,
  sphereStereoFrame,
  stereoCandidate,
  stereoCropClass,
  stereoEyeSize,
  stereoFrame,
  stereoLayout,
} from './mediaFormat.js';

describe('formatClock', () => {
  it('formats whole seconds, including zero', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(9)).toBe('0:09');
    expect(formatClock(75)).toBe('1:15');
    expect(formatClock(3723)).toBe('1:02:03');
  });

  it('rounds, and never goes negative or NaN', () => {
    expect(formatClock(14.6)).toBe('0:15');
    expect(formatClock(-3)).toBe('0:00');
    expect(formatClock(NaN)).toBe('0:00');
  });
});

describe('formatDuration', () => {
  it('formats minutes and seconds', () => {
    expect(formatDuration(29000)).toBe('0:29');
    expect(formatDuration(65000)).toBe('1:05');
    expect(formatDuration(14967)).toBe('0:15');
    expect(formatDuration(600000)).toBe('10:00');
  });

  it('adds hours past 59:59', () => {
    expect(formatDuration(3723000)).toBe('1:02:03');
  });

  it('shows at least one second for very short clips', () => {
    expect(formatDuration(375)).toBe('0:01');
  });

  it('is empty when unknown or invalid', () => {
    for (const value of [null, undefined, 0, -5, NaN, 'abc']) expect(formatDuration(value)).toBe('');
  });
});

describe('formatResolution', () => {
  it('joins width and height', () => {
    expect(formatResolution(3840, 3840)).toBe('3840×3840');
    expect(formatResolution('1280', '720')).toBe('1280×720');
  });

  it('is empty unless both sides are known', () => {
    expect(formatResolution(null, 720)).toBe('');
    expect(formatResolution(1280, 0)).toBe('');
    expect(formatResolution(undefined, undefined)).toBe('');
  });
});

describe('packRuntime', () => {
  const video = (ms) => ({ available: true, post: { media_type: 'video', duration_ms: ms } });

  it('sums the known runtimes of available videos', () => {
    expect(packRuntime([video(29000), video(14000), video(45000)])).toEqual({ ms: 88000, known: 3, complete: true });
  });

  it('flags a partial total when some video has no runtime', () => {
    expect(packRuntime([video(29000), video(null)])).toEqual({ ms: 29000, known: 1, complete: false });
  });

  it('counts image posts at their dwell time and skips unavailable reels', () => {
    const items = [
      video(10000),
      { available: true, post: { media_type: 'image', duration_ms: null } },
      { available: true, post: { media_type: 'image', dwell_ms: 6000, images: [{}, {}, {}] } },
      { available: false, post: null },
      { available: false, post: { media_type: 'video', duration_ms: 99000 } },
    ];
    expect(packRuntime(items)).toEqual({ ms: 10000 + 15000 + 6000, known: 3, complete: true });
  });

  it('handles empty or missing lists', () => {
    expect(packRuntime([])).toEqual({ ms: 0, known: 0, complete: true });
    expect(packRuntime(undefined)).toEqual({ ms: 0, known: 0, complete: true });
  });
});

describe('imagePostLabel', () => {
  it('labels single images, slideshows, and nothing for video', () => {
    expect(imagePostLabel({ media_type: 'image', images: [{}] })).toBe('IMAGE');
    expect(imagePostLabel({ media_type: 'image' })).toBe('IMAGE');
    expect(imagePostLabel({ media_type: 'image', images: [{}, {}, {}] })).toBe('IMAGES · 3');
    expect(imagePostLabel({ media_type: 'video' })).toBe('');
  });
});

describe('stereo helpers', () => {
  it('reads the layout and only trusts known values', () => {
    expect(stereoLayout({ stereo_layout: 'sbs' })).toBe('sbs');
    expect(stereoLayout({ stereo_layout: 'tb' })).toBe('tb');
    expect(stereoLayout({ stereo_layout: 'half' })).toBe('mono');
    expect(stereoLayout(null)).toBe('mono');
  });

  it('finds 2:1, 32:9, 1:2 and 9:32 candidates within 1%', () => {
    expect(stereoCandidate(3840, 1920)).toBe('sbs');
    expect(stereoCandidate(1920, 3840)).toBe('tb');
    expect(stereoCandidate(7680, 2160)).toBe('sbs');
    expect(stereoCandidate(2160, 7680)).toBe('tb');
    expect(stereoCandidate(3842, 1920)).toBe('sbs');
    expect(stereoCandidate(1920, 1080)).toBeNull();
    expect(stereoCandidate(3900, 1920)).toBeNull();
    expect(stereoCandidate(0, 0)).toBeNull();
  });

  it('never picks the near-square 9:8 and 8:9 frames by itself', () => {
    expect(stereoCandidate(2304, 2048)).toBeNull();
    expect(stereoCandidate(2048, 2304)).toBeNull();
    expect(stereoFrame(2304, 2048)).toEqual({ layout: 'sbs', manual: true, shape: '9:8' });
    expect(stereoFrame(2048, 2304)).toEqual({ layout: 'tb', manual: true, shape: '8:9' });
    expect(stereoFrame(3840, 1920)).toEqual({ layout: 'sbs', manual: false, shape: '2:1' });
    expect(stereoFrame(2160, 7680)).toEqual({ layout: 'tb', manual: false, shape: '9:32' });
    expect(stereoFrame(1000, 1000)).toBeNull();
    expect(stereoFrame(0, 10)).toBeNull();
  });

  it('finds the 360° eye pairs: a square top-bottom or a 4:1 side-by-side frame', () => {
    expect(sphereStereoFrame(4096, 4096)).toEqual({ layout: 'tb', shape: '1:1' });
    expect(sphereStereoFrame(8192, 2048)).toEqual({ layout: 'sbs', shape: '4:1' });
    expect(sphereStereoFrame(3840, 1920)).toBeNull();
    expect(sphereStereoFrame(0, 10)).toBeNull();
  });

  it('sizes one eye and labels stereo resolutions per eye', () => {
    expect(stereoEyeSize('sbs', 4096, 2048)).toEqual({ width: 2048, height: 2048 });
    expect(stereoEyeSize('tb', 2048, 4096)).toEqual({ width: 2048, height: 2048 });
    expect(formatPostResolution({ stereo_layout: 'sbs', width: 3840, height: 1920 })).toBe('1920×1920 ×2 · 3D');
    expect(formatPostResolution({ stereo_layout: 'mono', width: 2160, height: 2160 })).toBe('2160×2160');
    expect(formatPostResolution({ stereo_layout: 'tb' })).toBe('3D');
  });

  it('crops raw stereo files only when no 2D rendition exists', () => {
    expect(stereoCropClass({ stereo_layout: 'sbs', stereo_crop: true })).toBe('sx-stereo-crop-sbs');
    expect(stereoCropClass({ stereo_layout: 'tb', stereo_crop: true })).toBe('sx-stereo-crop-tb');
    expect(stereoCropClass({ stereo_layout: 'sbs', stereo_crop: false })).toBe('');
    expect(stereoCropClass({ stereo_layout: 'mono', stereo_crop: true })).toBe('');
  });
});

describe('eyeAspect', () => {
  it.each(vectors.cases)('$note: $w x $h $layout $projection', ({ w, h, layout, projection, half, aspect }) => {
    expect(eyeAspect(w, h, layout, projection, half ?? null)).toBeCloseTo(aspect, 4);
  });

  it('treats a missing layout and projection as flat mono', () => {
    expect(eyeAspect(1920, 1080)).toBeCloseTo(16 / 9, 6);
  });
});

describe('leftEyeSize', () => {
  it.each(vectors.left_eye)('$note: $w x $h $layout $projection', ({ w, h, layout, projection, half, eye }) => {
    expect(leftEyeSize(layout, w, h, projection, half ?? null)).toEqual({ width: eye[0], height: eye[1] });
  });
});

describe('eyeTooSmall', () => {
  it('floors each eye like the server does', () => {
    expect(eyeTooSmall('sbs', 127, 64)).toEqual({ width: 63, height: 64 });
    expect(eyeTooSmall('sbs', 128, 64)).toBeNull();
    expect(eyeTooSmall('tb', 64, 127)).toEqual({ width: 64, height: 63 });
    expect(eyeTooSmall('tb', 64, 128)).toBeNull();
    expect(eyeTooSmall('mono', 10, 10)).toBeNull();
  });
});

describe('fisheyeFrameOk', () => {
  it('accepts only frames wider than tall whose cropped eyes reach 64×64', () => {
    expect(fisheyeFrameOk(3840, 1920)).toBe(true);
    expect(fisheyeFrameOk(8192, 4096)).toBe(true);
    expect(fisheyeFrameOk(1080, 1920)).toBe(false);
    expect(fisheyeFrameOk(1920, 1920)).toBe(false);
    // half 65 -> circle round(63.6) = 64 -> eye 64; half 64 -> 62.
    expect(fisheyeFrameOk(130, 100)).toBe(true);
    expect(fisheyeFrameOk(128, 100)).toBe(false);
    expect(fisheyeFrameOk(200, 63)).toBe(false);
    expect(fisheyeFrameOk(undefined, 1080)).toBe(false);
  });

  it('accepts stacked circles in a tall frame posted as TB', () => {
    expect(fisheyeFrameOk(3840, 7680, 'tb')).toBe(true);
    expect(fisheyeFrameOk(1080, 1920, 'tb')).toBe(true);
    expect(fisheyeFrameOk(3840, 1920, 'tb')).toBe(false);
    expect(fisheyeFrameOk(1920, 1920, 'tb')).toBe(false);
    // half 64 -> circle round(65.3) = 65 -> eye 64; half 62 -> 62.
    expect(fisheyeFrameOk(100, 128, 'tb')).toBe(true);
    expect(fisheyeFrameOk(100, 124, 'tb')).toBe(false);
    expect(fisheyeFrameOk(63, 200, 'tb')).toBe(false);
    expect(fisheyeFrameOk(3840, 7680, null)).toBe(false);
  });

  it('accepts one circle in a frame of any shape', () => {
    for (const [w, h] of [[3000, 2000], [2000, 3000], [1080, 1080], [64, 200]]) expect(fisheyeFrameOk(w, h, 'mono')).toBe(true);
    expect(fisheyeFrameOk(200, 63, 'mono')).toBe(false);
    expect(fisheyeFrameOk(0, 100, 'mono')).toBe(false);
  });

  it('accepts two back-to-back circles side by side or stacked, each 64 px or more', () => {
    for (const [w, h] of [[6080, 3040], [1440, 2880], [128, 64], [64, 128]]) expect(fisheyeFrameOk(w, h, '360')).toBe(true);
    for (const [w, h] of [[2000, 2000], [126, 63], [63, 126], [0, 64]]) expect(fisheyeFrameOk(w, h, '360')).toBe(false);
  });
});
