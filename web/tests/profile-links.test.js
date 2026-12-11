import test from 'node:test';
import assert from 'node:assert/strict';
import { profilePostUrl } from '../src/utils/profileLinks.js';

test('regular profile posts stay scoped to their creator', () => {
  const url = new URL(profilePostUrl({ id: 'p1', path: 'uploads/a.mp4' }, 'alice', 'all'), 'https://echo.test');
  assert.equal(url.pathname, '/reels/p1');
  assert.equal(url.searchParams.get('author'), 'alice');
});

test('saved posts are not incorrectly scoped to the profile owner', () => {
  const url = new URL(profilePostUrl({ id: 'p2', path: 'uploads/b.mp4' }, 'alice', 'saved'), 'https://echo.test');
  assert.equal(url.pathname, '/reels/p2');
  assert.equal(url.searchParams.has('author'), false);
});
