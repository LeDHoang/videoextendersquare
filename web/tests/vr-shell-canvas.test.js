import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../ui/assets/vr_shell_canvas.js', import.meta.url), 'utf8');

function loadCanvas() {
  const window = {};
  vm.runInNewContext(source, { window });
  return window.VRShellCanvas;
}

function recordingCtx() {
  const texts = [];
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop === 'fillText') return (text) => texts.push(String(text));
      if (prop === 'measureText') return (value) => ({ width: String(value).length * 8 });
      if (!(prop in target)) target[prop] = () => {};
      return target[prop];
    },
    set(target, prop, value) { target[prop] = value; return true; },
  });
  return { ctx, texts };
}

test('nav rects tile the bar without overlap and resolve back to their item', () => {
  const sc = loadCanvas();
  const rects = sc.navRects();
  assert.deepEqual([...rects.map((r) => r.id)], ['reels', 'earth', 'explore', 'messages', 'wallet', 'profile']);
  for (let i = 1; i < rects.length; i++) assert.ok(rects[i].x >= rects[i - 1].x + rects[i - 1].w);
  assert.ok(rects[rects.length - 1].x + rects[rects.length - 1].w <= sc.NAV_W);
  for (const r of rects) {
    assert.deepEqual({ ...sc.resolveNavHit(r.x + r.w / 2, r.y + r.h / 2) }, { action: 'nav', arg: r.id });
  }
  assert.equal(sc.resolveNavHit(2, 2), null, 'padding is not a hit');
});

test('main panel: close button always hits, handoff buttons only on the card', () => {
  const sc = loadCanvas();
  assert.equal(sc.resolveMainHit({}, sc.MAIN_W - 90, 60).action, 'close');
  const handoff = { handoff: { path: '/upload' } };
  assert.equal(sc.resolveMainHit(handoff, sc.MAIN_W / 2 - 270, 820).action, 'handoff-confirm');
  assert.equal(sc.resolveMainHit(handoff, sc.MAIN_W / 2 + 270, 820).action, 'handoff-cancel');
  assert.equal(sc.resolveMainHit({ route: { section: 'explore' } }, sc.MAIN_W / 2 - 270, 820), null);
});

test('renderers draw the section title, handoff copy and nav labels', () => {
  const sc = loadCanvas();
  let rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route: { section: 'rewards', path: '/rewards', arg: '' } }, '');
  assert.ok(rec.texts.includes('REWARDS'));
  assert.ok(rec.texts.includes('/rewards'));
  rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { handoff: { title: 'FINISH ON 2D', message: 'm', path: '/upload' } }, 'handoff-confirm');
  assert.ok(rec.texts.includes('EXIT VR & OPEN'));
  assert.ok(rec.texts.includes('/upload'));
  rec = recordingCtx();
  sc.renderNavBar(rec.ctx, { open: false }, 'explore');
  assert.ok(rec.texts.includes('CREDITS'));
  assert.ok(rec.texts.includes('EARTH'));
});

test('hoverKey matches the renderers hover argument', () => {
  const sc = loadCanvas();
  assert.equal(sc.hoverKey(null), '');
  assert.equal(sc.hoverKey({ action: 'nav', arg: 'explore' }), 'explore');
  assert.equal(sc.hoverKey({ action: 'close' }), 'close');
});

test('grid: search bar, scroll buttons and tiles resolve with the scroll offset', () => {
  const sc = loadCanvas();
  const items = Array.from({ length: 10 }, (_, i) => ({ title: 't' + i }));
  const route = { section: 'explore', items, scroll: 0, status: 'ready' };
  const L = sc.gridLayout(route);
  assert.equal(L.cols, sc.GRID_COLS);
  assert.equal(sc.resolveMainHit({ route }, 200, 200).action, 'search-focus');
  const c = sc.gridTiles(route)[0].r;
  assert.ok(c.w > 300 && c.h === Math.round(c.w), `square tiles default (${c.w}x${c.h})`);
  assert.deepEqual({ ...sc.resolveMainHit({ route }, c.x + 10, c.y + 10) }, { action: 'play', arg: 0 });
  const s1 = sc.gridTiles({ ...route, scroll: 1 }).find((t) => t.i === 0);
  assert.equal(s1.r.y, c.y - sc.SCROLL_STEP, 'one scroll step moves the grid one drag step');
  const half = sc.gridTiles({ ...route, scroll: 0.5 }).find((t) => t.i === 0);
  assert.equal(half.r.y, c.y - sc.SCROLL_STEP / 2, 'a fraction of a step moves the grid that many px');
  const footY = (scroll) => Math.max(...sc.gridTiles({ ...route, scroll }).map((t) => t.r.y + t.r.h));
  const max = sc.gridMaxScroll(route);
  assert.equal(footY(max - 0.5), footY(max) + sc.SCROLL_STEP / 2, 'the limit is the content foot, not a whole step past it');
  // At the end the content foot meets the grid foot; the short last column leaves a gap.
  const end = { ...route, scroll: sc.gridMaxScroll(route) };
  const tiles = sc.gridTiles(end);
  assert.equal(Math.max(...tiles.map((t) => t.r.y + t.r.h)), L.y + L.h);
  const lastCol = tiles.filter((t) => t.r.x === Math.max(...tiles.map((u) => u.r.x)));
  const gapY = Math.max(...lastCol.map((t) => t.r.y + t.r.h)) + 20;
  assert.equal(sc.resolveMainHit({ route: end }, lastCol[0].r.x + 10, gapY), null, 'past the end');
  const down = sc.resolveMainHit({ route }, sc.MAIN_W - 96, 900);
  assert.ok(down.action === 'scroll' && down.arg > 0);
  const right = sc.gridTiles(route).find((t) => t.i === L.cols - 1).r;
  assert.ok(right.x + right.w < sc.MAIN_W - 144, 'tiles clear the scroll column');
  assert.ok(L.y + L.h <= sc.MAIN_H - 40, 'tiles stay on the panel');
  const tag = { section: 'tag', items: [], related: [{ label: '#a', path: '/explore/tag/a' }] };
  assert.deepEqual({ ...sc.resolveMainHit({ route: tag }, 100, 200) }, { action: 'search-focus' }, 'tag pages lead with the field');
  assert.equal(sc.resolveMainHit({ route: { section: 'wallet' } }, c.x + 10, c.y + 10), null);
});

