import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../ui/assets/vr_shell.js', import.meta.url), 'utf8');

function loadShell() {
  const window = {};
  vm.runInNewContext(source, { window });
  return window.VRShell;
}

test('parseRoute maps site paths to shell sections', () => {
  const { parseRoute } = loadShell();
  const section = (p) => parseRoute(p).section;
  assert.equal(section('/'), 'reels');
  assert.equal(section('/reels/'), 'reels');
  // A reel's own address is the feed too; its post id rides along.
  assert.deepEqual({ ...parseRoute('/reels/p1?author=ana') }, { path: '/reels/p1?author=ana', section: 'reels', arg: 'p1' });
  assert.equal(section('/explore'), 'explore');
  assert.deepEqual({ ...parseRoute('/explore?q=new+york%21') }, { path: '/explore?q=new+york%21', section: 'search', arg: 'new york!' });
  assert.equal(parseRoute('/explore/tag/sunset').arg, 'sunset');
  assert.equal(section('/explore/location/paris-fr'), 'location');
  assert.equal(parseRoute('/profile/al%20ice').arg, 'al ice');
  assert.equal(section('/packs/abc'), 'pack');
  assert.equal(section('/messages'), 'messages');
  assert.equal(section('/messages/42'), 'thread');
  assert.equal(section('/messages/new'), 'newchat');
  assert.equal(section('/wallet'), 'wallet');
});

test('parseRoute sends forms, auth and unknown paths to the 2D handoff', () => {
  const { parseRoute } = loadShell();
  for (const p of ['/login?next=%2Freels', '/signup', '/upload', '/settings', '/settings/privacy',
    '/packs/new', '/packs/abc/edit', '/support', '/terms', '/no-such-page', '/reels/immersive-preview', '/reels/p1/x', 'https://evil.test/', '//evil.test']) {
    assert.equal(parseRoute(p).section, 'handoff', p);
  }
});

test('open pushes a back stack; back pops it and closes at the root', () => {
  const s = loadShell().create({});
  s.open('/explore');
  s.open('/explore/tag/a');
  s.open('/explore/tag/a'); // same route twice is not a new entry
  assert.equal(s.getRenderState().depth, 2);
  assert.equal(s.getRenderState().tab, 'explore');
  s.back();
  assert.equal(s.section(), 'explore');
  s.back();
  assert.equal(s.isOpen(), false);
});

test('opening /reels closes the shell', () => {
  const s = loadShell().create({});
  s.open('/profile/bob');
  s.open('/reels');
  assert.equal(s.isOpen(), false);
});

test('opening /reels/<post id> closes the shell and plays that reel', () => {
  const played = [];
  const s = loadShell().create({ playFeed: (f) => played.push(f) });
  s.open('/profile/bob');
  s.open('/reels/p1');
  assert.equal(s.isOpen(), false);
  assert.equal(JSON.stringify(played), JSON.stringify([{ videoData: [{ post_id: 'p1' }], startIndex: 0, label: '' }]));
  s.open('/reels');
  assert.equal(played.length, 1);
});

test('a /reels/<post id> link keeps the creator, tag or place feed it names', () => {
  const played = [];
  const s = loadShell().create({ playFeed: (f) => played.push(f) });
  const feedFor = (path) => { played.length = 0; s.open(path); return JSON.parse(JSON.stringify(played[0])); };
  // A creator feed is newest first in every format, as on the profile.
  assert.deepEqual(feedFor('/reels/p1?author=bob'), {
    videoData: [{ post_id: 'p1' }], startIndex: 0, label: '@bob', params: { author: 'bob', sort: 'newest', codec: 'all' },
  });
  // A tag or place feed ranks by TOP and keeps the player's format.
  assert.deepEqual(feedFor('/reels/p1?tag=neon').params, { tag: 'neon', sort: 'trending' });
  assert.equal(feedFor('/reels/p1?tag=neon').label, '#neon');
  const place = feedFor('/reels/p1?location=' + encodeURIComponent('são-paulo--brazil'));
  assert.deepEqual(place.params, { location: 'são-paulo--brazil', sort: 'trending' });
  assert.equal(place.label, 'são paulo');
  // A rank or format the link names wins.
  assert.deepEqual(feedFor('/reels/p1?tag=neon&sort=newest&codec=h264').params, { tag: 'neon', sort: 'newest', codec: 'h264' });
});

test('handoff card: cancel returns to the section, confirm exits to the 2D path', () => {
  const exits = [];
  const s = loadShell().create({ exitAndNavigate: (p) => exits.push(p) });
  s.open('/explore');
  s.open('/upload');
  assert.equal(s.section(), 'handoff');
  assert.equal(s.getRenderState().handoff.path, '/upload');
  assert.equal(s.getRenderState().tab, '');
  s.handleHit({ action: 'handoff-cancel' });
  assert.equal(s.section(), 'explore');

  s.open('/settings');
  assert.equal(s.handleHit({ action: 'handoff-confirm' }), true);
  assert.deepEqual(exits, ['/settings']);
  assert.equal(s.isOpen(), false);
});

test('a handoff with no section underneath closes on cancel', () => {
  const s = loadShell().create({});
  s.showHandoff('/login', 'SIGN IN ON 2D', 'msg');
  assert.equal(s.getRenderState().handoff.title, 'SIGN IN ON 2D');
  s.handleHit({ action: 'handoff-cancel' });
  assert.equal(s.isOpen(), false);
});

test('nav hits route to sections; profile needs a signed-in user', () => {
  let user = null;
  const s = loadShell().create({ getUser: () => user });
  s.handleHit({ action: 'nav', arg: 'profile' });
  assert.equal(s.getRenderState().handoff.path, '/login');
  user = { username: 'zoë' };
  s.handleHit({ action: 'nav', arg: 'profile' });
  assert.equal(s.getRenderState().route.path, '/profile/zo%C3%AB');
  s.handleHit({ action: 'nav', arg: 'wallet' });
  assert.equal(s.getRenderState().tab, 'wallet');
  s.handleHit({ action: 'nav', arg: 'reels' });
  assert.equal(s.isOpen(), false);
  assert.equal(s.handleHit({ action: 'nav', arg: 'back' }), false, 'no back tab');
  assert.equal(s.handleHit(null), false);
  assert.equal(s.handleHit({ action: 'nope' }), false);
});

