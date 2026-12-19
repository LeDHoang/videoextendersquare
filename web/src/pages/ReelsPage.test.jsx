import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReelsPage from './ReelsPage.jsx';

const mocks = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn() },
  auth: { user: null, loading: false, setUser: vi.fn() },
  playerProps: null,
}));

vi.mock('../api/client.js', () => ({ api: mocks.api }));
vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => mocks.auth }));
vi.mock('../components/ui/ReelsPlayer.jsx', () => ({
  default: (props) => {
    mocks.playerProps = props;
    return <div data-testid="player" />;
  },
}));

function renderAt(url) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/reels" element={<ReelsPage />} />
        <Route path="/reels/:postId" element={<ReelsPage />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

function Where() {
  const location = useLocation();
  return <div data-testid="where">{location.pathname + location.search}</div>;
}

describe('ReelsPage /reels/<post id>', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mocks.playerProps = null;
  });

  it('opens the post named in the path, in its creator feed newest first in every codec', async () => {
    mocks.api.get.mockResolvedValue({ total: 1, count: 1, folders: [], videos: [{ path: 'u/a.mp4', post_id: 'p1' }] });
    renderAt('/reels/p1?author=alice');

    await waitFor(() => expect(mocks.playerProps?.params).toMatchObject({ post: 'p1', author: 'alice', sort: 'newest', codec: 'all' }));
    expect(mocks.api.get).toHaveBeenCalledWith('/api/reels', expect.objectContaining({ post: 'p1', author: 'alice' }));
  });

  it('keeps a link that names its own sort and codec, and the old ?post= form', async () => {
    mocks.api.get.mockResolvedValue({ total: 1, count: 1, folders: [], videos: [{ path: 'u/a.mp4', post_id: 'p1' }] });
    renderAt('/reels?post=p1&author=alice&sort=likes&codec=h264');
    await waitFor(() => expect(mocks.playerProps?.params).toMatchObject({ post: 'p1', sort: 'likes', codec: 'h264' }));
  });

  it('opens a place feed at the post with its accented name, ranked by TOP', async () => {
    mocks.api.get.mockResolvedValue({ total: 1, count: 1, folders: [], videos: [{ path: 'u/a.mp4', post_id: 'p1' }] });
    renderAt('/reels/p1?location=' + encodeURIComponent('são-paulo--brazil'));
    await waitFor(() => expect(mocks.playerProps?.params).toMatchObject({ post: 'p1', location: 'são-paulo--brazil', sort: 'trending', codec: 'hevc' }));
  });

  it('leaves the post address for /reels when the feed is cleared', async () => {
    mocks.api.get.mockResolvedValue({ total: 1, count: 1, folders: [], videos: [{ path: 'u/a.mp4', post_id: 'p1' }] });
    renderAt('/reels/p1?author=alice');
    await waitFor(() => expect(screen.getByText('CLEAR ×')).toBeTruthy());
    screen.getByText('CLEAR ×').click();
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/reels'));
  });
});

describe('ReelsPage ?play= deep link', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mocks.playerProps = null;
  });

  it('asks the player for a post-less file by path, not by its index in the page list', async () => {
    mocks.api.get.mockResolvedValue({
      total: 2,
      count: 2,
      folders: [],
      videos: [
        { path: 'white_frame_reel.mp4', filename: 'white_frame_reel.mp4', title: 'White frame', post_id: 'post-1' },
        { path: 'bright_test_reel.mp4', filename: 'bright_test_reel.mp4' },
      ],
    });
    renderAt('/reels?play=bright_test_reel.mp4');

    // The player's feed is not the page list, so an index into the page list starts the wrong reel.
    await waitFor(() => expect(mocks.playerProps?.params.play).toBe('bright_test_reel.mp4'));
    // The player already shows the reel's title, so the page adds no label of its own.
    expect(screen.queryByText(/PLAYING/)).toBeNull();
    expect(mocks.playerProps.initialIndex ?? 0).toBe(0);
  });

  it('fetches one page and still sends a ?play= path that is past it', async () => {
    mocks.api.get.mockResolvedValue({
      total: 90,
      count: 90,
      folders: [],
      videos: [{ path: 'first.mp4', filename: 'first.mp4', post_id: 'post-1' }],
      next_cursor: 'c1',
    });
    renderAt('/reels?play=later/deep.mp4');

    await waitFor(() => expect(mocks.playerProps?.params.play).toBe('later/deep.mp4'));
    expect(mocks.api.get).toHaveBeenCalledWith('/api/reels', expect.objectContaining({ limit: 60 }));
    expect(mocks.playerProps.params.post).toBeUndefined();
  });
});

const reels = {
  total: 1,
  count: 1,
  folders: ['published'],
  videos: [{ path: 'published/a.mp4', post_id: 'post-1', media_type: 'video', codec: 'HEVC', is_proxy: false }],
};

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/reels']}>
      <ReelsPage />
    </MemoryRouter>,
  );
}

