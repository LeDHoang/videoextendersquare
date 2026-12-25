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

  it('puts REPORT and BLOCK behind a More key that phones show (CSS keeps them inline on wide screens)', async () => {
    renderPage();
    const more = await screen.findByRole('button', { name: 'More actions' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(more).toHaveAttribute('aria-controls', 'sx-pf-more');
    const panel = document.getElementById('sx-pf-more');
    expect(within(panel).getByRole('button', { name: 'REPORT' })).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'BLOCK' })).toBeInTheDocument();
    expect(panel).not.toHaveClass('sx-open');
    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(panel).toHaveClass('sx-open');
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

describe('ProfilePage lists that fail to load', () => {
  beforeEach(() => {
    Object.values(mocks.api).forEach((fn) => fn.mockReset());
    mocks.auth.user = { id: 'viewer', username: 'viewer' };
  });
  afterEach(cleanup);

  it('says the followers list could not load, with RETRY, instead of NO USERS YET', async () => {
    let fail = true;
    mocks.api.get.mockImplementation(async (url) => {
      if (url === '/api/users/maker') return { user: profile };
      if (url === '/api/users/maker/followers') {
        if (fail) throw Object.assign(new Error('Bad Gateway'), { status: 502 });
        return { users: [{ id: 'f1', username: 'fan', display_name: 'Fan' }], next_cursor: null };
      }
      return { items: [], next_cursor: null };
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /FOLLOWERS/ }));
    const dialog = screen.getByRole('dialog', { name: 'FOLLOWERS' });
    expect(await within(dialog).findByText('COULD NOT LOAD THIS LIST')).toBeInTheDocument();
    expect(within(dialog).queryByText('NO USERS YET')).toBeNull();
    fail = false;
    fireEvent.click(within(dialog).getByRole('button', { name: 'RETRY' }));
    expect(await within(dialog).findByText('fan')).toBeInTheDocument();
  });

  it('says the posts could not load, with RETRY, instead of NO POSTS YET', async () => {
    let fail = true;
    mocks.api.get.mockImplementation(async (url) => {
      if (url === '/api/users/maker') return { user: profile };
      if (url === '/api/users/maker/posts') {
        if (fail) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
        return { items: [], next_cursor: null };
      }
      return { items: [], next_cursor: null };
    });
    renderPage();
    expect(await screen.findByText('CAN’T LOAD POSTS')).toBeInTheDocument();
    expect(screen.queryByText('NO POSTS YET')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'RETRY' }));
    expect(await screen.findByText('NO POSTS YET')).toBeInTheDocument();
    expect(screen.queryByText('CAN’T LOAD POSTS')).toBeNull();
  });
});

