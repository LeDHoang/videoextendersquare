import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { englishT } from './player-i18n.js';

const source = readFileSync(new URL('../../ui/assets/reels_feed_state.js', import.meta.url), 'utf8');

function loadFeedState() {
  const window = {};
  vm.runInNewContext(source, { window }, { filename: 'reels_feed_state.js' });
  return window.ReelsFeedState;
}

test('location parameters select recent trending city reels without stale filters', () => {
  const state = loadFeedState();
  const params = state.locationParams({
    codec: 'h264',
    tunnel: 'https://example.test',
    media: 'video',
    folder: 'old-folder',
    tag: 'old-tag',
    post: 'old-post',
    limit: 8,
  }, { slug: 'tokyo-japan' });

  assert.deepEqual({ ...params }, {
    surface: 'for_you',
    codec: 'h264',
    tunnel: 'https://example.test',
    media: 'video',
    sort: 'recent_trending',
    window_days: 7,
    location: 'tokyo-japan',
    limit: 8,
  });
});

test('replacement keeps recommendation attribution and pagination state', () => {
  const state = loadFeedState();
  const item = {
    post_id: 'post-1',
    recommendation: { impression_id: 'imp-1', position: 0, reason_key: 'recent_location' },
  };
  const next = state.fromPage({
    items: [item],
    next_cursor: 'cursor-2',
    has_more: true,
    feed_params: { location: 'tokyo-japan', sort: 'recent_trending' },
  }, { codec: 'h264' }, { slug: 'tokyo-japan', name: 'Tokyo, Japan' });

  assert.equal(next.videoData[0].recommendation.impression_id, 'imp-1');
  assert.equal(next.feedCursor, 'cursor-2');
  assert.equal(next.feedHasMore, true);
  assert.equal(next.activeLocationFeed.name, 'Tokyo, Japan');
});

test('original feed snapshot restores index, cursor, params, and playback state', () => {
  const state = loadFeedState();
  const items = [{ post_id: 'one' }, { post_id: 'two' }];
  const snapshot = state.capture({
    videoData: items,
    idx: 1,
    feedParams: { sort: 'for_you', codec: 'h264' },
    feedCursor: 'cursor-original',
    feedHasMore: true,
    isAutoNext: false,
    isMuted: false,
    currentTime: 42.5,
    wasPlaying: true,
  });
  items.push({ post_id: 'three' });
  const restored = state.restore(snapshot);

  assert.equal(restored.videoData.length, 2);
  assert.equal(restored.idx, 1);
  assert.equal(restored.feedCursor, 'cursor-original');
  assert.equal(restored.feedHasMore, true);
  assert.equal(restored.currentTime, 42.5);
  assert.equal(restored.wasPlaying, true);
  assert.deepEqual({ ...restored.feedParams }, { sort: 'for_you', codec: 'h264' });
});

test('generation tokens reject stale feed responses after cancellation', () => {
  const state = loadFeedState();
  const first = state.nextGeneration(0);
  const afterCancel = state.nextGeneration(first);
  assert.equal(state.isCurrent(first, afterCancel), false);
  assert.equal(state.isCurrent(afterCancel, afterCancel), true);
});

test('a paged row loads its comments once and keeps one posted meanwhile', async () => {
  const state = loadFeedState();
  const calls = [];
  let reply;
  const request = (path) => { calls.push(path); return new Promise((resolve) => { reply = resolve; }); };
  const item = { post_id: 'post 1', comments_count: 2 };

  const loading = state.loadComments(item, request);
  assert.equal(state.loadComments(item, request), loading);
  await Promise.resolve();
  item.comments = [{ id: 'mine' }];
  reply({ comments: [{ id: 'a' }, { id: 'b' }] });
  assert.equal(await loading, item);

  assert.deepEqual(calls, ['/api/posts/post%201/comments']);
  assert.deepEqual(item.comments.map((comment) => comment.id), ['a', 'b', 'mine']);
  assert.equal(item.comments_count, 3);
  assert.equal(state.loadComments(item, request), null, 'already loaded');
  assert.equal(state.loadComments({ comments_count: 0 }, request), null, 'no post, nothing to fetch');
});

test('a failed comment fetch is not retried on every redraw', async () => {
  const state = loadFeedState();
  let calls = 0;
  const item = { post_id: 'p', comments_count: 4 };
  const request = () => { calls += 1; return Promise.reject(new Error('down')); };

  assert.equal(await state.loadComments(item, request), null);
  await state.loadComments(item, request);
  assert.equal(calls, 1);
  assert.equal(item.comments, undefined);
  assert.equal(item.comments_failed, true, 'the drawer can say so');

  // TRY AGAIN clears the mark, and the list is asked for once more.
  item.comments_failed = false;
  assert.equal(await state.loadComments(item, async () => ({ comments: [{ id: 'a' }], next_cursor: null })), item);
  assert.equal(item.comments.length, 1);
});

