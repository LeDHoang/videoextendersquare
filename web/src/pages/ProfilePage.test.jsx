import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui/Toast.jsx';
import ProfilePage from './ProfilePage.jsx';

const mocks = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  auth: { user: null },
}));

vi.mock('../api/client.js', () => ({ api: mocks.api }));
vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => mocks.auth }));
vi.mock('../hooks/MessagingContext.jsx', () => ({ useMessaging: () => ({ openShare: vi.fn() }) }));
vi.mock('../hooks/ConfigContext.jsx', () => ({ useConfigContext: () => ({ config: { features: {} } }) }));
vi.mock('../hooks/useExplorePreviews.js', () => ({ default: (items) => ({ items, previewMessage: '' }) }));

const profile = {
  id: 'user-9', username: 'maker', display_name: 'Maker', is_me: false, is_following: false,
  post_count: 0, followers: 0, following: 0, created_at: '2026-01-01T00:00:00Z',
};

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/profile/maker']}>
      <ToastProvider>
        <Routes>
          <Route path="/profile/:username" element={<ProfilePage />} />
          <Route path="/login" element={<div>LOGIN SCREEN</div>} />
        </Routes>
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe('ProfilePage report', () => {
  let promptSpy;
  beforeEach(() => {
    Object.values(mocks.api).forEach((fn) => fn.mockReset());
    mocks.auth.user = { id: 'viewer', username: 'viewer' };
    mocks.api.get.mockImplementation(async (url) => {
      if (url === '/api/users/maker') return { user: profile };
      return { items: [], next_cursor: null };
    });
    promptSpy = vi.spyOn(window, 'prompt');
  });
  afterEach(() => {
    cleanup();
    promptSpy.mockRestore();
  });

  it('reports a user through the in-app dialog, not window.prompt', async () => {
    mocks.api.post.mockResolvedValue({});
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'REPORT' }));
    const dialog = screen.getByRole('dialog', { name: 'REPORT @MAKER' });
    fireEvent.change(within(dialog).getByLabelText('Report reason'), { target: { value: 'impersonation' } });
    fireEvent.change(within(dialog).getByLabelText('Report details'), { target: { value: 'fake account' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'SUBMIT REPORT' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mocks.api.post).toHaveBeenCalledWith('/api/reports', {
      target_type: 'user', target_id: 'user-9', reason: 'impersonation', details: 'fake account',
    });
    expect(screen.getByRole('status')).toHaveTextContent('Report submitted');
    expect(promptSpy).not.toHaveBeenCalled();
  });

  it('keeps the dialog open with the error when the report fails', async () => {
    mocks.api.post.mockRejectedValue(new Error('Too many reports'));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'REPORT' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'SUBMIT REPORT' }));
    expect(await screen.findByText('Too many reports')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('sends signed-out visitors to login instead of opening the dialog', async () => {
    mocks.auth.user = null;
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'REPORT' }));
    expect(await screen.findByText('LOGIN SCREEN')).toBeInTheDocument();
    expect(promptSpy).not.toHaveBeenCalled();
  });
});

