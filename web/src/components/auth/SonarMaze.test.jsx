import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SonarMaze } from './SonarMaze.jsx';

const RAIL = { w: 343, h: 160 };
const COPY_BOTTOM = 46;

describe('SonarMaze on the phone strip', () => {
  let drawn; // y of everything drawn that can be seen
  let frames;
  let media;
  let listeners;
  const saved = {};

  beforeEach(() => {
    drawn = [];
    frames = [];
    listeners = new Set();
    media = { matches: false, addEventListener: (type, fn) => listeners.add(fn), removeEventListener: (type, fn) => listeners.delete(fn) };
    vi.stubGlobal('matchMedia', () => media);
    vi.stubGlobal('requestAnimationFrame', (fn) => frames.push(fn));
    vi.stubGlobal('cancelAnimationFrame', () => { frames.length = 0; });
    const alpha = (style) => Number(String(style).match(/,([\d.]+)\)$/)?.[1] ?? 1);
    const ctx = {
      setTransform() {}, clearRect() {}, beginPath() {}, lineTo() {},
      measureText: () => ({ width: 7.2 }),
      moveTo(x, y) { this.at = y; },
      stroke() { if (alpha(this.strokeStyle)) drawn.push(this.at - 8); },
      fillText(chr, x, y) { if (alpha(this.fillStyle)) drawn.push(y - 8); },
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    const size = (name, value) => {
      saved[name] = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name) || Object.getOwnPropertyDescriptor(Element.prototype, name);
      Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: value });
    };
    size('offsetParent', () => document.body);
    size('clientWidth', () => RAIL.w);
    size('clientHeight', () => RAIL.h);
    size('offsetTop', () => 14);
    size('offsetHeight', () => COPY_BOTTOM - 14);
    document.createRange().constructor.prototype.getClientRects = () => [];
  });

  afterEach(() => {
    cleanup();
    for (const name of Object.keys(saved)) delete HTMLElement.prototype[name];
    delete document.createRange().constructor.prototype.getClientRects;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const mount = async () => {
    render(<div style={{ display: 'flex', flexDirection: 'row' }}><SonarMaze /><p>MEMBER ACCESS</p></div>);
    await act(async () => {});
  };
  const run = (count) => {
    for (let i = 0; i < count; i += 1) frames.splice(0).forEach((fn) => fn(1000 + i * 40));
  };

  it('draws nothing beside or behind the copy, whatever the waves do', async () => {
    await mount();
    run(120);
    expect(drawn.length).toBeGreaterThan(100);
    expect(Math.min(...drawn)).toBeGreaterThanOrEqual(COPY_BOTTOM);
  });

  it('stops when reduced motion is switched on with the page open, and shows the still maze', async () => {
    await mount();
    run(3);
    expect(frames).toHaveLength(1);
    drawn = [];
    await act(async () => { media.matches = true; listeners.forEach((fn) => fn()); });
    expect(frames).toHaveLength(0);
    expect(drawn.length).toBeGreaterThan(0);
    await act(async () => { media.matches = false; listeners.forEach((fn) => fn()); });
    expect(frames).toHaveLength(1);
  });
});
