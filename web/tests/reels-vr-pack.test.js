import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { englishT } from './player-i18n.js';

// Bug 8 (Quest check 2026-12-14): a pack opened in the VR shell played as a
// plain feed. The shell now opens it in pack mode, without a page reload.
const require = createRequire(import.meta.url);
const PackState = require('../../ui/assets/reels_pack_state.js');
const html = readFileSync(new URL('../../ui/assets/reels.html', import.meta.url), 'utf-8');

function block(name) {
  const match = html.match(new RegExp(`// <${name}>[^\\n]*\\n([\\s\\S]*?)// </${name}>`));
  assert.ok(match, `${name} markers present`);
  return match[1];
}

const item = (n, extra) => ({ post_id: 'p' + n, pack_item_id: 'i' + n, available: true, media_type: 'video', ...extra });
const packPage = (extra) => ({
  surface: 'pack',
  pack: { id: 'pk', title: 'Trip', revision: 1 },
  items: [item(0, { post_id: null, available: false, media_type: 'static' }), item(1), item(2)],
  resume: null,
  has_more: false,
  next_cursor: null,
  feed_params: { pack_id: 'pk', codec: 'hevc', tunnel: '' },
  ...extra,
});

function player(page, state) {
  const calls = [];
  const log = (name) => (...args) => { calls.push([name, ...args]); };
  const sandbox = {
    PackState,
    FeedState: { isCurrent: (a, b) => a === b },
    AbortController,
    console: { error: log('console.error') },
    clearTimeout,
    isPackMode: false,
    packState: { mode: 'feed', phase: 'playing', items: [], index: 0 },
    analyticsSource: 'reels',
    packProgressTimer: null,
    packUnavailableTimer: null,
    packModeBar: { hidden: true },
    modeBtn: { hidden: false },
    videoData: [item(9)],
    idx: 0,
    feedParams: { codec: 'hevc', folder: '' },
    feedCursor: 'c1',
    feedHasMore: true,
    feedGeneration: 0,
    feedTransitionController: null,
    activeLocationFeed: null,
    preloadedCount: 3,
    video: { pause: log('pause') },
    requestJson: (url) => { calls.push(['request', url]); return page instanceof Error ? Promise.reject(page) : Promise.resolve(page); },
    feedRequestUrl: (cursor, params) => '/api/reels/feed?' + new URLSearchParams(params).toString(),
    captureOriginalFeed: log('captureOriginalFeed'),
    abortFeedWork: log('abortFeedWork'),
    finishViewTracking: log('finishViewTracking'),
    clearImageTimer: log('clearImageTimer'),
    clearBlobCache: log('clearBlobCache'),
    persistPackProgress: (now) => calls.push(['persistPackProgress', sandbox.packState.pack && sandbox.packState.pack.id, now]),
    hidePackStage: log('hidePackStage'),
    syncPackChrome: () => calls.push(['syncPackChrome', sandbox.isPackMode]),
    recordPackEvent: log('recordPackEvent'),
    showPackStage: log('showPackStage'),
    startPackPlayback: log('startPackPlayback'),
    loadVideo: log('loadVideo'),
    showFlash: log('showFlash'),
    ...state,
  };
  sandbox.__t = englishT;
  vm.runInNewContext(block('vr-shell-pack'), sandbox);
  return { sandbox, calls, named: (name) => calls.filter((c) => c[0] === name) };
}

test('a reel tapped in a VR pack plays the pack in pack mode from that reel', async () => {
  const p = player(packPage({ restart: true }));
  assert.equal(await p.sandbox.playVrShellPack({ packId: 'pk', postId: 'p2', label: 'Trip' }), true);
  assert.deepEqual(p.named('request'), [['request', '/api/reels/feed?codec=hevc&pack_id=pk&restart=1']]);
  assert.equal(p.sandbox.isPackMode, true);
  assert.equal(p.sandbox.analyticsSource, 'pack');
  assert.equal(p.sandbox.packState.pack.id, 'pk');
  // The pack keeps its unavailable member, so the index is the pack's, not the grid's.
  assert.equal(p.sandbox.videoData.length, 3);
  assert.equal(p.sandbox.idx, 2);
  assert.equal(p.sandbox.feedHasMore, false);
  assert.equal(p.sandbox.feedCursor, null);
  assert.equal(p.sandbox.feedParams.pack_id, 'pk');
  assert.ok(p.calls.findIndex((c) => c[0] === 'captureOriginalFeed') < p.calls.findIndex((c) => c[0] === 'request'));
  assert.deepEqual(p.named('syncPackChrome'), [['syncPackChrome', true]]);
  assert.deepEqual(p.named('loadVideo').map((c) => c[1]), [2]);
  assert.deepEqual(p.named('recordPackEvent').map((c) => c[1]), ['pack_open', 'pack_start']);
});