test('search: place chips sit right of a narrower field and open the place feed', () => {
  const sc = loadCanvas();
  const related = [{ label: 'São Paulo, Brazil', path: '/explore/location/s%C3%A3o-paulo--brazil' }];
  const route = { section: 'search', arg: 'sao paulo', items: [], related, status: 'ready' };
  const y = 200;
  assert.equal(sc.resolveMainHit({ route }, 200, y).action, 'search-focus');
  // The far right of the tool row is the chip, not the field.
  const chipX = sc.MAIN_W - 216 + 48 - 100;
  assert.deepEqual({ ...sc.resolveMainHit({ route }, chipX, y) }, { action: 'chip', arg: related[0].path });
  assert.equal(sc.resolveMainHit({ route: { ...route, related: [] } }, chipX, y).action, 'search-focus', 'no places: field spans the row');
  const rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route }, '');
  assert.ok(rec.texts.includes('São Paulo, Brazil'));
});

test('tag page: the field holds the tag, related tags sit beside it', () => {
  const sc = loadCanvas();
  const related = [{ label: '#tokyo', path: '/explore/tag/tokyo' }, { label: '#night', path: '/explore/tag/night' },
    { label: '#city', path: '/explore/tag/city' }, { label: '#fog', path: '/explore/tag/fog' }];
  const route = { section: 'tag', arg: 'rain', label: '#rain', items: [], related, status: 'ready' };
  const y = 200;
  assert.equal(sc.resolveMainHit({ route }, 200, y).action, 'search-focus');
  const chipX = sc.MAIN_W - 216 + 48 - 100;
  assert.deepEqual({ ...sc.resolveMainHit({ route }, chipX, y) }, { action: 'chip', arg: related[2].path }, 'the far right is the third chip');
  const rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route }, '');
  assert.ok(rec.texts.includes('#tokyo'));
  assert.ok(rec.texts.includes('#city') && !rec.texts.includes('#fog'), 'three related tags at most');
  assert.ok(rec.texts.includes('RELATED TAGS'), 'the chips carry a caption');
  assert.equal(rec.texts.filter((t) => t === '#rain').length, 2, 'header and field both show the tag');
  assert.equal(sc.resolveMainHit({ route }, chipX, 160), null, 'the caption above the shorter chip is not a hit');
});

test('search dropdown: grouped rows over the grid open their pages or play the post', () => {
  const sc = loadCanvas();
  const items = Array.from({ length: 8 }, (_, i) => ({ title: 't' + i }));
  const route = { section: 'explore', items, scroll: 0, status: 'ready' };
  const suggest = {
    users: ['amy', 'bo', 'cy'].map((u) => ({ username: u, display_name: u === 'amy' ? 'Amy' : u, follower_count: 1500 })),
    locations: [{ slug: 'paris--france', name: 'Paris, France', reel_count: 3, views: 20 }],
    tags: [{ slug: 'night', name: '#night', reel_count: 4, views: 9, reason: 'TRENDING' }],
    posts: [{ path: 'a/sunrise.mp4', creator: { username: 'nam' }, views: 5100 }, { title: 'Bay', path: 'b.mp4', views: 1 }],
  };
  const field = { id: 'search', focused: true, text: 'a', suggest };
  const rows = [];
  for (let y = 270; y < sc.MAIN_H; y += 8) {
    const hit = sc.resolveMainHit({ route, field }, 400, y);
    const key = hit && (hit.action === 'chip' ? hit.arg : hit.action === 'play-suggested' ? 'post:' + hit.arg : null);
    if (key && rows[rows.length - 1] !== key) rows.push(key);
  }
  // Four groups share the room: two rows each, so the posts still fit.
  assert.deepEqual(rows, ['/profile/amy', '/profile/bo', '/explore/location/paris--france', '/explore/tag/night', 'post:0', 'post:1']);
  const hit = sc.resolveMainHit({ route, field }, 400, 340);
  assert.equal(sc.hoverKey(hit), 'suggest:0');
  assert.equal(sc.resolveMainHit({ route, field }, 400, 274), null, 'a group label inside the dropdown does nothing');
  assert.equal(sc.resolveMainHit({ route, field: { ...field, focused: false } }, 400, 300).action, 'play', 'closed: the grid takes the hit');
  let rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route, field }, 'suggest:1');
  for (const text of ['PEOPLE', 'PLACES', 'TAGS', 'POSTS', '@amy', 'Paris, France', '#night', 'Amy · 1.5K FOLLOWERS', '4 POSTS · 9 VIEWS · TRENDING',
    'sunrise.mp4', '@nam · 5.1K VIEWS', 'Bay']) {
    assert.ok(rec.texts.includes(text), text);
  }
  // Typed text with no match says so; an empty field with no match shows nothing.
  const none = { users: [], locations: [], tags: [], posts: [] };
  rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route, field: { ...field, suggest: none } }, '');
  assert.ok(rec.texts.includes('NO PEOPLE, PLACES, TAGS, OR POSTS FOUND'));
  assert.equal(sc.resolveMainHit({ route, field: { ...field, suggest: none } }, 400, 300), null, 'the empty line covers the grid');
  rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route, field: { ...field, text: '', suggest: none } }, '');
  assert.ok(!rec.texts.includes('NO PEOPLE, PLACES, TAGS, OR POSTS FOUND'));
});

test('grid renders titles, statuses and uses the image getter', () => {
  const sc = loadCanvas();
  const asked = [];
  let rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route: { section: 'search', arg: 'cats', status: 'ready',
    items: [{ title: 'Hello', author_name: 'bob', poster_url: '/p.jpg', media_type: 'video' }] } }, '', (u) => { asked.push(u); return null; });
  assert.ok(rec.texts.includes('Hello'));
  assert.ok(rec.texts.includes('@bob'));
  assert.ok(rec.texts.includes('cats'));
  assert.deepEqual(asked, ['/p.jpg']);
  rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route: { section: 'tag', status: 'loading', label: '#x' } }, '');
  assert.ok(rec.texts.includes('LOADING…'));
  assert.ok(rec.texts.includes('#x'));
  assert.equal(sc.thumbUrl({ media_type: 'image', url: '/i.jpg' }), '/i.jpg');
  assert.equal(sc.thumbUrl({ media_type: 'video', url: '/v.mp4' }), '');
});

