import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TOWER } from './LandingKit.jsx';
import LookWindow, { halfTurn } from './LookWindow.jsx';

afterEach(cleanup);

describe('LookWindow', () => {
  it('keeps the still, and offers no drag, where WebGL cannot run (jsdom has none)', () => {
    const { container } = render(<LookWindow scene={TOWER} />);
    expect(screen.getByRole('img', { name: TOWER.alt })).toHaveAttribute('src', TOWER.still);
    expect(screen.getByRole('link', { name: 'CC BY 4.0' })).toBeInTheDocument();
    expect(screen.queryByText('Drag to look around')).toBeNull();
    expect(container.querySelector('[tabindex]')).toBeNull();
  });

  it('turns a VR180 view only as far as the half dome reaches', () => {
    expect(halfTurn(60, 1366, 569)).toBeCloseTo(32.8, 0);
    expect(halfTurn(60, 390, 591)).toBeGreaterThan(60);
    expect(halfTurn(170, 4000, 500)).toBe(0);
  });
});
