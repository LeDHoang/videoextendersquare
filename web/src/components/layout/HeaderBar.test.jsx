import { act, render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api/client.js';
import HeaderBar from './HeaderBar.jsx';

const mocks = vi.hoisted(() => ({
  user: null,
  authLoading: false,
  health: { probes: {}, fal_key: { ok: true } },
  messaging: { unread: { total: 3 } },
  wallet: { available_credits: 42 },
  lastAward: null,
}));

vi.mock('../../hooks/AuthContext.jsx', () => ({
  useAuth: () => ({ user: mocks.user, loading: mocks.authLoading, logout: vi.fn() }),
}));

vi.mock('../../hooks/HealthContext.jsx', () => ({
  useHealthContext: () => mocks.health,
}));

vi.mock('../../hooks/MessagingContext.jsx', () => ({
  useMessaging: () => mocks.messaging,
}));

vi.mock('../../hooks/WalletContext.jsx', () => ({
  useWallet: () => ({ wallet: mocks.wallet, lastAward: mocks.lastAward }),
}));

describe('HeaderBar responsive behavior', () => {
  beforeEach(() => {
    mocks.user = null;
    mocks.lastAward = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('renders brand and one SIGN IN action, with no Upload, when logged out', () => {
    render(
      <MemoryRouter>
        <HeaderBar onToggleSidebar={vi.fn()} />
      </MemoryRouter>
    );

    expect(screen.getByText('ECHO')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'SIGN IN' })).toBeInTheDocument();
    expect(screen.queryByText('Upload')).not.toBeInTheDocument();
  });

  it('keeps the phone keyboard from capitalising or autocorrecting search queries', () => {
    render(
      <MemoryRouter>
        <HeaderBar onToggleSidebar={vi.fn()} />
      </MemoryRouter>
    );

    for (const input of screen.getAllByRole('combobox', { hidden: true })) {
      expect(input).toHaveAttribute('autocapitalize', 'none');
      expect(input).toHaveAttribute('autocorrect', 'off');
      expect(input).toHaveAttribute('spellcheck', 'false');
      expect(input).toHaveAttribute('enterkeyhint', 'search');
    }
  });

  it('opens the sign-in page, keeping the current page as next, when SIGN IN is pressed', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/explore?search=cats']}>
        <HeaderBar onToggleSidebar={vi.fn()} />
        <Where />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'SIGN IN' }));

    expect(screen.getByTestId('where').textContent).toBe('/login?next=%2Fexplore%3Fsearch%3Dcats');
  });

  it('flashes a +N bubble on the credits pill after a reel reward', () => {
    mocks.user = { id: 'usr-1', username: 'testcreator', display_name: 'Creator' };
    mocks.lastAward = { amount: 1, jackpot: null, at: 1 };
    render(
      <MemoryRouter>
        <HeaderBar onToggleSidebar={vi.fn()} />
      </MemoryRouter>
    );

    const pill = screen.getByRole('link', { name: '42 credits' });
    expect(screen.getByTestId('credits-award-bubble').textContent).toBe('+1');
    expect(pill).toHaveClass('is-awarded');
    expect(pill).not.toHaveClass('is-jackpot');
  });

  it('marks a jackpot on the credits pill and clears it after a few seconds', () => {
    vi.useFakeTimers();
    try {
      mocks.user = { id: 'usr-1', username: 'testcreator', display_name: 'Creator' };
      mocks.lastAward = { amount: 20, jackpot: 'big', at: 2 };
      render(
        <MemoryRouter>
          <HeaderBar onToggleSidebar={vi.fn()} />
        </MemoryRouter>
      );

      expect(screen.getByTestId('credits-award-bubble').textContent).toBe('JACKPOT +20');
      expect(screen.getByRole('link', { name: '42 credits' })).toHaveClass('is-jackpot');
      expect(screen.getByRole('link', { name: '42 credits' })).not.toHaveClass('is-mega');
      act(() => { vi.advanceTimersByTime(4600); });
      expect(screen.queryByTestId('credits-award-bubble')).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: '42 credits' })).not.toHaveClass('is-jackpot');
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks a +50 mega jackpot apart from a +20 one', () => {
    mocks.user = { id: 'usr-1', username: 'testcreator', display_name: 'Creator' };
    mocks.lastAward = { amount: 50, jackpot: 'mega', at: 3 };
    render(
      <MemoryRouter>
        <HeaderBar onToggleSidebar={vi.fn()} />
      </MemoryRouter>
    );

    expect(screen.getByTestId('credits-award-bubble').textContent).toBe('JACKPOT +50');
    expect(screen.getByRole('link', { name: '42 credits' })).toHaveClass('is-jackpot', 'is-mega');
  });

  it('marks the ECHO wordmark to pulse like the logo on hover', () => {
    render(
      <MemoryRouter>
        <HeaderBar onToggleSidebar={vi.fn()} />
      </MemoryRouter>
    );

    expect(screen.getByText('ECHO')).toHaveClass('sx-wordmark');
    expect(screen.getByText('ECHO')).toHaveAttribute('data-echo', 'ECHO');
    expect(screen.getByText('ECHO').previousElementSibling).toHaveClass('sx-echo-mark');
  });

  it('renders action buttons and unread count badge when authenticated', () => {
    mocks.user = { id: 'usr-1', username: 'testcreator', display_name: 'Creator' };

    render(
      <MemoryRouter>
        <HeaderBar onToggleSidebar={vi.fn()} />
      </MemoryRouter>
    );

    expect(screen.getAllByText('Upload').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('3').length).toBeGreaterThanOrEqual(1); // Unread badge
    expect(screen.getByLabelText('Open account menu')).toBeInTheDocument();
  });

  it('orders the right-side actions UPLOAD, credits, messages, and keeps the nav to REELS and EXPLORE', () => {
    mocks.user = { id: 'usr-1', username: 'testcreator', display_name: 'Creator' };

    const { container } = render(
      <MemoryRouter>
        <HeaderBar onToggleSidebar={vi.fn()} />
      </MemoryRouter>
    );

    const nav = screen.getByRole('navigation', { name: 'Global Routes' });
    expect([...nav.querySelectorAll('a')].map((a) => a.textContent)).toEqual(['Reels', 'Explore']);

    const hrefs = [...container.querySelectorAll('.sx-top-right a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['/upload', '/upload', '/wallet', '/messages']);
    expect(screen.getByRole('link', { name: '42 credits' })).toHaveAttribute('href', '/wallet');
    expect(screen.getByRole('link', { name: 'Messages, 3 unread' })).toHaveAttribute('href', '/messages');
  });

  it('Enter VR presses the player VR button on Reels', async () => {
    const user = userEvent.setup();
    const playerVr = document.createElement('button');
    playerVr.id = 'vrBtn';
    const pressed = vi.fn();
    playerVr.addEventListener('click', pressed);
    document.body.appendChild(playerVr);
    render(
      <MemoryRouter initialEntries={['/reels']}>
        <HeaderBar onToggleSidebar={vi.fn()} />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Enter VR' }));

    expect(pressed).toHaveBeenCalledTimes(1);
    playerVr.remove();
  });

  it('Enter VR opens Reels from another page', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/explore']}>
        <HeaderBar onToggleSidebar={vi.fn()} />
        <Where />
      </MemoryRouter>
    );

    await user.click(screen.getByRole('button', { name: 'Enter VR' }));

    expect(screen.getByTestId('where').textContent).toBe('/reels');
  });

  it('centres the avatar initials by their ink once the font is ready', async () => {
    mocks.user = { id: 'usr-1', username: 'testcreator', display_name: 'Wendy' };
    // "WE" at 100× size: 1440 wide, ink ends 64 short on the right, so it shifts 0.32px right.
    const measureText = vi.fn(() => ({ width: 1440, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 1376 }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ measureText });
    Object.defineProperty(document, 'fonts', { value: { ready: Promise.resolve() }, configurable: true });

    try {
      const { container } = render(
        <MemoryRouter>
          <HeaderBar onToggleSidebar={vi.fn()} />
        </MemoryRouter>
      );
      const initials = container.querySelector('.sx-account-trigger .sx-account-avatar > span');
      expect(initials).toHaveTextContent('WE');
      await waitFor(() => expect(initials.style.left).toBe('0.32px'));
      expect(measureText).toHaveBeenCalledWith('WE');
    } finally {
      delete document.fonts;
      vi.restoreAllMocks();
    }
  });

  it('activates and deactivates mobile search mode', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <HeaderBar onToggleSidebar={vi.fn()} />
      </MemoryRouter>
    );

    const searchTrigger = screen.getByLabelText('Open Search');
    await user.click(searchTrigger);

    // Search bar should now have the Back / Close button
    const backBtn = screen.getByLabelText('Close search');
    expect(backBtn).toBeInTheDocument();

    // Closing search returns to normal header
    await user.click(backBtn);
    expect(screen.queryByLabelText('Close search')).not.toBeInTheDocument();
  });
});