test('tiles: creator and place pills open their pages, the rest plays', () => {
  const sc = loadCanvas();
  const item = { title: 'Night walk', creator: { username: 'amy' }, location: { city: 'Paris', country: 'France' },
    likes: 1500, views: 20, comments_count: 2, liked_by_me: true, media_type: 'image', images: [{}, {}, {}], stereo_layout: 'sbs' };
  const route = { section: 'explore', status: 'ready', items: [item] };
  const r = sc.gridTiles(route)[0].r;
  const creator = sc.resolveMainHit({ route }, r.x + 20, r.y + 20);
  assert.deepEqual({ ...creator }, { action: 'chip', arg: '/profile/amy', hover: 'creator:0' });
  assert.equal(sc.hoverKey(creator), 'creator:0');
  const loc = sc.resolveMainHit({ route }, r.x + 20, r.y + 12 + 56 + 20);
  assert.deepEqual({ ...loc }, { action: 'chip', arg: '/explore/location/paris--france', hover: 'loc:0' });
  assert.deepEqual({ ...sc.resolveMainHit({ route }, r.x + r.w / 2, r.y + r.h / 2) }, { action: 'play', arg: 0 });
  const rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route }, 'creator:0');
  for (const text of ['@amy', 'Paris, France', '3', ' · ', '3D', 'Night walk', '1.5K', '20', '2']) {
    assert.ok(rec.texts.includes(text), text);
  }
  const priv = recordingCtx();
  sc.renderMainPanel(priv.ctx, { route: { ...route, items: [{ ...item, visibility: 'private', images: [] }] } }, '');
  assert.ok(priv.texts.includes('PRIVATE') && !priv.texts.includes('3'), 'private badge, a single image shows no count');
});

test('keyboard keys tile the canvas and resolve to their id', () => {
  const sc = loadCanvas();
  for (const layout of ['alpha', 'symbols', 'emoji']) {
    const field = { layout };
    const keys = sc.keyboardRects(field);
    assert.equal(keys.length, 33, layout);
    assert.equal(new Set(keys.map((k) => k.id)).size, keys.length, layout + ' ids unique');
    for (const k of keys) {
      assert.ok(k.x >= 0 && k.y >= 0 && k.x + k.w <= sc.KB_W + 0.01 && k.y + k.h <= sc.KB_H + 0.01, k.id);
      assert.deepEqual({ ...sc.resolveKeyboardHit(k.x + k.w / 2, k.y + k.h / 2, field) }, { action: 'key', arg: k.id });
    }
  }
  const ids = (f) => sc.keyboardRects(f).map((k) => k.id);
  assert.ok(ids({ layout: 'alpha' }).includes('layout:symbols') && ids({ layout: 'alpha' }).includes('layout:emoji'));
  assert.ok(ids({ layout: 'symbols' }).includes('layout:alpha') && ids({ layout: 'symbols' }).includes('@'));
  assert.ok(ids({ layout: 'emoji' }).includes('👍'));
  assert.equal(sc.hoverKey({ action: 'key', arg: 'q' }), 'key:q');
  let rec = recordingCtx();
  sc.renderKeyboard(rec.ctx, 'key:q');
  assert.ok(rec.texts.includes('q') && rec.texts.includes('ENTER') && !rec.texts.includes('Q'));
  rec = recordingCtx();
  sc.renderKeyboard(rec.ctx, '', { layout: 'alpha', shift: true });
  assert.ok(rec.texts.includes('Q'));
});

test('keyboard strip echoes the field above the keys', () => {
  const sc = loadCanvas();
  const top = Math.min(...sc.keyboardRects({ layout: 'alpha' }).map((k) => k.y));
  assert.ok(top >= 96, `keys start below the strip (${top})`);
  assert.equal(sc.resolveKeyboardHit(sc.KB_W / 2, 40, { layout: 'alpha' }), null, 'strip is not a key');
  const rec = recordingCtx();
  sc.renderKeyboard(rec.ctx, '', { id: 'compose', text: 'hello there', layout: 'alpha' });
  assert.ok(rec.texts.includes('hello there'));

  // A keystroke repaints only the strip: its text, no keys, nothing below the strip.
  const strip = recordingCtx();
  const bottoms = [];
  ['clearRect', 'fillRect'].forEach((name) => { strip.ctx[name] = (x, y, w, h) => bottoms.push(y + h); });
  sc.renderKeyboardField(strip.ctx, { id: 'compose', text: 'hello there!', layout: 'alpha' });
  assert.ok(strip.texts.includes('hello there!') && !strip.texts.includes('q'));
  assert.ok(bottoms.length && bottoms.every((b) => b <= top), `strip stays above the keys (${bottoms})`);
});

test('profile and pack detail rows resolve their buttons and draw counts', () => {
  const sc = loadCanvas();
  const profile = { section: 'profile', items: [], detail: { username: 'bob', is_following: false, follower_count: 1200, post_count: 3 } };
  const [follow] = sc.detailButtons(profile);
  assert.deepEqual({ ...sc.resolveMainHit({ route: profile }, follow.x + 10, follow.y + 10) }, { action: 'follow' });
  assert.equal(sc.detailButtons({ ...profile, detail: { is_me: true } }).length, 0, 'no follow on your own profile');
  let rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route: profile }, '');
  assert.ok(rec.texts.includes('FOLLOW'));
  assert.ok(rec.texts.includes('1.2K') && rec.texts.includes('FOLLOWERS'));

  const pack = { section: 'pack', items: [{}], related: [{ label: '@amy', path: '/profile/amy' }],
    detail: { likes: 2, saves: 0, liked_by_me: true, playable_count: 1 } };
  const btns = sc.detailButtons(pack);
  assert.deepEqual([...btns.map((b) => b.action)], ['play', 'pack-like', 'pack-save']);
  assert.deepEqual({ ...sc.resolveMainHit({ route: pack }, btns[0].x + 10, btns[0].y + 10) }, { action: 'play', arg: 0 });
  assert.deepEqual({ ...sc.resolveMainHit({ route: pack }, 100, 200) }, { action: 'chip', arg: '/profile/amy' });
  assert.equal(sc.resolveMainHit({ route: { ...pack, items: [] } }, btns[0].x + 10, btns[0].y + 10), null, 'empty pack: play disabled');
  rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route: pack }, '');
  assert.ok(rec.texts.includes('♥ 2') && rec.texts.includes('☆ 0'));
});

