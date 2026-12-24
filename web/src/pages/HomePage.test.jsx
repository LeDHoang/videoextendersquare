import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HomePage from './HomePage.jsx';
import { HOME_HEADING, HOME_SECTIONS } from './landingText.js';

const auth = vi.hoisted(() => ({ value: { user: null, loading: false } }));
const client = vi.hoisted(() => ({ get: vi.fn(), hint: false }));
vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => auth.value }));
vi.mock('../api/client.js', () => ({ api: { get: client.get }, hasSessionHint: () => client.hint }));

const renderHome = () => render(
  <MemoryRouter initialEntries={['/']}>
    <Routes>
      <Route path="/" element={<HomePage />} />
      <Route path="/reels" element={<div>FEED</div>} />
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  auth.value = { user: null, loading: false };
  client.hint = false;
  client.get.mockReset().mockResolvedValue({ videos: [
    { post_id: 'p1', title: 'Dark Hedges', poster_url: '/p1.jpg', projection: 'equirect360', creator: { username: 'mira' } },
    { post_id: 'p2', title: 'No poster yet' },
  ] });
});
afterEach(cleanup);

describe('HomePage', () => {
  it('tells a signed-out visitor what ECHO is and links real reels', async () => {
    renderHome();
    expect(screen.getByRole('heading', { level: 1, name: HOME_HEADING })).toBeInTheDocument();
    for (const [heading] of HOME_SECTIONS) expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
    for (const link of screen.getAllByRole('link', { name: 'Post your video' })) expect(link).toHaveAttribute('href', '/signup?next=%2Fupload');
    const reel = await screen.findByRole('link', { name: /Dark Hedges/ });
    expect(reel).toHaveAttribute('href', '/reels/p1');
    expect(reel).toHaveTextContent('360°');
    expect(reel).toHaveTextContent('@mira');
    expect(screen.queryByText('No poster yet')).toBeNull();
  });

  it('shows while the session check is still out: Googlebot may not call /api/auth/me, so it never ends', () => {
    auth.value = { user: null, loading: true };
    renderHome();
    expect(screen.getByRole('heading', { level: 1, name: HOME_HEADING })).toBeInTheDocument();
  });

  it('waits instead of flashing the page at a returning member, then opens the feed', async () => {
    auth.value = { user: null, loading: true };
    client.hint = true;
    const { unmount } = renderHome();
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(client.get).not.toHaveBeenCalled();
    unmount();
    auth.value = { user: { id: 'u1' }, loading: false };
    renderHome();
    await waitFor(() => expect(screen.getByText('FEED')).toBeInTheDocument());
  });

  it('reads fine when the reels cannot load', async () => {
    client.get.mockRejectedValue(new Error('down'));
    renderHome();
    await waitFor(() => expect(client.get).toHaveBeenCalled());
    expect(screen.queryByRole('list', { name: 'Latest reels' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Watch reels' })).toHaveAttribute('href', '/reels');
  });
});