// Runs the player's own ensureComments, retryComments and renderDrawerComments on a small DOM.
test('a comments list that failed to load says so and offers another try', async () => {
  const html = readFileSync(new URL('../../ui/assets/reels.html', import.meta.url), 'utf8');
  const cut = (name) => {
    const start = html.indexOf('function ' + name + '(');
    assert.ok(start > 0, name);
    return html.slice(start, html.indexOf('\n    }\n', start) + 6);
  };
  const element = () => ({
    children: [], textContent: '', className: '', style: { setProperty() {} }, listeners: {}, focused: 0,
    classList: { toggle() {} },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); },
    replaceChildren() { this.children = []; },
    addEventListener(type, run) { this.listeners[type] = run; },
    focus() { this.focused += 1; },
  });
  const text = (node) => (node.textContent || '') + (node.children || []).map(text).join(' ');
  const list = element();
  const drawer = element();
  const item = { post_id: 'p', comments_count: 4 };
  let up = false;
  let calls = 0;
  const context = {
    videoData: [item], idx: 0, activeTab: 'all', currentUser: null, FeedState: loadFeedState(), Set, Map, Number, String,
    commentsList: list, commentsDrawer: drawer, drawerTitle: null, commentBadge: null, commentBtn: null, sideComms: null,
    document: { activeElement: null, createElement: element, createTextNode: (value) => ({ textContent: value }) },
    requestJson: async () => { calls += 1; if (!up) throw new Error('down'); return { comments: [], next_cursor: null }; },
    renderCommentMarkers() {}, updateSideLive() {}, threadComments: (rows) => rows,
  };
  context.__t = englishT;
  vm.createContext(context);
  vm.runInContext(['getCurrentComments', 'currentCommentCount', 'ensureComments', 'retryComments', 'renderDrawerComments'].map(cut).join('\n'), context);
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  context.renderDrawerComments();
  await settle();
  assert.equal(calls, 1);
  assert.match(text(list), /Comments failed to load/);
  assert.doesNotMatch(text(list), /No comments yet/);

  up = true;
  const retry = list.children.find((node) => node.listeners.click);
  assert.equal(retry.textContent, 'TRY AGAIN');
  context.document.activeElement = retry;
  retry.listeners.click();
  await settle();
  assert.equal(calls, 2);
  assert.match(text(list), /No comments yet/);
  assert.doesNotMatch(text(list), /failed to load/);
  assert.equal(drawer.focused, 1, 'the key that had focus is gone: a keyboard stays in the drawer');
});

const at = (second) => '2026-12-01T00:00:0' + second + '+00:00';

test('opening the player again in the same window keeps the module, and an old copy is replaced', () => {
  const window = {};
  const context = vm.createContext({ window });
  vm.runInContext(source, context);
  const first = window.ReelsFeedState;
  vm.runInContext(source, context);
  assert.equal(window.ReelsFeedState, first);
  window.ReelsFeedState = { loadComments() {}, loadMoreComments() {} };
  vm.runInContext(source, context);
  assert.equal(typeof window.ReelsFeedState.turnCommentsOff, 'function');
});

test('a long comment list keeps the server count and its cursor until the last page is in', async () => {
  const state = loadFeedState();
  const calls = [];
  const pages = [
    { comments: [{ id: 'a', created_at: at(1) }, { id: 'b', created_at: at(2) }], next_cursor: 'c 1' },
    { comments: [{ id: 'c', created_at: at(3) }], next_cursor: null },
  ];
  const request = async (path) => { calls.push(path); return pages[calls.length - 1]; };
  const item = { post_id: 'p', comments_count: 9 };

  await state.loadComments(item, request);
  assert.equal(item.comments_next_cursor, 'c 1');
  assert.equal(item.comments_count, 9);

  item.comments.push({ id: 'mine', created_at: at(8) }); // posted while pages are still missing
  const more = state.loadMoreComments(item, request);
  assert.equal(state.loadMoreComments(item, request), more, 'one page at a time');
  assert.equal(await more, item);

  assert.deepEqual(calls, ['/api/posts/p/comments', '/api/posts/p/comments?cursor=c%201']);
  assert.deepEqual([...item.comments.map((comment) => comment.id)], ['a', 'b', 'c', 'mine']);
  assert.equal(item.comments_next_cursor, null);
  assert.equal(item.comments_count, 4, 'every comment is here, so the list is the count');
  assert.equal(state.loadMoreComments(item, request), null, 'nothing left');
});