test('profile: hero column with bio, tags and counts beside highlights over a narrower grid', () => {
  const sc = loadCanvas();
  const detail = { username: 'bob', display_name: 'Bob', bio: 'Shooting cities at night', created_at: '2025-03-02T00:00:00Z',
    top_tags: [{ name: 'Night', slug: 'night' }], follower_count: 10, following_count: 4, like_count: 2500, post_count: 3 };
  const profile = { section: 'profile', status: 'ready', detail, items: Array.from({ length: 7 }, (_, i) => ({ title: 't' + i })) };
  const plain = sc.gridLayout(profile);
  assert.equal(plain.cols, 3);
  assert.ok(plain.x > 568, 'grid sits right of the hero column');
  const withHl = { ...profile, highlights: [{ id: 'p 1', title: 'Tokyo', reel_count: 4 }] };
  const L = sc.gridLayout(withHl);
  assert.ok(L.y > plain.y, 'highlights push the grid down');
  const t = sc.gridTiles(withHl)[0].r;
  assert.deepEqual({ ...sc.resolveMainHit({ route: withHl }, t.x + t.w / 2, t.y + t.h / 2) }, { action: 'play', arg: 0 });
  assert.deepEqual({ ...sc.resolveMainHit({ route: withHl }, plain.x + 20, 260) }, { action: 'chip', arg: '/packs/p%201' });
  const [follow] = sc.detailButtons(withHl);
  assert.ok(follow.x + follow.w <= plain.x, 'follow sits in the hero column');
  assert.deepEqual({ ...sc.resolveMainHit({ route: withHl }, follow.x + 10, follow.y + 10) }, { action: 'follow' });
  // Tag chips sit above the counts; find one by scanning the column.
  let tag = null;
  for (let y = 300; y < follow.y && !tag; y += 4) {
    const hit = sc.resolveMainHit({ route: withHl }, 100, y);
    if (hit && hit.action === 'chip') tag = hit;
  }
  assert.deepEqual({ ...tag }, { action: 'chip', arg: '/explore/tag/night' });
  const rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route: withHl }, '');
  for (const text of ['Bob', '@bob', 'JOINED MAR 2025', 'Shooting cities at night', '#Night', '2.5K', 'LIKES', 'HIGHLIGHTED PACKS', 'Tokyo', '4']) {
    assert.ok(rec.texts.includes(text), text);
  }
});

test('inbox rows open threads, tabs switch boxes, share rows send', () => {
  const sc = loadCanvas();
  const conv = (id, extra) => ({ id, participant: { id: 'u' + id, username: 'amy' + id, display_name: 'Amy' }, ...extra });
  const items = Array.from({ length: 8 }, (_, i) => conv('c' + i, { last_message: { kind: 'text', text: 'hi', sender_id: 'uc' + i } }));
  items[0].unread_count = 3;
  const route = { section: 'messages', box: 'inbox', status: 'ready', items, scroll: 1 };
  const r0 = sc.listRowRect(0);
  assert.deepEqual({ ...sc.resolveMainHit({ route }, r0.x + 10, r0.y + 10) }, { action: 'chip', arg: '/messages/c1' });
  assert.deepEqual({ ...sc.resolveMainHit({ route }, 300, 200) }, { action: 'box', arg: 'inbox' });
  assert.deepEqual({ ...sc.resolveMainHit({ route }, 1700, 200) }, { action: 'new-message' });
  const people = { section: 'newchat', status: 'ready', items: [{ username: 'amy' }], scroll: 0 };
  assert.deepEqual({ ...sc.resolveMainHit({ route: people }, 300, 200) }, { action: 'people-focus' });
  assert.deepEqual({ ...sc.resolveMainHit({ route: people }, r0.x + 10, r0.y + 10) }, { action: 'new-to', arg: 0 });
  const last = sc.listRowRect(sc.LIST_ROWS - 1);
  assert.equal(sc.resolveMainHit({ route: { ...route, scroll: 3 } }, last.x + 10, last.y + 10), null, 'past the end');
  let rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route: { ...route, scroll: 0 }, unreadBox: { inbox: 3, requests: 1 } }, '');
  assert.ok(rec.texts.includes('3 NEW'));
  assert.ok(rec.texts.includes('INBOX') && rec.texts.includes('3'));
  assert.ok(rec.texts.includes('hi'));

  const share = { section: 'share', status: 'ready', items: items.slice(0, 2), sent: { c1: 'sent' }, share: { kind: 'reel' } };
  assert.deepEqual({ ...sc.resolveMainHit({ route: share }, r0.x + 10, r0.y + 10) }, { action: 'share-to', arg: 0 });
  rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route: share }, '');
  assert.ok(rec.texts.includes('SEND') && rec.texts.includes('SENT ✓'));
  assert.ok(rec.texts.includes('Send this reel to a chat'));
});

test('thread: bubbles, quick replies, compose and request buttons', () => {
  const sc = loadCanvas();
  const detail = { participant: { id: 'u2', username: 'bob' }, can_message: true };
  const route = { section: 'thread', status: 'ready', label: '@bob', detail,
    items: [{ id: 1, kind: 'text', text: 'yo', mine: false }, { id: 2, kind: 'reel', post: { title: 'Clip' }, mine: true }] };
  const q = sc.quickRect(0);
  assert.deepEqual({ ...sc.resolveMainHit({ route }, q.x + 5, q.y + 5) }, { action: 'quick-reply', arg: sc.QUICK_REPLIES[0] });
  const cb = sc.COMPOSE_BAR;
  assert.equal(sc.resolveMainHit({ route }, cb.x + 10, cb.y + 10).action, 'compose-focus');
  assert.equal(sc.resolveMainHit({ route }, sc.SEND_BTN.x + 10, sc.SEND_BTN.y + 10).action, 'compose-send');
  const closed = { ...route, detail: { ...detail, can_message: false } };
  assert.equal(sc.resolveMainHit({ route: closed }, cb.x + 10, cb.y + 10), null, 'no compose without can_message');
  let rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route, field: { id: 'compose', focused: true, text: 'hel' } }, '');
  assert.ok(rec.texts.includes('yo') && rec.texts.includes('▶ Clip') && rec.texts.includes('hel'));

  const req = { ...route, detail: { ...detail, can_accept: true, can_decline: true, is_request: true } };
  const [accept, decline] = sc.detailButtons(req);
  assert.equal(sc.resolveMainHit({ route: req }, accept.x + 5, accept.y + 5).action, 'accept');
  assert.equal(sc.resolveMainHit({ route: req }, decline.x + 5, decline.y + 5).action, 'decline');
});