describe('ReelsPage beta controls', () => {
  beforeEach(() => {
    mocks.api.get.mockResolvedValue(reels);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mocks.auth = { user: null, loading: false, setUser: vi.fn() };
  });

  it('gives a regular user only the feed switch and search, with unchanged list params', async () => {
    mocks.auth = { ...mocks.auth, user: { id: 1, role: 'user' } };
    const { container } = renderPage();
    await screen.findByTestId('player');

    expect(screen.getByRole('radio', { name: 'FOR YOU' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'FOLLOWING' })).toBeInTheDocument();
    expect(screen.getByLabelText('Search reels')).toBeInTheDocument();

    expect(container.querySelectorAll('[aria-haspopup="listbox"]')).toHaveLength(0);
    expect(screen.queryByRole('radio', { name: 'BEST QUALITY' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '3D' })).not.toBeInTheDocument();
    expect(screen.queryByTitle('Rescan video library')).not.toBeInTheDocument();
    expect(screen.queryByText(/Quest & Tools/)).not.toBeInTheDocument();
    expect(screen.queryByText(/IMMERSIVE PREVIEW/)).not.toBeInTheDocument();
    expect(screen.queryByText(/FOLDERS:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/CODEC:/)).not.toBeInTheDocument();

    await waitFor(() => expect(mocks.api.get).toHaveBeenCalledWith('/api/reels', expect.objectContaining({
      folder: 'ALL FOLDERS',
      codec: 'hevc',
      sort: 'for_you',
    })));
  });

  it('keeps the full control rail for an admin', async () => {
    mocks.auth = { ...mocks.auth, user: { id: 1, role: 'admin' } };
    const { container } = renderPage();
    await screen.findByTestId('player');

    expect(container.querySelectorAll('[aria-haspopup="listbox"]')).toHaveLength(2);
    expect(screen.getByRole('radio', { name: 'BEST QUALITY' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '3D' })).toBeInTheDocument();
    expect(screen.getByTitle('Rescan video library')).toBeInTheDocument();
    expect(screen.getByText(/Quest & Tools/)).toBeInTheDocument();
    expect(screen.getByText(/IMMERSIVE PREVIEW/)).toBeInTheDocument();
  });

  it('shows a plain empty state without the debug hint to a regular user', async () => {
    mocks.auth = { ...mocks.auth, user: { id: 1, role: 'user' } };
    mocks.api.get.mockResolvedValue({ total: 0, count: 0, folders: [], videos: [] });
    renderPage();

    expect(await screen.findByText('NO REELS FOUND')).toBeInTheDocument();
    expect(screen.queryByText(/codec="/)).not.toBeInTheDocument();
  });
});

describe('ReelsPage when the list fails', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mocks.playerProps = null;
    mocks.auth = { user: null, loading: false, setUser: vi.fn() };
  });

  it('says the reels could not load, with RETRY, instead of NO REELS FOUND', async () => {
    mocks.api.get
      .mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { status: 503 }))
      .mockResolvedValue({ total: 1, count: 1, folders: [], videos: [{ path: 'u/a.mp4', post_id: 'p1' }] });
    renderAt('/reels?search=x');
    expect(await screen.findByText('CAN’T LOAD REELS')).toBeTruthy();
    expect(screen.queryByText('NO REELS FOUND')).toBeNull();
    screen.getByRole('button', { name: 'RETRY' }).click();
    await waitFor(() => expect(screen.getByTestId('player')).toBeTruthy());
    expect(mocks.api.get).toHaveBeenCalledTimes(2);
    // RETRY is not the admin rescan.
    expect(mocks.api.get.mock.calls[1][1].refresh).toBe(false);
  });

  it('says ECHO is busy on a 429', async () => {
    mocks.api.get.mockRejectedValue(Object.assign(new Error('Too many requests'), { status: 429 }));
    renderAt('/reels?search=x');
    expect(await screen.findByText(/ECHO is busy right now/)).toBeTruthy();
  });

  it('does not call a failed deep link REEL NOT AVAILABLE', async () => {
    mocks.api.get.mockRejectedValue(Object.assign(new Error('Bad Gateway'), { status: 502 }));
    renderAt('/reels/p1');
    expect(await screen.findByText('CAN’T LOAD REELS')).toBeTruthy();
    expect(screen.queryByText('REEL NOT AVAILABLE')).toBeNull();
  });
});

describe('ReelsPage Following feed', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    mocks.playerProps = null;
    mocks.auth = { user: null, loading: false, setUser: vi.fn() };
  });

  it('tells a viewer who follows nobody with posts how to fill it', async () => {
    mocks.auth = { user: { id: 'u1', username: 'me' }, loading: false, setUser: vi.fn() };
    mocks.api.get.mockResolvedValue({ total: 0, count: 0, folders: [], videos: [] });
    renderAt('/reels?feed=following');
    expect(await screen.findByText('NOTHING FROM PEOPLE YOU FOLLOW YET')).toBeTruthy();
    expect(screen.getByText('Follow people to see their posts here.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'FIND PEOPLE ON EXPLORE' }).getAttribute('href')).toBe('/explore');
    expect(screen.queryByText('NO REELS FOUND')).toBeNull();
  });
});
