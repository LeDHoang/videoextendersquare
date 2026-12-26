import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TagExplorePage from './TagExplorePage.jsx';
import LocationExplorePage from './LocationExplorePage.jsx';

const mocks = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn() },
  auth: { user: null },
}));

vi.mock('../api/client.js', () => ({ api: mocks.api }));
vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => mocks.auth }));
vi.mock('../hooks/MessagingContext.jsx', () => ({ useMessaging: () => ({ openShare: vi.fn() }) }));
vi.mock('../hooks/ConfigContext.jsx', () => ({ useConfigContext: () => ({ config: { features: {} } }) }));

// Node's own `localStorage` shadows jsdom's and is unusable without a flag, so give tests a real one.
function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    clear: () => { data.clear(); },
  };
}

const PAGES = [
  { name: 'tag', path: '/explore/tag/neon', route: '/explore/tag/:tag', Page: TagExplorePage, feed: '/api/reels/tags/neon' },
  { name: 'location', path: '/explore/location/hanoi', route: '/explore/location/:key', Page: LocationExplorePage, feed: '/api/reels/locations/hanoi' },
];

function renderPage({ path, route, Page }) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={route} element={<Page />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe.each(PAGES)('$name explore page beta controls', (page) => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    mocks.api.get.mockImplementation(async (path) => (
      path === '/api/packs' ? { total: 0, items: [], next_offset: null } : { videos: [], count: 0 }
    ));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    mocks.auth = { user: null };
  });

  it('hides RANK and FORMAT from a regular user and keeps tabs and density', async () => {
    mocks.auth = { user: { id: 1, role: 'user' } };
    renderPage(page);
    await waitFor(() => expect(mocks.api.get).toHaveBeenCalledWith(page.feed, expect.objectContaining({ codec: 'hevc', sort: 'trending' })));

    expect(screen.getByRole('radiogroup', { name: 'Content type' })).toBeInTheDocument();
    expect(screen.getByLabelText('Compact grid')).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'RANK:' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'FORMAT:' })).not.toBeInTheDocument();
  });

  it('uses the Explore phone layout: SHUFFLE icon key, filters in one strip, VIEWS and LIKES kept', async () => {
    const { container } = renderPage(page);
    await waitFor(() => expect(mocks.api.get).toHaveBeenCalledWith(page.feed, expect.anything()));

    const shuffle = screen.getByRole('button', { name: /SHUFFLE/ });
    expect(shuffle).toHaveClass('sx-xh-btn--icon-phone');
    expect(shuffle.querySelector('.sx-xh-btn-icon svg')).not.toBeNull();
    const filters = container.querySelector('.sx-explore-filters');
    expect(filters.querySelector('.sx-xh-stats')).not.toBeNull();
    expect(filters.querySelector('.sx-xh-toolbar')).not.toBeNull();
    const phoneStats = [...filters.querySelectorAll('.sx-xh-stat--phone .sx-xh-stat-label')].map((label) => label.textContent);
    expect(phoneStats).toEqual(['VIEWS', 'LIKES']);
    // No kicker line under the title.
    expect(container.querySelector('.sx-xh-kicker')).toBeNull();
  });

  it('shows RANK and FORMAT to an admin', async () => {
    mocks.auth = { user: { id: 1, role: 'admin' } };
    renderPage(page);

    expect(await screen.findByRole('radiogroup', { name: 'RANK:' })).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'FORMAT:' })).toBeInTheDocument();
  });
});

describe.each(PAGES)('$name explore page past its first page', (page) => {
  const reel = (id) => ({ path: 'u/' + id + '.mp4', post_id: id, title: 'Reel ' + id });
  const feedCalls = () => mocks.api.get.mock.calls.filter(([path]) => path === page.feed).map(([, params]) => params);

  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    let failOnce = true;
    mocks.api.get.mockImplementation(async (path, params) => {
      if (path === '/api/packs') return { total: 0, items: [], next_offset: null };
      if (!params.cursor) return { videos: [reel('a'), reel('b')], count: 3, next_cursor: 'page-2' };
      if (failOnce) { failOnce = false; throw new Error('down'); }
      return { videos: [reel('b'), reel('c')], count: 3, next_cursor: null };
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('counts the whole feed, loads the next page after a failed try, and never shows a reel twice', async () => {
    const { container } = renderPage(page);
    const more = await screen.findByRole('button', { name: 'LOAD MORE REELS' });
    const tiles = () => container.querySelectorAll('.sx-explore-tile').length;
    expect(tiles()).toBe(2);
    expect(screen.getByText('3 RESULTS')).toBeInTheDocument();
    expect(feedCalls()[0]).toMatchObject({ limit: 48, sort: 'trending' });

    fireEvent.click(more);
    await waitFor(() => expect(feedCalls()).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'LOAD MORE REELS' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'LOAD MORE REELS' }));

    await waitFor(() => expect(tiles()).toBe(3));
    expect(feedCalls().at(-1)).toMatchObject({ cursor: 'page-2', limit: 48, sort: 'trending', codec: 'hevc' });
    expect(screen.queryByRole('button', { name: 'LOAD MORE REELS' })).not.toBeInTheDocument();
  });

  it('SHUFFLE asks the server for a shuffled feed, so later pages belong to the same order', async () => {
    renderPage(page);
    await screen.findByRole('button', { name: 'LOAD MORE REELS' });
    fireEvent.click(screen.getByRole('button', { name: /SHUFFLE/ }));
    await waitFor(() => expect(feedCalls().at(-1)).toMatchObject({ sort: 'shuffle', refresh: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'LOAD MORE REELS' }));
    await waitFor(() => expect(feedCalls().at(-1)).toMatchObject({ sort: 'shuffle', cursor: 'page-2' }));
    expect(feedCalls().at(-1).refresh).toBeUndefined();
  });
});