test('a posted comment is not doubled by the page that brings it', async () => {
  const state = loadFeedState();
  const item = {
    post_id: 'p', comments_count: 3, comments_next_cursor: 'c',
    comments: [{ id: 'a', created_at: at(1) }, { id: 'mine', created_at: at(3) }],
  };
  const page = [{ id: 'b', created_at: at(2) }, { id: 'mine', created_at: at(3) }, { id: 'd', created_at: at(4) }];
  await state.loadMoreComments(item, async () => ({ comments: page, next_cursor: null }));
  assert.deepEqual([...item.comments.map((comment) => comment.id)], ['a', 'b', 'mine', 'd']);
});

test('a failed page of comments can be asked for again', async () => {
  const state = loadFeedState();
  const item = { post_id: 'p', comments_count: 5, comments: [{ id: 'a' }], comments_next_cursor: 'c' };
  await assert.rejects(state.loadMoreComments(item, () => Promise.reject(new Error('down'))));
  assert.equal(item.comments_next_cursor, 'c');
  await state.loadMoreComments(item, async () => ({ comments: [{ id: 'b' }], next_cursor: null }));
  assert.equal(item.comments.length, 2);
});

test('the headset, which has no load-more key, gets the rest by itself, once and within bounds', async () => {
  const state = loadFeedState();
  const calls = [];
  const endless = async (path) => { calls.push(path); return { comments: [{ id: 'c' + calls.length }], next_cursor: 'n' + calls.length }; };
  const item = { post_id: 'p', comments_count: 5000, comments: [{ id: 'a' }], comments_next_cursor: 'n0' };
  const loading = state.loadRestOfComments(item, endless);
  assert.equal(state.loadRestOfComments(item, endless), null, 'asked on every frame, started once');
  await loading;
  assert.equal(calls.length, 5);
  assert.equal(calls[1], '/api/posts/p/comments?cursor=n1&limit=100');

  const down = { post_id: 'q', comments: [{ id: 'a' }], comments_next_cursor: 'c' };
  await state.loadRestOfComments(down, () => Promise.reject(new Error('down')));
  assert.equal(state.loadRestOfComments(down, endless), null, 'a failure is not retried on every frame');
  assert.equal(state.loadRestOfComments({ post_id: 'r', comments: [], comments_next_cursor: null }, endless), null);
});

test('comments the creator turned off empty the row, and turning them on fills it', async () => {
  const state = loadFeedState();
  const item = { post_id: 'p', comments_count: 4, comments_enabled: true };
  await state.loadComments(item, async () => ({ comments: [], next_cursor: null, comments_enabled: false }));
  assert.equal(item.comments_enabled, false);
  assert.equal(item.comments_count, 0);

  // Turned off while the list was open: what was loaded goes too.
  const open = { post_id: 'q', comments_count: 5, comments_enabled: true, comments: [{ id: 'a' }], comments_next_cursor: 'c' };
  await state.loadMoreComments(open, async () => ({ comments: [], next_cursor: null, comments_enabled: false }));
  assert.equal(open.comments.length, 0);
  assert.equal(open.comments_next_cursor, null);
  assert.equal(open.comments_count, 0);

  const back = { post_id: 'r', comments_count: 0, comments_enabled: false };
  await state.loadComments(back, async () => ({ comments: [{ id: 'a' }], next_cursor: null, comments_enabled: true }));
  assert.equal(back.comments_enabled, true);
  assert.equal(back.comments_count, 1);
});

// Runs the player's own postComment() from reels.html against stand-ins.
function loadPostComment(item, request, user = { id: 'u' }) {
  const html = readFileSync(new URL('../../ui/assets/reels.html', import.meta.url), 'utf8');
  const start = html.indexOf('async function postComment(');
  const body = html.slice(start, html.indexOf('\n    }\n', start) + 6);
  const seen = { flashes: [], auth: 0, drawn: 0, replyCancelled: 0 };
  const context = {
    videoData: [item], idx: 0, currentUser: user, FeedState: loadFeedState(), commentForm: null, commentsDrawer: null,
    document: { activeElement: null, getElementById: () => null },
    requestJson: request, recommendationHeaders: () => ({}),
    requestAuthentication: () => { seen.auth += 1; }, refreshAccountUI: () => {},
    renderDrawerComments: () => { seen.drawn += 1; }, renderCommentMarkers: () => {}, updateSideLive: () => {},
    cancelReply: () => { seen.replyCancelled += 1; }, showFlash: (text) => seen.flashes.push(text),
  };
  context.__t = englishT;
  vm.runInNewContext(body, context);
  return { post: context.postComment, seen };
}

