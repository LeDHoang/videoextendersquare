import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageContent } from './MessagingPanel.jsx';

const reelMessage = { kind: 'reel', post: { id: 'p1', title: 'Harbour', media_type: 'video', url: '/m/p1.mp4', poster_url: '/m/p1.jpg' } };

function renderReel() {
  return render(<MemoryRouter><MessageContent message={reelMessage} /></MemoryRouter>);
}

function mockReducedMotion(reduce) {
  vi.stubGlobal('matchMedia', (query) => ({ matches: reduce && query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }));
}

describe('shared reel card in messages', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('autoplays the preview normally', () => {
    mockReducedMotion(false);
    const { container } = renderReel();
    expect(container.querySelector('video').autoplay).toBe(true);
  });

  it('does not autoplay under prefers-reduced-motion', () => {
    mockReducedMotion(true);
    const { container } = renderReel();
    const video = container.querySelector('video');
    expect(video.autoplay).toBe(false);
    expect(video.getAttribute('poster')).toBe('/m/p1.jpg');
  });
});
