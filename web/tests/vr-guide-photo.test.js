import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const canvasSource = readFileSync(new URL('../../ui/assets/vr_ui_canvas.js', import.meta.url), 'utf8');

// Images "load" only when the test calls finish().
function loadCanvas() {
  const window = {};
  const images = [];
  class Image {
    set src(value) { this._src = value; images.push(this); }
    get src() { return this._src; }
  }
  vm.runInNewContext(canvasSource, { window, Image }, { filename: 'vr_ui_canvas.js' });
  const finish = () => images.forEach((img) => img.onload && img.onload());
  return { api: window.VRUICanvas, window, images, finish };
}

const ctx = new Proxy({ measureText: (text) => ({ width: String(text).length * 8 }) }, {
  get(target, property) { return target[property] ?? (() => {}); },
});

test('guide photo that arrives after the first render asks for one redraw', () => {
  const { api, window, images, finish } = loadCanvas();
  api.renderGuideCanvas(ctx);
  assert.equal(images.length, 0);
  assert.equal(api.isGuideArtworkDirty(), false);

  window.QUEST_CONTROLLER_B64 = 'data:image/jpeg;base64,AAAA';
  assert.equal(api.isGuideArtworkDirty(), true);

  api.renderGuideCanvas(ctx);
  assert.equal(images.length, 1);
  assert.equal(api.isGuideArtworkDirty(), false);

  finish();
  assert.equal(api.isGuideArtworkDirty(), true);
  api.renderGuideCanvas(ctx);
  api.clearGuideArtworkDirty();
  assert.equal(api.isGuideArtworkDirty(), false);
  assert.equal(images.length, 1);
});

// C2 (Quest check 2026-12-14): the guide's small mono labels are about 10% bigger
// (title 14→15, META QUEST 11→12, control names 13→14, HOLD 10→11, footer 12→13).
test('guide labels keep their sizes and fit their boxes', () => {
  const { api } = loadCanvas();
  const texts = [];
  const rec = { font: '', textAlign: 'start' };
  const recCtx = new Proxy(rec, {
    get(target, property) {
      if (property === 'fillText') return (text, x, y) => texts.push({ text, x, y, font: target.font, align: target.textAlign });
      return target[property] ?? (() => {});
    },
    set(target, property, value) { target[property] = value; return true; },
  });
  api.renderGuideCanvas(recCtx);
  const px = (t) => Number(/(\d+)px/.exec(t.font)[1]);
  const find = (text) => texts.find((t) => t.text === text);
  const size = (text) => px(find(text));

  assert.equal(size('CONTROLLER GUIDE'), 15);
  assert.equal(size('META QUEST'), 12);
  assert.equal(size('HOLD'), 11);
  assert.equal(size('Press B or ✕ to dismiss'), 13);
  const titles = ['THUMBSTICK', 'A BUTTON', 'B BUTTON', 'INDEX TRIGGER', 'SIDE GRIP', 'GRIP + STICK'];
  for (const title of titles) assert.equal(size(title), 14, title);
  assert.equal(size('Toggle Play / Pause'), 16, 'body text unchanged');

  // IBM Plex Mono advances 0.6 em per glyph.
  const monoW = (t) => t.text.length * px(t) * 0.6;
  const descX = find('Toggle Play / Pause').x;
  for (const title of titles) {
    const t = find(title);
    assert.ok(t.x + monoW(t) <= descX - 16, `${title} clears the description column`);
  }
  const head = find('CONTROLLER GUIDE');
  const brand = find('META QUEST');
  assert.ok(head.x + monoW(head) <= brand.x - monoW(brand) - 24, 'header labels do not meet');
  const footer = find('Press B or ✕ to dismiss');
  assert.ok(monoW(footer) <= api.GUIDE_W - 40, 'footer fits the width');
  assert.ok(footer.y + px(footer) / 2 <= api.GUIDE_H - 8, 'footer stays inside the panel');
  assert.equal(api.GUIDE_W, 440);
  assert.equal(api.GUIDE_H, 1124);
});
