import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SupportInbox from './SupportInbox.jsx';

const mocks = vi.hoisted(() => ({
  auth: { user: { username: 'viewer', unread_notices: 1 }, refresh: vi.fn() },
  api: { get: vi.fn(), post: vi.fn() },
}));

vi.mock('../../api/client.js', () => ({ api: mocks.api }));
vi.mock('../../hooks/AuthContext.jsx', () => ({ useAuth: () => mocks.auth }));

const notice = {
  id: 'n1', kind: 'content_removed', title: 'We removed your post',
  body: 'We removed your post “Sunset” because it breaks our community rules: Spam.',
  link: '/support?category=appeal', link_label: 'Appeal', created_at: '2026-12-18T03:00:00+00:00', read: false,
};
const request = {
  id: 'req-1', category: 'account', status: 'in_progress', subject: 'Login', created_at: '2026-12-17T03:00:00+00:00',
  replies: [{ body: 'Try signing out of the Quest browser first.', created_at: '2026-12-18T03:00:00+00:00' }],
};

const respond = ({ notices = [notice], unread = 1, requests = [request] } = {}) => (path) => {
  if (path === '/api/notices') return Promise.resolve({ notices, unread });
  if (path === '/api/support/mine') return Promise.resolve({ requests });
  return Promise.reject(new Error('unexpected ' + path));
};
const renderInbox = () => render(<MemoryRouter><SupportInbox /></MemoryRouter>);

describe('SupportInbox', () => {
  beforeEach(() => {
    mocks.api.get.mockReset();
    mocks.api.post.mockReset().mockResolvedValue({ unread: 0 });
    mocks.auth.refresh.mockReset();
  });
  afterEach(cleanup);

  it('shows notices with their appeal link, marks them read and refreshes the unread count', async () => {
    mocks.api.get.mockImplementation(respond());
    renderInbox();
    await waitFor(() => expect(screen.getByText('We removed your post')).toBeTruthy());
    expect(screen.getByText(/community rules: Spam/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Appeal' })).toHaveAttribute('href', '/support?category=appeal');
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith('/api/notices/read', {}));
    await waitFor(() => expect(mocks.auth.refresh).toHaveBeenCalled());
  });

  it('lists the person\'s own requests with staff replies', async () => {
    mocks.api.get.mockImplementation(respond({ unread: 0 }));
    renderInbox();
    await waitFor(() => expect(screen.getByText('Login')).toBeTruthy());
    expect(screen.getByText('IN PROGRESS')).toBeTruthy();
    expect(screen.getByText('Try signing out of the Quest browser first.')).toBeTruthy();
    expect(screen.getByText(/Reply from ECHO support/)).toBeTruthy();
    // Nothing unread: nothing to mark.
    expect(mocks.api.post).not.toHaveBeenCalled();
  });

  it('says so when there is nothing yet, and shows an error when loading fails', async () => {
    mocks.api.get.mockImplementation(respond({ notices: [], unread: 0, requests: [] }));
    renderInbox();
    await waitFor(() => expect(screen.getByText(/No notices yet/)).toBeTruthy());
    expect(screen.getByText(/not sent a request/)).toBeTruthy();
    cleanup();
    mocks.api.get.mockRejectedValue(new Error('down'));
    renderInbox();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Could not load your notices/));
  });
});