describe('ProfilePage share profile', () => {
  beforeEach(() => {
    Object.values(mocks.api).forEach((fn) => fn.mockReset());
    mocks.auth.user = { id: 'viewer', username: 'viewer' };
    mocks.api.get.mockImplementation(async (url) => (
      url === '/api/users/maker' ? { user: profile } : { items: [], next_cursor: null }
    ));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const share = async () => {
    renderPage();
    const [button] = await screen.findAllByRole('button', { name: 'Share profile' });
    fireEvent.click(button);
  };

  it('does nothing when the native share sheet is cancelled', async () => {
    const prompt = vi.spyOn(window, 'prompt').mockReturnValue('x');
    vi.stubGlobal('navigator', { ...navigator, share: vi.fn().mockRejectedValue(Object.assign(new Error('cancel'), { name: 'AbortError' })) });
    await share();
    await waitFor(() => expect(navigator.share).toHaveBeenCalled());
    expect(prompt).not.toHaveBeenCalled();
    expect(screen.queryByText('Link copied.')).toBeNull();
  });

  it('says Link copied only when the clipboard took it', async () => {
    vi.stubGlobal('navigator', { ...navigator, share: undefined, clipboard: { writeText: vi.fn().mockResolvedValue() } });
    await share();
    expect(await screen.findByText('Link copied.')).toBeInTheDocument();
  });

  it('shows the link to copy by hand, without claiming it was copied, when the clipboard fails', async () => {
    const prompt = vi.spyOn(window, 'prompt').mockReturnValue('http://x');
    vi.stubGlobal('navigator', { ...navigator, share: undefined, clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    await share();
    await waitFor(() => expect(prompt).toHaveBeenCalledWith('Copy profile link', expect.stringContaining('/profile/maker')));
    expect(screen.queryByText('Link copied.')).toBeNull();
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

  it('turns comments off from EDIT POST and says the old ones come back', async () => {
    const NOTE = 'Nobody can comment. Existing comments are hidden until you turn this back on.';
    mockOwnProfile([post]);
    mocks.api.patch.mockResolvedValue({ post: { ...post, comments_enabled: false } });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Reel A' }));
    let dialog = screen.getByRole('dialog', { name: 'Edit post' });
    expect(within(dialog).getByLabelText('ALLOW COMMENTS').checked).toBe(true);
    expect(within(dialog).queryByText(NOTE)).toBeNull();
    fireEvent.click(within(dialog).getByLabelText('ALLOW COMMENTS'));
    expect(within(dialog).getByText(NOTE)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'SAVE POST' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mocks.api.patch).toHaveBeenCalledWith('/api/posts/post-1', expect.objectContaining({ comments_enabled: false }));
    // Opened again, the switch shows what was saved.
    fireEvent.click(screen.getByRole('button', { name: 'Edit Reel A' }));
    dialog = screen.getByRole('dialog', { name: 'Edit post' });
    expect(within(dialog).getByLabelText('ALLOW COMMENTS').checked).toBe(false);
  });
});

describe('ProfilePage VR view and 3D edits', () => {
  const reel = {
    id: 'post-1', path: 'a.mp4', url: '/media/a.mp4', media_type: 'video', title: 'Reel A', caption: '', tags: [],
    visibility: 'public', width: 3840, height: 1920, projection: 'flat', stereo_layout: 'mono', viewer_state: { can_edit: true },
  };
  // The VR view picker: a VIEW row and a 3D row. 'FLAT SBS' names one pick in each.
  const opt = (dialog, group, name) => within(within(dialog).getByRole('radiogroup', { name: group })).getByRole('radio', { name });
  const isView = (dialog, both) => {
    const [view, layout] = both.split(' ');
    expect(opt(dialog, 'VIEW', view)).toHaveAttribute('aria-checked', 'true');
    expect(opt(dialog, '3D', layout)).toHaveAttribute('aria-checked', 'true');
  };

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

  it('switches a 2:1 video to 180° SBS and sends the view only when it changed', async () => {
    openEditor([reel]);
    mocks.api.patch.mockResolvedValue({ post: { ...reel, projection: 'equirect180', stereo_layout: 'sbs' } });
    let dialog = await editDialog('Reel A');
    isView(dialog, 'FLAT 2D');
    // The 2:1 frame suggests side by side, tagged in the 3D row.
    expect(opt(dialog, '3D', 'SBS')).toHaveTextContent('SUGGESTED');
    expect(opt(dialog, '3D', '2D')).not.toHaveTextContent('SUGGESTED');
    // A view pick keeps the 3D pick.
    fireEvent.click(opt(dialog, 'VIEW', '180°'));
    isView(dialog, '180° 2D');
    fireEvent.click(opt(dialog, '3D', 'SBS'));
    isView(dialog, '180° SBS');
    expect(opt(dialog, '3D', 'SBS')).toHaveTextContent('SUGGESTED');
    // The raw dual-fisheye choice is for uploads only.
    expect(within(dialog).queryByRole('checkbox', { name: /dual-fisheye/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'SAVE POST' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mocks.api.patch).toHaveBeenLastCalledWith('/api/posts/post-1', expect.objectContaining({ projection: 'equirect180', stereo_layout: 'sbs' }));

    // Reopened, it shows the saved view; saving again leaves the view alone.
    dialog = await editDialog('Reel A');
    isView(dialog, '180° SBS');
    fireEvent.click(within(dialog).getByRole('button', { name: 'SAVE POST' }));
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledTimes(2));
    expect(mocks.api.patch.mock.calls[1][1]).not.toHaveProperty('projection');
    expect(mocks.api.patch.mock.calls[1][1]).not.toHaveProperty('stereo_layout');
  });

  it('keeps any layout pickable and sends only the row that changed', async () => {
    openEditor([{ ...reel, width: 4096, height: 4096, projection: 'equirect360', stereo_layout: 'tb' }]);
    mocks.api.patch.mockResolvedValue({ post: { ...reel, width: 4096, height: 4096, stereo_layout: 'tb' } });
    const dialog = await editDialog('Reel A');
    isView(dialog, '360° TB');
    expect(opt(dialog, '3D', 'TB')).toHaveTextContent('SUGGESTED');
    fireEvent.click(opt(dialog, 'VIEW', 'FLAT'));
    // A square frame suggests nothing on a flat screen, but TB stays picked.
    isView(dialog, 'FLAT TB');
    expect(within(dialog).queryByText('SUGGESTED')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'SAVE POST' }));
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledTimes(1));
    expect(mocks.api.patch.mock.calls[0][1]).toMatchObject({ projection: 'flat' });
    expect(mocks.api.patch.mock.calls[0][1]).not.toHaveProperty('stereo_layout');
  });

  it('shows a failed save inside the editor, and keeps it open', async () => {
    openEditor([reel]);
    mocks.api.patch.mockRejectedValue(new Error('3D stereo frames need at least 64x64 per eye.'));
    const dialog = await editDialog('Reel A');
    fireEvent.click(within(dialog).getByRole('button', { name: 'SAVE POST' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('3D stereo frames need at least 64x64 per eye.');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    // Opened again, the editor starts clean.
    fireEvent.click(within(dialog).getByRole('button', { name: 'CANCEL' }));
    const again = await editDialog('Reel A');
    expect(within(again).queryByRole('alert')).toBeNull();
  });

  it('gives image posts the same picker, and blocks SBS or TB when any image would give an eye under 64×64', async () => {
    const image = { ...reel, media_type: 'image', width: 1600, height: 900 };
    openEditor([
      { ...image, id: 'post-2', title: 'Wide', url: '/media/w.png', path: 'w.png' },
      { ...image, id: 'post-3', title: 'Tiny', url: '/media/t.png', path: 't.png', width: 120, height: 400,
        images: [{ url: '/media/t.png', width: 120, height: 400 }, { url: '/media/u.png', width: 400, height: 100 }] },
    ]);
    mocks.api.patch.mockResolvedValue({ post: { ...image, id: 'post-2', title: 'Wide', projection: 'equirect360' } });
    let dialog = await editDialog('Wide');
    for (const group of ['VIEW', '3D']) {
      const row = within(dialog).getByRole('radiogroup', { name: group });
      expect(within(row).getAllByRole('radio')).toHaveLength(3);
      expect(row.querySelector('[aria-disabled]')).toBeNull();
    }
    fireEvent.click(opt(dialog, 'VIEW', '360°'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'SAVE POST' }));
    await waitFor(() => expect(mocks.api.patch).toHaveBeenCalledTimes(1));
    expect(mocks.api.patch.mock.calls[0][1]).toMatchObject({ projection: 'equirect360' });
    expect(mocks.api.patch.mock.calls[0][1]).not.toHaveProperty('stereo_layout');

    // SBS halves the first image to 60 px wide; TB halves the second to 50 px high.
    dialog = await editDialog('Tiny');
    const sbs = opt(dialog, '3D', 'SBS');
    expect(sbs).toHaveAttribute('aria-disabled', 'true');
    expect(sbs).toHaveAccessibleDescription('SBS gives each eye 60×400 px. 3D needs at least 64×64.');
    expect(opt(dialog, '3D', 'TB')).toHaveAccessibleDescription('TB gives each eye 400×50 px. 3D needs at least 64×64.');
    expect(opt(dialog, 'VIEW', '360°')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(sbs);
    expect(sbs).toHaveAttribute('aria-checked', 'false');
    isView(dialog, 'FLAT 2D');
  });
});

describe('ProfilePage posts not published yet', () => {
  const converting = { id: 'p-conv', title: 'Canon trip', status: 'processing', processing: true, media_type: 'video' };
  const failed = { id: 'p-fail', title: 'Broken clip', status: 'failed', processing: false, media_type: 'video' };

  beforeEach(() => {
    Object.values(mocks.api).forEach((fn) => fn.mockReset());
    mocks.auth.user = { id: 'user-9', username: 'maker' };
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    mocks.api.get.mockImplementation(async (url) => {
      if (url === '/api/users/maker') return { user: { ...profile, is_me: true } };
      if (url === '/api/users/maker/posts') return { items: [], next_cursor: null, pending: [converting, failed] };
      return { items: [], next_cursor: null };
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('lists a video still getting ready and one that failed to their owner', async () => {
    renderPage();
    const list = await screen.findByRole('list', { name: 'Not published yet' });
    expect(within(list).getByText('Canon trip')).toBeInTheDocument();
    expect(within(list).getByText(/^Getting ready…/)).toBeInTheDocument();
    expect(within(list).getByText('Couldn’t prepare this video. Upload it again.')).toBeInTheDocument();
  });

  it('deletes a failed post from the list', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocks.api.delete.mockResolvedValue({ ok: true });
    renderPage();
    const list = await screen.findByRole('list', { name: 'Not published yet' });
    fireEvent.click(within(list).getByRole('button', { name: 'Delete Broken clip' }));
    await waitFor(() => expect(screen.queryByText('Broken clip')).not.toBeInTheDocument());
    expect(mocks.api.delete).toHaveBeenCalledWith('/api/posts/p-fail');
    expect(screen.getByText('Canon trip')).toBeInTheDocument();
  });

  // Two-browser pass 2026-12-14, bug 3: the post went live while the owner
  // was on their profile, which kept saying GETTING READY until a reload.
  it('turns a post getting ready into a tile once it goes live, without a reload', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const live = { ...converting, status: undefined, processing: undefined, url: '/m/canon.mp4', created_at: '2026-12-14T15:53:58Z' };
      let published = false;
      mocks.api.get.mockImplementation(async (url) => {
        if (url === '/api/users/maker') return { user: { ...profile, is_me: true, post_count: published ? 1 : 0 } };
        if (url === '/api/users/maker/posts') {
          return published
            ? { items: [live], next_cursor: null, pending: [] }
            : { items: [], next_cursor: null, pending: [converting] };
        }
        return { items: [], next_cursor: null };
      });
      renderPage();
      await screen.findByRole('list', { name: 'Not published yet' });
      published = true;
      await vi.advanceTimersByTimeAsync(3000);
      await waitFor(() => expect(screen.queryByRole('list', { name: 'Not published yet' })).not.toBeInTheDocument());
      expect(screen.getByText('Canon trip')).toBeInTheDocument();
      expect(screen.queryByText(/^Getting ready…/)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops asking once nothing is getting ready', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.api.get.mockImplementation(async (url) => {
        if (url === '/api/users/maker') return { user: { ...profile, is_me: true } };
        if (url === '/api/users/maker/posts') return { items: [], next_cursor: null, pending: [failed] };
        return { items: [], next_cursor: null };
      });
      renderPage();
      await screen.findByRole('list', { name: 'Not published yet' });
      const calls = mocks.api.get.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10000);
      expect(mocks.api.get.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });
});