test('nav badge shows the unread count on messages', () => {
  const sc = loadCanvas();
  const rec = recordingCtx();
  sc.renderNavBar(rec.ctx, { open: true, unread: 120 }, '');
  assert.ok(rec.texts.includes('99+'));
});

test('wallet: balance, reward progress, ledger rows and BUY', () => {
  const sc = loadCanvas();
  const items = Array.from({ length: 8 }, (_, i) => ({
    source: 'reel_reward', delta_available: i ? 1 : -35, delta_reserved: 0, balance_available: 100 + i, created_at: '2026-10-30T01:00:00',
  }));
  items[1] = { type: 'reserve', delta_available: 0, delta_reserved: 20, balance_available: 90, created_at: '2026-10-29T01:00:00' };
  const route = {
    section: 'wallet', path: '/wallet', items, scroll: 0, status: 'ready',
    detail: { available_credits: 1234, reserved_credits: 20, lifetime_earned: 9, lifetime_spent: 35 },
  };
  const rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route, rewards: { progress: 7, remaining: 3, capped: false } }, 'buy');
  for (const text of ['1,234', 'CREDITS', 'BUY CREDITS', 'REEL REWARD', '−35', '+1', '(reserved +20)', 'RESERVE', '2026-10-30']) {
    assert.ok(rec.texts.includes(text), text);
  }
  assert.ok(rec.texts.some((t) => t.includes('7/10 TO NEXT CREDIT')));
  const buy = sc.detailButtons(route)[0];
  assert.deepEqual({ ...sc.resolveMainHit({ route }, buy.x + 10, buy.y + 10) }, { action: 'buy' });
  assert.deepEqual({ ...sc.resolveMainHit({ route }, sc.MAIN_W - 96, 900) }, { action: 'scroll', arg: 1 });
  const row = sc.listRowRect(0);
  assert.equal(sc.resolveMainHit({ route }, row.x + 10, row.y + 10), null, 'ledger rows are read-only');
  const empty = recordingCtx();
  sc.renderMainPanel(empty.ctx, { route: { section: 'wallet', items: [], status: 'ready' } }, '');
  assert.ok(empty.texts.includes('NO CREDIT ACTIVITY YET'));
});

test('grid: Reel Packs sit before the reel at their slot, as 2D Explore places them, and open the pack', () => {
  const sc = loadCanvas();
  const items = Array.from({ length: 4 }, (_, i) => ({ title: 'r' + i }));
  const packs = [
    { id: 'k0', slot: 0, title: 'Cyberpunk spatial masters', reel_count: 5, likes: 3, views: 40, creator: { username: 'neo' }, cover_url: '/k0.jpg' },
    { id: 'k 2', slot: 2, title: 'Second', reel_count: 3 },
    { id: 'k9', slot: 9, title: 'Late', reel_count: 4 },
  ];
  const route = { section: 'explore', status: 'ready', items, packs, scroll: 0 };
  const tiles = sc.gridTiles(route);
  const order = tiles.map((t) => (t.pack ? 'pack:' + t.pack.id : 'reel:' + t.i));
  assert.deepEqual([...order], ['pack:k0', 'reel:0', 'reel:1', 'pack:k 2', 'reel:2', 'reel:3', 'pack:k9']);
  const first = tiles[0];
  assert.equal(first.r.h, first.r.w, 'pack tiles are square, as in 2D');
  const mid = (t) => [t.r.x + t.r.w / 2, t.r.y + t.r.h / 2];
  assert.deepEqual({ ...sc.resolveMainHit({ route }, ...mid(first)) }, { action: 'chip', arg: '/packs/k0', hover: 'play:pack:k0' });
  assert.deepEqual({ ...sc.resolveMainHit({ route }, first.r.x + 20, first.r.y + 20) }, { action: 'chip', arg: '/profile/neo', hover: 'creator:pack:k0' });
  const reel1 = tiles.find((t) => t.i === 1);
  assert.deepEqual({ ...sc.resolveMainHit({ route }, ...mid(reel1)) }, { action: 'play', arg: 1 }, 'reels keep their route.items index');
  const asked = [];
  const rec = recordingCtx();
  sc.renderMainPanel(rec.ctx, { route }, 'play:pack:k0', (u) => { asked.push(u); return null; });
  for (const text of ['Cyberpunk spatial masters', '@neo', 'PACK · 5', '40']) assert.ok(rec.texts.includes(text), text);
  assert.ok(asked.includes('/k0.jpg'), 'the pack cover loads');
  const only = recordingCtx();
  sc.renderMainPanel(only.ctx, { route: { section: 'search', arg: 'cyber', status: 'ready', items: [], packs: packs.slice(0, 1) } }, '');
  assert.ok(only.texts.includes('Cyberpunk spatial masters') && !only.texts.includes('Nothing here yet'), 'a search with only a pack shows it');
});

test('grid tiles draw the playing preview video, else the poster', () => {
  const sc = loadCanvas();
  const asked = [];
  const drawn = [];
  const rec = recordingCtx();
  rec.ctx.drawImage = (src) => drawn.push(src.name);
  const video = { name: 'video', videoWidth: 720, videoHeight: 1280 };
  const poster = { name: 'poster', naturalWidth: 720, naturalHeight: 1280 };
  const getImage = (url, kind) => { asked.push([url, kind || 'image']); return kind === 'video' ? (url === '/p1.mp4' ? video : null) : poster; };
  const items = [
    { id: 1, poster_url: '/a.jpg', preview_url: '/p1.mp4' },
    { id: 2, poster_url: '/b.jpg', preview_url: '/p2.mp4' },
    { id: 3, media_type: 'image', poster_url: '/c.jpg', preview_url: '/c.jpg' },
  ];
  sc.renderMainPanel(rec.ctx, { route: { section: 'explore', status: 'ready', items, scroll: 0 } }, '', getImage);
  assert.deepEqual(drawn.slice(0, 3), ['video', 'poster', 'poster'], 'no frame yet falls back to the poster');
  assert.equal(asked.filter((a) => a[1] === 'video').length, 2, 'image reels never ask for a video');
});

