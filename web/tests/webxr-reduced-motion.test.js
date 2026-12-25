import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const asset = (name) => readFileSync(new URL(`../../ui/assets/${name}`, import.meta.url), 'utf8');

test('the VR engine follows reduced motion when it is switched with the page open', () => {
  const listeners = [];
  const states = [];
  const window = {
    QUEST_CONTROLLER_B64: '',
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent(event) { states.push(event.detail); return true; },
    matchMedia: () => ({ matches: false, addEventListener: (type, fn) => listeners.push(fn) }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    devicePixelRatio: 1,
  };
  window.top = window.parent = window.self = window;
  const classList = { add() {}, remove() {} };
  const context = vm.createContext({
    window,
    self: window,
    location: { search: '', hostname: 'example.test', pathname: '/reels' },
    document: {
      documentElement: { classList },
      body: { classList },
      getElementById: () => null,
      addEventListener() {},
      removeEventListener() {},
      createElement: () => ({}),
    },
    navigator: { userAgent: 'NodeTest' },
    console: { log() {}, warn() {}, error() {}, info() {} },
    performance: { now: () => 0 },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    CustomEvent: class { constructor(type, init) { this.detail = init.detail; } },
    AbortController,
    setTimeout,
    clearTimeout,
  });
  for (const name of ['three.min.js', 'vr_ui_canvas.js', 'vr_lens.js', 'webxr_vr.js']) vm.runInContext(asset(name), context, { filename: name });
  const engine = window.WebXRVR;
  engine.init({}, {});
  assert.equal(engine.getPreviewState().reducedMotion, false);
  listeners.forEach((fn) => fn({ matches: true }));
  assert.equal(engine.getPreviewState().reducedMotion, true);
  assert.equal(states.at(-1).reducedMotion, true, 'the preview switch hears about it');
  engine.setReducedMotion(false);
  assert.equal(engine.getPreviewState().reducedMotion, false, 'the preview switch still wins');
});
