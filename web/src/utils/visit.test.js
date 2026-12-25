import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client.js';
import { adTag, recordVisit } from './visit.js';

describe('recordVisit', () => {
  let post;
  beforeEach(() => {
    sessionStorage.clear();
    post = vi.spyOn(api, 'post').mockResolvedValue(null);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('counts a visit without an ad link', () => {
    recordVisit();
    expect(post).toHaveBeenCalledWith('/api/visits', { source: '' }, { keepalive: true });
    expect(adTag()).toBe('');
  });

  it('sends the ad tag and keeps it for a sign-up later in the tab', () => {
    window.history.replaceState(null, '', '/?utm_source=x&utm_campaign=xmas/film');
    recordVisit();
    expect(post.mock.calls[0][1]).toEqual({ source: 'x/xmas-film' });
    window.history.replaceState(null, '', '/signup');
    expect(adTag()).toBe('x/xmas-film');
  });

  it('stays quiet when the visit cannot be recorded', async () => {
    post.mockRejectedValue(new Error('offline'));
    expect(() => recordVisit()).not.toThrow();
  });
});