// ---- Paper & Ink theme ----
const uiSource = readFileSync(new URL('../../ui/assets/vr_ui_canvas.js', import.meta.url), 'utf8');

function loadThemed() {
  const window = {};
  vm.runInNewContext(uiSource, { window }, { filename: 'vr_ui_canvas.js' });
  vm.runInNewContext(source, { window }, { filename: 'vr_shell_canvas.js' });
  return { sc: window.VRShellCanvas, ui: window.VRUICanvas };
}

function paintCtx() {
  const fills = [];
  const strokes = [];
  const texts = [];
  const fonts = new Set();
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop === 'fill' || prop === 'fillRect') return () => fills.push(target.fillStyle);
      if (prop === 'stroke' || prop === 'strokeRect') return () => strokes.push(target.strokeStyle);
      if (prop === 'fillText') {
        return (text) => texts.push({ text: String(text), style: target.fillStyle, font: target.font, before: fills.length ? fills[fills.length - 1] : null });
      }
      if (prop === 'measureText') return (value) => ({ width: String(value).length * 8 });
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (!(prop in target)) target[prop] = () => {};
      return target[prop];
    },
    set(target, prop, value) {
      if (prop === 'font') fonts.add(value);
      target[prop] = value;
      return true;
    },
  });
  return { ctx, fills, strokes, texts, fonts };
}

const monoWeight = (font) => {
  const w = /^\s*(?:italic\s+)?(bold|\d{3})\b/.exec(font);
  return w ? (w[1] === 'bold' ? 700 : Number(w[1])) : 400;
};

test('nav bar ends in a day / night switch that flips the mode', () => {
  const { sc, ui } = loadThemed();
  const sw = sc.themeSwitchRect();
  const centre = [sw.x + sw.w / 2, sw.y + sw.h / 2];
  ui.setTheme('light');
  assert.deepEqual({ ...sc.resolveNavHit(...centre) }, { action: 'theme', arg: 'dark' });
  ui.setTheme('dark');
  assert.deepEqual({ ...sc.resolveNavHit(...centre) }, { action: 'theme', arg: 'light' });
  const tabs = sc.navRects();
  for (const r of tabs) {
    assert.deepEqual({ ...sc.resolveNavHit(r.x + r.w / 2, r.y + r.h / 2) }, { action: 'nav', arg: r.id });
    assert.ok(r.x + r.w <= sw.x, `tab ${r.id} overlaps switch`);
    assert.equal(sw.w, r.w, 'switch is as wide as a dock tile');
    assert.equal(sw.h, r.h, 'switch is as tall as a dock tile');
    assert.equal(sw.y, r.y);
  }
  assert.ok(sw.x + sw.w <= sc.NAV_W);
});

test('the switch shows a paper-white sky by day and a night sky by night', () => {
  const cases = { light: { label: 'DAY', other: 'NIGHT', sky: 'surface' }, dark: { label: 'NIGHT', other: 'DAY', sky: 'surface' } };
  for (const [mode, c] of Object.entries(cases)) {
    const { sc, ui } = loadThemed();
    ui.setTheme(mode);
    const { hex } = ui.TOKENS;
    const rec = paintCtx();
    sc.renderNavBar(rec.ctx, { open: false }, '');
    const label = rec.texts.find((t) => t.text === c.label);
    assert.ok(label, `${mode} label drawn`);
    assert.ok(!rec.texts.some((t) => t.text === c.other), `${mode} hides ${c.other}`);
    assert.equal(label.style, hex.ink, `${mode} label colour`);
    assert.equal(label.before, hex[c.sky], `${mode} sky colour`);
    assert.ok(/IBM Plex Mono/.test(label.font), label.font);
    assert.ok(monoWeight(label.font) <= 600, label.font);
  }
});

test('the switch eases between day and night', () => {
  const { sc, ui } = loadThemed();
  ui.setTheme('dark');
  const { hex } = ui.TOKENS;
  const at = (p) => {
    const rec = paintCtx();
    sc.renderNavBar(rec.ctx, { open: false }, '', p);
    return { labels: rec.texts.map((t) => t.text).filter((t) => t === 'DAY' || t === 'NIGHT'), accents: rec.fills.filter((f) => f === hex.accent).length };
  };
  const day = at(0);
  const setting = at(0.25);
  const rising = at(0.75);
  const night = at(1);
  assert.deepEqual(day.labels, ['DAY']);
  assert.deepEqual(setting.labels, ['DAY'], 'one label at a time');
  assert.deepEqual(rising.labels, ['NIGHT'], 'one label at a time');
  assert.deepEqual(night.labels, ['NIGHT']);
  assert.equal(day.accents, night.accents + 1, 'the sun is up by day only');
  assert.equal(setting.accents, night.accents + 1, 'the sun is still setting');
  assert.equal(rising.accents, night.accents, 'the sun has set before the moon rises');
});

