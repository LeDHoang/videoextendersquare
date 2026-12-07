import { describe, expect, it } from 'vitest';
import { masterPlayable, resultPlayUrl } from './masterPlayable.js';

// A browser that decodes the codec strings containing any of `supported`.
const browser = (...supported) => ({ canPlayType: (type) => (supported.some((s) => type.includes(s)) ? 'probably' : '') });

describe('masterPlayable (the reels player rules)', () => {
  it('needs HEVC level 6.0 past 4096x2304 and level 5.0 under it', () => {
    const big = { master_codec: 'hevc', width: 3840, height: 3840 };
    expect(masterPlayable(big, browser('L150'))).toBe(false);
    expect(masterPlayable(big, browser('L150', 'L180'))).toBe(true);
    expect(masterPlayable({ master_codec: 'hevc', width: 2048, height: 2048 }, browser('L150'))).toBe(true);
  });

  it('refuses H.264 past level 5.2 and plays an unknown codec as before', () => {
    expect(masterPlayable({ master_codec: 'h264', width: 3840, height: 3840 }, browser('avc1'))).toBe(false);
    expect(masterPlayable({ master_codec: 'h264', width: 1920, height: 1080 }, browser())).toBe(true);
    expect(masterPlayable({ master_codec: null }, browser())).toBe(true);
    expect(masterPlayable({ master_codec: 'mvhevc', width: 10, height: 10 }, browser('L150', 'L180'))).toBe(false);
  });
});

describe('resultPlayUrl', () => {
  const ext = { preview_url: '/p.mp4', download_url: '/d', master_url: '/m.mp4', master_codec: 'hevc', master_width: 3840, master_height: 3840 };

  it('plays an Extend+ 4K master where HEVC level 6.0 decodes, else the 2048² preview', () => {
    expect(resultPlayUrl(ext, browser('L150', 'L180'))).toBe('/m.mp4');
    expect(resultPlayUrl(ext, browser('L150'))).toBe('/p.mp4');
  });

  it('keeps the browser copy for a master of unknown codec', () => {
    expect(resultPlayUrl({ preview_url: '/p.mp4', master_url: '/m.mp4' }, browser('L150', 'L180'))).toBe('/p.mp4');
    expect(resultPlayUrl({ download_url: '/d' }, browser())).toBe('/d');
    expect(resultPlayUrl(null)).toBeNull();
  });
});