test('posting on a post with comments off asks nothing of the server or of a signed-out viewer', async () => {
  for (const user of [{ id: 'u' }, null]) {
    let calls = 0;
    const { post, seen } = loadPostComment({ post_id: 'p', comments_enabled: false }, async () => { calls += 1; }, user);
    assert.equal(await post('hello', null, null), null);
    assert.equal(calls, 0);
    assert.equal(seen.auth, 0);
    assert.deepEqual(seen.flashes, ['COMMENTS ARE OFF']);
  }
});

test('a comment refused with COMMENTS_OFF closes the form instead of asking to sign in', async () => {
  const item = { post_id: 'p', comments: [{ id: 'a' }], comments_count: 1 };
  const refuse = async () => { throw Object.assign(new Error('off'), { status: 409, code: 'COMMENTS_OFF' }); };
  const { post, seen } = loadPostComment(item, refuse);
  assert.equal(await post('hello', 3, null), null);
  assert.equal(item.comments_enabled, false);
  assert.equal(item.comments.length, 0);
  assert.equal(item.comments_count, 0);
  assert.equal(seen.auth, 0);
  assert.equal(seen.replyCancelled, 1);
  assert.ok(seen.drawn >= 1);
  assert.deepEqual(seen.flashes, ['COMMENTS ARE OFF']);
});

test('the drawer shows one line in place of the form while comments are off', () => {
  const html = readFileSync(new URL('../../ui/assets/reels.html', import.meta.url), 'utf8');
  assert.match(html, /<p class="comments-off-note"(?: data-i18n="[^"]+")?>Comments are off<\/p>/);
  assert.match(html, /classList\.toggle\('comments-off', off\)/);
  assert.match(html, /\.comments-off \.comment-form,[^{]*\{ display: none !important; \}/);
  assert.match(html, /getCommentCount: currentCommentCount/);
});

test('the drawer pages its comments and offers DELETE by permission, REPORT by authorship', () => {
  const html = readFileSync(new URL('../../ui/assets/reels.html', import.meta.url), 'utf8');
  const start = html.indexOf('function renderDrawerComments()');
  const drawer = html.slice(start, html.indexOf('let drawerOpener', start));
  assert.match(drawer, /comments_next_cursor/);
  assert.match(drawer, /'LOAD MORE COMMENTS'/);
  assert.match(drawer, /if \(comment\.can_delete\)/);
  assert.match(drawer, /if \(!currentUser \|\| comment\.author_id !== currentUser\.id\)/);
  // The account arrives after the first draw, and REPORT depends on it.
  assert.match(html, /async function loadCurrentUser\(\) \{[^}]*\}[^}]*\}[^}]*renderDrawerComments\(\);/);
  assert.match(html, /getComments: function\(\) \{ FeedState\.loadRestOfComments\(/);
});

test('fetchNewItems asks again when a page adds nothing new, and stops at the end', async () => {
  const state = loadFeedState();
  const pages = {
    c1: { items: [{ post_id: 'a' }, { post_id: 'b' }], next_cursor: 'c2', has_more: true },
    c2: { items: [{ post_id: 'b' }, { post_id: 'c' }], next_cursor: null, has_more: false },
  };
  const asked = [];
  const request = async (cursor) => { asked.push(cursor); return pages[cursor]; };

  const first = await state.fetchNewItems(request, 'c1', new Set(['a', 'b']), 3);
  assert.deepEqual(asked, ['c1', 'c2']);
  assert.deepEqual([...first.additions.map((item) => item.post_id)], ['c']);
  assert.equal(first.cursor, null);
  assert.equal(first.hasMore, false);

  const ended = await state.fetchNewItems(request, null, new Set(), 3);
  assert.deepEqual(JSON.parse(JSON.stringify(ended)), { additions: [], cursor: null, hasMore: false });
});

test('fetchNewItems gives up after maxPages pages that add nothing', async () => {
  const state = loadFeedState();
  let calls = 0;
  const request = async () => { calls += 1; return { items: [{ post_id: 'a' }], next_cursor: 'again', has_more: true }; };
  const result = await state.fetchNewItems(request, 'c1', new Set(['a']), 3);
  assert.equal(calls, 3);
  assert.equal(result.additions.length, 0);
  assert.equal(result.hasMore, true);
});
