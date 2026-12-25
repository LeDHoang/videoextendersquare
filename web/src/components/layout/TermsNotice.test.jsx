import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TermsNotice from './TermsNotice.jsx';

const mocks = vi.hoisted(() => ({ auth: { user: null, setUser: vi.fn() }, api: { post: vi.fn() } }));
vi.mock('../../hooks/AuthContext.jsx', () => ({ useAuth: () => mocks.auth }));
vi.mock('../../api/client.js', () => ({ api: mocks.api }));

const show = (terms_notice) => {
  mocks.auth.user = terms_notice === undefined ? null : { username: 'viewer', terms_notice };
  return render(<MemoryRouter><main id="main-content" tabIndex="-1"><TermsNotice /></main></MemoryRouter>);
};
const region = () => screen.queryByRole('region', { name: 'Terms of Service' });
const age = () => screen.queryByRole('checkbox', { name: 'I am 13 or older' });

describe('TermsNotice', () => {
  afterEach(cleanup);
  beforeEach(() => {
    mocks.api.post.mockReset().mockResolvedValue({ user: { username: 'viewer', terms_notice: null } });
    mocks.auth.setUser.mockReset();
  });

  it('stays away when nothing is due, signed out, or the server says nothing about it', () => {
    show(null);
    expect(region()).toBeNull();
    cleanup();
    show();
    expect(region()).toBeNull();
    cleanup();
    mocks.auth.user = { username: 'viewer' };
    render(<MemoryRouter><TermsNotice /></MemoryRouter>);
    expect(region()).toBeNull();
  });

  it('links the Terms and stores the version it showed when accepted', async () => {
    show({ version: '2026-10-20', accept_terms: true, confirm_age: false });
    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/terms');
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy');
    expect(age()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(mocks.auth.setUser).toHaveBeenCalledWith({ username: 'viewer', terms_notice: null }));
    expect(mocks.api.post).toHaveBeenCalledWith('/api/users/me/terms', { version: '2026-10-20', accept_terms: true, confirm_age: false });
    expect(document.getElementById('main-content')).toHaveFocus();
  });

  it('asks for the age in the same notice, unticked, and sends nothing without it', async () => {
    show({ version: '2026-10-20', accept_terms: true, confirm_age: true });
    expect(age()).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(mocks.api.post).not.toHaveBeenCalled();
    expect(age()).toHaveAccessibleDescription('Tick the box to confirm that you are 13 or older.');
    expect(age()).toBeInvalid();
    expect(age()).toHaveFocus();
    fireEvent.click(age());
    expect(age()).toBeValid();
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith('/api/users/me/terms', { version: '2026-10-20', accept_terms: true, confirm_age: true }));
  });

  it('does not talk of new Terms to someone who only has the age left to confirm', async () => {
    show({ version: '2026-10-20', accept_terms: false, confirm_age: true });
    expect(region()).not.toHaveTextContent(/not accepted/);
    fireEvent.click(age());
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith('/api/users/me/terms', { version: '2026-10-20', accept_terms: false, confirm_age: true }));
  });

  it('says so when saving fails, and can be tried again', async () => {
    mocks.api.post.mockRejectedValueOnce(new Error('ECHO is busy.'));
    show({ version: '2026-10-20', accept_terms: true, confirm_age: false });
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ECHO is busy.');
    expect(mocks.auth.setUser).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeEnabled();
  });
});