describe('ProfilePage followers dialog', () => {
  beforeEach(() => {
    Object.values(mocks.api).forEach((fn) => fn.mockReset());
    mocks.auth.user = { id: 'viewer', username: 'viewer' };
    mocks.api.get.mockImplementation(async (url) => {
      if (url === '/api/users/maker') return { user: profile };
      if (url === '/api/users/maker/followers') return { users: [], next_cursor: null };
      return { items: [], next_cursor: null };
    });
  });
  afterEach(cleanup);

  it('is a modal that takes focus, closes on Escape and gives focus back', async () => {
    renderPage();
    const stat = await screen.findByRole('button', { name: /FOLLOWERS/ });
    stat.focus();
    fireEvent.click(stat);
    const dialog = screen.getByRole('dialog', { name: 'FOLLOWERS' });
    expect(dialog.tagName).toBe('DIALOG');
    expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveFocus();
    expect(await within(dialog).findByText('NO USERS YET')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(stat).toHaveFocus();
  });
});

describe('ProfilePage private posts', () => {
  const post = {
    id: 'post-1', path: 'a.mp4', url: '/media/a.mp4', media_type: 'video', title: 'Reel A',
    caption: '', tags: [], visibility: 'public', viewer_state: { can_edit: true },
  };

  function mockOwnProfile(items) {
    mocks.api.get.mockImplementation(async (url) => {
      if (url === '/api/users/maker') return { user: { ...profile, is_me: true, post_count: items.length } };
      if (url === '/api/users/maker/posts') return { items, next_cursor: null };
      return { items: [], next_cursor: null };
    });
  }

  beforeEach(() => {
    Object.values(mocks.api).forEach((fn) => fn.mockReset());
    mocks.auth.user = { id: 'user-9', username: 'maker' };
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('makes a public post private from EDIT POST and badges the tile', async () => {
    mockOwnProfile([post]);
    mocks.api.patch.mockResolvedValue({ post: { ...post, visibility: 'private' } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Reel A' }));
    const dialog = screen.getByRole('dialog', { name: 'Edit post' });
    const toggle = within(dialog).getByLabelText('PRIVATE POST');
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(within(dialog).getByText('Only you and anyone with the link can see it.')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'SAVE POST' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mocks.api.patch).toHaveBeenCalledWith('/api/posts/post-1', expect.objectContaining({ visibility: 'private' }));
    expect(document.querySelector('.sx-explore-kind')).toHaveTextContent('PRIVATE');
  });

  it('opens EDIT on a private post with the toggle ticked and the help line shown', async () => {
    mockOwnProfile([{ ...post, visibility: 'private' }]);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Reel A' }));
    const dialog = screen.getByRole('dialog', { name: 'Edit post' });
    expect(within(dialog).getByLabelText('PRIVATE POST').checked).toBe(true);
    expect(within(dialog).getByText('Only you and anyone with the link can see it.')).toBeInTheDocument();
  });
});

describe('ProfilePage VR view and 3D edits', () => {
  const reel = {
    id: 'post-1', path: 'a.mp4', url: '/media/a.mp4', media_type: 'video', title: 'Reel A', caption: '', tags: [],
    visibility: 'public', width: 3840, height: 1920, projection: 'flat', stereo_layout: 'mono', viewer_state: { can_edit: true },
  };
  const radio = (dialog, name) => within(within(dialog).getByRole('radiogroup', { name: 'VR view' })).getByRole('radio', { name });

  function openEditor(items) {
    mocks.api.get.mockImplementation(async (url) => {
      if (url === '/api/users/maker') return { user: { ...profile, is_me: true, post_count: items.length } };
      if (url === '/api/users/maker/posts') return { items, next_cursor: null };
      return { items: [], next_cursor: null };
    });
    renderPage();
  }
  const editDialog = async (title) => {
    fireEvent.click(await screen.findByRole('button', { name: `Edit ${title}` }));
    return screen.getByRole('dialog', { name: 'Edit post' });
  };

  beforeEach(() => {
    Object.values(mocks.api).forEach((fn) => fn.mockReset());
    mocks.auth.user = { id: 'user-9', username: 'maker' };
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('switches a 2:1 video to 180° side-by-side 3D and sends the view only when it changed', async () => {
    openEditor([reel]);
    mocks.api.patch.mockResolvedValue({ post: { ...reel, projection: 'equirect180', stereo_layout: 'sbs' } });
    let dialog = await editDialog('Reel A');
    expect(radio(dialog, 'FLAT')).toHaveAttribute('aria-checked', 'true');
    const toggle = () => within(dialog).getByLabelText('STEREOSCOPIC 3D · SIDE-BY-SIDE');
    expect(toggle().checked).toBe(false);
    fireEvent.click(radio(dialog, '180°'));
    fireEvent.click(toggle());
    fireEvent.click(within(dialog).getByRole('button', { name: 'SAVE POST' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mocks.api.patch).toHaveBeenLastCalledWith('/api/posts/post-1', expect.objectContaining({ projection: 'equirect180', stereo_layout: 'sbs' }));

    // Reopened, it shows the saved view; saving again leaves the view alone.
    dialog = await editDialog('Reel A');
    expect(radio(dialog, '180°')).toHaveAttribute('aria-checked', 'true');
    expect(toggle().checked).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'SAVE POST' }));
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledTimes(2));
    expect(mocks.api.patch.mock.calls[1][1]).not.toHaveProperty('projection');
    expect(mocks.api.patch.mock.calls[1][1]).not.toHaveProperty('stereo_layout');
  });

  it('offers a square video its top-bottom pair only while it is shown as 360°', async () => {
    openEditor([{ ...reel, width: 4096, height: 4096, projection: 'equirect360', stereo_layout: 'tb' }]);
    mocks.api.patch.mockResolvedValue({ post: { ...reel, width: 4096, height: 4096 } });
    const dialog = await editDialog('Reel A');
    expect(within(dialog).getByLabelText('STEREOSCOPIC 3D · TOP-BOTTOM').checked).toBe(true);
    fireEvent.click(radio(dialog, 'FLAT'));
    expect(within(dialog).queryByLabelText(/STEREOSCOPIC 3D/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'SAVE POST' }));
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledTimes(1));
    expect(mocks.api.patch.mock.calls[0][1]).toMatchObject({ projection: 'flat', stereo_layout: 'mono' });
  });

  it('gives images the 3D switch but no VR view, and ordinary frames neither', async () => {
    openEditor([
      { ...reel, id: 'post-2', media_type: 'image', title: 'Pair', url: '/media/p.png', path: 'p.png' },
      { ...reel, id: 'post-3', title: 'Plain', width: 1920, height: 1080 },
    ]);
    let dialog = await editDialog('Pair');
    expect(within(dialog).queryByRole('radiogroup', { name: 'VR view' })).toBeNull();
    expect(within(dialog).getByLabelText('STEREOSCOPIC 3D · SIDE-BY-SIDE')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'CANCEL' }));
    dialog = await editDialog('Plain');
    expect(within(dialog).getByRole('radiogroup', { name: 'VR view' })).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/STEREOSCOPIC 3D/)).toBeNull();
  });
});