test('a whole pack opened in VR resumes where the viewer left off', async () => {
  const p = player(packPage({ resume: { phase: 'playing', current_item_id: 'i1', position_ms: 4000 } }));
  assert.equal(await p.sandbox.playVrShellPack({ packId: 'pk', postId: null, label: '' }), true);
  assert.deepEqual(p.named('request'), [['request', '/api/reels/feed?codec=hevc&pack_id=pk']]);
  assert.equal(p.sandbox.idx, 1);
  assert.deepEqual(p.named('loadVideo').map((c) => [c[1], c[2].seekTo]), [[1, 4]]);
  assert.deepEqual(p.named('recordPackEvent').map((c) => c[1]), ['pack_open', 'pack_resume']);
});

test('a finished pack opened in VR shows its completion card path (replay)', async () => {
  const p = player(packPage({ items: [] }));
  assert.equal(await p.sandbox.playVrShellPack({ packId: 'pk' }), true);
  assert.deepEqual(p.named('showPackStage').map((c) => c[1]), ['complete']);
});

test('a failed pack load keeps the current feed and says so', async () => {
  const p = player(new Error('404'));
  assert.equal(await p.sandbox.playVrShellPack({ packId: 'pk', postId: 'p1' }), false);
  assert.equal(p.sandbox.isPackMode, false);
  assert.deepEqual(p.sandbox.videoData.map((v) => v.post_id), ['p9']);
  assert.deepEqual(p.named('showFlash').map((c) => c[1]), ['PACK UNAVAILABLE']);
});

test('another feed over a pack leaves pack mode and saves the pack progress first', () => {
  const pack = PackState.initialState(packPage(), 1);
  const p = player(null, { isPackMode: true, packState: pack, analyticsSource: 'pack', packModeBar: { hidden: false }, modeBtn: { hidden: true } });
  p.sandbox.setPackState(null);
  assert.deepEqual(p.named('persistPackProgress'), [['persistPackProgress', 'pk', true]]);
  assert.equal(p.named('hidePackStage').length, 1);
  assert.equal(p.sandbox.isPackMode, false);
  assert.equal(p.sandbox.packState.mode, 'feed');
  assert.equal(p.sandbox.analyticsSource, 'reels');
  assert.equal(p.sandbox.packModeBar.hidden, true);
  assert.equal(p.sandbox.modeBtn.hidden, false);
});

test('every shell feed swap goes through setPackState before videoData changes', () => {
  const at = (from, to) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));
  assert.match(html, /async function playVrShellFeed\(feed\) \{\n\s*if \(feed && feed\.packId\) return playVrShellPack\(feed\);/);
  const replace = at('function replaceFeedForVr(feed) {', 'videoData = items.slice()');
  assert.match(replace, /setPackState\(null\);\s*$/);
  const play = at("finishViewTracking('vr_shell_feed');\n        clearImageTimer();\n        clearBlobCache();\n        try { video.pause(); } catch (e) {}\n        ", 'videoData = nextState.videoData');
  assert.match(play, /setPackState\(null\);\s*$/);
  // REELS restores the feed the shell replaced, pack or not.
  const restore = at('async function restoreAllLocations() {', 'videoData = snapshot.videoData.slice()');
  assert.match(restore, /setPackState\(originalPackState\);\s*originalPackState = null;\s*$/);
  assert.match(html, /function captureOriginalFeed\(\) \{\n\s*if \(originalFeedSnapshot\) return;\n\s*originalPackState = packState;/);
  // The page-load pack start is the same function the shell uses.
  assert.match(html, /if \(isPackMode\) beginPackPlayback\(\);\n\s*else if \(videoData\.length\) loadVideo\(0\);/);
});

test('with the immersive pack flag off, the shell plays the grid as before', async () => {
  const p = player(packPage({ pack_immersive_enabled: false }), {
    replaceFeedForVr: (feed) => { p.calls.push(['replaceFeedForVr', feed.label]); return true; },
  });
  assert.equal(await p.sandbox.playVrShellPack({ packId: 'pk', postId: 'p1', label: 'Trip' }), true);
  assert.deepEqual(p.named('replaceFeedForVr'), [['replaceFeedForVr', 'Trip']]);
  assert.equal(p.sandbox.isPackMode, false);
});