test('REELS and EARTH nav tabs close the shell and switch the scene', () => {
  const calls = [];
  let scene = 'reels';
  let packs = false;
  const s = loadShell().create({
    getScene: () => scene,
    setScene: (mode, wasOpen) => { calls.push([mode, wasOpen]); scene = mode; },
    earthAvailable: () => !packs,
  });
  s.handleHit({ action: 'nav', arg: 'explore' });
  s.handleHit({ action: 'nav', arg: 'earth' });
  assert.equal(s.isOpen(), false);
  assert.equal(s.getRenderState().scene, 'earth');
  s.handleHit({ action: 'nav', arg: 'reels' });
  assert.deepEqual(calls, [['earth', true], ['reels', false]]);
  assert.equal(s.getRenderState().earthOff, false);
  packs = true;
  assert.equal(s.getRenderState().earthOff, true);
});

test('every state change bumps the version and notifies listeners', () => {
  const s = loadShell().create({});
  const seen = [];
  const off = s.onDirty((v) => seen.push(v));
  s.open('/explore');
  s.close();
  off();
  s.open('/wallet');
  assert.deepEqual(seen, [1, 2]);
  assert.equal(s.version, 3);
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const reel = (n) => ({ post_id: 'p' + n, title: 't' + n });

test('grid sections load from the API and drop stale replies', async () => {
  const calls = [];
  const replies = {};
  const s = loadShell().create({
    request: (path, query) => { calls.push([path, { ...query }]); return replies[path]; },
  });
  replies['/api/reels/tags/sun%20set'] = Promise.resolve({
    videos: [reel(1)], related_tags: [{ name: 'Beach', slug: 'beach' }, { name: 'no slug' }],
  });
  s.open('/explore/tag/sun%20set');
  assert.equal(s.getRenderState().route.status, 'loading');
  await tick();
  const route = s.getRenderState().route;
  assert.equal(route.status, 'ready');
  assert.equal(route.label, '#sun set');
  assert.deepEqual([...route.related.map((c) => c.path)], ['/explore/tag/beach']);

  replies['/api/reels'] = Promise.reject(new Error('x'));
  s.open('/explore?q=cats');
  await tick();
  assert.deepEqual(calls[1], ['/api/reels', { search: 'cats', sort: 'for_you', limit: 24, packs: true }]);
  assert.equal(s.getRenderState().route.status, 'error');

  let resolveLate;
  replies['/api/reels/locations/paris'] = new Promise((r) => { resolveLate = r; });
  s.open('/explore/location/paris');
  s.back();
  const v = s.version;
  resolveLate({ videos: [reel(1)] });
  await tick();
  assert.equal(s.version, v, 'reply for a popped route does not redraw');
});

test('search asks for matching places; they become chips to the place feed', async () => {
  const calls = [];
  const s = loadShell().create({
    request: (path, query) => {
      calls.push([path, { ...query }]);
      if (path === '/api/reels/locations') return Promise.resolve({ locations: [{ name: 'São Paulo, Brazil', slug: 'são-paulo--brazil' }] });
      return Promise.resolve({ videos: [reel(1)] });
    },
  });
  s.open('/explore?q=sao+paulo');
  await tick();
  assert.deepEqual(calls.find((c) => c[0] === '/api/reels/locations'), ['/api/reels/locations', { q: 'sao paulo', limit: 2 }]);
  const route = s.getRenderState().route;
  assert.equal(route.status, 'ready');
  assert.deepEqual([...route.related.map((c) => c.label + ' ' + c.path)], ['São Paulo, Brazil /explore/location/s%C3%A3o-paulo--brazil']);
  s.handleHit({ action: 'chip', arg: route.related[0].path });
  assert.deepEqual({ section: s.getRenderState().route.section, arg: s.getRenderState().route.arg }, { section: 'location', arg: 'são-paulo--brazil' });
});

test('search still shows reels when the place lookup fails', async () => {
  const s = loadShell().create({
    request: (path) => (path === '/api/reels/locations' ? Promise.reject(new Error('x')) : Promise.resolve({ videos: [reel(1)] })),
  });
  s.open('/explore?q=cats');
  await tick();
  const route = s.getRenderState().route;
  assert.equal(route.status, 'ready');
  assert.equal(route.items.length, 1);
  assert.deepEqual([...route.related], []);
});

test('scroll is clamped to the grid rows', async () => {
  const s = loadShell().create({ request: () => Promise.resolve({ videos: Array.from({ length: 23 }, (_, i) => reel(i)) }) });
  s.open('/explore');
  await tick();
  assert.equal(s.scroll(-1), false);
  assert.equal(s.scroll(1), true);
  s.scroll(10);
  assert.equal(s.getRenderState().route.scroll, 4, 'ceil(23/4) - 2 rows');
});

test('scrolling near the end of a reel grid appends the next page once', async () => {
  const reel = (n) => ({ path: 'r' + n + '.mp4', post_id: 'p' + n });
  const calls = [];
  const pages = {
    first: { videos: Array.from({ length: 24 }, (_, i) => reel(i)), next_cursor: 'c1' },
    c1: { videos: [reel(23), reel(24), reel(25)], next_cursor: null },
  };
  const s = loadShell().create({
    request: (path, query) => { calls.push({ ...query }); return Promise.resolve(pages[query.cursor || 'first']); },
  });
  s.open('/explore');
  await tick();
  assert.equal(calls[0].limit, 24);
  s.scroll(2);
  assert.equal(calls.length, 1, 'no fetch far from the end');
  s.scroll(10);
  s.scroll(-1);
  s.scroll(1);
  await tick();
  assert.equal(calls.length, 2, 'one fetch while a page is in flight');
  assert.equal(calls[1].cursor, 'c1');
  assert.equal(calls[1].sort, 'for_you');
  const route = s.getRenderState().route;
  assert.equal(route.items.length, 26, 'repeat dropped by path');
  assert.equal(route.cursor, null);
  s.scroll(10);
  await tick();
  assert.equal(calls.length, 2, 'last page: nothing more to fetch');
});

test('grid scroll uses the masonry limit when the canvas supplies it', async () => {
  const reel = (n) => ({ path: 'r' + n + '.mp4', post_id: 'p' + n });
  const calls = [];
  const s = loadShell().create({
    // 1 step per item: the content foot moves with the item count.
    gridMaxScroll: (route) => route.items.length,
    request: (path, query) => {
      calls.push({ ...query });
      return Promise.resolve(query.cursor ? { videos: [reel(99)], next_cursor: null } : { videos: Array.from({ length: 20 }, (_, i) => reel(i)), next_cursor: 'c1' });
    },
  });
  s.open('/explore');
  await tick();
  s.scroll(13);
  assert.equal(calls.length, 1, 'more than six steps from the end');
  s.scroll(1);
  await tick();
  assert.equal(calls.length, 2, 'six steps from the end fetches the next page');
  s.scroll(100);
  assert.equal(s.getRenderState().route.scroll, 21, 'clamped to the masonry limit');
});

test('masonry grids scroll by fractions of a step; row lists stay whole', async () => {
  const s = loadShell().create({
    gridMaxScroll: () => 2.5,
    request: () => Promise.resolve({ videos: Array.from({ length: 20 }, (_, i) => reel(i)) }),
  });
  s.open('/explore');
  await tick();
  assert.equal(s.smoothScroll(), true);
  const before = s.getRenderState();
  assert.equal(s.scroll(0.25), true);
  const after = s.getRenderState();
  assert.equal(after.route.scroll, 0.25);
  assert.ok(after.version > before.version, 'a scroll repaints');
  assert.equal(after.contentVersion, before.contentVersion, 'a scroll is not a content change');
  s.scroll(10);
  assert.equal(s.getRenderState().route.scroll, 2.5, 'clamped at the content foot');
  assert.equal(s.scroll(0.1), false, 'nothing past the end');
  s.scroll(-10);
  assert.equal(s.getRenderState().route.scroll, 0, 'clamped at the top');
  assert.equal(s.scroll(-0.1), false);

  const rows = loadShell().create({ request: () => Promise.resolve({ videos: Array.from({ length: 23 }, (_, i) => reel(i)) }) });
  rows.open('/explore');
  await tick();
  assert.equal(rows.smoothScroll(), false, 'no masonry limit: whole rows');
  assert.equal(rows.scroll(0.5), false);
});

test('stick scroll: deadzone, eased start, speed by deflection, eased stop', () => {
  const stick = loadShell().createStickScroll({ step: 100, maxSpeed: 2, deadzone: 0.15 });
  assert.equal(stick.update(0.1, 0), 0, 'deadzone');
  assert.equal(stick.update(0.1, 16), 0);
  const first = stick.update(1, 32);
  assert.ok(first > 0 && first < (2 * 16) / 100, `eases in (${first})`);
  let d = 0;
  for (let t = 48; t <= 800; t += 16) d = stick.update(1, t);
  assert.ok(Math.abs(d - (2 * 16) / 100) < 0.01, `full stick reaches top speed (${d})`);
  const released = stick.update(0, 816);
  assert.ok(released > 0 && released < d, 'release eases out');
  let rest = released;
  for (let t = 832; t <= 1400; t += 16) rest = stick.update(0, t);
  assert.equal(rest, 0, 'comes to rest');

  const half = loadShell().createStickScroll({ step: 100, maxSpeed: 2, deadzone: 0.15 });
  let h = 0;
  for (let t = 0; t <= 800; t += 16) h = half.update(-0.5, t);
  assert.ok(h < 0 && -h < d / 2, `half stick up scrolls up, slower (${h})`);

  const gap = loadShell().createStickScroll({ step: 100 });
  for (let t = 0; t <= 400; t += 16) gap.update(1, t);
  assert.equal(gap.update(0, 2000), 0, 'a long gap (panel closed) drops old speed');
  gap.update(1, 2016);
  gap.stop();
  assert.equal(gap.update(0, 2032), 0);
});

test('explore and search grids carry the Reel Packs the 2D Explore page shows; profile does not ask', async () => {
  const reel = (n) => ({ path: 'r' + n + '.mp4', post_id: 'p' + n });
  const calls = [];
  const s = loadShell().create({
    gridMaxScroll: (route) => route.items.length,
    request: (path, query) => {
      calls.push([path, { ...query }]);
      if (path !== '/api/reels') return Promise.resolve({});
      if (query.cursor) return Promise.resolve({ videos: [reel(20)], packs: [{ id: 'k1', slot: 1 }, { id: 'k2', slot: 20 }], next_cursor: null });
      return Promise.resolve({ videos: Array.from({ length: 20 }, (_, i) => reel(i)), packs: [{ id: 'k1', slot: 1 }], next_cursor: 'c1' });
    },
  });
  s.open('/explore');
  await tick();
  assert.equal(calls[0][1].packs, true);
  let route = s.getRenderState().route;
  assert.deepEqual([...route.packs.map((p) => p.id)], ['k1']);
  assert.ok(route.items.every((v) => v.path), 'route.items stays reels only');
  s.scroll(100);
  await tick();
  assert.equal(calls[1][1].packs, true, 'the next page asks for packs too');
  route = s.getRenderState().route;
  assert.deepEqual([...route.packs.map((p) => p.id)], ['k1', 'k2'], 'a repeat pack is dropped by id');
  assert.equal(route.items.length, 21);

  s.open('/explore?q=cats');
  await tick();
  assert.equal(calls.find((c) => c[1].search === 'cats')[1].packs, true, 'search asks for packs');
  s.open('/profile/bob');
  await tick();
  assert.ok(calls.filter((c) => c[1].author === 'bob').every((c) => !('packs' in c[1])), 'profile grid does not');
});

test('a pack tile opens the pack; playing a reel sends only reels to the player', async () => {
  const reel = (n) => ({ path: 'r' + n + '.mp4', post_id: 'p' + n });
  const played = [];
  const s = loadShell().create({
    request: () => Promise.resolve({ videos: [reel(0), reel(1)], packs: [{ id: 'k 1', slot: 1 }] }),
    playFeed: (feed) => played.push(feed),
  });
  s.open('/explore');
  await tick();
  s.handleHit({ action: 'chip', arg: '/packs/k%201' });
  assert.deepEqual({ section: s.section(), arg: s.getRenderState().route.arg }, { section: 'pack', arg: 'k 1' });
  s.back();
  s.handleHit({ action: 'play', arg: 1 });
  assert.deepEqual([...played[0].videoData.map((v) => v.post_id)], ['p0', 'p1']);
  assert.equal(played[0].startIndex, 1);
});

test('search field: focus, type, backspace, enter opens the search route', () => {
  const s = loadShell().create({});
  s.open('/explore');
  assert.equal(s.type('a'), false, 'typing needs focus');
  s.handleHit({ action: 'search-focus' });
  assert.equal(s.getRenderState().field.focused, true);
  for (const k of ['c', 'a', 't', 'x', 'backspace', 'space', 's']) s.handleHit({ action: 'key', arg: k });
  assert.equal(s.getRenderState().field.text, 'cat s');
  s.handleHit({ action: 'key', arg: 'enter' });
  assert.equal(s.getRenderState().route.path, '/explore?q=cat%20s');
  assert.equal(s.getRenderState().field.focused, false);
  s.focusField(true);
  assert.equal(s.getRenderState().field.text, 'cat s', 'search route seeds the field');
  s.type('close');
  assert.equal(s.getRenderState().field.focused, false);
});

test('a tag or place page past its first page asks for the next one', async () => {
  const reel = (n) => ({ path: 'r' + n + '.mp4', post_id: 'p' + n });
  for (const [path, api] of [['/explore/tag/sun', '/api/reels/tags/sun'], ['/explore/location/paris', '/api/reels/locations/paris']]) {
    const calls = [];
    const s = loadShell().create({
      request: (url, query) => {
        calls.push([url, { ...query }]);
        return Promise.resolve(query.cursor
          ? { videos: [reel(23), reel(24)], next_cursor: null }
          : { videos: Array.from({ length: 24 }, (_, i) => reel(i)), next_cursor: 'c1' });
      },
    });
    s.open(path);
    await tick();
    s.scroll(10);
    await tick();
    assert.deepEqual(calls, [[api, { limit: 24 }], [api, { limit: 24, cursor: 'c1' }]]);
    assert.equal(s.getRenderState().route.items.length, 25);
  }
});

test('search field on a tag page: starts with the tag; erasing it goes back to explore', () => {
  const s = loadShell().create({});
  s.open('/explore');
  s.open('/explore/tag/rain');
  s.focusField(true);
  assert.equal(s.getRenderState().field.text, '#rain');
  s.type('enter');
  assert.equal(s.getRenderState().route.path, '/explore/tag/rain', 'untouched text stays on the tag');
  s.focusField(true);
  for (let i = 0; i < 5; i++) s.type('backspace');
  s.type('enter');
  assert.equal(s.getRenderState().route.path, '/explore');
  assert.equal(s.getRenderState().depth, 1, 'the tag page is dropped, not stacked on');
  s.open('/explore/location/tokyo');
  s.focusField(true);
  s.type('backspace');
  s.type('x');
  s.type('enter');
  assert.equal(s.getRenderState().route.path, '/explore?q=tokyx', 'new text searches');
});

test('search field: a dropdown of people, places, tags and posts follows the typed text', async () => {
  const asked = [];
  const played = [];
  const s = loadShell().create({
    playFeed: (f) => played.push(f),
    request: (path, query) => {
      asked.push([path, query.q]);
      if (path !== '/api/search/suggestions') return Promise.resolve({ videos: [] });
      // The 'c' reply arrives after 'ca' was typed and is dropped.
      return new Promise((done) => setTimeout(() => done({ users: [{ username: query.q }], locations: [], tags: [{ slug: 't' }], posts: [{ path: query.q + '.mp4' }] }), query.q === 'c' ? 20 : 0));
    },
  });
  s.open('/explore');
  s.handleHit({ action: 'search-focus' });
  s.type('c');
  s.type('a');
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(asked.filter((a) => a[0] === '/api/search/suggestions').map((a) => a[1]), ['', 'c', 'ca'], 'focus asks for trending first');
  const sug = s.getRenderState().field.suggest;
  assert.deepEqual([sug.users[0].username, sug.locations.length, sug.tags.length, sug.posts[0].path], ['ca', 0, 1, 'ca.mp4']);
  assert.equal(s.handleHit({ action: 'play-suggested', arg: 0 }), true);
  assert.equal(JSON.stringify(played.map((f) => f.videoData.map((v) => v.path))), '[["ca.mp4"]]', 'a post row plays that post alone');
  assert.equal(s.isOpen(), false, 'the shell closes for the player');
  s.open('/explore');
  s.handleHit({ action: 'search-focus' });
  await new Promise((r) => setTimeout(r, 10));
  s.type('close');
  assert.equal(s.getRenderState().field.suggest, null, 'closed field hides the dropdown');
  s.focusField(true);
  assert.equal(s.getRenderState().field.suggest, null, 'a new focus starts empty');
});

test('keystrokes bump the version but not the content version', () => {
  const s = loadShell().create({});
  s.open('/explore');
  s.focusField(true);
  const focused = s.getRenderState();
  assert.equal(focused.contentVersion, focused.version, 'focus is a content change');
  for (const k of ['c', 'shift', 'layout:symbols', 'backspace', 'space']) s.type(k);
  let st = s.getRenderState();
  assert.equal(st.version, focused.version + 5);
  assert.equal(st.contentVersion, focused.contentVersion, 'field-only changes');
  s.type('close');
  st = s.getRenderState();
  assert.equal(st.contentVersion, st.version, 'closing the keyboard repaints the panels');
});

test('play hands the grid to the player and closes the shell', async () => {
  const played = [];
  const s = loadShell().create({
    request: () => Promise.resolve({ videos: [reel(1), reel(2)], location: { name: 'Paris' } }),
    playFeed: (f) => played.push(f),
  });
  s.open('/explore/location/paris');
  await tick();
  assert.equal(s.handleHit({ action: 'play', arg: 5 }), false);
  assert.equal(s.handleHit({ action: 'play', arg: 1 }), true);
  assert.equal(played[0].startIndex, 1);
  assert.equal(played[0].label, 'Paris');
  assert.equal(played[0].videoData.length, 2);
  assert.equal(s.isOpen(), false);
});

test('grid constants match the canvas module', () => {
  const window = {};
  vm.runInNewContext(readFileSync(new URL('../../ui/assets/vr_shell_canvas.js', import.meta.url), 'utf8'), { window });
  assert.equal(loadShell().GRID_COLS, window.VRShellCanvas.GRID_COLS);
  assert.equal(loadShell().GRID_ROWS, window.VRShellCanvas.GRID_ROWS);
  assert.equal(loadShell().PROFILE_COLS, window.VRShellCanvas.gridLayout({ section: 'profile' }).cols);
});

test('profile loads the author grid, user card and highlights in parallel', async () => {
  const calls = [];
  const s = loadShell().create({
    request: (path, query) => {
      calls.push([path, { ...query }]);
      if (path === '/api/reels') return Promise.resolve({ videos: Array.from({ length: 10 }, (_, i) => reel(i)) });
      if (path.endsWith('/packs')) return Promise.resolve({ items: [{ id: 'a', status: 'published' }, { id: 'b', status: 'draft' }] });
      return Promise.resolve({ user: { username: 'bo b', follower_count: 3 } });
    },
  });
  s.open('/profile/bo%20b');
  await tick();
  assert.deepEqual(calls, [['/api/reels', { author: 'bo b', sort: 'newest', limit: 24 }], ['/api/users/bo%20b', {}],
    ['/api/users/bo%20b/packs', {}]]);
  const route = s.getRenderState().route;
  assert.equal(route.status, 'ready');
  assert.equal(route.detail.follower_count, 3);
  assert.equal(route.items.length, 10);
  assert.deepEqual([...route.highlights.map((p) => p.id)], ['a'], 'published packs only');
  assert.equal(route.label, '@bo b');
  s.scroll(10);
  assert.equal(s.getRenderState().route.scroll, 2, 'ceil(10/3) - 2 rows');
});

test('a failed highlights fetch leaves the profile loaded', async () => {
  const s = loadShell().create({
    request: (path) => (path.endsWith('/packs') ? Promise.reject(new Error('nope'))
      : Promise.resolve(path === '/api/reels' ? { videos: [reel(1)] } : { user: { username: 'bob' } })),
  });
  s.open('/profile/bob');
  await tick();
  const route = s.getRenderState().route;
  assert.equal(route.status, 'ready');
  assert.deepEqual([...route.highlights], []);
});

test('pack loads available items as the play queue and links the creator', async () => {
  const played = [];
  const s = loadShell().create({
    request: () => Promise.resolve({ pack: {
      id: 'pk', title: 'Trip', creator: { username: 'amy' },
      items: [{ available: true, post: reel(1) }, { available: false, post: null }, { available: true, post: reel(2) }],
    } }),
    playFeed: (f) => played.push(f),
  });
  s.open('/packs/pk');
  await tick();
  const route = s.getRenderState().route;
  assert.equal(route.label, 'Trip');
  assert.deepEqual([...route.related.map((c) => c.path)], ['/profile/amy']);
  s.handleHit({ action: 'play', arg: 1 });
  assert.deepEqual([...played[0].videoData.map((v) => v.post_id)], ['p1', 'p2']);
  assert.equal(played[0].label, 'Trip');
  // Pack mode: the player loads the pack by id and starts at the tapped reel
  // (by post id: the grid leaves out unavailable members, the pack does not).
  assert.equal(played[0].packId, 'pk');
  assert.equal(played[0].postId, 'p2');
  assert.equal(s.isOpen(), false);
});

test('playPack plays a whole pack in pack mode and closes the shell', () => {
  const played = [];
  const s = loadShell().create({ playFeed: (f) => played.push(f) });
  s.open('/explore');
  assert.equal(s.playPack('pk'), true);
  assert.deepEqual({ ...played[0] }, { packId: 'pk', postId: null, label: '' });
  assert.equal(s.isOpen(), false);
  assert.equal(s.playPack(''), false);
  assert.equal(played.length, 1);
});

async function openProfile(send, user) {
  const s = loadShell().create({
    getUser: () => (user === undefined ? { username: 'me' } : user),
    send,
    request: (path) => Promise.resolve(path === '/api/reels' ? { videos: [] }
      : { user: { username: 'bob', is_following: false, follower_count: 5 } }),
  });
  s.open('/profile/bob');
  await tick();
  return s;
}

test('follow is optimistic and settles on the server count', async () => {
  const sent = [];
  let finish;
  const s = await openProfile((m, p) => { sent.push([m, p]); return new Promise((r) => { finish = r; }); });
  assert.equal(s.handleHit({ action: 'follow' }), true);
  let det = s.getRenderState().route.detail;
  assert.equal(det.is_following, true);
  assert.equal(det.follower_count, 6);
  assert.equal(s.handleHit({ action: 'follow' }), false, 'second tap ignored while pending');
  await tick();
  finish({ following: true, follower_count: 9 });
  await tick(); await tick();
  det = s.getRenderState().route.detail;
  assert.equal(det.follower_count, 9);
  s.handleHit({ action: 'follow' });
  await tick();
  assert.deepEqual(sent, [['PUT', '/api/users/bob/follow'], ['DELETE', '/api/users/bob/follow']]);
  assert.equal(s.getRenderState().route.detail.is_following, false);
});

test('a failed follow rolls back; signed-out viewers get the sign-in card', async () => {
  const s = await openProfile(() => Promise.reject(new Error('403')));
  s.handleHit({ action: 'follow' });
  await tick(); await tick();
  const det = s.getRenderState().route.detail;
  assert.equal(det.is_following, false);
  assert.equal(det.follower_count, 5);

  const out = await openProfile(() => Promise.resolve({}), null);
  out.handleHit({ action: 'follow' });
  assert.equal(out.getRenderState().handoff.path, '/login');
});

test('pack like and save toggle their own flags', async () => {
  const sent = [];
  const s = loadShell().create({
    getUser: () => ({ username: 'me' }),
    send: (m, p) => { sent.push([m, p]); return Promise.resolve(p.endsWith('/like') ? { likes: 1 } : { saves: 1 }); },
    request: () => Promise.resolve({ pack: { id: 'pk', items: [], likes: 0, saves: 0, liked_by_me: false, saved_by_me: false } }),
  });
  s.open('/packs/pk');
  await tick();
  s.handleHit({ action: 'pack-like' });
  s.handleHit({ action: 'pack-save' });
  await tick(); await tick();
  const det = s.getRenderState().route.detail;
  assert.equal(det.liked_by_me && det.saved_by_me, true);
  assert.deepEqual(sent, [['PUT', '/api/packs/pk/like'], ['PUT', '/api/packs/pk/save']]);
});

const CONVS = [
  { id: 'c1', can_message: true, unread_count: 2, participant: { id: 'u-amy', username: 'amy' } },
  { id: 'c2', can_message: false, participant: { id: 'u-bob', username: 'bob' } },
];

function messagingShell(send, user = { username: 'me' }) {
  const asked = [];
  const s = loadShell().create({
    getUser: () => user,
    send,
    request: (path, query) => {
      asked.push([path, { ...query }]);
      if (path === '/api/messages/unread-count') return Promise.resolve({ unread_count: 3, inbox: 2, requests: 1 });
      if (path === '/api/search/suggestions') {
        return Promise.resolve({ users: [
          { username: 'amy', account_type: 'real' }, { username: 'me', is_me: true, account_type: 'real' },
          { username: 'bot', account_type: 'demo' }, { username: 'ana', account_type: 'real' },
        ] });
      }
      if (path.endsWith('/messages')) {
        return Promise.resolve({
          conversation: { id: 'c1', can_message: true, can_accept: true, can_decline: true, participant: { id: 'u-amy', username: 'amy' } },
          messages: [{ id: 1, sender_id: 'u-amy', kind: 'text', text: 'hi' }, { id: 2, sender_id: 'u-me', kind: 'text', text: 'yo' }],
        });
      }
      return Promise.resolve({ conversations: CONVS });
    },
  });
  return { s, asked };
}

test('messages: inbox loads, box tab reloads requests, unread counts reach the nav', async () => {
  const { s, asked } = messagingShell(() => Promise.resolve({}));
  s.open('/messages');
  await tick();
  assert.equal(s.getRenderState().route.items.length, 2);
  s.refreshUnread();
  await tick(); await tick();
  assert.equal(s.getRenderState().unread, 3);
  assert.deepEqual({ ...s.getRenderState().unreadBox }, { inbox: 2, requests: 1 });
  assert.equal(s.handleHit({ action: 'box', arg: 'requests' }), true);
  await tick();
  assert.deepEqual(asked.filter((a) => a[0] === '/api/messages/conversations').map((a) => a[1].box), ['inbox', 'requests']);
});

test('messages need a signed-in user', () => {
  const { s } = messagingShell(() => Promise.resolve({}), null);
  s.open('/messages/c1');
  assert.equal(s.getRenderState().handoff.path, '/login');
});

test('thread: loads, marks read, scrolls to the newest message', async () => {
  const sent = [];
  const { s } = messagingShell((m, p, b) => { sent.push([m, p, b]); return Promise.resolve({}); });
  s.open('/messages/c1');
  await tick(); await tick();
  const route = s.getRenderState().route;
  assert.deepEqual(route.items.map((m) => m.mine), [false, true]);
  assert.equal(route.label, '@amy');
  assert.deepEqual(sent[0].slice(0, 2), ['POST', '/api/messages/conversations/c1/read']);
});

test('compose: typed text sends optimistically and settles on the server message', async () => {
  const sent = [];
  let finish;
  const { s } = messagingShell((m, p, b) => {
    sent.push([m, p, b]);
    return p.endsWith('/messages') ? new Promise((r) => { finish = r; }) : Promise.resolve({});
  });
  s.open('/messages/c1');
  await tick(); await tick();
  assert.equal(s.handleHit({ action: 'compose-focus' }), true);
  for (const k of ['shift', 'h', 'i', 'space', 'layout:emoji', '👋']) s.type(k);
  assert.equal(s.getRenderState().field.text, 'Hi 👋');
  assert.equal(s.getRenderState().field.layout, 'emoji');
  s.type('enter');
  let items = s.getRenderState().route.items;
  assert.equal(items[2].text, 'Hi 👋');
  assert.equal(items[2].pending, true);
  assert.equal(s.getRenderState().field.text, '', 'field clears, stays focused');
  assert.equal(s.getRenderState().field.focused, true);
  await tick();
  const post = sent.find((x) => x[1].endsWith('/messages'));
  assert.equal(post[2].kind, 'text');
  assert.equal(post[2].text, 'Hi 👋');
  assert.ok(post[2].client_id.length >= 8 && post[2].client_id.length <= 64);
  finish({ message: { id: 9, kind: 'text', text: 'Hi 👋' } });
  await tick(); await tick();
  items = s.getRenderState().route.items;
  assert.equal(items[2].id, 9);
  assert.equal(items[2].mine, true);
});

test('a failed send marks the bubble; quick replies send directly', async () => {
  const { s } = messagingShell((m, p) => (p.endsWith('/messages') ? Promise.reject(new Error('x')) : Promise.resolve({})));
  s.open('/messages/c1');
  await tick(); await tick();
  assert.equal(s.handleHit({ action: 'quick-reply', arg: 'Nice!' }), true);
  await tick(); await tick();
  const last = s.getRenderState().route.items.at(-1);
  assert.equal(last.text, 'Nice!');
  assert.equal(last.failed, true);
  assert.equal(last.pending, false);
});

test('accept reloads the thread; decline leaves it', async () => {
  const sent = [];
  const { s } = messagingShell((m, p) => { sent.push(p); return Promise.resolve({}); });
  s.open('/messages');
  s.open('/messages/c1');
  await tick(); await tick();
  s.handleHit({ action: 'accept' });
  await tick(); await tick();
  assert.ok(sent.includes('/api/messages/conversations/c1/accept'));
  assert.equal(s.section(), 'thread');
  await tick();
  s.handleHit({ action: 'decline' });
  await tick(); await tick();
  assert.ok(sent.includes('/api/messages/conversations/c1/decline'));
  assert.equal(s.section(), 'messages');
});

test('new message: inbox button opens a people search; picking someone opens the chat', async () => {
  const sent = [];
  const { s, asked } = messagingShell((m, p, b) => {
    sent.push([m, p, b]);
    return Promise.resolve(p === '/api/messages/conversations' ? { conversation: { id: 'c1' } } : {});
  });
  s.open('/messages');
  await tick();
  assert.equal(s.handleHit({ action: 'new-message' }), true);
  let st = s.getRenderState();
  assert.equal(st.route.section, 'newchat');
  assert.equal(st.tab, 'messages');
  assert.equal(st.route.status, 'idle');
  assert.deepEqual({ id: st.field.id, focused: st.field.focused }, { id: 'people', focused: true }, 'keyboard opens on the search');
  s.type('a');
  await tick();
  assert.deepEqual(asked.filter((a) => a[0] === '/api/search/suggestions').map((a) => a[1].q), ['a']);
  assert.deepEqual(s.getRenderState().route.items.map((u) => u.username), ['amy', 'ana'], 'real accounts other than me');
  s.type('enter');
  assert.equal(s.getRenderState().field.focused, false);
  assert.equal(s.handleHit({ action: 'new-to', arg: 0 }), true);
  assert.equal(s.getRenderState().route.opening.amy, 'opening');
  await tick(); await tick();
  assert.deepEqual(sent[0].slice(0, 2), ['POST', '/api/messages/conversations']);
  assert.equal(sent[0][2].username, 'amy');
  st = s.getRenderState();
  assert.equal(st.route.section, 'thread');
  assert.equal(st.route.arg, 'c1');
  s.back();
  assert.equal(s.getRenderState().route.section, 'messages', 'back skips the people search');
});

test('share sheet lists chats you can message and sends to one', async () => {
  const sent = [];
  const { s } = messagingShell((m, p, b) => { sent.push([p, b]); return Promise.resolve({ succeeded: 1 }); });
  assert.equal(s.share({ kind: 'reel', target_id: 'post-1', title: 'Clip' }).section, 'share');
  await tick();
  const route = s.getRenderState().route;
  assert.deepEqual(route.items.map((c) => c.id), ['c1']);
  assert.equal(route.label, 'Clip');
  assert.equal(s.handleHit({ action: 'share-to', arg: 0 }), true);
  assert.equal(s.getRenderState().route.sent.c1, 'sending');
  assert.equal(s.handleHit({ action: 'share-to', arg: 0 }), false, 'no double send');
  await tick(); await tick();
  assert.equal(s.getRenderState().route.sent.c1, 'sent');
  assert.equal(sent[0][0], '/api/messages/share-content');
  assert.equal(sent[0][1].kind, 'reel');
  assert.equal(sent[0][1].target_id, 'post-1');
  assert.deepEqual([...sent[0][1].usernames], ['amy']);
  assert.equal(s.share({ kind: 'nope', target_id: 'x' }), null);
});

function walletShell(user = { username: 'me' }) {
  const asked = [];
  const s = loadShell().create({
    getUser: () => user,
    exitAndNavigate: (p) => asked.push(['exit', p]),
    request: (path, query) => {
      asked.push([path, { ...query }]);
      if (path === '/api/billing/wallet') return Promise.resolve({ available_credits: 42 });
      return Promise.resolve({ transactions: [{ id: 't1', delta_available: 1 }, { id: 't2', delta_available: -5 }] });
    },
  });
  return { s, asked };
}

test('wallet: loads balance and ledger; BUY hands off to the 2D wallet', async () => {
  const { s, asked } = walletShell();
  s.open('/wallet');
  await tick(); await tick();
  const route = s.getRenderState().route;
  assert.equal(route.detail.available_credits, 42);
  assert.deepEqual(route.items.map((e) => e.id), ['t1', 't2']);
  assert.ok(asked.some(([p, q]) => p === '/api/billing/transactions' && q.limit === 50));
  assert.equal(s.getRenderState().tab, 'wallet');
  assert.equal(s.handleHit({ action: 'buy' }), true);
  assert.equal(s.getRenderState().handoff.path, '/wallet');
  s.handleHit({ action: 'handoff-cancel' });
  assert.equal(s.section(), 'wallet');
  s.handleHit({ action: 'buy' });
  s.handleHit({ action: 'handoff-confirm' });
  assert.deepEqual(asked[asked.length - 1], ['exit', '/wallet']);
  assert.equal(s.isOpen(), false);
});

test('wallet needs a signed-in user', () => {
  const { s, asked } = walletShell(null);
  s.open('/wallet');
  assert.equal(s.getRenderState().handoff.path, '/login');
  assert.equal(asked.length, 0);
});

test('noteReward keeps the progress line and reloads an open wallet on an award', async () => {
  const { s, asked } = walletShell();
  s.noteReward({ progress: 3, remaining: 7 });
  assert.deepEqual({ ...s.getRenderState().rewards }, { progress: 3, remaining: 7, capped: false });
  s.open('/wallet');
  await tick(); await tick();
  const before = asked.length;
  s.noteReward({ progress: 0, remaining: 10, credit_awarded: true, daily_cap_reached: true });
  assert.equal(s.getRenderState().rewards.capped, true);
  await tick(); await tick();
  assert.equal(asked.length, before + 3, 'balance, ledger and reward status reloaded');
  s.noteReward(null);
  assert.equal(s.getRenderState().rewards.capped, true);
});

test('opening the wallet loads today\'s reward progress before any claim', async () => {
  const replies = { '/api/rewards/reels/status': { enabled: true, progress: 6, remaining: 4, daily_cap_reached: false } };
  const s = loadShell().create({
    getUser: () => ({ username: 'me' }),
    request: (path) => Promise.resolve(replies[path] || { transactions: [] }),
  });
  assert.equal(s.getRenderState().rewards, null);
  s.open('/wallet');
  await tick(); await tick();
  assert.deepEqual({ ...s.getRenderState().rewards }, { progress: 6, remaining: 4, capped: false });
});

test('a wallet opened while rewards are off shows no progress line', async () => {
  const s = loadShell().create({
    getUser: () => ({ username: 'me' }),
    request: (path) => Promise.resolve(path === '/api/rewards/reels/status' ? { enabled: false } : { transactions: [] }),
  });
  s.open('/wallet');
  await tick(); await tick();
  assert.equal(s.getRenderState().rewards, null);
});

test('drag scroll: small moves stay clicks, drags step and fling decays to rest', () => {
  const drag = loadShell().createDragScroll();
  drag.begin(500, 0);
  assert.equal(drag.move(492, 10), 0);
  assert.equal(drag.moved(), false);
  assert.equal(drag.end(20), false);

  drag.begin(500, 0);
  assert.equal(drag.move(400, 50), 0); // past the threshold, under one step
  assert.equal(drag.move(340, 80), 1); // dragging up scrolls down
  assert.equal(drag.end(90), true);
  let flung = 0;
  for (let t = 100; t < 3000; t += 16) flung += drag.tick(t);
  assert.ok(flung > 0, 'fling keeps scrolling');
  assert.equal(drag.tick(4000), 0, 'fling comes to rest');

  drag.begin(500, 0);
  drag.move(300, 20);
  drag.stop();
  assert.equal(drag.moved(), false);
  assert.equal(drag.active(), false);
  assert.equal(drag.tick(100), 0);
});

test('drag scroll: a smooth panel follows the ray px for px, then coasts to rest', () => {
  let whole = false;
  const drag = loadShell().createDragScroll({ step: 140, whole: () => whole });
  drag.begin(500, 0);
  assert.equal(drag.move(492, 10), 0, 'under the threshold it stays a click');
  assert.equal(drag.move(430, 40), 70 / 140, 'fractions of a step');
  assert.equal(drag.move(416, 50), 14 / 140);
  assert.equal(drag.end(60), true);
  let flung = 0, last = 1;
  for (let t = 76; t < 3000; t += 16) { last = drag.tick(t); flung += last; }
  assert.ok(flung > 0, 'fling keeps scrolling');
  assert.equal(last, 0, 'fling comes to rest');

  whole = true;
  drag.begin(500, 0);
  assert.equal(drag.move(430, 40), 0, 'row lists still step whole rows');
});

test('drag scroll: a pause before release cancels the fling', () => {
  const drag = loadShell().createDragScroll();
  drag.begin(500, 0);
  drag.move(200, 30);
  assert.equal(drag.end(400), true);
  assert.equal(drag.tick(416), 0);
});

test('a theme hit calls setTheme', () => {
  const calls = [];
  const s = loadShell().create({ setTheme: (m) => calls.push(m) });
  s.handleHit({ action: 'theme', arg: 'dark' });
  assert.deepEqual(calls, ['dark']);
  assert.doesNotThrow(() => loadShell().create({}).handleHit({ action: 'theme', arg: 'dark' }));
});

test('credits: the nav balance loads once signed in and follows claims and the wallet', async () => {
  const { s, asked } = walletShell();
  assert.equal(s.getRenderState().credits, null);
  s.refreshCredits();
  await tick(); await tick();
  assert.equal(s.getRenderState().credits, 42);
  s.noteReward({ progress: 0, remaining: 10, credit_awarded: true, wallet: { available_credits: 62 } });
  assert.equal(s.getRenderState().credits, 62);
  s.noteReward({ progress: 1, remaining: 9 });
  assert.equal(s.getRenderState().credits, 62, 'a reply without a wallet keeps the balance');
  s.open('/wallet');
  await tick(); await tick();
  assert.equal(s.getRenderState().credits, 42, 'the wallet page balance wins');

  const out = walletShell(null);
  out.s.refreshCredits();
  await tick();
  assert.equal(out.s.getRenderState().credits, null);
  assert.equal(out.asked.length, 0, 'signed out asks nothing');
});

// A scanner stand-in: start() hands back the handlers so a test can feed codes.
function fakeScanner({ available = true, fail } = {}) {
  const log = [];
  const scanner = {
    handlers: null,
    available: () => available,
    start(handlers) { log.push('start'); scanner.handlers = handlers; return fail ? Promise.reject({ code: fail }) : Promise.resolve(true); },
    stop() { log.push('stop'); },
    frame: () => ({ videoWidth: 1280, videoHeight: 960 }),
  };
  return { scanner, log };
}
const POST = 'd5252f6b-5632-49e4-a87f-218a2f913797';

test('SCAN QR opens the viewfinder; a reel code is checked, played, and the camera stops', async () => {
  const { scanner, log } = fakeScanner();
  const played = [];
  const asked = [];
  const s = loadShell().create({
    scanner,
    request: (path) => { asked.push(path); return Promise.resolve({ post: { post_id: POST, title: 'sit' } }); },
    playFeed: (feed) => played.push(feed),
  });
  s.open('/explore');
  assert.equal(s.getRenderState().canScan, true);
  assert.equal(s.handleHit({ action: 'scan' }), true);
  assert.equal(s.section(), 'scan');
  assert.equal(s.getRenderState().route.scan.status, 'starting');
  await tick();
  assert.equal(s.getRenderState().route.scan.status, 'scanning');
  assert.equal(s.getRenderState().scanFrame.videoWidth, 1280);
  scanner.handlers.onLink({ kind: 'reel', id: POST });
  assert.equal(s.getRenderState().route.scan.status, 'checking');
  await tick();
  assert.deepEqual(asked.filter((p) => p.startsWith('/api/posts/')), [`/api/posts/${POST}`]);
  assert.equal(played.length, 1);
  assert.equal(played[0].videoData[0].post_id, POST);
  assert.equal(played[0].label, 'SCANNED');
  assert.equal(s.isOpen(), false);
  assert.deepEqual(log, ['start', 'stop']);
});

test('a reel the viewer cannot see keeps the viewfinder open with a note', async () => {
  const { scanner, log } = fakeScanner();
  const played = [];
  const s = loadShell().create({ scanner, request: () => Promise.reject(new Error('404')), playFeed: (f) => played.push(f) });
  s.handleHit({ action: 'scan' });
  await tick();
  scanner.handlers.onLink({ kind: 'reel', id: POST });
  await tick();
  assert.equal(played.length, 0);
  assert.equal(s.section(), 'scan');
  assert.equal(s.getRenderState().route.scan.note, 'THIS REEL IS NOT AVAILABLE');
  assert.deepEqual(log, ['start']);
  // A post still getting ready is not played either.
  const s2 = loadShell().create({ scanner, request: () => Promise.resolve({ post: { status: 'processing' } }), playFeed: (f) => played.push(f) });
  s2.handleHit({ action: 'scan' });
  await tick();
  scanner.handlers.onLink({ kind: 'reel', id: POST });
  await tick();
  assert.equal(played.length, 0);
});

test('a pack code replaces the viewfinder with the pack; back leaves the shell', async () => {
  const { scanner, log } = fakeScanner();
  const s = loadShell().create({ scanner, request: () => new Promise(() => {}) });
  s.handleHit({ action: 'scan' });
  await tick();
  scanner.handlers.onLink({ kind: 'pack', id: POST });
  assert.equal(s.section(), 'pack');
  assert.equal(s.getRenderState().route.arg, POST);
  assert.deepEqual(log, ['start', 'stop']);
  s.back();
  assert.equal(s.isOpen(), false);
});

test('closing or going back stops the camera; other codes only set a note', async () => {
  const { scanner, log } = fakeScanner();
  const s = loadShell().create({ scanner });
  s.open('/explore');
  s.handleHit({ action: 'scan' });
  await tick();
  scanner.handlers.onOther('https://evil.test/');
  assert.equal(s.getRenderState().route.scan.note, 'NOT AN ECHO QR');
  s.back();
  assert.equal(s.section(), 'explore');
  assert.deepEqual(log, ['start', 'stop']);
  s.handleHit({ action: 'scan' });
  s.close();
  assert.deepEqual(log, ['start', 'stop', 'start', 'stop']);
});

test('a camera that will not start shows the error; QR again retries', async () => {
  const { scanner, log } = fakeScanner({ fail: 'denied' });
  const s = loadShell().create({ scanner });
  s.handleHit({ action: 'scan' });
  await tick();
  assert.equal(s.getRenderState().route.scan.status, 'error');
  assert.equal(s.getRenderState().route.scan.error, 'denied');
  s.handleHit({ action: 'scan' });
  assert.equal(s.getRenderState().depth, 1);
  assert.deepEqual(log, ['start', 'stop', 'start']);
});

test('no camera API: no SCAN', () => {
  const { scanner } = fakeScanner({ available: false });
  const s = loadShell().create({ scanner });
  assert.equal(s.getRenderState().canScan, false);
  assert.equal(s.handleHit({ action: 'scan' }), false);
  assert.equal(loadShell().create({}).getRenderState().canScan, false);
});