function Where() {
  const location = useLocation();
  return <div data-testid="where">{location.pathname + location.search}</div>;
}

describe('HeaderBar beta navigation', () => {
  afterEach(() => {
    cleanup();
    mocks.user = null;
  });

  const searchFor = async (query) => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/reels']}>
        <HeaderBar onToggleSidebar={vi.fn()} />
        <Where />
      </MemoryRouter>
    );
    await user.type(screen.getByRole('combobox', { name: 'Search people, tags, and reels' }), query + '{Enter}');
    return screen.getByTestId('where').textContent;
  };

  it('hides COMPARE from a regular user and sends tool shortcuts to an Explore search', async () => {
    mocks.user = { id: 'usr-1', username: 'viewer', role: 'user' };
    expect(await searchFor('compare')).toBe('/explore?search=compare');
    expect(screen.queryByRole('link', { name: 'COMPARE' })).not.toBeInTheDocument();
    cleanup();
    expect(await searchFor('video')).toBe('/explore?search=video');
    cleanup();
    expect(await searchFor('image')).toBe('/explore?search=image');
  });

  it('keeps the tool shortcuts for an admin', async () => {
    mocks.user = { id: 'usr-1', username: 'boss', role: 'admin' };
    expect(await searchFor('video')).toBe('/video');
    cleanup();
    expect(await searchFor('compare')).toBe('/explore?search=compare');
  });

  it('says 1 FOLLOWER, not 1 FOLLOWERS, in people results', async () => {
    const get = vi.spyOn(api, 'get').mockImplementation(async (_path, params) => ({
      users: params.q ? [
        { id: 'u1', username: 'ana', display_name: 'Ana', follower_count: 1 },
        { id: 'u2', username: 'bo', display_name: 'Bo', follower_count: 2 },
      ] : [],
      tags: [],
      locations: [],
      posts: [],
    }));
    try {
      const user = userEvent.setup();
      render(
        <MemoryRouter initialEntries={['/explore']}>
          <HeaderBar onToggleSidebar={vi.fn()} />
        </MemoryRouter>
      );
      await user.type(screen.getByRole('combobox', { name: 'Search people, tags, and reels' }), 'a');
      expect(await screen.findByText('Ana · 1 FOLLOWER')).toBeInTheDocument();
      expect(screen.getByText('Bo · 2 FOLLOWERS')).toBeInTheDocument();
    } finally {
      get.mockRestore();
    }
  });

  it('opens a reel from the search at its own address', async () => {
    const get = vi.spyOn(api, 'get').mockImplementation(async (_path, params) => ({
      users: [],
      tags: [],
      locations: [],
      posts: params.q ? [{ id: 'p9', title: 'Harbour run', path: 'uploads/harbour.mp4', creator: { username: 'ana' } }] : [],
    }));
    try {
      const user = userEvent.setup();
      render(
        <MemoryRouter initialEntries={['/explore']}>
          <HeaderBar onToggleSidebar={vi.fn()} />
          <Where />
        </MemoryRouter>
      );
      await user.type(screen.getByRole('combobox', { name: 'Search people, tags, and reels' }), 'harbour');
      await user.click(await screen.findByRole('option', { name: /Harbour run/ }));
      expect(screen.getByTestId('where').textContent).toBe('/reels/p9');
    } finally {
      get.mockRestore();
    }
  });

  it('keeps search results out of the Tab order and points the combobox at the active one', async () => {
    const get = vi.spyOn(api, 'get').mockImplementation(async (_path, params) => ({
      users: [],
      tags: [],
      locations: params.q ? [{ name: 'Harbour, Norway', slug: 'harbour--norway', reel_count: 2, views: 10 }] : [],
      posts: params.q ? [{ id: 'p9', title: 'Harbour run', path: 'uploads/harbour.mp4', creator: { username: 'ana' } }] : [],
    }));
    try {
      const user = userEvent.setup();
      render(
        <MemoryRouter initialEntries={['/explore']}>
          <HeaderBar onToggleSidebar={vi.fn()} />
        </MemoryRouter>
      );
      const box = screen.getByRole('combobox', { name: 'Search people, tags, and reels' });
      await user.type(box, 'harbour');
      const options = await screen.findAllByRole('option');
      expect(options.length).toBeGreaterThanOrEqual(2);
      for (const option of options) expect(option).toHaveAttribute('tabindex', '-1');
      await user.keyboard('{ArrowDown}');
      expect(box).toHaveAttribute('aria-activedescendant', options[0].id);
    } finally {
      get.mockRestore();
    }
  });

  it('lists matching places and opens the location page on Enter', async () => {
    const saoPaulo = { name: 'São Paulo, Brazil', slug: 'são-paulo--brazil', reel_count: 11, views: 1200 };
    const get = vi.spyOn(api, 'get').mockImplementation(async (_path, params) => ({
      users: [],
      tags: [],
      posts: [],
      locations: params.q ? [saoPaulo] : [],
    }));
    try {
      const user = userEvent.setup();
      render(
        <MemoryRouter initialEntries={['/reels']}>
          <HeaderBar onToggleSidebar={vi.fn()} />
          <Where />
        </MemoryRouter>
      );
      await user.type(screen.getByRole('combobox', { name: 'Search people, tags, and reels' }), 'sao paulo');
      expect(await screen.findByRole('option', { name: /São Paulo, Brazil/ })).toBeInTheDocument();
      expect(screen.getByText('PLACES')).toBeInTheDocument();
      await user.keyboard('{Enter}');
      expect(screen.getByTestId('where').textContent).toBe('/explore/location/' + encodeURIComponent('são-paulo--brazil'));
      expect(get).toHaveBeenCalledWith('/api/search/suggestions', { q: 'sao paulo', limit: 6 });
    } finally {
      get.mockRestore();
    }
  });
});

