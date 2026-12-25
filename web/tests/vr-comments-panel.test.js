import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const canvasSource = readFileSync(new URL('../../ui/assets/vr_ui_canvas.js', import.meta.url), 'utf8');

function loadCanvas() {
  const window = {};
  vm.runInNewContext(canvasSource, { window }, { filename: 'vr_ui_canvas.js' });
  return window.VRUICanvas;
}

// Text drawn by the comments panel renderer.
function panelText(api, options) {
  const labels = [];
  const ctx = new Proxy({
    fillText(text) { labels.push(String(text)); },
    measureText(text) { return { width: String(text).length * 7 }; },
  }, {
    get(target, property) { return target[property] ?? (() => {}); },
  });
  api.renderCommentsPanelCanvas(ctx, options);
  return labels;
}

const item = {
  title: 'Night set',
  caption: 'Front row',
  creator: { username: 'echo_archive', display_name: 'echo_archive' },
  created_at: new Date(Date.now() - 3 * 86400 * 1000).toISOString(),
  tags: ['concert'],
  location: { city: 'Miami', country: 'USA' },
  duration_ms: 15000,
  likes: 1800,
  views: 42200,
};
const comments = [
  { id: 'c1', author_name: 'ann', text: 'synced', timestamp: 3, likes: 2 },
  { id: 'c2', author_name: 'bob', text: 'general', timestamp: null, likes: 0 },
];

test('comments panel shows the reel creator block like the 2D column', () => {
  const labels = panelText(loadCanvas(), { comments, item, itemState: {} });
  for (const text of ['echo_archive', '@echo_archive · 3D AGO', 'FOLLOW', 'NIGHT SET', 'Front row',
    '#concert', 'Miami, USA', '1.8K', '2', '42.2K']) {
    assert.ok(labels.includes(text), `drew ${text}`);
  }
  // Stats are icon + count lines like the 2D side panel: no labels, no duration chip.
  for (const text of ['DUR', '0:15', 'LIKES', 'VIEWS']) assert.ok(!labels.includes(text), `no ${text}`);
  assert.ok(!labels.includes('ALL') && !labels.includes('SYNC'), 'no filter tabs');
  assert.ok(labels.includes('0:03') && !labels.includes('GENERAL'), 'general comments get no pill');
  assert.ok(panelText(loadCanvas(), { comments, item, itemState: { following: true } }).includes('FOLLOWING'));
  assert.ok(!panelText(loadCanvas(), { comments, item, itemState: { canFollow: false } }).includes('FOLLOW'));
});

test('a liked reel draws its like count in vermilion', () => {
  const api = loadCanvas();
  const countFill = (itemState) => {
    let fill = '';
    let seen = '';
    const ctx = new Proxy({
      set fillStyle(v) { fill = v; },
      get fillStyle() { return fill; },
      fillText(text) { if (String(text) === '1.8K') seen = fill; },
      measureText(text) { return { width: String(text).length * 7 }; },
    }, {
      get(target, property) { return property in target ? Reflect.get(target, property) : (() => {}); },
      set(target, property, value) { return Reflect.set(target, property, value); },
    });
    api.renderCommentsPanelCanvas(ctx, { comments, item, itemState });
    return seen;
  };
  assert.equal(countFill({ liked: true }), api.TOKENS.hex.accent);
  assert.notEqual(countFill({}), api.TOKENS.hex.accent);
});

test('one time-sync toggle flips between all comments and general only', () => {
  const api = loadCanvas();
  const sync = { x: 520, y: 284 };
  assert.equal(api.resolveCommentsPanelRegion(sync.x, sync.y, { comments, item }), 'tab:general');
  assert.equal(api.resolveCommentsPanelRegion(sync.x, sync.y, { comments, item, cPanelTab: 'general' }), 'tab:all');
  // Close sits top-right, next to FOLLOW.
  assert.equal(api.resolveCommentsPanelRegion(520, 44, { comments, item }), 'close');
  assert.equal(api.resolveCommentsPanelRegion(470, 44, { comments, item }), 'follow');
  assert.equal(api.resolveCommentsPanelRegion(470, 44, { comments, item, itemState: { canFollow: false } }), 'panel');
  assert.equal(api.resolveCommentsPanelRegion(120, 34, { comments, item }), 'creator');
  // The time pill follows the name; a general comment has no seek target there.
  assert.equal(api.resolveCommentsPanelRegion(120, 330, { comments, item }), 'seek:c1');
  assert.equal(api.resolveCommentsPanelRegion(470, 330, { comments, item }), 'like:c1');
  assert.equal(api.resolveCommentsPanelRegion(120, 414, { comments, item }), 'list');
  // General only: the synced comment drops out of the list.
  const all = panelText(api, { comments, item });
  const general = panelText(api, { comments, item, cPanelTab: 'general' });
  assert.ok(all.includes('synced') && all.includes('general'));
  assert.ok(!general.includes('synced') && general.includes('general'));
});

test('the count is the reel\'s own number while pages of a long list are missing', () => {
  const api = loadCanvas();
  const labels = panelText(api, { comments, commentCount: 128, item, itemState: {} });
  assert.ok(labels.includes('(128)'), 'header');
  assert.ok(labels.includes('128'), 'stats row');
  assert.ok(panelText(api, { comments, item }).includes('(2)'), 'the list length without one');
});

test('with comments off the panel says so and offers nothing to press', () => {
  const api = loadCanvas();
  const off = { comments: [], commentCount: 0, item: { ...item, comments_enabled: false }, user: { id: 'u' } };
  const labels = panelText(api, off);
  assert.ok(labels.includes('COMMENTS ARE OFF'));
  for (const text of ['+ ADD COMMENT', 'SIGN IN TO COMMENT', 'NO COMMENTS YET']) assert.ok(!labels.includes(text), `no ${text}`);
  const add = { x: api.CPANEL_W / 2, y: api.CP_LIST_BOTTOM + 76 };
  assert.equal(api.resolveCommentsPanelRegion(add.x, add.y, off), 'panel');
  assert.equal(api.resolveCommentsPanelRegion(add.x, add.y, { comments: [], item }), 'add');
});
