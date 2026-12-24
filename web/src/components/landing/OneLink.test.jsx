import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OneLink } from './LandingKit.jsx';

let show;
const play = vi.fn();
const pause = vi.fn();

beforeEach(() => {
  play.mockReset().mockResolvedValue();
  pause.mockReset();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(pause);
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { show = (isIntersecting) => callback([{ isIntersecting }]); }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('OneLink', () => {
  it('plays the three clips only on screen, and the button stops them', () => {
    render(<OneLink />);
    expect(play).not.toHaveBeenCalled();
    show(true);
    expect(play).toHaveBeenCalledTimes(3);
    show(false);
    expect(pause).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    show(true);
    expect(play).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
  });

  it('shows the stills and offers "Play" with reduced motion, or when the phone refuses to autoplay', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const { unmount } = render(<OneLink />);
    show(true);
    expect(play).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
    unmount();

    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    play.mockRejectedValue(Object.assign(new Error('low power mode'), { name: 'NotAllowedError' }));
    render(<OneLink />);
    await act(async () => show(true));
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
  });
});
