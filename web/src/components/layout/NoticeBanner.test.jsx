import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NoticeBanner from './NoticeBanner.jsx';

const mocks = vi.hoisted(() => ({ auth: { user: null } }));
vi.mock('../../hooks/AuthContext.jsx', () => ({ useAuth: () => mocks.auth }));

const renderAt = (path) => render(<MemoryRouter initialEntries={[path]}><NoticeBanner /></MemoryRouter>);

describe('NoticeBanner', () => {
  afterEach(cleanup);

  it('links unread notices to the Support page', () => {
    mocks.auth.user = { username: 'viewer', unread_notices: 2 };
    renderAt('/reels');
    expect(screen.getByRole('status')).toHaveTextContent('You have 2 new notices from ECHO.');
    expect(screen.getByRole('link', { name: 'READ' })).toHaveAttribute('href', '/support#notices');
  });

  it('stays hidden with nothing unread, signed out, or on the Support page itself', () => {
    mocks.auth.user = { username: 'viewer', unread_notices: 0 };
    renderAt('/reels');
    expect(screen.queryByRole('status')).toBeNull();
    cleanup();
    mocks.auth.user = null;
    renderAt('/reels');
    expect(screen.queryByRole('status')).toBeNull();
    cleanup();
    mocks.auth.user = { username: 'viewer', unread_notices: 1 };
    renderAt('/support');
    expect(screen.queryByRole('status')).toBeNull();
  });
});