describe.each(PAGES)('$name explore page when the feed fails', (page) => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('says the feed could not load, with RETRY, instead of the empty state', async () => {
    let fail = true;
    mocks.api.get.mockImplementation(async (path) => {
      if (path === '/api/packs') return { total: 0, items: [], next_offset: null };
      if (fail) throw Object.assign(new Error('Bad Gateway'), { status: 502 });
      return { videos: [{ path: 'u/a.mp4', post_id: 'p1', title: 'Reel A' }], count: 1 };
    });
    renderPage(page);
    expect(await screen.findByText(page.name === 'tag' ? 'CAN’T LOAD THIS TAG' : 'CAN’T LOAD THIS PLACE')).toBeInTheDocument();
    expect(screen.queryByText(/^NO CONTENT/)).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'RETRY' }));
    await waitFor(() => expect(screen.queryByText(/CAN’T LOAD/)).toBeNull());
    const feedCalls = mocks.api.get.mock.calls.filter(([path]) => path === page.feed);
    expect(feedCalls.at(-1)[1].refresh).toBe(false);
  });

  it('shows one RETRY when packs fail too', async () => {
    mocks.api.get.mockRejectedValue(Object.assign(new Error('Internal Server Error'), { status: 500 }));
    renderPage(page);
    expect(await screen.findByText(/CAN’T LOAD THIS/)).toBeInTheDocument();
    await waitFor(() => expect(mocks.api.get).toHaveBeenCalledWith('/api/packs', expect.anything()));
    expect(screen.queryByText(/PACK DISCOVERY ERROR/)).toBeNull();
    expect(screen.getAllByRole('button', { name: 'RETRY' })).toHaveLength(1);
  });
});

function Where() {
  const location = useLocation();
  return <div data-testid="where">{location.pathname + location.search}</div>;
}

function openFeed(path, route, Page, label) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={route} element={<Page />} />
        <Route path="/reels" element={<Where />} />
        <Route path="/reels/:postId" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
  return screen.findByRole('button', { name: label });
}

describe('tag and place feeds open a reel at its own address', () => {
  const posted = { path: 'uploads/a.mp4', post_id: 'p1', title: 'A' };
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage());
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('a tag feed opens /reels/<id>?tag=', async () => {
    mocks.api.get.mockImplementation(async (path) => (
      path === '/api/packs' ? { total: 0, items: [] } : { tag: { slug: 'neon', name: 'neon' }, videos: [posted], count: 1 }
    ));
    const play = await openFeed('/explore/tag/neon', '/explore/tag/:tag', TagExplorePage, /PLAY TAG FEED/);
    await waitFor(() => expect(play).not.toBeDisabled());
    fireEvent.click(play);
    expect(screen.getByTestId('where').textContent).toBe('/reels/p1?tag=neon');
  });

  // "São Paulo" may arrive composed (ã) or decomposed (a + U+0303, as macOS types it).
  for (const [label, key] of [['composed', 'são-paulo--brazil'], ['decomposed', 'sa\u0303o-paulo--brazil']]) {
    it(`a place feed keeps an accented place name intact (${label})`, async () => {
      mocks.api.get.mockImplementation(async (path) => (
        path === '/api/packs' ? { total: 0, items: [] } : { location: { slug: 'são-paulo--brazil', name: 'São Paulo, Brazil' }, videos: [posted], count: 1 }
      ));
      const play = await openFeed('/explore/location/' + encodeURIComponent(key), '/explore/location/:key', LocationExplorePage, /PLAY LOCATION FEED/);
      expect(mocks.api.get).toHaveBeenCalledWith('/api/reels/locations/' + encodeURIComponent('são-paulo--brazil'), expect.anything());
      await waitFor(() => expect(play).not.toBeDisabled());
      fireEvent.click(play);
      const where = new URL(screen.getByTestId('where').textContent, 'https://echo.test');
      expect(where.pathname).toBe('/reels/p1');
      expect(where.searchParams.get('location')).toBe('são-paulo--brazil');
      expect([...where.searchParams.keys()]).toEqual(['location']);
    });
  }
});
