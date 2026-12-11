import { describe, expect, it } from 'vitest';
import { profilePostUrl, reelPath } from './profileLinks.js';

describe('reelPath', () => {
  it('names the reel by its post id, with the feed scope as the query', () => {
    expect(reelPath('p1')).toBe('/reels/p1');
    expect(reelPath('p1', { author: 'alice' })).toBe('/reels/p1?author=alice');
  });
});

describe('profilePostUrl', () => {
  it('opens a post by its id in the author scope, public or private', () => {
    expect(profilePostUrl({ id: 'p1', path: 'a/b.mp4', visibility: 'public' }, 'alice', 'posts')).toBe('/reels/p1?author=alice');
    expect(profilePostUrl({ id: 'p2', path: 'a/c.mp4', visibility: 'private' }, 'alice', 'posts')).toBe('/reels/p2?author=alice');
  });

  it('opens a saved post outside the profile owner scope', () => {
    expect(profilePostUrl({ id: 'p3', path: 'a/d.mp4' }, 'alice', 'saved')).toBe('/reels/p3');
  });
});
