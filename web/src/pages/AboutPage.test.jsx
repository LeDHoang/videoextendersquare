import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import AboutPage from './AboutPage.jsx';
import { ABOUT_FAQ, ABOUT_INTRO, ABOUT_SECTIONS } from './aboutText.js';

describe('AboutPage', () => {
  it('renders every section and FAQ and links to pricing', () => {
    render(<MemoryRouter><AboutPage /></MemoryRouter>);
    expect(screen.getByText(ABOUT_INTRO)).toBeInTheDocument();
    for (const [heading] of ABOUT_SECTIONS) expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
    for (const [q] of ABOUT_FAQ) expect(screen.getByText(q)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /pricing/i })).toHaveAttribute('href', '/pricing');
  });
});
