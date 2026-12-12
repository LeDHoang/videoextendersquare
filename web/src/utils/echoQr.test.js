import { describe, expect, it } from 'vitest';
import { echoQrSvg } from './echoQr.js';

const REEL = 'https://sit.echomultiverse.com/reels/d5252f6b-5632-49e4-a87f-218a2f913797';

describe('echoQrSvg', () => {
  it('draws the GLASS code: 37 modules + a 4-module quiet zone, paper plate, red eyes, the Echo mark', () => {
    const svg = echoQrSvg(REEL);
    expect(svg).toMatch(/^<svg [^>]*viewBox="0 0 45 45"/);
    // Never inverted: the paper plate is always there, light behind dark modules.
    expect(svg).toContain('fill="#f4f1ea"');
    expect(svg.match(/fill="#c2250e"/g)).toHaveLength(3);
    expect(svg.match(/<image /g)).toHaveLength(1);
  });

  it('grows with a longer link and keeps the same pieces', () => {
    const svg = echoQrSvg(`https://sit.echomultiverse.com/packs/${'a'.repeat(84)}`);
    const size = Number(/viewBox="0 0 (\d+) /.exec(svg)[1]);
    expect(size).toBeGreaterThan(45);
    expect(svg.match(/fill="#c2250e"/g)).toHaveLength(3);
  });

  it('is the same for the same link', () => {
    expect(echoQrSvg(REEL)).toBe(echoQrSvg(REEL));
  });
});
