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

function recordLabels(api, options) {
  const labels = [];
  const ctx = new Proxy({
    fillText(text) { labels.push(text); },
    measureText(text) { return { width: String(text).length * 8 }; },
  }, {
    get(target, property) { return target[property] ?? (() => {}); },
  });
  api.renderControlsCanvas(ctx, options);
  return labels;
}

function hitAction(api, button, options) {
  const index = api.resolveControlsHit(button.x + button.w / 2, button.y + button.h / 2, options);
  return index === -1 ? null : api.CTRL_BUTTONS[index].action;
}

const button = (api, action) => api.CTRL_BUTTONS.find((b) => b.action === action);
const pickerActions = ['screen_flat', 'screen_180', 'screen_360', 'screen_2d', 'screen_sbs', 'screen_tb', 'screen_reset'];
const video = { source: { kind: 'video' }, itemState: { available: true }, sceneMode: 'reels' };
const picker = { projection: 'flat', stereo: 'mono', overridden: false };

test('SCREEN shows for video posts in the feed and the pack, photos in the feed only, not on Earth or cards', () => {
  const api = loadCanvas();
  assert.equal(api.isControlVisible('screen', { kind: 'video' }, {}, false, 'reels'), true);
  assert.equal(api.isControlVisible('screen_pack', { kind: 'video' }, {}, true, 'reels'), true);
  assert.equal(api.isControlVisible('screen', { kind: 'video' }, {}, true, 'reels'), false);
  assert.equal(api.isControlVisible('screen_pack', { kind: 'video' }, {}, false, 'reels'), false);
  assert.equal(api.isControlVisible('screen', { kind: 'image' }, {}, false, 'reels'), true);
  assert.equal(api.isControlVisible('screen', { kind: 'image' }, {}, true, 'reels'), false);
  assert.equal(api.isControlVisible('screen_pack', { kind: 'image' }, {}, true, 'reels'), false);
  assert.equal(api.isControlVisible('screen', { kind: 'image' }, {}, false, 'earth'), false);
  assert.equal(api.isControlVisible('screen', { kind: 'static-card' }, {}, false, 'reels'), false);
  assert.equal(api.isControlVisible('screen', { kind: 'video' }, {}, false, 'earth'), false);
});

test('a photo opens the picker from SCREEN and its rows are live', () => {
  const api = loadCanvas();
  const photo = { source: { kind: 'image' }, itemState: { available: true }, sceneMode: 'reels' };
  assert.equal(hitAction(api, button(api, 'screen'), photo), 'screen');
  for (const action of pickerActions) {
    assert.equal(hitAction(api, button(api, action), { ...photo, screenPicker: picker }), action, `${action} open`);
  }
});

test('the picker rows are live only while the picker is open, and cover transport and seek', () => {
  const api = loadCanvas();
  for (const action of pickerActions) {
    assert.notEqual(hitAction(api, button(api, action), video), action, `${action} closed`);
    assert.equal(hitAction(api, button(api, action), { ...video, screenPicker: picker }), action, `${action} open`);
  }
  for (const action of ['rew', 'prev', 'play', 'next', 'fwd', 'seek']) {
    assert.equal(hitAction(api, button(api, action), video), action, `${action} live without the picker`);
    assert.notEqual(hitAction(api, button(api, action), { ...video, screenPicker: picker }), action, `${action} covered by the picker`);
  }
  // SCREEN itself stays live to close the picker again.
  assert.equal(hitAction(api, button(api, 'screen'), { ...video, screenPicker: picker }), 'screen');
});

test('the open picker draws both rows with the projection chip labels and DEFAULT', () => {
  const api = loadCanvas();
  const closed = recordLabels(api, video);
  assert.ok(closed.includes('SCREEN') || closed.includes('FLAT'), 'the header shows the screen control');
  assert.ok(!closed.includes('DEFAULT'));
  const open = recordLabels(api, { ...video, screenPicker: picker });
  for (const label of ['FLAT', '180°', '360°', '2D', 'SBS', 'TB', 'DEFAULT', 'SCREEN']) {
    assert.ok(open.includes(label), `${label} drawn: ${open.join(',')}`);
  }
  assert.equal(api.SCREEN_PICK_PROJECTION.screen_360, 'equirect360');
  assert.equal(api.SCREEN_PICK_STEREO.screen_2d, 'mono');
});