test('the ECHO mark takes the mode\'s ink and accent', () => {
  const { sc, ui } = loadThemed();
  ui.setTheme('light');
  const rec = paintCtx();
  sc.renderNavBar(rec.ctx, { open: false }, '');
  for (const s of [...rec.fills, ...rec.strokes]) {
    assert.ok(!/^#(ff3b1f|08090a)$/i.test(String(s)), `nav paints ${s}`);
  }
  const mark = rec.texts.find((t) => t.text === 'ECHO');
  assert.ok(mark && /Fraunces/.test(mark.font), mark && mark.font);
  assert.equal(mark.style, ui.TOKEN_SETS.light.hex.accent);
});

test('shell panels use paper tokens and fonts', () => {
  const items = [{ title: 'Neon rain', creator: { username: 'a', display_name: 'a' } }];
  const panels = {
    nav: (sc, ctx) => sc.renderNavBar(ctx, { open: true, tab: 'explore', unread: 3 }, 'wallet'),
    handoff: (sc, ctx) => sc.renderMainPanel(ctx, { handoff: { title: 'FINISH ON 2D', message: 'm', path: '/upload' } }, 'handoff-confirm'),
    explore: (sc, ctx) => sc.renderMainPanel(ctx, { route: { section: 'explore', items, status: 'ready', scroll: 0 } }, 'close'),
    rewards: (sc, ctx) => sc.renderMainPanel(ctx, { route: { section: 'rewards', path: '/rewards', arg: '' } }, ''),
  };
  for (const mode of ['light', 'dark']) {
    const other = mode === 'light' ? 'dark' : 'light';
    for (const [name, render] of Object.entries(panels)) {
      const { sc, ui } = loadThemed();
      ui.setTheme(mode);
      const rec = paintCtx();
      render(sc, rec.ctx);
      assert.ok(rec.fills.includes(ui.TOKEN_SETS[mode].hex.surface), `${mode} ${name}: no surface fill`);
      assert.ok(!rec.fills.includes(ui.TOKEN_SETS[other].hex.surface), `${mode} ${name}: paints ${other} surface`);
      for (const font of rec.fonts) {
        assert.ok(!/JetBrains Mono|Archivo|Orbitron/.test(font), `${mode} ${name}: ${font}`);
        if (/IBM Plex Mono/.test(font)) assert.ok(monoWeight(font) <= 600, `${mode} ${name}: ${font}`);
      }
      const forbidden = [ui.TOKEN_SETS[mode].hex.accent, ui.TOKEN_SETS[mode].hex.danger, ui.TOKEN_SETS[mode].hex.info];
      for (const t of rec.texts) {
        if (t.before === ui.TOKEN_SETS[mode].hex.surface3 || t.before === ui.TOKEN_SETS[mode].hex.surfaceHover) {
          assert.ok(!forbidden.includes(t.style), `${mode} ${name}: "${t.text}" ${t.style} on hover fill`);
        }
      }
    }
  }
});

test('vr_shell_canvas.js paints no carbon literal or chamfer', () => {
  const banned = ['#08090a', '#101214', '#16191c', '#1d2126', '#24282d', '#3a4047', '#f2f3f5', '#a4abb3', '#8e959e',
    '#646b74', '#0a0a0a', 'JetBrains Mono', 'Archivo', 'Orbitron', '#39D7FF', '#4FE3C1', '#FFC857', '#FF8A5B',
    '#121315', '#1c1d1f', '#ff6a52', '#061D37', 'rgba(13, 14, 15', 'rgba(2,6,14', '0x020612', '0x0d2a3f', '0x39d7ff',
    'rgba(13,14,15', 'rgba(8,9,10', 'rgba(18,19,21', '#0d0e0f'];
  const low = source.toLowerCase();
  for (const b of banned) assert.ok(!low.includes(b.toLowerCase()), `contains ${b}`);
  assert.ok(!/chamferPath/.test(source), 'shell mentions chamferPath');
  assert.ok(!/chamferPath/.test(uiSource), 'ui mentions chamferPath');
});

test('the CREDITS tile shows the balance beside its icon, abbreviated past four digits', () => {
  const sc = loadCanvas();
  const plain = recordingCtx();
  sc.renderNavBar(plain.ctx, { open: false }, '');
  assert.ok(!plain.texts.some((t) => /^\d/.test(t)), 'no balance until it is known');
  const rec = recordingCtx();
  sc.renderNavBar(rec.ctx, { open: false, credits: 1234 }, '');
  assert.ok(rec.texts.includes('1,234'));
  assert.equal(sc.formatCredits(0), '0');
  assert.equal(sc.formatCredits(9999), '9,999');
  assert.equal(sc.formatCredits(123456), '123K');
  assert.equal(sc.formatCredits(2345678), '2.3M');
});

test('reward popup: +1 outlined in success, jackpots filled yellow (+20) and rose (+50) in both modes', () => {
  const { sc, ui } = loadThemed();
  for (const mode of ['light', 'dark']) {
    ui.setTheme(mode);
    const T = ui.TOKEN_SETS[mode].hex;
    const one = paintCtx();
    sc.renderRewardPopup(one.ctx, { amount: 1, jackpot: null });
    assert.deepEqual(one.texts.map((t) => [t.text, t.style]), [['+1 ECHO CREDIT', T.success]]);
    const big = paintCtx();
    sc.renderRewardPopup(big.ctx, { amount: 20, jackpot: 'big' });
    assert.equal(big.fills[0], T.spot);
    assert.deepEqual(big.texts.map((t) => [t.text, t.style]), [['JACKPOT! +20 ECHO CREDITS', T.onSpot]]);
    const mega = paintCtx();
    sc.renderRewardPopup(mega.ctx, { amount: 50, jackpot: 'mega' });
    assert.equal(mega.fills[0], T.danger);
    assert.deepEqual(mega.texts.map((t) => [t.text, t.style]), [['JACKPOT! +50 ECHO CREDITS', T.onAccent]]);
  }
});

test('the QR tile sits left of close and hits only where the browser can scan', () => {
  const sc = loadCanvas();
  const q = sc.QR_BTN;
  assert.ok(q.x + q.w < sc.CLOSE_BTN.x);
  assert.equal(q.y, sc.CLOSE_BTN.y);
  const cx = q.x + q.w / 2;
  const cy = q.y + q.h / 2;
  assert.equal(sc.resolveMainHit({ canScan: true, route: { section: 'explore' } }, cx, cy).action, 'scan');
  assert.notEqual((sc.resolveMainHit({ canScan: false, route: { section: 'explore' } }, cx, cy) || {}).action, 'scan');
  assert.notEqual((sc.resolveMainHit({ canScan: true, handoff: { path: '/x' } }, cx, cy) || {}).action, 'scan');
});

test('the scan screen: camera in the middle, the same picture blurred on the sides, a status chip', () => {
  const sc = loadCanvas();
  const draws = [];
  const { ctx, texts } = recordingCtx();
  const filters = [];
  ctx.drawImage = (...args) => { draws.push(args); filters.push(ctx.filter || 'none'); };
  const frame = { width: 640, height: 480 };
  const route = { section: 'scan', path: 'scan:', arg: '', scan: { status: 'scanning', note: 'THIS REEL IS NOT AVAILABLE' } };
  sc.renderMainPanel(ctx, { route, canScan: true, scanFrame: frame }, '', () => null);
  assert.ok(texts.includes('SCAN ECHO QR'));
  assert.ok(texts.includes('LOOKING FOR AN ECHO QR'));
  assert.ok(texts.includes('THIS REEL IS NOT AVAILABLE'));
  assert.ok(!texts.some((t) => /REEL OR PACK|POINT AT|LOOKS LIKE/.test(t)));
  // Two draws of the camera: blurred over the whole body, then sharp in the 4:3 box.
  assert.equal(draws.length, 2);
  const [side, centre] = draws;
  const body = sc.SCAN_BODY;
  const box = sc.SCAN_BOX;
  assert.equal(side[0], frame);
  assert.match(filters[0], /blur/);
  assert.deepEqual(side.slice(5), [body.x, body.y, body.w, body.h]);
  assert.equal(centre[0], frame);
  assert.equal(filters[1], 'none');
  assert.deepEqual(centre.slice(5), [box.x, box.y, box.w, box.h]);
  // The box is the camera's 4:3 at the body's full height, centred.
  assert.equal(box.h, body.h);
  assert.equal(box.w, body.h * 4 / 3);
  assert.equal(box.x + box.w / 2, sc.MAIN_W / 2);

  const failed = recordingCtx();
  sc.renderMainPanel(failed.ctx, { route: { ...route, scan: { status: 'error', error: 'denied' } }, canScan: true }, '', () => null);
  assert.ok(failed.texts.includes('CAMERA ACCESS IS OFF — ALLOW IT FOR THIS SITE IN THE BROWSER'));
  assert.ok(failed.texts.includes('PRESS THE QR BUTTON TO TRY AGAIN'));
});

test('with scanHole, the whole body is left clear for the camera meshes behind it', () => {
  const sc = loadCanvas();
  const draws = [];
  const clears = [];
  const { ctx, texts } = recordingCtx();
  ctx.drawImage = (...args) => draws.push(args);
  ctx.clearRect = (...args) => clears.push(args);
  const video = { videoWidth: 1280, videoHeight: 960 };
  const route = { section: 'scan', path: 'scan:', arg: '', scan: { status: 'scanning', note: '' } };
  sc.renderMainPanel(ctx, { route, canScan: true, scanFrame: video, scanHole: true }, '', () => null);
  assert.equal(draws.length, 0);
  const b = sc.SCAN_BODY;
  assert.ok(clears.some(([x, y, w, h]) => x === b.x && y === b.y && w === b.w && h === b.h));
  // Inset, so the panel's own border stays drawn.
  assert.ok(b.x > 0 && b.x + b.w < sc.MAIN_W && b.y + b.h < sc.MAIN_H);
  assert.ok(texts.includes('LOOKING FOR AN ECHO QR'));
});

test('the nav bar has the dock\'s corner radius at the same physical size', () => {
  const shapes = (sc, open) => {
    const calls = [];
    const ctx = new Proxy({}, {
      get(target, prop) {
        if (prop === 'roundRect' || prop === 'arcTo') return (...args) => calls.push({ prop, args });
        if (prop === 'measureText') return (value) => ({ width: String(value).length * 8 });
        if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => ({ addColorStop() {} });
        if (!(prop in target)) target[prop] = () => {};
        return target[prop];
      },
      set(target, prop, value) { target[prop] = value; return true; },
    });
    sc.renderNavBar(ctx, { open }, '');
    return calls;
  };
  const { sc, ui } = loadThemed();
  // Same width as the fitted dock, so the dock's px radius scales by NAV_W / dock width.
  const rad = ui.TOKENS.radiusPx * sc.NAV_W / ui.controlsCanvasSize().w;
  assert.equal(sc.navRadiusPx(), rad);
  assert.ok(rad > ui.TOKENS.radiusPx, 'scaled up to the denser nav texture');
  const isBar = (c) => c.prop === 'roundRect' && c.args[2] >= sc.NAV_W - 3;
  const open = shapes(sc, true).filter(isBar);
  assert.ok(open.some((c) => c.args[4] === rad), 'open: all four corners round');
  const closed = shapes(sc, false);
  assert.ok(closed.filter(isBar).some((c) => JSON.stringify(c.args[4]) === JSON.stringify([0, 0, rad, rad])),
    'closed: square top edge under the dock, round bottom corners');
  assert.equal(closed.filter((c) => c.prop === 'arcTo').length, 2, 'closed outline rounds the two bottom corners');
  // Without VRUICanvas the fallback mirrors the dock's 800 px fitted width.
  assert.equal(loadCanvas().navRadiusPx(), 8 * 1536 / 800);
});

test('nav bar ends in a language tile that moves to the next language', () => {
  const window = {
    ECHO_I18N: {
      lang: 'vi',
      languages: [{ code: 'en', short: 'EN' }, { code: 'vi', short: 'VI' }, { code: 'ja', short: '日本語' }],
      t: (key, fallback) => ({ 'vr.nav.explore': 'KHÁM PHÁ', 'vr.language': 'NGÔN NGỮ' }[key] || fallback),
    },
  };
  vm.runInNewContext(source, { window });
  const sc = window.VRShellCanvas;
  const lang = sc.langSwitchRect();
  const theme = sc.themeSwitchRect();
  assert.ok(lang.x >= theme.x + theme.w, 'language tile sits right of the day / night switch');
  assert.ok(lang.x + lang.w <= sc.NAV_W);
  assert.equal(lang.w, theme.w);
  assert.deepEqual({ ...sc.resolveNavHit(lang.x + lang.w / 2, lang.y + lang.h / 2) }, { action: 'lang', arg: 'ja' });
  window.ECHO_I18N.lang = 'ja';
  assert.deepEqual({ ...sc.resolveNavHit(lang.x + lang.w / 2, lang.y + lang.h / 2) }, { action: 'lang', arg: 'en' });
  window.ECHO_I18N.lang = 'vi';
  const { ctx, texts } = recordingCtx();
  sc.renderNavBar(ctx, { open: false, tab: '', unread: 0 }, '');
  assert.ok(texts.includes('KHÁM PHÁ'), 'nav labels follow the language');
  assert.ok(texts.includes('VI') && texts.includes('NGÔN NGỮ'), 'the tile shows the language');
});

test('wrapLines breaks Chinese, Japanese and Korean text that has no spaces', () => {
  const sc = loadCanvas();
  const { ctx } = recordingCtx();
  const lines = sc.wrapLines(ctx, '東京の夜景を空から眺める旅の記録です', 80, 3);
  assert.ok(lines.length > 1, 'a line with no spaces still wraps');
  for (const line of lines.slice(0, -1)) assert.ok(ctx.measureText(line).width <= 80, line);
  assert.deepEqual([...sc.wrapLines(ctx, 'one two three', 1000, 2)], ['one two three']);
});
