import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.js';
import { AuthProvider, useAuth } from './AuthContext.jsx';

const mocks = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn() } }));

vi.mock('../api/client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  api: mocks.api,
}));

function Probe() {
  const { user, loading, unreachable } = useAuth();
  return (
    <div>
      <span data-testid="user">{user ? user.username : 'none'}</span>
      <span data-testid="loading">{String(loading)}</span>
      <span data-testid="unreachable">{String(unreachable)}</span>
    </div>
  );
}

let auth = null;
function Grab() {
  auth = useAuth();
  return null;
}

async function mount() {
  render(<AuthProvider><Probe /><Grab /></AuthProvider>);
  await act(async () => {});
}

const text = (id) => screen.getByTestId(id).textContent;
const flush = async (ms) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
};

describe('AuthProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    auth = null;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('signs in from /api/auth/me', async () => {
    mocks.api.get.mockResolvedValue({ user: { id: 'u1', username: 'alice' } });
    await mount();
    expect(text('user')).toBe('alice');
    expect(text('loading')).toBe('false');
  });

  it.each([401, 403])('signs out on %i', async (status) => {
    mocks.api.get.mockResolvedValueOnce({ user: { id: 'u1', username: 'alice' } });
    await mount();
    mocks.api.get.mockRejectedValueOnce(new ApiError('Signed out', status, 'UNAUTHORIZED'));
    await act(async () => { await auth.refresh(); });
    expect(text('user')).toBe('none');
    expect(text('unreachable')).toBe('false');
  });

  it('keeps the session when /api/auth/me fails with a 502, then recovers on retry', async () => {
    mocks.api.get.mockResolvedValueOnce({ user: { id: 'u1', username: 'alice' } });
    await mount();
    mocks.api.get
      .mockRejectedValueOnce(new ApiError('Bad Gateway', 502))
      .mockResolvedValueOnce({ user: { id: 'u1', username: 'alice' } });
    await act(async () => { await auth.refresh(); });
    expect(text('user')).toBe('alice');
    await flush(2000);
    expect(mocks.api.get).toHaveBeenCalledTimes(3);
    expect(text('user')).toBe('alice');
  });

  it('keeps checking on first load while ECHO is down, then says it cannot reach ECHO', async () => {
    mocks.api.get.mockRejectedValue(new TypeError('Failed to fetch'));
    await mount();
    // Not signed out: still checking, so a guarded page does not bounce to /login.
    expect(text('loading')).toBe('true');
    expect(text('unreachable')).toBe('false');
    await flush(2000);
    expect(mocks.api.get).toHaveBeenCalledTimes(2);
    expect(text('loading')).toBe('true');
    expect(text('unreachable')).toBe('true');
    // Backoff: the next try waits longer.
    await flush(3000);
    expect(mocks.api.get).toHaveBeenCalledTimes(2);
    await flush(1000);
    expect(mocks.api.get).toHaveBeenCalledTimes(3);

    mocks.api.get.mockResolvedValue({ user: { id: 'u1', username: 'alice' } });
    await flush(8000);
    expect(text('user')).toBe('alice');
    expect(text('loading')).toBe('false');
    expect(text('unreachable')).toBe('false');
  });

  it('waits at least Retry-After on a 429', async () => {
    mocks.api.get.mockRejectedValueOnce(new ApiError('Too many requests', 429, 'RATE_LIMITED', null, 10));
    mocks.api.get.mockResolvedValue({ user: null });
    await mount();
    await flush(9000);
    expect(mocks.api.get).toHaveBeenCalledTimes(1);
    await flush(1000);
    expect(mocks.api.get).toHaveBeenCalledTimes(2);
    expect(text('loading')).toBe('false');
  });

  it('a pending retry does not undo a later sign-out', async () => {
    mocks.api.get.mockRejectedValueOnce(new ApiError('Bad Gateway', 502));
    await mount();
    mocks.api.post.mockResolvedValue({});
    await act(async () => { await auth.logout(); });
    await flush(60000);
    expect(mocks.api.get).toHaveBeenCalledTimes(1);
    expect(text('user')).toBe('none');
    expect(text('loading')).toBe('false');
  });
});
