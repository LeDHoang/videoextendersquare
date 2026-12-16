import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn() } }));
vi.mock('../../api/client.js', () => ({ api: mocks.api }));

import ContentPanel from './ContentPanel.jsx';

const post = (id, fields) => ({
  type: 'post', id, owner: 'bob', owner_id: 'u1', text: id, status: 'deleted', link: `/reels/${id}`,
  created_at: '2026-12-14T10:00:00Z', purged: false, ...fields,
});

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('ContentPanel', () => {
  it('offers RESTORE only for a staff removal; an author-deleted post says so', async () => {
    // Two-browser bug 4 (2026-12-14): the API refuses to restore what the author deleted.
    mocks.api.get.mockResolvedValue({
      items: [
        post('staff-removed', { removed: true, removed_by: 'staff', restorable: true }),
        post('author-deleted', { removed: true, removed_by: 'author', restorable: false }),
        post('account-gone', { removed: true, removed_by: 'account', restorable: false }),
      ],
      next_cursor: null,
    });
    render(<ContentPanel viewer={{ role: 'admin' }} onOpenUser={() => {}} />);
    await waitFor(() => expect(screen.getByText('staff-removed')).toBeTruthy());
    const row = (id) => screen.getByText(id).closest('li');
    expect(within(row('staff-removed')).getByText('RESTORE')).toBeTruthy();
    expect(within(row('staff-removed')).getByText(/POST · REMOVED ·/)).toBeTruthy();
    expect(within(row('author-deleted')).queryByText('RESTORE')).toBeNull();
    expect(within(row('author-deleted')).getByText(/POST · DELETED BY AUTHOR ·/)).toBeTruthy();
    expect(within(row('account-gone')).queryByText('RESTORE')).toBeNull();
    expect(within(row('account-gone')).getByText(/POST · ACCOUNT DELETED ·/)).toBeTruthy();
    // Purging stays possible for legal and privacy requests, whoever took the post down.
    expect(within(row('author-deleted')).getByText('PURGE MEDIA')).toBeTruthy();
  });
});
