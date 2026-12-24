import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TOWER } from './LandingKit.jsx';
import LookWindow from './LookWindow.jsx';

afterEach(cleanup);

describe('LookWindow', () => {
  it('keeps the still, and offers no drag, where WebGL cannot run (jsdom has none)', () => {
    const { container } = render(<LookWindow scene={TOWER} />);
    expect(screen.getByRole('img', { name: TOWER.alt })).toHaveAttribute('src', TOWER.still);
    expect(screen.getByRole('link', { name: 'CC BY 4.0' })).toBeInTheDocument();
    expect(screen.queryByText('Drag to look around')).toBeNull();
    expect(container.querySelector('[tabindex]')).toBeNull();
  });
});
