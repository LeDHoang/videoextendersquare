import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LandingPage from './LandingPage.jsx';
import * as copy from './landingText.js';

vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../api/client.js', () => ({ api: { get: () => Promise.reject(new Error('offline')) } }));
afterEach(cleanup);

describe('LandingPage', () => {
  it.each([
    ['share', copy.SHARE_HEADING, copy.SHARE_SECTIONS, copy.SHARE_FAQ, '/vr-social-media'],
    ['social', copy.SOCIAL_HEADING, copy.SOCIAL_SECTIONS, copy.SOCIAL_FAQ, '/share-vr180-360-video'],
  ])('%s: shows every section and question the crawler page has, and links the other page', (page, heading, sections, faq, other) => {
    const { container } = render(<MemoryRouter><LandingPage page={page} /></MemoryRouter>);
    expect(screen.getByRole('heading', { level: 1, name: heading })).toBeInTheDocument();
    for (const [title, paragraphs] of sections) {
      expect(screen.getByRole('heading', { level: 2, name: title })).toBeInTheDocument();
      // The numbers of the steps come from the list itself.
      for (const text of paragraphs) expect(screen.getByText(text.replace(/^\d+\. /, ''))).toBeInTheDocument();
    }
    for (const [question, answer] of faq) {
      expect(screen.getByText(question)).toBeInTheDocument();
      expect(screen.getByText(answer)).toBeInTheDocument();
    }
    expect(container.querySelector(`a[href="${other}"]`)).not.toBeNull();
    for (const link of screen.getAllByRole('link', { name: 'Post your video' })) expect(link).toHaveAttribute('href', '/signup?next=%2Fupload');
  });
});
