import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProfileSettingsPage from './ProfileSettingsPage.jsx';
import { ToastProvider } from '../components/ui/Toast.jsx';

const mocks = vi.hoisted(() => ({
  hardRedirect: vi.fn(),
  auth: { user: null, loading: false, setUser: vi.fn() },
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn(), upload: vi.fn() },
  wallet: { falKey: { configured: true, hint: '••••9883' } },
}));

vi.mock('../api/client.js', () => ({ api: mocks.api }));
vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => mocks.auth }));
vi.mock('../utils/hardRedirect.js', () => ({ hardRedirect: mocks.hardRedirect }));
vi.mock('../hooks/WalletContext.jsx', () => ({ useWallet: () => mocks.wallet }));

const OWNER = {
  id: 'u1',
  username: 'echodev',
  display_name: 'EchoDev',
  bio: 'hello',
  website: '',
  avatar_color: '#ff3b1f',
  avatar_url: null,
  can_moderate: false,
};

function renderPage() {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={['/settings/profile']}>
        <Routes>
          <Route path="/settings/profile" element={<ProfileSettingsPage />} />
          <Route path="/login" element={<div>LOGIN SCREEN</div>} />
          <Route path="/reels" element={<div>REELS SCREEN</div>} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
}

describe('ProfileSettingsPage', () => {
  afterEach(cleanup);

  beforeEach(() => {
    Object.values(mocks.api).forEach((fn) => fn.mockReset());
    mocks.auth.setUser.mockReset();
    mocks.hardRedirect.mockReset();
    mocks.auth.user = OWNER;
    mocks.auth.loading = false;
    mocks.api.get.mockResolvedValue({ users: [{ id: 'b1', username: 'spambot', display_name: 'Spam' }] });
  });

  it('says the blocked list could not load, with Retry, instead of "You haven\'t blocked anyone."', async () => {
    let failed = false;
    mocks.api.get.mockImplementation((path) => {
      if (path !== '/api/users/me/blocked') return Promise.resolve({});
      if (failed) return Promise.resolve({ users: [{ id: 'b1', username: 'spambot', display_name: 'Spam' }] });
      failed = true;
      return Promise.reject(Object.assign(new Error('Bad Gateway'), { status: 502 }));
    });
    renderPage();
    expect(await screen.findByText('Could not load blocked accounts.')).toBeInTheDocument();
    expect(screen.queryByText("You haven't blocked anyone.")).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('@spambot')).toBeInTheDocument();
  });

  it('sends signed-out visitors to login without rendering any editor', () => {
    mocks.auth.user = null;
    renderPage();
    expect(screen.getByText('LOGIN SCREEN')).toBeInTheDocument();
    expect(screen.queryByLabelText('DISPLAY NAME')).not.toBeInTheDocument();
    expect(mocks.api.get).not.toHaveBeenCalled();
  });

  it('heads the page with the title alone: no "signed in as" line or VIEW PROFILE key', () => {
    renderPage();
    expect(screen.getByRole('heading', { level: 1, name: 'Profile settings' })).toBeInTheDocument();
    expect(screen.queryByText(/SIGNED IN AS/)).toBeNull();
    expect(screen.queryByRole('link', { name: /view profile/i })).toBeNull();
    expect(screen.getByRole('heading', { level: 1 }).closest('header')).toHaveClass('sx-ps-head--title-only');
  });

  it('only edits the signed-in account, with the username locked', async () => {
    renderPage();
    const username = screen.getByLabelText('USERNAME');
    expect(username).toHaveValue('echodev');
    expect(username).toHaveAttribute('readonly');
    await screen.findByText('@spambot');
    expect(mocks.api.get).toHaveBeenCalledWith('/api/users/me/blocked');
  });

  it('saves display name, bio and a bare-domain website through PATCH /me', async () => {
    mocks.api.patch.mockResolvedValue({ user: { ...OWNER, bio: 'hi #test', website: 'test.com' } });
    renderPage();
    const save = screen.getByRole('button', { name: 'Save profile' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText('BIO'), { target: { value: 'hi #test' } });
    fireEvent.change(screen.getByLabelText('WEBSITE'), { target: { value: 'test.com' } });
    fireEvent.click(save);
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledWith('/api/users/me', {
      display_name: 'EchoDev', bio: 'hi #test', website: 'test.com',
    }));
    expect(await screen.findByText('Profile updated.')).toBeInTheDocument();
    expect(mocks.auth.setUser).toHaveBeenCalled();
  });

  it('previews the public profile as it is typed, before saving', () => {
    renderPage();
    const preview = screen.getByRole('group', { name: 'Profile preview' });
    expect(within(preview).getByText('EchoDev')).toBeInTheDocument();
    expect(within(preview).getByText('@echodev')).toBeInTheDocument();
    expect(within(preview).getByText('hello')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('DISPLAY NAME'), { target: { value: 'New Name' } });
    fireEvent.change(screen.getByLabelText('BIO'), { target: { value: 'hi #test' } });
    fireEvent.change(screen.getByLabelText('WEBSITE'), { target: { value: 'https://test.com' } });
    expect(within(preview).getByText('New Name')).toBeInTheDocument();
    expect(preview).toHaveTextContent('hi #test');
    expect(within(preview).getByText('test.com ↗')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('DISPLAY NAME'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('BIO'), { target: { value: '' } });
    expect(within(preview).getByText('echodev')).toBeInTheDocument();
    expect(within(preview).getByText('No bio yet.')).toBeInTheDocument();
    expect(mocks.api.patch).not.toHaveBeenCalled();
  });

  it('opens the photo picker from the avatar itself', () => {
    const pick = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    try {
      renderPage();
      expect(screen.queryByRole('button', { name: /Upload photo/i })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Upload profile photo' }));
      expect(pick).toHaveBeenCalledTimes(1);
      expect(pick.mock.contexts[0]).toBe(screen.getByLabelText('Choose avatar image'));
    } finally {
      pick.mockRestore();
    }
  });

  it('offers to change or remove a photo once one is set', () => {
    mocks.auth.user = { ...OWNER, avatar_url: '/media/avatars/u1.webp' };
    renderPage();
    expect(screen.getByRole('button', { name: 'Change profile photo' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove photo' })).toBeInTheDocument();
  });

  it('shows a rejected save inline next to the button', async () => {
    mocks.api.patch.mockRejectedValue(new Error('Enter a valid website such as example.com or https://example.com.'));
    renderPage();
    fireEvent.change(screen.getByLabelText('WEBSITE'), { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/valid website/);
  });

  it('puts a field-specific save error under that field and links it to the input', async () => {
    const error = Object.assign(new Error('Enter a valid website such as example.com or https://example.com.'), {
      detail: { field: 'website' },
    });
    mocks.api.patch.mockRejectedValue(error);
    renderPage();
    const website = screen.getByLabelText('WEBSITE');
    fireEvent.change(website, { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/valid website/);
    expect(website).toHaveAttribute('aria-invalid', 'true');
    expect(website).toHaveAccessibleDescription(/valid website/);
    fireEvent.change(website, { target: { value: 'example.com' } });
    expect(website).not.toHaveAttribute('aria-invalid');
  });

  it('says why account deletion is locked until both fields are filled', () => {
    renderPage();
    const remove = screen.getByRole('button', { name: 'Delete account' });
    expect(remove).toHaveAccessibleDescription('Enter your password and type your username to delete.');
    // read out from the start, but shown on screen only once the form is started
    const why = screen.getByText('Enter your password and type your username to delete.');
    expect(why).toHaveClass('sx-sr-only');
    fireEvent.change(screen.getByLabelText('PASSWORD', { selector: '#ps-delete-password' }), { target: { value: 'pw' } });
    expect(why).toHaveClass('sx-ps-hint');
    fireEvent.change(screen.getByLabelText(/TO CONFIRM/), { target: { value: 'echodev' } });
    expect(remove).toBeEnabled();
    expect(screen.queryByText('Enter your password and type your username to delete.')).not.toBeInTheDocument();
  });

  it('says why Change password is locked, naming the first unmet requirement', () => {
    renderPage();
    const change = screen.getByRole('button', { name: 'Change password' });
    expect(change).toHaveAccessibleDescription('Enter your current password to change it.');
    fireEvent.change(screen.getByLabelText('CURRENT PASSWORD', { selector: '#ps-current-password' }), { target: { value: 'old-password-1' } });
    fireEvent.change(screen.getByLabelText('NEW PASSWORD'), { target: { value: 'short' } });
    expect(change).toHaveAccessibleDescription(/^Your new password needs \d+–\d+ characters\.$/);
    fireEvent.change(screen.getByLabelText('NEW PASSWORD'), { target: { value: 'old-password-1' } });
    expect(change).toHaveAccessibleDescription('Your new password must be different from the current one.');
    fireEvent.change(screen.getByLabelText('NEW PASSWORD'), { target: { value: 'a-much-longer-1!' } });
    expect(change).toBeEnabled();
    expect(change).not.toHaveAttribute('aria-describedby');
  });

  it('sends fal key changes to the wallet instead of editing the key here', () => {
    renderPage();
    expect(screen.getByText(/SAVED ••••9883/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Manage key in wallet' })).toHaveAttribute('href', '/wallet#fal-key');
    expect(screen.queryByRole('button', { name: 'Save key' })).not.toBeInTheDocument();
  });

  it('blocks a handle (stripping @) and refreshes the blocked list', async () => {
    mocks.api.put.mockResolvedValue({ blocked: true });
    renderPage();
    await screen.findByText('@spambot');
    fireEvent.change(screen.getByLabelText('BLOCK SOMEONE'), { target: { value: '@troll' } });
    fireEvent.click(screen.getByRole('button', { name: 'Block' }));
    await waitFor(() => expect(mocks.api.put).toHaveBeenCalledWith('/api/users/troll/block'));
    expect(await screen.findByText('@troll blocked.')).toBeInTheDocument();
  });

  it('keeps password change and account deletion locked until their rules pass', () => {
    renderPage();
    const change = screen.getByRole('button', { name: 'Change password' });
    expect(change).toBeDisabled();
    fireEvent.change(screen.getByLabelText('CURRENT PASSWORD', { selector: '#ps-current-password' }), { target: { value: 'old-password-1' } });
    fireEvent.change(screen.getByLabelText('NEW PASSWORD'), { target: { value: 'short' } });
    expect(change).toBeDisabled();
    fireEvent.change(screen.getByLabelText('NEW PASSWORD'), { target: { value: 'a-much-longer-1!' } });
    expect(change).toBeEnabled();

    const terminate = screen.getByRole('button', { name: 'Delete account' });
    fireEvent.change(screen.getByLabelText('PASSWORD', { selector: '#ps-delete-password' }), { target: { value: 'pw' } });
    expect(terminate).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/TO CONFIRM/), { target: { value: 'echodev' } });
    expect(terminate).toBeEnabled();
  });

  it('lets each password field be revealed independently, and hides them by default', () => {
    renderPage();
    const current = screen.getByLabelText('CURRENT PASSWORD', { selector: '#ps-current-password' });
    const fresh = screen.getByLabelText('NEW PASSWORD');
    expect(current).toHaveAttribute('type', 'password');
    expect(fresh).toHaveAttribute('type', 'password');
    fireEvent.click(screen.getByRole('button', { name: 'Show new password' }));
    expect(fresh).toHaveAttribute('type', 'text');
    expect(current).toHaveAttribute('type', 'password');
    expect(screen.getByRole('button', { name: 'Hide new password' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Show current password' }));
    expect(current).toHaveAttribute('type', 'text');
    fireEvent.click(screen.getByRole('button', { name: 'Hide new password' }));
    expect(fresh).toHaveAttribute('type', 'password');
    // the account-deletion password stays masked
    expect(screen.getByLabelText('PASSWORD', { selector: '#ps-delete-password' })).toHaveAttribute('type', 'password');
  });

  it('shows a live strength meter for the new password, using the server minimum', () => {
    renderPage();
    const meter = () => screen.getByRole('img', { name: /Password strength/ });
    expect(meter()).toHaveAccessibleName('Password strength: not started');
    const fresh = screen.getByLabelText('NEW PASSWORD');
    fireEvent.change(fresh, { target: { value: 'short' } });
    expect(meter()).toHaveAccessibleName('Password strength: TOO SHORT');
    fireEvent.change(fresh, { target: { value: 'abcdefghij' } });
    expect(meter()).toHaveAccessibleName('Password strength: MINIMUM MET');
    fireEvent.change(fresh, { target: { value: 'abcdefghijklm1!' } });
    expect(meter()).toHaveAccessibleName('Password strength: STRONG');
  });

  it('shows friendly errors for self-block and unknown handles and leaves the list alone', async () => {
    renderPage();
    await screen.findByText('@spambot');
    const apiError = (code, message) => Object.assign(new Error(message), { code });
    mocks.api.put.mockRejectedValueOnce(apiError('SELF_BLOCK', 'You cannot block yourself.'));
    fireEvent.change(screen.getByLabelText('BLOCK SOMEONE'), { target: { value: 'echodev' } });
    fireEvent.click(screen.getByRole('button', { name: 'Block' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("You can't block yourself.");
    mocks.api.put.mockRejectedValueOnce(apiError('USER_NOT_FOUND', 'Profile not found.'));
    fireEvent.change(screen.getByLabelText('BLOCK SOMEONE'), { target: { value: 'ghost' } });
    fireEvent.click(screen.getByRole('button', { name: 'Block' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('No active profile has that handle.'));
    expect(mocks.api.get.mock.calls.filter(([path]) => path === '/api/users/me/blocked')).toHaveLength(1); // list only fetched on mount, never refreshed after a failure
    expect(screen.getByText('@spambot')).toBeInTheDocument();
  });

  it('keeps the block button disabled for an empty or @-only handle', () => {
    renderPage();
    const block = screen.getByRole('button', { name: 'Block' });
    expect(block).toBeDisabled();
    fireEvent.change(screen.getByLabelText('BLOCK SOMEONE'), { target: { value: '  @@ ' } });
    expect(block).toBeDisabled();
  });

  it('unblocks a handle and drops it from the list', async () => {
    mocks.api.delete.mockResolvedValue({ blocked: false });
    renderPage();
    await screen.findByText('@spambot');
    fireEvent.click(screen.getByRole('button', { name: 'Unblock' }));
    await waitFor(() => expect(mocks.api.delete).toHaveBeenCalledWith('/api/users/spambot/block'));
    expect(await screen.findByText("You haven't blocked anyone.")).toBeInTheDocument();
    expect(screen.getByText('@spambot unblocked.')).toBeInTheDocument();
  });

  it('is titled Delete account and has no avatar SIGNED IN badge', () => {
    renderPage();
    expect(screen.getByRole('heading', { name: 'Delete account' })).toBeInTheDocument();
    expect(screen.queryByText('PURGE PROTOCOL', { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByText('● SIGNED IN')).not.toBeInTheDocument();
  });

  it('warns that sent messages are hidden from contacts but kept for moderation', () => {
    renderPage();
    expect(screen.getByText(/Messages you sent are hidden from others but kept for safety review\./)).toBeInTheDocument();
  });

  function armDelete(password = 'pw-correct-1', typed = 'echodev') {
    fireEvent.change(screen.getByLabelText('PASSWORD', { selector: '#ps-delete-password' }), { target: { value: password } });
    fireEvent.change(screen.getByLabelText(/TO CONFIRM/), { target: { value: typed } });
    return screen.getByRole('button', { name: 'Delete account' });
  }

  it('does not delete when the typed handle is wrong, even with a password', () => {
    renderPage();
    expect(armDelete('pw-correct-1', 'someone-else')).toBeDisabled();
    fireEvent.submit(screen.getByLabelText(/TO CONFIRM/).closest('form'));
    expect(mocks.api.delete).not.toHaveBeenCalled();
  });

  it('accepts the handle case-insensitively with a leading @ and deletes through DELETE /me', async () => {
    mocks.api.delete.mockResolvedValue({ ok: true });
    renderPage();
    fireEvent.click(armDelete('pw-correct-1', '@EchoDev'));
    expect(mocks.api.delete).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete my account' }));
    await waitFor(() => expect(mocks.api.delete).toHaveBeenCalledWith('/api/users/me', {
      current_password: 'pw-correct-1', confirmation: 'DELETE',
    }));
    // Full reload to /reels — never the login page, and no half-signed-out client state.
    await waitFor(() => expect(mocks.hardRedirect).toHaveBeenCalledWith('/reels'));
  });

  it('asks for confirmation first, and cancelling deletes nothing', () => {
    renderPage();
    fireEvent.click(armDelete());
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent(/This can't be undone\./);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep my account' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(mocks.api.delete).not.toHaveBeenCalled();
  });

  it('opens the confirmation on the safe choice; Escape closes it and deletes nothing', () => {
    renderPage();
    const submit = armDelete();
    submit.focus();
    fireEvent.click(submit);
    const dialog = screen.getByRole('alertdialog', { name: /DELETE @/ });
    expect(dialog.tagName).toBe('DIALOG');
    expect(within(dialog).getByRole('button', { name: 'Keep my account' })).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(submit).toHaveFocus();
    expect(mocks.api.delete).not.toHaveBeenCalled();
  });

  it('stays on the page and explains a wrong password without signing the user out', async () => {
    mocks.api.delete.mockRejectedValue(new Error('Current password is incorrect.'));
    renderPage();
    fireEvent.click(armDelete());
    fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Current password is incorrect.');
    expect(mocks.hardRedirect).not.toHaveBeenCalled();
    expect(mocks.auth.setUser).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Delete account' })).toBeEnabled();
  });

  describe('Email', () => {
    const waiting = (pending_email) => mocks.api.get.mockImplementation((path) => Promise.resolve(
      path === '/api/users/me/email-change' ? { pending_email, expires_at: null } : { users: [], sessions: [] },
    ));
    const panel = () => within(screen.getByRole('region', { name: 'Email' }));
    beforeEach(() => { mocks.auth.user = { ...OWNER, email: 'dev@example.com' }; });

    it('asks for the new address and the password, then says a link was sent', async () => {
      waiting(null);
      mocks.api.post.mockResolvedValue({ pending_email: 'new@example.com' });
      renderPage();
      expect(panel().getByText('dev@example.com')).toBeInTheDocument();
      const send = await panel().findByRole('button', { name: 'Change email' });
      expect(send).toBeDisabled();
      fireEvent.change(panel().getByLabelText('NEW EMAIL'), { target: { value: ' new@example.com ' } });
      fireEvent.change(panel().getByLabelText('YOUR PASSWORD'), { target: { value: 'secret-secret' } });
      fireEvent.click(send);
      const note = await panel().findByRole('status');
      expect(note).toHaveTextContent('new@example.com');
      expect(note).toHaveFocus();
      expect(mocks.api.post).toHaveBeenCalledWith('/api/users/me/email-change', { new_email: 'new@example.com', current_password: 'secret-secret' });
      // Still the old address until the link is opened.
      expect(panel().getByText('dev@example.com')).toBeInTheDocument();
      expect(panel().queryByLabelText('YOUR PASSWORD')).toBeNull();
    });

    it.each([
      ['current_password', 'YOUR PASSWORD', 'Current password is incorrect.'],
      ['new_email', 'NEW EMAIL', 'That is already your email address.'],
    ])('puts an error about %s under its field', async (field, label, message) => {
      waiting(null);
      mocks.api.post.mockRejectedValue(Object.assign(new Error(message), { status: 400, detail: { field } }));
      renderPage();
      fireEvent.change(await panel().findByLabelText('NEW EMAIL'), { target: { value: 'new@example.com' } });
      fireEvent.change(panel().getByLabelText('YOUR PASSWORD'), { target: { value: 'wrong' } });
      fireEvent.click(panel().getByRole('button', { name: 'Change email' }));
      await waitFor(() => expect(panel().getByLabelText(label)).toHaveAccessibleDescription(message));
      expect(panel().getByLabelText(label)).toBeInvalid();
    });

    it('shows a waiting change and can cancel it', async () => {
      waiting('new@example.com');
      mocks.api.delete.mockResolvedValue({ pending_email: null });
      renderPage();
      fireEvent.click(await panel().findByRole('button', { name: 'Cancel change' }));
      expect(await panel().findByLabelText('NEW EMAIL')).toHaveFocus();
      expect(mocks.api.delete).toHaveBeenCalledWith('/api/users/me/email-change');
      expect(panel().queryByRole('status')).toBeNull();
    });
  });

  describe('Signed-in devices', () => {
    const HERE = { id: 's1', device: 'Chrome on Mac', current: true, signed_in_at: '2026-12-20T03:00:00+00:00', last_used_at: '2026-12-25T03:00:00+00:00' };
    const PHONE = { ...HERE, id: 's2', device: 'Safari on iPhone', current: false };
    const QUEST = { ...HERE, id: 's3', device: 'Meta Quest Browser on Quest 3', current: false };
    const answer = (sessions) => mocks.api.get.mockImplementation((path) => (
      path === '/api/users/me/sessions' ? sessions() : Promise.resolve({ users: [] })
    ));
    const panel = () => within(screen.getByRole('region', { name: 'Signed-in devices' }));

    it('names every device, marks this one, and offers no sign-out for it', async () => {
      answer(() => Promise.resolve({ sessions: [HERE, PHONE] }));
      renderPage();
      const rows = await panel().findAllByRole('listitem');
      expect(rows[0]).toHaveTextContent('Chrome on Mac');
      expect(rows[0]).toHaveTextContent('This device');
      expect(within(rows[0]).queryByRole('button')).toBeNull();
      expect(rows[1]).toHaveTextContent(/Safari on iPhone.*Last used/);
      expect(within(rows[1]).getByRole('button', { name: 'Sign out Safari on iPhone' })).toBeInTheDocument();
    });

    it('signs out one device', async () => {
      answer(() => Promise.resolve({ sessions: [HERE, PHONE, QUEST] }));
      mocks.api.delete.mockResolvedValue({ signed_out: 1 });
      renderPage();
      fireEvent.click(await panel().findByRole('button', { name: 'Sign out Safari on iPhone' }));
      await waitFor(() => expect(panel().queryByText('Safari on iPhone')).toBeNull());
      expect(mocks.api.delete).toHaveBeenCalledWith('/api/users/me/sessions/s2');
      expect(panel().getByText('Meta Quest Browser on Quest 3')).toBeInTheDocument();
      expect(panel().getByRole('list')).toHaveFocus();
    });

    it('signs out all other devices, and hides that button when there are none', async () => {
      answer(() => Promise.resolve({ sessions: [HERE, PHONE, QUEST] }));
      mocks.api.delete.mockResolvedValue({ signed_out: 2 });
      renderPage();
      fireEvent.click(await panel().findByRole('button', { name: 'Sign out all other devices' }));
      await waitFor(() => expect(panel().getAllByRole('listitem')).toHaveLength(1));
      expect(mocks.api.delete).toHaveBeenCalledWith('/api/users/me/sessions');
      expect(panel().queryByRole('button', { name: 'Sign out all other devices' })).toBeNull();
    });

    it('treats a device that is already signed out as done', async () => {
      answer(() => Promise.resolve({ sessions: [HERE, PHONE] }));
      mocks.api.delete.mockRejectedValue(Object.assign(new Error('gone'), { status: 404, code: 'SESSION_NOT_FOUND' }));
      renderPage();
      fireEvent.click(await panel().findByRole('button', { name: 'Sign out Safari on iPhone' }));
      await waitFor(() => expect(panel().getAllByRole('listitem')).toHaveLength(1));
    });

    it('says when the list could not load, with Retry', async () => {
      const load = vi.fn().mockRejectedValueOnce(new Error('Bad Gateway')).mockResolvedValue({ sessions: [HERE] });
      answer(load);
      renderPage();
      expect(await panel().findByRole('alert')).toHaveTextContent('Could not load your devices.');
      fireEvent.click(panel().getByRole('button', { name: 'Retry' }));
      expect(await panel().findByText('Chrome on Mac')).toBeInTheDocument();
    });

    it('reads the list again after a password change, which signs the others out', async () => {
      const load = vi.fn().mockResolvedValueOnce({ sessions: [HERE, PHONE] }).mockResolvedValue({ sessions: [HERE] });
      answer(load);
      mocks.api.patch.mockResolvedValue({ ok: true });
      renderPage();
      await panel().findByText('Safari on iPhone');
      fireEvent.change(screen.getByLabelText('CURRENT PASSWORD'), { target: { value: 'old-password-1' } });
      fireEvent.change(screen.getByLabelText('NEW PASSWORD'), { target: { value: 'new-password-22' } });
      fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
      expect(await panel().findByText('Chrome on Mac')).toBeInTheDocument();
      expect(panel().queryByText('Safari on iPhone')).toBeNull();
    });
  });

  describe('Your data', () => {
    const answer = (storage, exported) => mocks.api.get.mockImplementation((path) => {
      if (path === '/api/users/me/storage') return Promise.resolve(storage);
      if (path === '/api/users/me/export') return exported();
      return Promise.resolve({ users: [] });
    });
    const panel = () => within(screen.getByRole('region', { name: 'Your data' }));

    it('shows how much storage the posts use, with the limit when there is one', async () => {
      answer({ used_bytes: 1536 * 1024 * 1024, limit_bytes: null });
      const { unmount } = renderPage();
      await waitFor(() => expect(panel().getByText('Your posts use 1.5 GB.')).toBeTruthy());
      expect(panel().queryByRole('meter')).toBeNull();
      unmount();

      answer({ used_bytes: 1536 * 1024 * 1024, limit_bytes: 5 * 1024 ** 3 });
      renderPage();
      await waitFor(() => expect(panel().getByText('Your posts use 1.5 GB of 5.0 GB.')).toBeTruthy());
      expect(panel().getByRole('meter').getAttribute('aria-valuenow')).toBe(String(1536 * 1024 * 1024));
    });

    it('downloads the export as a JSON file', async () => {
      answer({ used_bytes: 0, limit_bytes: null }, () => Promise.resolve({ profile: { username: 'echodev' } }));
      const saved = [];
      URL.createObjectURL = vi.fn((blob) => { saved.push(blob); return 'blob:x'; });
      URL.revokeObjectURL = vi.fn();
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { saved.push(this.download); });
      renderPage();
      fireEvent.click(panel().getByRole('button', { name: 'Download my data' }));
      await waitFor(() => expect(saved).toHaveLength(2));
      expect(saved[0].type).toBe('application/json');
      expect(saved[1]).toMatch(/^echo-export-echodev-\d{4}-\d\d-\d\d\.json$/);
      click.mockRestore();
    });

    it('says when the daily limit is reached', async () => {
      answer({ used_bytes: 0, limit_bytes: null }, () => Promise.reject(Object.assign(new Error('Too many requests.'), { status: 429 })));
      renderPage();
      fireEvent.click(panel().getByRole('button', { name: 'Download my data' }));
      await waitFor(() => expect(panel().getByRole('alert').textContent).toMatch(/try again tomorrow/i));
    });
  });

  describe('Clear personalization', () => {
    const openDialog = () => {
      renderPage();
      fireEvent.click(screen.getByRole('button', { name: 'Clear personalization' }));
      return within(screen.getByRole('alertdialog', { name: 'CLEAR PERSONALIZATION?' }));
    };

    it('asks first, and says what goes and what stays', () => {
      const dialog = openDialog();
      expect(mocks.api.delete).not.toHaveBeenCalled();
      const text = screen.getByRole('alertdialog').textContent;
      expect(text).toMatch(/what For You learned/i);
      expect(text).toMatch(/you hid can show up again/i);
      expect(text).toMatch(/likes, saves, follows, comments and posts stay/i);
      expect(text).toMatch(/people you follow still/i);
      expect(text).toMatch(/can't be undone/i);
      fireEvent.click(dialog.getByRole('button', { name: 'Keep it' }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(mocks.api.delete).not.toHaveBeenCalled();
    });

    it('clears after the confirmation and says so', async () => {
      mocks.api.delete.mockResolvedValue({ ok: true });
      fireEvent.click(openDialog().getByRole('button', { name: 'Clear it' }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(await screen.findByText('Personalization cleared.')).toBeInTheDocument();
      expect(mocks.api.delete).toHaveBeenCalledTimes(1);
      expect(mocks.api.delete).toHaveBeenCalledWith('/api/users/me/personalization');
    });

    it('says when the daily limit is reached, and when it failed', async () => {
      mocks.api.delete.mockRejectedValueOnce(Object.assign(new Error('Too many requests.'), { status: 429 }));
      fireEvent.click(openDialog().getByRole('button', { name: 'Clear it' }));
      expect((await screen.findByRole('alert')).textContent).toMatch(/try again tomorrow/i);
      mocks.api.delete.mockRejectedValueOnce(new Error('Bad Gateway'));
      fireEvent.click(screen.getByRole('button', { name: 'Clear personalization' }));
      fireEvent.click(screen.getByRole('button', { name: 'Clear it' }));
      await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Bad Gateway/));
      expect(screen.queryByText('Personalization cleared.')).toBeNull();
    });
  });
});