describe('HeaderBar search failure', () => {
  afterEach(cleanup);

  it('says the search failed instead of NO PEOPLE, PLACES, TAGS, OR POSTS FOUND', async () => {
    const get = vi.spyOn(api, 'get').mockRejectedValue(Object.assign(new Error('Too many requests'), { status: 429 }));
    try {
      const user = userEvent.setup();
      render(
        <MemoryRouter initialEntries={['/reels']}>
          <HeaderBar onToggleSidebar={vi.fn()} />
        </MemoryRouter>
      );
      await user.type(screen.getByRole('combobox', { name: 'Search people, tags, and reels' }), 'neon');
      expect(await screen.findByText('SEARCH FAILED — TRY AGAIN')).toBeInTheDocument();
      expect(screen.queryByText('NO PEOPLE, PLACES, TAGS, OR POSTS FOUND')).toBeNull();
    } finally {
      get.mockRestore();
    }
  });
});

describe('HeaderBar while the account check is running', () => {
  afterEach(() => {
    cleanup();
    mocks.authLoading = false;
  });

  it('offers no SIGN IN before it knows whether you are signed in (ECHO may be unreachable)', () => {
    mocks.user = null;
    mocks.authLoading = true;
    render(<MemoryRouter><HeaderBar onToggleSidebar={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'SIGN IN' })).toBeNull();
  });
});
