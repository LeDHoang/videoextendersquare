import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ConfirmEmailPage from './ConfirmEmailPage.jsx';

const mocks = vi.hoisted(() => ({ auth: { user: null, refresh: vi.fn() }, api: { post: vi.fn() } }));
vi.mock('../api/client.js', () => ({ api: mocks.api }));
vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => mocks.auth }));

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes><Route path="/confirm-email" element={<ConfirmEmailPage />} /></Routes>
  </MemoryRouter>,
);
const press = () => fireEvent.click(screen.getByRole('button', { name: 'CONFIRM NEW EMAIL' }));

describe('ConfirmEmailPage', () => {
  beforeEach(() => {
    mocks.api.post.mockReset();
    mocks.auth.refresh.mockReset();
    mocks.auth.user = null;
  });
  afterEach(cleanup);

  it('changes nothing until the button is pressed: mail scanners open links too', async () => {
    mocks.api.post.mockResolvedValue({ ok: true, email: 'new@example.com' });
    renderAt('/confirm-email?token=abc');
    expect(mocks.api.post).not.toHaveBeenCalled();
    press();
    expect(await screen.findByRole('heading', { level: 1, name: 'EMAIL CHANGED' })).toBeInTheDocument();
    expect(mocks.api.post).toHaveBeenCalledWith('/api/auth/confirm-email-change', { token: 'abc' });
    expect(screen.getByRole('status')).toHaveTextContent('new@example.com');
    expect(screen.getByRole('status')).toHaveFocus();
    expect(screen.getByRole('link', { name: 'SIGN IN' })).toHaveAttribute('href', '/login');
    expect(mocks.auth.refresh).not.toHaveBeenCalled();
  });

  it('reloads the account and links back to settings when signed in here', async () => {
    mocks.auth.user = { id: 'u1' };
    mocks.api.post.mockResolvedValue({ ok: true, email: 'new@example.com' });
    renderAt('/confirm-email?token=abc');
    press();
    expect(await screen.findByRole('link', { name: 'BACK TO SETTINGS' })).toHaveAttribute('href', '/settings/profile');
    expect(mocks.auth.refresh).toHaveBeenCalledTimes(1);
  });

  it('shows the expired state for a dead link, and for one without a token', async () => {
    mocks.api.post.mockRejectedValue(Object.assign(new Error('bad'), { code: 'INVALID_EMAIL_CHANGE_TOKEN', status: 400 }));
    renderAt('/confirm-email?token=old');
    press();
    expect(await screen.findByRole('heading', { level: 1, name: 'LINK EXPIRED' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'GO TO SETTINGS' })).toHaveAttribute('href', '/settings/profile');
    cleanup();
    renderAt('/confirm-email');
    expect(screen.getByRole('heading', { level: 1, name: 'LINK EXPIRED' })).toBeInTheDocument();
  });

  it('keeps the button after a failure that is not about the link', async () => {
    mocks.api.post.mockRejectedValueOnce(Object.assign(new Error('Too many requests. Try again shortly.'), { code: 'RATE_LIMITED', status: 429 }));
    renderAt('/confirm-email?token=abc');
    press();
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests.');
    await waitFor(() => expect(screen.getByRole('button', { name: 'CONFIRM NEW EMAIL' })).toBeEnabled());
  });
});
