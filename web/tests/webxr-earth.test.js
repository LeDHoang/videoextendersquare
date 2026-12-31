import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const threeSource = readFileSync(new URL('../../ui/assets/three.min.js', import.meta.url), 'utf8');
const threeBuildSource = readFileSync(new URL('../node_modules/three/build/three.module.js', import.meta.url), 'utf8');
const uiCanvasSource = readFileSync(new URL('../../ui/assets/vr_ui_canvas.js', import.meta.url), 'utf8');
const lensSource = readFileSync(new URL('../../ui/assets/vr_lens.js', import.meta.url), 'utf8');
const rendererSource = readFileSync(new URL('../../ui/assets/webxr_vr.js', import.meta.url), 'utf8');
const shellCanvasSource = readFileSync(new URL('../../ui/assets/vr_shell_canvas.js', import.meta.url), 'utf8');
const shellSource = readFileSync(new URL('../../ui/assets/vr_shell.js', import.meta.url), 'utf8');

function makeCanvas2dContext() {
  const gradient = { addColorStop() {} };
  return new Proxy({}, {
    get(target, prop) {
      if (prop === 'measureText') return (value) => ({ width: String(value || '').length * 8 });
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => gradient;
      if (!(prop in target)) target[prop] = () => {};
      return target[prop];
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  });
}

function makeMockGl(counters = {}) {
  const objectFactory = () => ({});
  const GL_CONSTANTS = {
    VERSION: 0x1F02,
    RENDERER: 0x1F01,
    VENDOR: 0x1F00,
    SHADING_LANGUAGE_VERSION: 0x8B8C,
    MAX_TEXTURE_IMAGE_UNITS: 0x8B4C,
    MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8869,
    MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8073,
    MAX_TEXTURE_SIZE: 0x0D33,
    MAX_CUBE_MAP_TEXTURE_SIZE: 0x851C,
    MAX_VERTEX_UNIFORM_VECTORS: 0x8DFB,
    MAX_FRAGMENT_UNIFORM_VECTORS: 0x8DFD,
    MAX_SAMPLES: 0x80AA,
    ACTIVE_UNIFORMS: 0x8B86,
    ACTIVE_ATTRIBUTES: 0x8B89,
    TEXTURE_2D: 0x0DE1,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
  };

  return new Proxy({}, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop in GL_CONSTANTS) return GL_CONSTANTS[prop];
      if (prop === 'getContextAttributes') return () => ({ alpha: true, depth: true, stencil: true, antialias: true, premultipliedAlpha: true });
      if (typeof prop === 'string' && /^[A-Z0-9_]+$/.test(prop)) return 1;
      if (['createShader', 'createProgram', 'createBuffer', 'createTexture', 'createVertexArray', 'createFramebuffer', 'createRenderbuffer'].includes(prop)) return objectFactory;
      if (prop === 'getShaderParameter') return () => true;
      if (prop === 'getProgramParameter') return (p, param) => {
        if (param === 0x8B86 || param === 0x8B89) return 0;
        return true;
      };
      if (prop === 'getAttribLocation') return () => 0;
      if (prop === 'getUniformLocation') return () => ({});
      if (prop === 'getExtension') return () => null;
      if (prop === 'getParameter') return (param) => {
        if (param === 0x1F00 || param === 0x1F01) return 'mock-webgl';
        if (param === 0x1F02) return 'WebGL 1.0 (mock)';
        if (param === 0x8B8C) return 'WebGL GLSL ES 1.0 (mock)';
        if (param === 0x8B4C) return 16;
        if (param === 0x8869) return 16;
        if (param === 0x8073) return 16;
        if (param === 0x0D33) return 4096;
        if (param === 0x851C) return 4096;
        if (param === 0x8DFB) return 8;
        if (param === 0x8DFD) return 8;
        if (param === 0x80AA) return 16;
        return 1;
      };
      if (prop === 'getShaderPrecisionFormat') return () => ({ rangeMin: 1, rangeMax: 1, precision: 1 });
      if (prop === 'texImage2D') {
        return (...args) => {
          counters.textureSources ||= [];
          counters.textureSources.push(args.at(-1));
        };
      }
      if (prop === 'texSubImage2D') {
        return (...args) => {
          counters.subImageSources ||= [];
          counters.subImageSources.push(args.at(-1));
        };
      }
      if (prop === 'deleteBuffer' || prop === 'deleteTexture' || prop === 'deleteProgram') {
        return () => { counters.deleted = (counters.deleted || 0) + 1; };
      }
      return () => {};
    },
  });
}

function makePreviewCanvas(gl) {
  return {
    width: 0,
    height: 0,
    clientWidth: 960,
    clientHeight: 540,
    style: {},
    parentElement: null,
    ownerDocument: {
      addEventListener() {},
      removeEventListener() {},
      documentElement: { classList: { add() {}, remove() {} } },
      body: { classList: { add() {}, remove() {} } },
    },
    getContext(kind) { return kind === '2d' ? makeCanvas2dContext() : gl; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 960, height: 540 }; },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    setPointerCapture() {},
    releasePointerCapture() {},
  };
}

function loadRenderer(options = {}) {
  let scheduledFrame = null;
  let nextFrameId = 0;
  class TestCustomEvent {
    constructor(type, options = {}) {
      this.type = type;
      this.detail = options.detail;
    }
  }
  const window = {
    QUEST_CONTROLLER_B64: '',
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent(event) { if (options.onEvent) options.onEvent(event); return true; },
    matchMedia() { return { matches: false }; },
    requestAnimationFrame(callback) {
      scheduledFrame = callback;
      nextFrameId += 1;
      return nextFrameId;
    },
    cancelAnimationFrame() {},
    devicePixelRatio: 1,
  };
  if (options.reportError) window.__echoReportError = options.reportError;
  window.top = window;
  window.parent = window;
  window.self = window;
  const documentElement = { classList: { add() {}, remove() {} } };
  if (options.theme !== undefined) {
    let theme = options.theme;
    documentElement.getAttribute = (name) => (name === 'data-theme' ? theme : null);
    documentElement.setAttribute = (name, value) => { if (name === 'data-theme') theme = String(value); };
  }
  const mockDocument = {
    documentElement,
    ...(options.fonts !== undefined ? { fonts: options.fonts } : {}),
    body: { classList: { add() {}, remove() {} }, appendChild() {} },
    getElementById() { return null; },
    addEventListener() {},
    removeEventListener() {},
    createElement(kind) {
      if (options.createElement) {
        const custom = options.createElement(kind);
        if (custom) return custom;
      }
      if (kind === 'canvas') {
        const c = makePreviewCanvas(options.gl || null);
        c.ownerDocument = mockDocument;
        return c;
      }
      return {};
    },
  };
  const context = vm.createContext({
    window,
    self: window,
    document: mockDocument,
    ...(options.search !== undefined ? { location: { search: options.search, hostname: 'example.test', pathname: '/reels' } } : {}),
    navigator: { userAgent: 'NodeTest' },
    console: options.console || { log() {}, warn() {}, error() {} },
    performance: { now: options.now || (() => 0) },
    fetch: options.fetch || (async () => ({ ok: true, json: async () => ({ locations: [] }) })),
    AbortController,
    CustomEvent: TestCustomEvent,
    Image: class {
      set src(value) { this._src = value; }
    },
    setTimeout,
    clearTimeout,
    Uint8Array,
    Float32Array,
    Uint16Array,
    Uint32Array,
    Math,
    ...(options.globals || {}),
  });
  vm.runInContext(threeSource, context, { filename: 'three.min.js' });
  vm.runInContext(uiCanvasSource, context, { filename: 'vr_ui_canvas.js' });
  if (options.withShell) {
    vm.runInContext(shellCanvasSource, context, { filename: 'vr_shell_canvas.js' });
    vm.runInContext(shellSource, context, { filename: 'vr_shell.js' });
  }
  if (options.beforeRenderer) options.beforeRenderer(window);
  vm.runInContext(lensSource, context, { filename: 'vr_lens.js' });
  vm.runInContext(rendererSource, context, { filename: 'webxr_vr.js' });
  window.WebXRVR.__runScheduledFrame = (time) => {
    const callback = scheduledFrame;
    scheduledFrame = null;
    if (callback) callback(time);
  };
  window.WebXRVR.__document = mockDocument;
  return window.WebXRVR;
}

function closeTo(actual, expected, epsilon = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} should be close to ${expected}`);
}

test('projects latitude and longitude onto the shared globe coordinate system', () => {
  const api = loadRenderer().__test;
  const equator = api.locationToUnit(0, 0);
  closeTo(equator.x, 0);
  closeTo(equator.y, 0);
  closeTo(equator.z, 1);
  const northPole = api.locationToUnit(90, 120);
  closeTo(northPole.x, 0);
  closeTo(northPole.y, 1);
  closeTo(northPole.z, 0);
});

test('ray hit testing selects a visible city heat zone', () => {
  const renderer = loadRenderer();
  const api = renderer.__test;
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  api.setLocationActivity([{ slug: 'greenwich-gb', name: 'Greenwich, GB', lat: 0, lon: 0, heat: 1 }]);
  const hit = api.hitTestEarth({ x: 0, y: 1.12, z: 0 }, { x: 0, y: 0, z: -1 });
  assert.equal(hit.hit, true);
  assert.equal(hit.zoneIndex, 0);
  // R0 baseline 2026-10-03: hit uses the visible surface (no +5cm shell —
  // even a constant shell introduces oblique-ray parallax, see hitTestEarth).
  closeTo(hit.dist, 1.3 - 0.676);
});

test('drag rotates the globe; zone tap zooms first, selects at city band (Z1)', () => {
  const renderer = loadRenderer();
  let selected = null;
  renderer.init(null, { onSelectLocation: (location) => { selected = location.slug; return true; } });
  const api = renderer.__test;
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  api.setLocationActivity([{ slug: 'greenwich-gb', name: 'Greenwich, GB', lat: 0, lon: 0, heat: 1 }]);
  const press = { hit: true, zoneIndex: 0, local: { x: 0, y: 0, z: 1 } };

  // Z1: at globe scale a zone tap zooms into the zone instead of selecting.
  api.beginEarthDrag('mouse', press);
  api.endEarthDrag('mouse', press);
  assert.equal(selected, null);
  assert.equal(api.getEarthState().zoomTarget, api.earthZoomConstants().city);
  // getEarthState copies live inside the vm realm — compare fields, not
  // prototypes (cross-realm deepStrictEqual rejects structurally equal
  // objects from a different context).
  const focus = api.getEarthState().focus;
  assert.ok(focus, 'focus set');
  assert.equal(focus.lat, 0);
  assert.equal(focus.lon, 0);

  // At/above the city band the same tap keeps the legacy select flow.
  api.setEarthZoom(api.earthZoomConstants().city, { lat: 0, lon: 0 });
  api.beginEarthDrag('mouse', press);
  api.endEarthDrag('mouse', press);
  assert.equal(selected, 'greenwich-gb');

  // Drag rotation is unchanged, and never dispatches a tap on release.
  api.setEarthZoom(1);
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  api.beginEarthDrag('mouse', press);
  api.updateEarthDrag({ x: 0.2, y: 0.1, z: 0.97 }); // engages here (re-anchors, no jump)
  api.endEarthDrag('mouse', { ...press, local: { x: 0.35, y: 0.1, z: 0.93 } });
  assert.notEqual(api.getEarthState().yaw, 0);
  assert.equal(api.getEarthState().pitch, 0);
  assert.equal(api.getEarthState().zoomTarget, 1);
});

test('heat zones scale with activity while pitch remains bounded', () => {
  const renderer = loadRenderer();
  const api = renderer.__test;
  assert.ok(api.earthZoneAngularRadius({ heat: 1 }) > api.earthZoneAngularRadius({ heat: 0.1 }));
  api.setEarthPose(0.4, 0.9, { x: 0, y: 1.12, z: -1.3 });
  api.setLocationActivity([
    { slug: 'low', name: 'Low', lat: 0, lon: 0, heat: 0.1 },
    { slug: 'high', name: 'High', lat: 20, lon: 20, heat: 1 },
  ]);
  const state = api.getEarthState();
  assert.equal(state.pitch, 0.9);
  assert.equal(state.zoneCount, 2);
  assert.equal(state.visualStyle, 'holographic-zones');
});

test('the dock keeps its earth slot only as the pack QUEUE toggle', () => {
  const button = loadRenderer().__test.getControlButton('earth');
  assert.equal(button.label, 'QUEUE');
  assert.ok(button.h >= 30);
});

test('reduced motion disables idle spin and Earth stays dormant by default', () => {
  const renderer = loadRenderer();
  const api = renderer.__test;
  const initial = api.getEarthState();
  assert.equal(initial.resourcesReady, false);
  assert.equal(initial.renderStats.earthDrawCalls, 0);

  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  renderer.setReducedMotion(true);
  api.advanceEarthSpin(1000);
  assert.equal(api.advanceEarthSpin(2000), 0);
  closeTo(api.getEarthState().yaw, 0);
  assert.equal(api.earthSpinHoldReason(), 'reduced-motion');
});

test('idle drift eases in from rest, never jolts, and caps at 3°/s', () => {
  const renderer = loadRenderer();
  const api = renderer.__test;
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  renderer.setReducedMotion(false);
  api.advanceEarthSpin(1000); // arms the clock
  const first = api.advanceEarthSpin(1100);
  assert.ok(first > 0 && first < Math.PI / 600 * 0.2, `first frame is a gentle nudge, got ${first}`);
  let last = first;
  for (let t = 1200; t <= 6000; t += 100) {
    const d = api.advanceEarthSpin(t);
    assert.ok(d >= last - 1e-12, 'drift accelerates monotonically while the ramp runs');
    last = d;
  }
  closeTo(last, Math.PI / 600, 1e-9); // 3°/s × 0.1 s at full speed
});

test('the globe stands still while there is something to read or touch', () => {
  const { renderer, api } = topdownHarness();
  api.setLocationActivity([{ slug: 'miami-us', name: 'Miami, US', lat: 25.76, lon: -80.19, heat: 0.9 }]);
  api.setEarthZoom(1);
  // Warm up to full drift: no input, nothing hovered, long idle.
  for (let t = 0; t <= 9000; t += 100) api.advanceEarthSpin(t);
  assert.equal(api.earthSpinHoldReason(), '');
  assert.ok(api.earthFlingState().spinRate > 0.04);
  // Hovering a zone parks the globe (and the rate bleeds off smoothly).
  api.setEarthHoveredIndex(0);
  assert.equal(api.earthSpinHoldReason(), 'hovering-zone');
  const before = api.getEarthState().yaw;
  for (let t = 9100; t <= 11000; t += 100) api.advanceEarthSpin(t);
  const drift = Math.abs(api.getEarthState().yaw - before);
  assert.ok(drift < 0.02, `target must not slip away under the laser, drifted ${drift}`);
  assert.ok(api.earthFlingState().spinRate < 0.001, 'rate has decayed to rest');
  // Leaving the zone still waits out the post-input cooldown before drifting again.
  api.setEarthHoveredIndex(-1);
  api.earthTouchInput();
  assert.equal(api.earthSpinHoldReason(), 'recent-input');
  // Zoomed = never drifts.
  api.setEarthZoom(64, { lat: 25.76, lon: -80.19 });
  assert.equal(api.earthSpinHoldReason(), 'zoomed');
  renderer.stopPreview();
});

test('desktop preview starts without navigator.xr and cleans up GPU resources', () => {
  const counters = { deleted: 0, frameCallbacks: 0, cancelledFrameCallbacks: 0 };
  const gl = makeMockGl(counters);
  const renderer = loadRenderer({ gl });
  const canvas = makePreviewCanvas(gl);
  const video = {
    paused: true,
    addEventListener() {},
    removeEventListener() {},
    requestVideoFrameCallback() {
      counters.frameCallbacks += 1;
      return counters.frameCallbacks;
    },
    cancelVideoFrameCallback() { counters.cancelledFrameCallbacks += 1; },
  };
  renderer.init(video, {});
  const started = renderer.startPreview(canvas, { showControls: true });

  assert.equal(started.running, true);
  assert.equal(started.sceneMode, 'reels');
  assert.equal(started.renderStats.earthDrawCalls, 0);
  assert.equal(started.__never, undefined);

  renderer.stopPreview();
  assert.equal(renderer.getPreviewState().running, false);
  assert.ok(counters.deleted > 0);
  assert.equal(counters.frameCallbacks, 1);
  assert.equal(counters.cancelledFrameCallbacks, 1);
});

test('Reels frames skip Earth draws and Earth frames pause video texture uploads', () => {
  const counters = { deleted: 0 };
  const gl = makeMockGl(counters);
  const renderer = loadRenderer({ gl, search: '?vrtex=canvas' });
  const canvas = makePreviewCanvas(gl);
  const video = {
    paused: false,
    readyState: 4,
    currentTime: 1,
    duration: 10,
    muted: true,
    addEventListener() {},
    removeEventListener() {},
    requestVideoFrameCallback() { return 1; },
    cancelVideoFrameCallback() {},
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
  };
  renderer.init(video, { getPlaylist: () => [], getCurrentIndex: () => 0 });
  renderer.startPreview(canvas, { showControls: true });
  renderer.__runScheduledFrame(16);
  let state = renderer.getPreviewState();
  assert.equal(state.renderStats.earthDrawCalls, 0);
  assert.equal(state.renderStats.videoUploads, 1);

  renderer.setSceneMode('earth');
  const uploadsBeforeEarthFrame = renderer.getPreviewState().renderStats.videoUploads;
  renderer.__runScheduledFrame(32);
  state = renderer.getPreviewState();
  assert.equal(video.paused, true);
  assert.ok(state.renderStats.earthDrawCalls > 0);
  assert.ok(state.renderStats.starDrawCalls > 0);
  assert.equal(state.renderStats.videoUploads, uploadsBeforeEarthFrame);
  renderer.stopPreview();
});

// Wraps every render* painter on the two canvas modules. Each wrapper counts
// its calls and records the VR mode in force when it ran.
function countRenders() {
  const counts = {};
  const seen = {};
  const beforeRenderer = (win) => {
    for (const [prefix, lib] of [['ui', win.VRUICanvas], ['shell', win.VRShellCanvas]]) {
      if (!lib) continue;
      for (const name of Object.keys(lib)) {
        if (!/^render/.test(name) || typeof lib[name] !== 'function') continue;
        const key = prefix + '.' + name;
        const fn = lib[name];
        counts[key] = 0;
        seen[key] = [];
        lib[name] = function (...args) {
          counts[key] += 1;
          seen[key].push(win.VRUICanvas.getTheme());
          return fn.apply(this, args);
        };
      }
    }
  };
  const painted = () => Object.keys(counts).filter((k) => counts[k] > 0).sort();
  return { counts, seen, beforeRenderer, painted };
}

function startCounted(options = {}) {
  const gl = makeMockGl({ deleted: 0 });
  const rec = countRenders();
  const renderer = loadRenderer({ gl, withShell: true, beforeRenderer: rec.beforeRenderer, ...options });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl), { showControls: true });
  // A fixed clock: nothing repaints on a timer, so every extra paint is the theme's.
  const frames = (n) => { for (let i = 0; i < n; i += 1) renderer.__runScheduledFrame(16); };
  return { renderer, rec, frames };
}

function memoryStorage(overrides = {}) {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    ...overrides,
  };
}

test("VR starts in the page's mode", () => {
  const { renderer, rec, frames } = startCounted({ theme: 'dark' });
  frames(1);
  assert.equal(renderer.getPreviewState().world.theme, 'dark');
  const modes = Object.values(rec.seen).flat();
  assert.ok(modes.length > 0, 'something painted');
  assert.ok(modes.every((m) => m === 'dark'), `every paint saw dark: ${modes}`);
  renderer.stopPreview();
});

test('a data-theme change repaints each canvas once', () => {
  const observers = [];
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target, options) { this.target = target; this.options = options; }
    disconnect() { this.disconnected = true; }
  }
  const { renderer, rec, frames } = startCounted({ theme: 'light', globals: { MutationObserver: FakeMutationObserver } });
  frames(5);
  const visible = rec.painted();
  assert.ok(visible.length > 0);
  frames(5);
  const base = { ...rec.counts };
  assert.equal(observers.length, 1);
  assert.equal(observers[0].target, renderer.__document.documentElement);
  assert.deepEqual([...observers[0].options.attributeFilter], ['data-theme', 'lang']);

  observers[0].target.setAttribute('data-theme', 'dark');
  observers[0].callback([]);
  frames(5);
  for (const key of Object.keys(rec.counts)) {
    assert.equal(rec.counts[key] - base[key], visible.includes(key) ? 1 : 0, key);
  }
  assert.equal(renderer.getPreviewState().world.theme, 'dark');

  renderer.setSceneMode('earth');
  frames(5);
  assert.ok(rec.seen['ui.renderEarthLabelCanvas'].length > 0, 'the earth label painted');
  for (const key of ['ui.renderEarthLabelCanvas', 'ui.renderEarthPreviewCanvas']) {
    assert.ok(rec.seen[key].slice(base[key]).every((m) => m === 'dark'), key);
  }
  renderer.stopPreview();
  assert.equal(observers[0].disconnected, true);
});

test('the VR switch writes the attribute and sx.theme', () => {
  const localStorage = memoryStorage();
  const renderer = loadRenderer({ theme: 'light', globals: { localStorage } });
  renderer.__test.setVRTheme('dark');
  assert.equal(renderer.__document.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(localStorage.getItem('sx.theme'), 'dark');
  assert.equal(renderer.getPreviewState().world.theme, 'dark');
});

test('a press on the VR switch eases the nav switch to the new mode', () => {
  let clock = 0;
  const seen = [];
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({
    gl,
    theme: 'light',
    withShell: true,
    now: () => clock,
    beforeRenderer: (win) => {
      const paint = win.VRShellCanvas.renderNavBar;
      win.VRShellCanvas.renderNavBar = function (...args) {
        seen.push(args[3]);
        return paint.apply(this, args);
      };
    },
  });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl), { showControls: true });
  const frame = () => { clock += 100; renderer.__runScheduledFrame(clock); };
  for (let i = 0; i < 3; i += 1) frame();
  assert.ok(seen.length > 0, 'the nav painted');
  seen.length = 0;
  renderer.__test.setVRTheme('dark');
  for (let i = 0; i < 10; i += 1) frame();
  assert.equal(seen[0], 0, 'starts from day');
  assert.equal(seen[seen.length - 1], 1, 'ends at night');
  assert.ok(seen.filter((p) => p > 0 && p < 1).length >= 3, `in-between frames: ${seen}`);
  for (let i = 1; i < seen.length; i += 1) assert.ok(seen[i] > seen[i - 1], `rises: ${seen}`);
  const painted = seen.length;
  for (let i = 0; i < 3; i += 1) frame();
  assert.equal(seen.length, painted, 'the nav rests once the switch arrives');
  renderer.stopPreview();
});

test('the VR switch works when storage throws', () => {
  const localStorage = memoryStorage({ setItem() { throw new Error('blocked'); } });
  const renderer = loadRenderer({ theme: 'light', globals: { localStorage } });
  assert.doesNotThrow(() => renderer.__test.setVRTheme('dark'));
  assert.equal(renderer.getPreviewState().world.theme, 'dark');
});

test('canvases wait for the fonts', async () => {
  const reference = startCounted();
  reference.frames(1);
  const visible = reference.rec.painted();
  reference.renderer.stopPreview();
  assert.ok(visible.length > 0);

  let resolveFonts;
  const arrived = new Promise((resolve) => { resolveFonts = resolve; });
  const fonts = { load: () => arrived };
  const { renderer, rec, frames } = startCounted({ fonts });
  frames(5);
  assert.deepEqual(rec.painted(), [], 'nothing paints before the fonts');
  resolveFonts([]);
  await new Promise((resolve) => setImmediate(resolve));
  frames(1);
  assert.deepEqual(rec.painted(), visible);
  renderer.stopPreview();
});

// Preview requests that settle or abort on demand (the host's fetch rejects
// with an AbortError when its signal fires).
function deferredPreviews() {
  const requests = [];
  const onPreviewLocation = (location, options) => new Promise((resolve, reject) => {
    const signal = options && options.signal;
    requests.push({ slug: location.slug, signal, resolve, reject });
    if (signal) {
      signal.addEventListener('abort', () => {
        const error = new Error('The operation was aborted.');
        error.name = 'AbortError';
        reject(error);
      });
    }
  });
  return { requests, onPreviewLocation };
}

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));

test('hovering a heat zone loads at most three location reel previews; only a different zone cancels a pending one', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const previewRows = [
    { url: '/media/one.mp4', title: 'One' },
    { url: '/media/two.mp4', title: 'Two' },
    { url: '/media/three.mp4', title: 'Three' },
    { url: '/media/four.mp4', title: 'Four' },
  ];
  const { requests, onPreviewLocation } = deferredPreviews();
  const renderer = loadRenderer({ gl });
  renderer.init(null, { onPreviewLocation });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  await flushPromises();
  renderer.__test.setLocationActivity([
    { slug: 'tokyo-japan', name: 'Tokyo, Japan', lat: 35.67, lon: 139.65, heat: 0.9 },
    { slug: 'paris-france', name: 'Paris, France', lat: 48.85, lon: 2.35, heat: 0.8 },
  ]);

  const stalePreview = renderer.__test.loadEarthPreviewNow(0);
  assert.equal(requests.length, 1, 'hover + explicit load share one request');
  assert.equal(requests[0].slug, 'tokyo-japan');
  // Moving to another zone abandons Tokyo; its abort is not an error.
  const preview = renderer.__test.loadEarthPreviewNow(1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].slug, 'paris-france');
  await stalePreview;
  let state = renderer.__test.getEarthState();
  assert.equal(state.previewStatus, 'loading');
  assert.equal(state.previewItemCount, 0);

  requests[1].resolve(previewRows);
  await preview;
  state = renderer.__test.getEarthState();
  assert.equal(state.previewLocationIndex, 1);
  assert.equal(state.previewItemCount, 3);
  assert.equal(state.previewStatus, 'ready');
  renderer.__runScheduledFrame(48);
  state = renderer.__test.getEarthState();
  assert.ok(state.renderStats.earthPreviewUploads > 0);

  renderer.__test.setEarthHoveredIndex(-1);
  state = renderer.__test.getEarthState();
  assert.equal(state.previewLocationIndex, -1);
  assert.equal(state.previewStatus, 'idle');
  renderer.stopPreview();
});

test('hover preview flip-flop A → -1 → A within the TTL sends one request', async () => {
  const gl = makeMockGl({ deleted: 0 });
  let clock = 1000;
  const { requests, onPreviewLocation } = deferredPreviews();
  const renderer = loadRenderer({ gl, now: () => clock });
  renderer.init(null, { onPreviewLocation });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  await flushPromises();
  const api = renderer.__test;
  api.setLocationActivity([{ slug: 'hanoi-vietnam', name: 'Hanoi, Vietnam', lat: 21.03, lon: 105.85, heat: 0.9 }]);
  const rows = [{ url: '/media/one.mp4', title: 'One' }, { url: '/media/two.mp4', title: 'Two' }];
  const rest = (i) => { api.setEarthHoveredIndex(i); clock += 250; api.tickEarthPreviewDwell(); };

  api.setEarthHoveredIndex(0);
  assert.equal(requests.length, 0, 'an uncached zone waits out the dwell');
  rest(0);
  assert.equal(requests.length, 1);
  // Leaving keeps the request alive (the server finishes it regardless).
  api.setEarthHoveredIndex(-1);
  assert.equal(requests[0].signal.aborted, false);
  assert.equal(api.getEarthState().previewStatus, 'idle');
  // Re-hovering while it is still loading shares it.
  api.setEarthHoveredIndex(0);
  assert.equal(requests.length, 1);
  assert.equal(api.getEarthState().previewStatus, 'loading');
  api.setEarthHoveredIndex(-1);
  // The late result fills the cache but stays off the closed card.
  requests[0].resolve(rows);
  await flushPromises();
  let state = api.getEarthState();
  assert.equal(state.previewItemCount, 0);
  assert.equal(state.previewStatus, 'idle');
  // A fresh hit applies synchronously, without a request.
  clock += 29000;
  api.setEarthHoveredIndex(0);
  state = api.getEarthState();
  assert.equal(requests.length, 1);
  assert.equal(state.previewItemCount, 2);
  assert.equal(state.previewStatus, 'ready');
  for (let i = 0; i < 20; i++) {
    api.setEarthHoveredIndex(-1);
    api.setEarthHoveredIndex(0);
  }
  assert.equal(requests.length, 1, 'zone-edge jitter never refetches');
  // Past the TTL the next hover refreshes.
  clock += 31000;
  api.setEarthHoveredIndex(-1);
  api.setEarthHoveredIndex(0);
  assert.equal(requests.length, 1, 'a stale entry waits out the dwell too');
  rest(0);
  assert.equal(requests.length, 2);
  renderer.stopPreview();
});

test('hover preview cache is LRU-capped and briefly holds failures', async () => {
  const gl = makeMockGl({ deleted: 0 });
  let clock = 1000;
  const { requests, onPreviewLocation } = deferredPreviews();
  const renderer = loadRenderer({ gl, now: () => clock });
  renderer.init(null, { onPreviewLocation });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  await flushPromises();
  const api = renderer.__test;
  const rows = Array.from({ length: 40 }, (_, i) => ({ slug: `zone-${i}`, name: `Zone ${i}`, lat: (i % 9) * 10 - 40, lon: i * 9 - 180, heat: 0.5 }));
  api.setLocationActivity(rows);
  const rest = (i) => { api.setEarthHoveredIndex(i); clock += 250; api.tickEarthPreviewDwell(); };
  for (let i = 0; i < 34; i++) {
    rest(i);
    requests[i].resolve([{ url: `/media/${i}.mp4` }]);
    await flushPromises();
  }
  assert.equal(requests.length, 34);
  api.setEarthHoveredIndex(33);
  api.setEarthHoveredIndex(2);
  assert.equal(requests.length, 34, 'recent entries stay cached');
  rest(0);
  assert.equal(requests.length, 35, 'oldest entries were evicted');

  // A failure is shown, then held so a flip-flop does not retry it.
  rest(36);
  requests[35].reject(Object.assign(new Error('Service Unavailable'), { status: 503 }));
  await flushPromises();
  assert.equal(api.getEarthState().previewStatus, 'error');
  api.setEarthHoveredIndex(-1);
  api.setEarthHoveredIndex(36);
  assert.equal(requests.length, 36);
  assert.equal(api.getEarthState().previewStatus, 'error');
  clock += 6000;
  api.setEarthHoveredIndex(-1);
  rest(36);
  assert.equal(requests.length, 37, 'retried after the hold');
  renderer.stopPreview();
});

test('an aborted hover preview after leaving a zone never reports an error', async () => {
  const gl = makeMockGl({ deleted: 0 });
  let clock = 1000;
  const { requests, onPreviewLocation } = deferredPreviews();
  const renderer = loadRenderer({ gl, now: () => clock });
  renderer.init(null, { onPreviewLocation });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  await flushPromises();
  const api = renderer.__test;
  api.setLocationActivity([
    { slug: 'sydney-australia', name: 'Sydney, Australia', lat: -33.87, lon: 151.21, heat: 0.9 },
    { slug: 'nyc-us', name: 'New York, US', lat: 40.71, lon: -74.0, heat: 0.9 },
  ]);
  // The host aborts the request after the ray left the zone.
  const pending = api.loadEarthPreviewNow(0);
  api.setEarthHoveredIndex(-1);
  const abort = new Error('The operation was aborted.');
  abort.name = 'AbortError';
  requests[0].reject(abort);
  await pending;
  assert.equal(api.getEarthState().previewStatus, 'idle');
  // Aborted requests are not cached: the next hover asks again (after the dwell).
  api.setEarthHoveredIndex(0);
  clock += 250;
  api.tickEarthPreviewDwell();
  assert.equal(requests.length, 2);
  // An abort for the zone still under the ray settles to idle, not error.
  const current = api.loadEarthPreviewNow(1);
  await flushPromises();
  assert.equal(requests[1].signal.aborted, true, 'superseded by the other zone');
  requests[2].reject(abort);
  await current;
  assert.equal(api.getEarthState().previewStatus, 'idle');
  renderer.stopPreview();
});

// Hover dwell: an uncached zone must be rested on for ~200 ms before its
// first request, so a fast sweep across many zones sends none (the server
// keeps working on a sync handler even after the client aborts).
async function previewDwellHarness() {
  const gl = makeMockGl({ deleted: 0 });
  let clock = 1000;
  const { requests, onPreviewLocation } = deferredPreviews();
  const renderer = loadRenderer({ gl, now: () => clock });
  renderer.init(null, { onPreviewLocation });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  await flushPromises();
  const api = renderer.__test;
  api.setLocationActivity(Array.from({ length: 6 }, (_, i) => ({
    slug: `zone-${i}`, name: `Zone ${i}`, lat: i * 10 - 25, lon: i * 20 - 50, heat: 0.7,
  })));
  // Hold the current hover for `ms`, with a frame tick every 20 ms.
  const hold = (ms) => {
    for (let t = 0; t < ms; t += 20) { clock += 20; api.tickEarthPreviewDwell(); }
  };
  return { renderer, api, requests, hold, advance: (ms) => { clock += ms; } };
}

test('a sweep across zones, each shorter than the dwell, sends no request', async () => {
  const { renderer, api, requests, hold } = await previewDwellHarness();
  for (let i = 0; i < 5; i++) {
    api.setEarthHoveredIndex(i);
    hold(160);
    assert.equal(api.getEarthState().previewStatus, 'loading', `zone ${i} shows the card loading`);
  }
  api.setEarthHoveredIndex(-1);
  hold(400);
  assert.equal(requests.length, 0, 'five zones swept, zero requests');
  assert.equal(api.getEarthState().previewStatus, 'idle');
  renderer.stopPreview();
});

test('resting past the dwell on the last swept zone sends exactly one request', async () => {
  const { renderer, api, requests, hold, advance } = await previewDwellHarness();
  for (let i = 0; i < 4; i++) {
    api.setEarthHoveredIndex(i);
    hold(120);
  }
  api.setEarthHoveredIndex(4);
  hold(180);
  assert.equal(requests.length, 0, 'still inside the dwell');
  advance(20);
  renderer.__runScheduledFrame(48); // the render-loop frame is a tick too
  assert.equal(requests.length, 1, 'dwell reached');
  assert.equal(requests[0].slug, 'zone-4', 'only the zone rested on is requested');
  hold(2000);
  assert.equal(requests.length, 1, 'holding still never refetches');
  requests[0].resolve([{ url: '/media/one.mp4', title: 'One' }]);
  await flushPromises();
  const state = api.getEarthState();
  assert.equal(state.previewStatus, 'ready');
  assert.equal(state.previewLocationIndex, 4);
  assert.equal(state.previewItemCount, 1);
  renderer.stopPreview();
});

test('a cached or in-flight zone shows immediately, with no dwell and no new request', async () => {
  const { renderer, api, requests, hold } = await previewDwellHarness();
  api.setEarthHoveredIndex(0);
  hold(220);
  assert.equal(requests.length, 1);
  // Moving on before it settles shares it again with no wait.
  api.setEarthHoveredIndex(1);
  hold(60);
  api.setEarthHoveredIndex(0);
  assert.equal(requests.length, 1, 'in-flight request is shared at once');
  assert.equal(api.getEarthState().previewStatus, 'loading');
  requests[0].resolve([{ url: '/media/one.mp4', title: 'One' }, { url: '/media/two.mp4', title: 'Two' }]);
  await flushPromises();
  assert.equal(api.getEarthState().previewItemCount, 2);
  // Sweep away across uncached zones, then come back inside the TTL.
  for (let i = 1; i < 5; i++) {
    api.setEarthHoveredIndex(i);
    hold(100);
  }
  api.setEarthHoveredIndex(0);
  const state = api.getEarthState();
  assert.equal(state.previewStatus, 'ready', 'applied synchronously on landing');
  assert.equal(state.previewItemCount, 2);
  assert.equal(requests.length, 1, 'cache hit: no request, no dwell');
  renderer.stopPreview();
});

test('a held failure shows at once and a ray that leaves mid-dwell cancels the fetch', async () => {
  const { renderer, api, requests, hold } = await previewDwellHarness();
  api.setEarthHoveredIndex(2);
  hold(220);
  requests[0].reject(Object.assign(new Error('Service Unavailable'), { status: 503 }));
  await flushPromises();
  assert.equal(api.getEarthState().previewStatus, 'error');
  api.setEarthHoveredIndex(-1);
  api.setEarthHoveredIndex(2);
  assert.equal(api.getEarthState().previewStatus, 'error', 'failure hold applies without a dwell');
  assert.equal(requests.length, 1);
  api.setEarthHoveredIndex(3);
  hold(180);
  api.setEarthHoveredIndex(-1);
  hold(600);
  assert.equal(requests.length, 1, 'leaving inside the dwell never fetches');
  renderer.stopPreview();
});

test('stale Earth activity responses cannot replace the newest request', async () => {
  const requests = [];
  const fetch = () => new Promise((resolve) => requests.push(resolve));
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl, fetch });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));

  renderer.setSceneMode('earth');
  renderer.setSceneMode('reels');
  renderer.setSceneMode('earth');
  assert.equal(requests.length, 2);

  requests[1]({
    ok: true,
    json: async () => ({ locations: [{ slug: 'new', lat: 1, lon: 1, heat: 1 }] }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(renderer.__test.getEarthState().locationSlugs, ['new']);

  requests[0]({
    ok: true,
    json: async () => ({ locations: [{ slug: 'stale', lat: 2, lon: 2, heat: 1 }] }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(renderer.__test.getEarthState().locationSlugs, ['new']);
  renderer.stopPreview();
});

test('credit awards can trigger the immersive controls notification', () => {
  const renderer = loadRenderer();
  assert.equal(typeof renderer.showNotification, 'function');
  renderer.showNotification('+1 ECHO CREDIT');
  const state = renderer.__test.getEarthState();
  assert.equal(state.notificationText, '+1 ECHO CREDIT');
  assert.equal(state.notificationUntil, 5000);
});

test('pack mode exposes distinct pack and reel actions through shared callbacks', () => {
  const calls = [];
  const canvas = { width: 1024, height: 1024 };
  const renderer = loadRenderer();
  renderer.init(null, {
    getVisualSource: () => ({
      kind: 'video',
      element: { readyState: 2 },
      ready: true,
      paused: true,
      muted: true,
      currentTime: 4,
      duration: 12,
      version: 'video-1',
    }),
    isPackMode: () => true,
    getPackContext: () => ({ index: 1, total: 8, saved: false }),
    getCurrentItemState: () => ({ available: true, liked: false, saved: false, following: false }),
    onTogglePackQueue: () => calls.push('queue'),
    onSavePack: () => calls.push('save-pack'),
    onSharePack: () => calls.push('share-pack'),
    onSaveReel: () => calls.push('save-reel'),
  });

  const actions = renderer.__test.getVisibleControlActions();
  assert.ok(actions.includes('save_pack'));
  assert.ok(actions.includes('share_pack'));
  assert.ok(actions.includes('save_reel'));
  renderer.__test.executeControl('earth');
  renderer.__test.executeControl('save_pack');
  renderer.__test.executeControl('share_pack');
  renderer.__test.executeControl('save_reel');
  assert.deepEqual(calls, ['queue', 'save-pack', 'share-pack', 'save-reel']);

  renderer.init(null, {
    getVisualSource: () => ({ kind: 'static-card', element: canvas, ready: true, paused: true, version: 2 }),
    isPackMode: () => true,
    getCurrentItemState: () => ({ available: true }),
  });
  const staticActions = renderer.__test.getVisibleControlActions();
  assert.ok(staticActions.includes('save_pack'));
  assert.ok(!staticActions.includes('save_reel'));
  assert.ok(!staticActions.includes('play'));
});

test('static pack cards upload through the proxy canvas and expose normalized hit coordinates', () => {
  const counters = { deleted: 0, textureSources: [] };
  const gl = makeMockGl(counters);
  const packCanvas = { width: 1024, height: 1024 };
  const renderer = loadRenderer({ gl });
  renderer.init(null, {
    getVisualSource: () => ({
      kind: 'static-card',
      element: packCanvas,
      ready: true,
      paused: true,
      muted: true,
      currentTime: 0,
      duration: 0,
      version: 7,
    }),
    isPackMode: () => true,
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__runScheduledFrame(16);

  assert.equal(renderer.__test.getVisualSourceState().kind, 'static-card');
  assert.equal(renderer.__test.getLastUploadedSource(), packCanvas);
  const point = renderer.__test.visualPointFromHit({ x: 0, y: 0 });
  closeTo(point.u, 0.5);
  closeTo(point.v, 0.5);
  renderer.stopPreview();
});

test('a pending image source holds the prior reel texture before it becomes ready', () => {
  const counters = { deleted: 0, textureSources: [] };
  const gl = makeMockGl(counters);
  const videoElement = {
    readyState: 4,
    paused: false,
    currentTime: 1,
    duration: 10,
    muted: true,
    addEventListener() {},
    removeEventListener() {},
    requestVideoFrameCallback() { return 1; },
    cancelVideoFrameCallback() {},
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
  };
  const imageElement = { complete: false, naturalWidth: 0 };
  let source = {
    kind: 'video',
    element: videoElement,
    ready: true,
    paused: false,
    muted: true,
    currentTime: 1,
    duration: 10,
    version: 'video-1',
  };
  const renderer = loadRenderer({ gl });
  renderer.init(videoElement, {
    getVisualSource: () => source,
    getPlaylist: () => [],
    getCurrentIndex: () => 0,
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__runScheduledFrame(16);
  assert.equal(renderer.__test.getLastUploadedSource(), videoElement);

  source = {
    kind: 'image',
    element: imageElement,
    ready: false,
    paused: true,
    muted: true,
    currentTime: 0,
    duration: 8,
    version: 'image-1',
  };
  renderer.onVideoChange();
  renderer.__runScheduledFrame(32);
  // Hold-last-frame: the prior video stays up while the image loads (no
  // black flash mid-playlist); clears happen only with nothing displayed.
  assert.equal(renderer.__test.getLastUploadedSource(), videoElement);

  source = { ...source, ready: true };
  renderer.__runScheduledFrame(48);
  assert.equal(renderer.__test.getLastUploadedSource(), imageElement);
  renderer.stopPreview();
});

test('videos bind a direct VideoTexture by default and static sources rebind the canvas', () => {
  const counters = { deleted: 0, textureSources: [] };
  const gl = makeMockGl(counters);
  const makeVideo = (tag, w, h, frames) => ({
    readyState: 4,
    paused: false,
    currentTime: 1,
    duration: 10,
    muted: true,
    videoWidth: w,
    videoHeight: h,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }),
    addEventListener() {},
    removeEventListener() {},
    requestVideoFrameCallback() { return 1; },
    cancelVideoFrameCallback() {},
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
  });
  const videoA = makeVideo('a', 3840, 3840, 31);
  let source = {
    kind: 'video', element: videoA, ready: true,
    paused: false, currentTime: 1, duration: 10, version: 'video-direct-1',
  };
  const renderer = loadRenderer({ gl });
  renderer.init(videoA, {
    getVisualSource: () => source,
    getPlaylist: () => [],
    getCurrentIndex: () => 0,
  });
  assert.equal(renderer.__test.getDebugFlags().vrtex, true);
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__runScheduledFrame(16);
  // Direct texture bound: native video dims, not the 2048 proxy canvas.
  assert.equal(renderer.__test.getSceneInfo().screen.mapSize.join(','), '3840,3840');
  assert.equal(renderer.__test.getLastUploadedSource(), videoA);
  assert.equal(renderer.getPreviewState().renderStats.videoUploads, 1);
  renderer.__runScheduledFrame(32);
  // Same decoded frame: no re-count.
  assert.equal(renderer.getPreviewState().renderStats.videoUploads, 1);

  // A fresh element rebinds a new direct texture once ready.
  const videoB = makeVideo('b', 1920, 1080, 12);
  source = {
    kind: 'video', element: videoB, ready: true,
    paused: false, currentTime: 0.5, duration: 10, version: 'video-direct-2',
  };
  renderer.onVideoChange();
  renderer.__runScheduledFrame(48);
  assert.equal(renderer.__test.getSceneInfo().screen.mapSize.join(','), '1920,1080');
  assert.equal(renderer.__test.getLastUploadedSource(), videoB);

  // Static cards fall back to the canvas proxy (map rebound to 2048 canvas).
  const imageElement = { complete: true, naturalWidth: 64 };
  source = {
    kind: 'image', element: imageElement, ready: true,
    paused: true, currentTime: 0, duration: 8, version: 'image-direct-1',
  };
  renderer.onVideoChange();
  renderer.__runScheduledFrame(64);
  assert.equal(renderer.__test.getSceneInfo().screen.mapSize.join(','), '2048,2048');
  renderer.stopPreview();
});

// The reels player swaps src on one element and sets the new layout at once:
// the old reel's last frame must not be split into eyes by the new layout.
test('a src swap on the same video element keeps the old layout until the new file has frames', () => {
  const counters = { deleted: 0, textureSources: [] };
  const gl = makeMockGl(counters);
  const element = {
    readyState: 4, paused: false, currentTime: 5, duration: 10, muted: true,
    videoWidth: 1080, videoHeight: 1920,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 10 }),
    addEventListener() {}, removeEventListener() {},
    requestVideoFrameCallback() { return 1; }, cancelVideoFrameCallback() {},
  };
  let source = {
    kind: 'video', element, ready: true, paused: false,
    currentTime: 5, duration: 10, version: 'mono.mp4', stereo: 'mono',
  };
  const renderer = loadRenderer({ gl });
  renderer.init(element, {
    getVisualSource: () => source,
    getPlaylist: () => [],
    getCurrentIndex: () => 0,
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__runScheduledFrame(16);
  assert.equal(renderer.__test.getStereoState().textureStereo, 'mono');

  element.readyState = 0;
  source = { ...source, ready: false, currentTime: 0, version: 'tb.mp4', stereo: 'tb' };
  renderer.onVideoChange();
  renderer.__runScheduledFrame(32);
  assert.equal(renderer.__test.getStereoState().textureStereo, 'mono',
    'the old frame keeps its mono layout while the new file loads');

  element.readyState = 4;
  element.videoWidth = 1920;
  element.videoHeight = 3840;
  source = { ...source, ready: true };
  renderer.__runScheduledFrame(48);
  assert.equal(renderer.__test.getStereoState().textureStereo, 'tb');
  assert.equal(renderer.__test.getSceneInfo().screen.mapSize.join(','), '1920,3840');
  // The new texture holds the current frame at once; waiting for the next
  // presented frame showed black.
  renderer.__test.initEyeTexturesForTest();
  assert.ok(counters.textureSources.includes(element), 'the rebound texture uploads the current frame');
  renderer.stopPreview();
});

test('session defaults are minimal with xrfull opt-out (v8.15 flash fix)', () => {
  const renderer = loadRenderer({});
  renderer.init(null, {});
  const flags = renderer.__test.getDebugFlags();
  assert.equal(flags.xrminimal, false);
  assert.equal(flags.xrfull, false);
  assert.equal(renderer.__test.setDebugFlags({ xrfull: true }).xrfull, true);
  assert.equal(renderer.__test.setDebugFlags({ xrfull: false }).xrfull, false);
});

test('startPreview honors caller options and rejects a missing canvas', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  assert.throws(() => renderer.startPreview(null), /canvas/i);

  const started = renderer.startPreview(makePreviewCanvas(gl), {
    cameraMode: 'orbit',
    stereo: true,
    showControls: false,
  });
  assert.equal(started.running, true);
  assert.equal(started.cameraMode, 'orbit');
  assert.equal(started.stereo, true);
  assert.equal(started.controlsVisible, false);
  renderer.stopPreview();
});

test('restarting preview after stop rebuilds textures instead of rendering black', () => {
  const gl = makeMockGl({ deleted: 0 });
  const videoElement = {
    readyState: 4,
    paused: false,
    currentTime: 1,
    duration: 10,
    muted: true,
    addEventListener() {},
    removeEventListener() {},
    requestVideoFrameCallback() { return 1; },
    cancelVideoFrameCallback() {},
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
  };
  const renderer = loadRenderer({ gl, search: '?vrtex=canvas' });
  renderer.init(videoElement, {
    getPlaylist: () => [],
    getCurrentIndex: () => 0,
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__runScheduledFrame(16);
  assert.equal(renderer.getPreviewState().renderStats.videoUploads, 1);
  assert.equal(renderer.getPreviewState().renderStats.reelDrawCalls, 1);
  renderer.stopPreview();

  // Second session must upload again (disposed textures are rebuilt).
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__runScheduledFrame(16);
  assert.equal(renderer.getPreviewState().running, true);
  assert.equal(renderer.getPreviewState().renderStats.videoUploads, 1);
  assert.equal(renderer.__test.getLastUploadedSource(), videoElement);
  renderer.stopPreview();
});

test('camera modes, curvature alias, controls toggle, and fullscreen resolve', async () => {  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));

  renderer.setPreviewCameraMode('orbit');
  assert.equal(renderer.getPreviewState().cameraMode, 'orbit');
  renderer.setPreviewCameraMode('headset');
  assert.equal(renderer.getPreviewState().cameraMode, 'headset');

  renderer.setCurvatureMode('curved');
  assert.equal(renderer.getCurvatureMode(), 'sq_curve');
  renderer.setCurvatureMode('dome');
  assert.equal(renderer.getCurvatureMode(), 'dome');

  assert.equal(renderer.getPreviewState().controlsVisible, true);
  renderer.toggleControls();
  assert.equal(renderer.getPreviewState().controlsVisible, false);
  renderer.toggleControls();
  assert.equal(renderer.getPreviewState().controlsVisible, true);

  renderer.resetPreview();
  assert.equal(renderer.getPreviewState().cameraMode, 'headset');

  const fullscreen = await renderer.requestPreviewFullscreen();
  assert.equal(fullscreen, true);
  assert.equal(typeof renderer.version, 'string');
  renderer.stopPreview();
});

test('scene graph exposes a textured curved screen for live inspection', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const info = renderer.__test.getSceneInfo();
  assert.equal(info.hasRenderer, true);
  assert.equal(info.hasScene, true);
  assert.equal(info.hasCamera, true);
  assert.ok(info.sceneChildren >= 5);
  assert.equal(info.screen.visible, true);
  // 48x48 Path A grid -> 49x49 vertices.
  assert.equal(info.screen.verts, 2401);
  assert.equal(info.screen.hasMap, true);
  assert.equal(info.controls.visible, true);
  assert.equal(info.earth.visible, false);
  renderer.setSceneMode('earth');
  assert.equal(renderer.__test.getSceneInfo().earth.visible, true);
  renderer.stopPreview();
});

test('mode switches gate scene membership from a single source of truth', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));

  let info = renderer.__test.getSceneInfo();
  assert.equal(info.earth.visible, false);
  assert.equal(info.screen.visible, true);
  assert.equal(info.controls.visible, true);

  renderer.setSceneMode('earth');
  info = renderer.__test.getSceneInfo();
  assert.equal(info.earth.visible, true);
  assert.equal(info.screen.visible, false);
  assert.equal(info.controls.visible, true);

  // Restarting the preview resets to the reels baseline (no stale globe).
  renderer.stopPreview();
  renderer.startPreview(makePreviewCanvas(gl));
  info = renderer.__test.getSceneInfo();
  assert.equal(info.earth.visible, false);
  assert.equal(info.screen.visible, true);
  renderer.stopPreview();
});

test('below-screen dock clears the curved screen with margin', () => {
  const renderer = loadRenderer();
  const pose = renderer.__test.computeDockPose({ x: 0, y: 1.6, z: 0 });
  // Dock center hangs below the 4.0 m default screen bottom edge
  // (1.52 − 2.0 − 0.08 = −0.56) at the default 2.24 m station, lowered by
  // half the height growth so the top edge stays where the legacy 0.82-wide
  // dock had it: 0.943 × 0.9 (DOCK_SCALE) wide, (1.27305 − 1.23) / 2.
  closeTo(pose.pos.y, -0.56 - (1.27305 - 1.23) / 2);
  assert.equal(pose.pos.z, -2.24);
  // Dock center sits below the screen bottom edge (y = −0.48).
  assert.ok(pose.pos.y < -0.48);
  // Faces a centered viewer: zero yaw, upward pitch, no roll component.
  closeTo(pose.yaw, 0);
  assert.ok(pose.pitch < -0.5 && pose.pitch > -1.0);
});

test('locked mode keeps UI room-fixed at the default screen spot', () => {
  const renderer = loadRenderer();
  const api = renderer.__test;
  // Legacy-exact: move the screen while locked — dock + panels stay at the
  // default spot, sized at DEFAULT_SCALE.
  api.setScreenState({ locked: true, pos: { x: 1, y: 1.5, z: -3 }, distance: 3.0 });
  const dock = api.computeDockPose({ x: 0, y: 1.6, z: 0 });
  closeTo(dock.pos.x, 0);
  // The dock sits at the open shell's 2.2 m radius, its bottom edge on the
  // top of the nav strip under the Explore panel: eye 1.52 - 0.15 drop -
  // 1.125 / 2 panel - 0.35 nav drop - half of the 0.16 * 3.3948 / 1.5 m strip.
  const navH = 0.16 * 3.3948 / 1.5;
  closeTo(dock.pos.y, 1.52 - 0.15 - 1.125 / 2 - 0.35 - navH / 2 + 1.27305 / 2);
  closeTo(dock.pos.z, -2.2);
  closeTo(dock.pitch, 0);
  const comments = api.getCommentsPanelLayout();
  const guide = api.getGuidePanelLayout();
  assert.ok(comments.center.x < 0, `comments LEFT of default spot: ${comments.center.x}`);
  assert.ok(guide.center.x > 0, `guide RIGHT of default spot: ${guide.center.x}`);
  closeTo(guide.center.x, (2 + guide.w / 2 + 1) * 1.15);
  closeTo(comments.center.x, -(2 + comments.w / 2 + 1));
  closeTo(comments.center.z, -1.94);
  // Unlocked at the moved pose: UI follows the screen instead.
  api.setScreenState({ locked: false });
  const dock2 = api.computeDockPose({ x: 1, y: 1.6, z: -2 });
  closeTo(dock2.pos.x, 1);
  // The larger-than-legacy dock keeps the legacy top edge and grows downward.
  closeTo(dock2.pos.y, 1.5 - 2.0 - 0.08 - (1.27305 - 1.23) / 2);
  closeTo(dock2.pos.z, -3);
});

test('bisection flags gate lock, overlay, guide, and glow', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  const api = renderer.__test;
  // NOTE: cross-realm objects fail deepStrictEqual on prototypes — compare
  // fields explicitly.
  const flagsOf = () => {
    const f = api.getDebugFlags();
    return [f.lock, f.overlay, f.guide, f.glow, f.dockfreeze, f.glowprobe, f.domoverlay];
  };
  assert.deepEqual(flagsOf(), [true, true, true, true, false, true, true]);
  api.setDebugFlags({ lock: false, overlay: false, guide: false, glow: false });
  assert.deepEqual(flagsOf(), [false, false, false, false, false, true, true]);
  api.setDebugFlags({ dockfreeze: true, glowprobe: false });
  assert.deepEqual(flagsOf(), [false, false, false, false, true, false, true]);
  // ?lock=0: the lock flag no longer applies face-following.
  api.setScreenState({ locked: true });
  assert.equal(api.lockApplies(), false);
  api.setScreenState({ locked: false });
  renderer.startPreview(makePreviewCanvas(gl));
  const info = renderer.__test.getSceneInfo();
  // Bisected-off subsystems never build meshes.
  assert.equal(info.overlay, undefined);
  assert.equal(info.guide, undefined);
  assert.equal(info.glow.visible, false);
  // Overlay refresh is a no-op with the flag off.
  assert.equal(api.refreshOverlayTexture(1000, true), false);
  renderer.stopPreview();
  api.setDebugFlags({ lock: true, overlay: true, guide: true, glow: true, dockfreeze: false, glowprobe: true, domoverlay: true });
  assert.deepEqual(flagsOf(), [true, true, true, true, false, true, true]);
  api.setScreenState({ locked: true });
  assert.equal(api.lockApplies(), true);
});

test('glow probe scales the video to 8x8 on the GPU, never draws the full frame (v8.28)', async () => {
  const gl = makeMockGl({ deleted: 0 });
  // Every 2d context records what is drawn into it and reads back pure red.
  const draws = [];
  const createElement = (kind) => {
    if (kind !== 'canvas') return null;
    const c = makePreviewCanvas(gl);
    const ctx = makeCanvas2dContext();
    ctx.drawImage = (src) => { draws.push(src); };
    ctx.getImageData = (x, y, w, h) => ({
      data: Uint8ClampedArray.from({ length: w * h * 4 }, (_, i) => (i % 4 === 0 || i % 4 === 3 ? 255 : 0)),
    });
    c.getContext = (k) => (k === '2d' ? ctx : gl);
    return c;
  };
  const bitmapCalls = [];
  const bitmaps = [];
  const createImageBitmap = (src, sx, sy, sw, sh, opts) => {
    const bmp = { closed: false, close() { this.closed = true; } };
    bitmapCalls.push({ src, sw, sh, opts });
    bitmaps.push(bmp);
    return Promise.resolve(bmp);
  };
  const video = { videoWidth: 3840, videoHeight: 3840, readyState: 4, paused: false, addEventListener() {}, removeEventListener() {} };
  const renderer = loadRenderer({ gl, createElement, globals: { createImageBitmap } });
  renderer.init(video, {
    getVisualSource: () => ({ kind: 'video', element: video, ready: true, paused: false, muted: true, currentTime: 1, duration: 2, version: 'v' }),
  });
  renderer.startPreview(makePreviewCanvas(gl));
  const before = renderer.__test.getSceneInfo().glow.color;
  renderer.__runScheduledFrame(200);
  await new Promise((r) => setImmediate(r));
  assert.equal(bitmapCalls.length, 1);
  assert.equal(bitmapCalls[0].src, video);
  assert.equal(bitmapCalls[0].sw, 3840);
  assert.equal(bitmapCalls[0].opts.resizeWidth, 8);
  assert.equal(bitmapCalls[0].opts.resizeHeight, 8);
  assert.ok(!draws.includes(video), 'the full video frame never goes through drawImage');
  assert.ok(draws.includes(bitmaps[0]), 'the 8x8 bitmap is read back');
  assert.equal(bitmaps[0].closed, true);
  for (let t = 216; t < 300; t += 16) renderer.__runScheduledFrame(t);
  const after = renderer.__test.getSceneInfo().glow.color;
  assert.ok(after[0] > before[0] && after[2] < before[2], 'glow steers toward the sampled red');

  // Stereo SBS samples the left eye only.
  renderer.setSourceStereo('sbs');
  renderer.__runScheduledFrame(400);
  await new Promise((r) => setImmediate(r));
  assert.equal(bitmapCalls.length, 2);
  assert.equal(bitmapCalls[1].sw, 1920);
  assert.equal(bitmapCalls[1].sh, 3840);
  renderer.stopPreview();
});

test('dockfreeze stops dock texture re-uploads after the first paint', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  const uploadsOf = () => renderer.getPreviewState().renderStats.dockUploads;
  renderer.__runScheduledFrame(0);
  assert.ok(uploadsOf() >= 1, 'first paint uploads');
  const painted = uploadsOf();
  api.setDebugFlags({ dockfreeze: true });
  renderer.__runScheduledFrame(200);
  renderer.__runScheduledFrame(400);
  assert.equal(uploadsOf(), painted, 'frozen: no further dock uploads');
  api.setDebugFlags({ dockfreeze: false });
  renderer.__runScheduledFrame(600);
  assert.equal(uploadsOf(), painted, 'unfrozen with nothing changed: dock stays as painted');
  renderer.showNotification('DOCK CHANGED');
  renderer.__runScheduledFrame(800);
  assert.ok(uploadsOf() > painted, 'unfrozen: uploads resume once the dock changes');
  renderer.stopPreview();
});

test('the 3D toggle repaints the dock, and an unchanged spatial state does not', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  const spatial = { on: true, available: true };
  renderer.init(null, { getSpatialState: () => spatial });
  renderer.startPreview(makePreviewCanvas(gl));
  const uploadsOf = () => renderer.getPreviewState().renderStats.dockUploads;
  renderer.__runScheduledFrame(0);
  const painted = uploadsOf();
  assert.ok(painted >= 1, 'first paint uploads');
  renderer.__runScheduledFrame(200);
  assert.equal(uploadsOf(), painted, 'same spatial state: dock stays as painted');
  spatial.on = false;
  renderer.__runScheduledFrame(400);
  assert.equal(uploadsOf(), painted + 1, 'toggled off: one repaint');
  spatial.available = false;
  renderer.__runScheduledFrame(600);
  assert.equal(uploadsOf(), painted + 2, 'a post without a spatial version: one repaint');
  renderer.stopPreview();
});

test('a playing reel repaints the dock for its seek thumb at most ~4 times a second', () => {
  const gl = makeMockGl({ deleted: 0 });
  let clock = 0;
  const renderer = loadRenderer({ gl, now: () => clock });
  const video = { videoWidth: 1080, videoHeight: 1920, readyState: 4, paused: false, addEventListener() {}, removeEventListener() {} };
  // A 20 s reel moves its thumb by more than 1/1024 on every 100 ms UI tick.
  const source = { kind: 'video', element: video, ready: true, paused: false, muted: true, currentTime: 0, duration: 20, version: 'v' };
  renderer.init(video, { getVisualSource: () => source });
  renderer.startPreview(makePreviewCanvas(gl));
  const uploadsOf = () => renderer.getPreviewState().renderStats.dockUploads;
  const tick = (dt = 0.1) => { clock += 100; source.currentTime += dt; renderer.__runScheduledFrame(clock); };
  tick(0);
  const start = uploadsOf();
  for (let i = 0; i < 20; i += 1) tick();
  const played = uploadsOf() - start;
  assert.ok(played >= 4, `the thumb still moves while playing: ${played}`);
  assert.ok(played <= 10, `2 s of playback repaints at most ~4/s plus the whole-second clock: ${played}`);

  // A jump within the same whole second, 100 ms after a paint, repaints at once.
  source.currentTime = 7.05;
  tick(0);
  const before = uploadsOf();
  source.currentTime = 7.65;
  tick(0);
  assert.equal(uploadsOf(), before + 1, 'a seek jump repaints on the next tick');
  tick();
  assert.equal(uploadsOf(), before + 1, 'playback 100 ms after a paint waits for the gate');

  // Paused: the thumb only moves on seeks, so every move repaints at once.
  source.paused = true;
  tick(0);
  const paused = uploadsOf();
  source.currentTime = 7.85;
  tick(0);
  assert.equal(uploadsOf(), paused + 1, 'a paused scrub repaints on the next tick');
  tick(0);
  assert.equal(uploadsOf(), paused + 1, 'nothing changed: no repaint');
  renderer.stopPreview();
});

test('transition counters attribute source changes, clears, and buffering', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl, search: '?vrtex=canvas' });
  const video = {
    paused: true, readyState: 1, currentTime: 0, duration: 10, muted: true,
    addEventListener() {}, removeEventListener() {},
  };
  renderer.init(video, {});
  const statsOf = () => renderer.getPreviewState().renderStats;
  renderer.onVideoChange();
  assert.equal(statsOf().transChanges, 1);
  assert.equal(statsOf().transClears, 1);
  // Not-ready video element: preview frames count buffering, not uploads.
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__runScheduledFrame(0);
  renderer.__runScheduledFrame(200);
  const stats = statsOf();
  assert.ok(stats.transNotReady >= 2, `buffering frames counted: ${stats.transNotReady}`);
  assert.equal(stats.videoUploads, 0);
  // Ready element uploads instead of waiting.
  video.readyState = 4;
  video.paused = false;
  renderer.__runScheduledFrame(400);
  assert.ok(statsOf().videoUploads >= 1, 'ready video uploads');
  renderer.stopPreview();
});

test('shared laser prefers the right hand', () => {
  const api = loadRenderer().__test;
  const left = { handedness: 'left' };
  const right = { handedness: 'right' };
  assert.equal(api.pickPointerSource([]), null);
  assert.equal(api.pickPointerSource([left]), left);
  assert.equal(api.pickPointerSource([left, right]), right);
  assert.equal(api.pickPointerSource([right, left]), right);
  assert.equal(api.pickPointerSource([right]), right);
});

test('shared laser prefers a visionOS pinch over the tracked hands', () => {
  const api = loadRenderer().__test;
  const left = { handedness: 'left', targetRayMode: 'tracked-pointer' };
  const right = { handedness: 'right', targetRayMode: 'tracked-pointer' };
  const pinch = { handedness: 'none', targetRayMode: 'transient-pointer' };
  assert.equal(api.pickPointerSource([left, right, pinch]), pinch);
});

function makeIdentityController(THREE) {
  return { matrixWorld: new THREE.Matrix4() };
}

function makeVideoMock(time = 1) {
  return {
    paused: false, readyState: 4, currentTime: time, duration: 10, muted: true,
    addEventListener() {}, removeEventListener() {},
  };
}

test('trigger clicks reuse the laser ray of the same hand', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  const toggles = [];
  renderer.init(makeVideoMock(), { onTogglePlay: () => toggles.push('play') });
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  const THREE = renderer.getThree();
  assert.equal(api.getScreenState().controlsVisible, true);
  // Stored sky ray on the right hand: a right trigger acts on empty space
  // (toggles UI only) even though a fresh ray would hit the screen.
  api.setActiveRay({ x: 0, y: 5, z: 0 }, { x: 0, y: 1, z: 0 }, 'right');
  api.fireVRSelect({ target: makeIdentityController(THREE), data: { handedness: 'right' } });
  assert.deepEqual(toggles, []);
  assert.equal(api.getScreenState().controlsVisible, false);
  // The other hand raycasts fresh from its own pose: identity controller at
  // the origin faces the screen center → toggles playback.
  api.fireVRSelect({ target: makeIdentityController(THREE), data: { handedness: 'left' } });
  assert.deepEqual(toggles, ['play']);
  assert.equal(api.getScreenState().controlsVisible, true);
  renderer.stopPreview();
});

test('laser beam ends at the surface, reticle floats just off it', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(makeVideoMock(), {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  // Gaze-parallel ray into the screen center.
  const ret = api.updateLaserPointer({ x: 0, y: 1.6, z: 0 }, { x: 0, y: 0, z: -1 });
  assert.equal(ret, -1); // screen hover, no dock button
  const info = api.getSceneInfo();
  const beam = info.pointer.beam;
  const rpos = info.reticle.pos;
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const len = (v) => Math.hypot(v[0], v[1], v[2]);
  const beamLen = len(sub(beam.end, beam.start));
  const retLen = len(sub(rpos, beam.start));
  assert.ok(beamLen > 1.5 && beamLen < 3.5, `beam reaches the screen: ${beamLen}`);
  // Reticle sits 0.02 m back along the ray — never buried in the surface.
  closeTo(beamLen - retLen, 0.02, 1e-4);
  // Collinear with the ray.
  const dir = sub(rpos, beam.start).map((c) => c / retLen);
  closeTo(Math.abs(dir[0]), 0, 1e-6);
  closeTo(Math.abs(dir[1]), 0, 1e-6);
  closeTo(dir[2], -1, 1e-6);
  // Always-on-top flags (legacy drew the laser last with depth off).
  assert.equal(info.pointer.depthTest, false);
  assert.equal(info.pointer.renderOrder, 999);
  assert.equal(info.reticle.depthTest, false);
  assert.equal(info.reticle.renderOrder, 1000);
  renderer.stopPreview();
});

test('laser is built and visible while preview runs', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__runScheduledFrame(16);
  assert.equal(renderer.__test.getSceneInfo().laser.visible, true);
  renderer.stopPreview();
});

test('earth carries a texture map, rim, label, and heat pins', () => {  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));

  // Equirect UV spot checks, standard convention (upstream verbatim):
  // Greenwich/lon 0 centers at u=0.5, dateline at the seam.
  const eq = renderer.__test.earthZoneUV(0, 0, 2048, 1024);
  closeTo(eq.x, 1024);
  closeTo(eq.y, 512);
  const pole = renderer.__test.earthZoneUV(90, -180, 2048, 1024);
  closeTo(pole.x, 0);
  closeTo(pole.y, 0);
  const tokyo = renderer.__test.earthZoneUV(35.67, 139.65, 2048, 1024);
  closeTo(tokyo.x, (139.65 + 180) / 360 * 2048);
  closeTo(tokyo.y, (90 - 35.67) / 180 * 1024);
  let info = renderer.__test.getSceneInfo();
  assert.equal(info.earthMap.hasTexture, true);
  // Seam compensation: texture shifted +0.25 so standard-equirect texels
  // (photo, painted zones) land on the matching geographic directions.
  assert.equal(info.earthMap.mapOffset, 0.25);
  // No deck cone: it read as a hemisphere-slicing panel in-headset.
  assert.equal(info.earthMap.hasRim, undefined);
  assert.equal(info.earthMap.hasLabel, true);
  assert.equal(info.earthMap.pinCount, 0);

  renderer.__test.setLocationActivity([
    { slug: 'hot', name: 'Hot', lat: 10, lon: 20, heat: 1 },
    { slug: 'warm', name: 'Warm', lat: -20, lon: -40, heat: 0.2 },
  ]);
  info = renderer.__test.getSceneInfo();
  assert.equal(info.earthMap.pinCount, 2);

  renderer.setSceneMode('earth');
  renderer.__runScheduledFrame(32);
  assert.ok(renderer.getPreviewState().renderStats.earthDrawCalls > 0);
  renderer.stopPreview();
});

test('selecting a zone with reels switches to the location playlist', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const selected = [];
  const renderer = loadRenderer({ gl });
  renderer.init(null, {
    onSelectLocation: (loc) => { selected.push(loc.slug); return true; },
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__test.setLocationActivity([
    { slug: 'tokyo-japan', name: 'Tokyo, Japan', lat: 35.67, lon: 139.65, heat: 0.9 },
  ]);
  renderer.setSceneMode('earth');
  await renderer.__test.selectEarthLocation(0);
  assert.deepEqual(selected, ['tokyo-japan']);
  // Accept returns to reels mode so the new playlist plays in-VR.
  assert.equal(renderer.getPreviewState().sceneMode, 'reels');
  assert.equal(renderer.__test.getSceneInfo().earth.visible, false);
  renderer.stopPreview();
});

test('the Earth control restores all locations while a location feed is active', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  const calls = [];
  let feedActive = true;
  renderer.init(null, {
    isLocationFeedActive: () => feedActive,
    onRestoreAllLocations: () => { calls.push('restore'); feedActive = false; return Promise.resolve(true); },
  });
  renderer.startPreview(makePreviewCanvas(gl));
  assert.equal(renderer.getPreviewState().sceneMode, 'reels');
  renderer.__test.executeControl('earth');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['restore']);
  // Restoring does not open the globe; the feed is whole again.
  assert.equal(renderer.getPreviewState().sceneMode, 'reels');
  // Feed no longer filtered: the same control now opens Earth.
  renderer.__test.executeControl('earth');
  assert.equal(renderer.getPreviewState().sceneMode, 'earth');
  assert.deepEqual(calls, ['restore']);
  renderer.stopPreview();
});

test('with a location feed active, Earth mode itself still closes back to reels', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  const calls = [];
  renderer.init(null, {
    isLocationFeedActive: () => true,
    onRestoreAllLocations: () => { calls.push('restore'); return Promise.resolve(true); },
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  renderer.__test.executeControl('earth');
  assert.equal(renderer.getPreviewState().sceneMode, 'reels');
  assert.deepEqual(calls, []);
  renderer.stopPreview();
});

test('a failing all-locations restore is contained and keeps the control usable', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const errors = [];
  const renderer = loadRenderer({
    gl,
    console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(' ')) },
  });
  let attempts = 0;
  renderer.init(null, {
    isLocationFeedActive: () => true,
    onRestoreAllLocations: () => { attempts += 1; throw new Error('feed offline'); },
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__test.executeControl('earth');
  renderer.__test.executeControl('earth');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /All locations restore failed/);
  assert.equal(renderer.getPreviewState().sceneMode, 'reels');
  renderer.stopPreview();
});

test('pack mode keeps the Earth control on the queue even if a location feed is flagged', async () => {
  const calls = [];
  const renderer = loadRenderer();
  renderer.init(null, {
    isPackMode: () => true,
    isLocationFeedActive: () => true,
    onRestoreAllLocations: () => { calls.push('restore'); },
    onTogglePackQueue: () => calls.push('queue'),
  });
  renderer.__test.executeControl('earth');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['queue']);
});

test('selecting a zone without reels stays on the globe', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {
    onSelectLocation: () => false,
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__test.setLocationActivity([
    { slug: 'nowhere', name: 'Nowhere', lat: 0, lon: 0, heat: 0.1 },
  ]);
  renderer.setSceneMode('earth');
  await renderer.__test.selectEarthLocation(0);
  assert.equal(renderer.getPreviewState().sceneMode, 'earth');
  assert.equal(renderer.__test.getSceneInfo().earth.visible, true);
  renderer.stopPreview();
});

test('dock UV hits resolve to the expected transport action', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {
    getVisualSource: () => ({
      kind: 'video',
      element: { readyState: 4 },
      ready: true,
      paused: false,
      muted: true,
      currentTime: 1,
      duration: 10,
      version: 'v1',
    }),
    isPackMode: () => false,
    getCurrentItemState: () => ({ available: true }),
  });
  renderer.startPreview(makePreviewCanvas(gl));
  // Play button on the 1024x384 dock canvas (x 364-436, y 60-132).
  const play = renderer.__test.controlIndexFromUV({ x: 400 / 1024, y: 1 - 116 / 384 });
  assert.ok(play >= 0);
  renderer.__test.executeControl('play');
  renderer.stopPreview();
});

test('pointer taps on the video screen toggle playback via raycast', () => {  const gl = makeMockGl({ deleted: 0 });
  const calls = [];
  const renderer = loadRenderer({ gl });
  const video = {
    paused: false,
    readyState: 4,
    currentTime: 1,
    duration: 10,
    muted: true,
    addEventListener() {},
    removeEventListener() {},
    requestVideoFrameCallback() { return 1; },
    cancelVideoFrameCallback() {},
  };
  renderer.init(video, {
    onTogglePlay: () => calls.push('toggle'),
    getPlaylist: () => [],
    getCurrentIndex: () => 0,
  });
  const canvas = makePreviewCanvas(gl);
  renderer.startPreview(canvas);
  renderer.__runScheduledFrame(16);

  // Hover the screen center: caches the head-ray, no crash.
  assert.equal(
    renderer.__test.firePreviewPointer('pointermove', { clientX: 480, clientY: 270, pointerId: 1, button: 0 }),
    true
  );
  // Tap (down + up, no drag) on the screen center toggles playback.
  assert.equal(
    renderer.__test.firePreviewPointer('pointerdown', { clientX: 480, clientY: 270, pointerId: 1, button: 0 }),
    true
  );
  assert.equal(
    renderer.__test.firePreviewPointer('pointerup', { clientX: 480, clientY: 270, pointerId: 1, button: 0 }),
    true
  );
  assert.deepEqual(calls, ['toggle']);
  // Wheel zoom path runs cleanly too.
  assert.equal(
    renderer.__test.firePreviewPointer('wheel', { deltaX: 0, deltaY: 120, preventDefault() {} }),
    true
  );
  renderer.stopPreview();
});

test('stopPreview resets to the reels baseline for the next route', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl), { cameraMode: 'orbit', stereo: true });
  renderer.setSceneMode('earth');
  assert.equal(renderer.getPreviewState().sceneMode, 'earth');
  renderer.stopPreview();
  const state = renderer.getPreviewState();
  assert.equal(state.running, false);
  assert.equal(state.sceneMode, 'reels');
  assert.equal(state.cameraMode, 'headset');
  assert.equal(state.stereo, false);
  assert.equal(state.controlsVisible, true);
});

test('enterVR without WebXR reports webxr-unavailable', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const errors = [];
  const renderer = loadRenderer({ gl });
  renderer.init(null, { onVRError: (reason) => errors.push(reason) });
  const session = await renderer.enterVR();
  assert.equal(session, null);
  assert.deepEqual(errors, ['webxr-unavailable']);
});

test('enterVR maps session rejection to a reason code and reports the error', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const errors = [];
  const reported = [];
  const renderer = loadRenderer({ gl, reportError: (error) => reported.push(error.message) });
  renderer.init(null, { onVRError: (reason) => errors.push(reason) });
  const xr = {
    async requestSession() { throw new Error('no headset'); },
  };
  const session = await renderer.enterVR({ xr });
  assert.equal(session, null);
  assert.deepEqual(errors, ['session-rejected']);
  assert.deepEqual(reported, ['no headset']);
  assert.equal(renderer.isPresenting(), false);
});

test('enterVR maps bind failure to a reason code and ends the session', async () => {  const gl = makeMockGl({ deleted: 0 });
  const errors = [];
  let ended = false;
  const renderer = loadRenderer({ gl });
  renderer.init(null, { onVRError: (reason) => errors.push(reason) });
  const xr = {
    async requestSession() {
      return { addEventListener() {}, end() { ended = true; } };
    },
  };
  const session = await renderer.enterVR({ xr });
  assert.equal(session, null);
  assert.deepEqual(errors, ['bind-failed']);
  assert.equal(ended, true);
  assert.equal(renderer.isPresenting(), false);
});

test('holographic classifier and heat style match upstream constants', () => {  const api = loadRenderer().__test;
  // Land: warm/continental tones; ocean: deep blue; bright ice counts land.
  assert.equal(api.classifyEarthPixel(120, 100, 40), 1);
  assert.equal(api.classifyEarthPixel(10, 30, 80), 0);
  assert.equal(api.classifyEarthPixel(250, 250, 250), 1);
  // Heat style: 4-stop fill + ring counts by threshold.
  // Thermal-bloom: rings encode STATE (not intensity); the bloom carries heat.
  const cold = api.earthHeatStyle(0.1, 0);
  assert.equal(cold.ringCount, 1, 'rest = one hairline contour');
  assert.equal(cold.stops.length, 5);
  const mid = api.earthHeatStyle(0.5, 1);
  assert.equal(mid.ringCount, 2);
  assert.equal(mid.ringDash, true, 'hover = dashed halo');
  assert.equal(mid.ringColor, '#9CF4FF');
  const hot = api.earthHeatStyle(0.9, 2);
  assert.equal(hot.ringCount, 2);
  assert.equal(hot.ringDash, false, 'selected = solid lock');
  assert.equal(hot.ringColor, '#FFFFFF');
  // One ramp: cool blue → amber → coral, white-hot core on the hottest.
  assert.equal(api.earthHeatRamp(0).hex, 0x40e6aa);
  assert.equal(api.earthHeatRamp(0.5).hex, 0xffc857);
  assert.equal(api.earthHeatRamp(1).hex, 0xff4d6d);
  const core = api.earthHeatRamp(1).core;
  assert.ok(core[0] > 250 && core[1] > 150 && core[2] > 150, 'hot core pushes toward white');
  assert.match(api.earthHeatStyle(1, 0).stops[1][1], /,0\.940\)$/, 'hot bloom is near-opaque at the core');
  const faint = Number(/,([\d.]+)\)$/.exec(api.earthHeatStyle(0, 0).stops[1][1])[1]);
  assert.ok(faint > 0.75, 'even the coolest zone stays clearly visible');
});

// Pointer pinned in WORLD space: after each pose change the hit's local
// direction is the inverse rotation of that fixed world direction — exactly
// what the live raycast reports.
// Through the mesh quaternion, so a pose with roll (a viewer-axis tilt) maps
// exactly too.
function qRot(q, v) {
  const tx = 2 * (q.y * v.z - q.z * v.y), ty = 2 * (q.z * v.x - q.x * v.z), tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}
function pointerLocal(api, world) {
  const q = api.getEarthState().quaternion;
  return qRot({ x: -q.x, y: -q.y, z: -q.z, w: q.w }, world);
}
function worldOf(api, local) {
  return qRot(api.getEarthState().quaternion, local);
}
const unit = (v) => { const l = Math.hypot(v.x, v.y, v.z); return { x: v.x / l, y: v.y / l, z: v.z / l }; };

test('grab-rotate keeps the grabbed point under the pointer on a single-axis sweep (true globe drag, no hold)', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: { x: 0, y: 0, z: 1 } });
  const stops = [{ x: 0.12, y: 0, z: 1 }, { x: 0.3, y: 0, z: 0.95 }, { x: 0.46, y: 0, z: 0.85 }, { x: 0.55, y: 0, z: 0.78 }]
    .map(unit);
  let grabbed = null;
  stops.forEach((world, i) => {
    const local = pointerLocal(api, world);
    if (i === 0) grabbed = local; // the point re-anchored on engage
    api.updateEarthDrag({ hit: true, local });
  });
  // The grabbed geographic point must now sit in the last pointer direction.
  const where = unit(worldOf(api, grabbed));
  const want = stops[stops.length - 1];
  const err = Math.acos(Math.max(-1, Math.min(1, where.x * want.x + where.y * want.y + where.z * want.z)));
  assert.ok(err < 0.02, `grab point drifted ${err} rad from the pointer`);
  assert.ok(Math.abs(api.getEarthState().yaw) > 0.1);
});

// Diagonal sweep in the full-globe view: the drag locks to whichever axis
// dominated when it engaged, and the other stays put for the whole drag.
function diagonalSweep(api, from, step) {
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: pointerLocal(api, unit(from)) });
  let grabbed = null;
  for (let i = 1; i <= 8; i++) {
    const local = pointerLocal(api, unit({ x: from.x + step.x * i, y: from.y + step.y * i, z: from.z }));
    if (i === 1) grabbed = local;
    api.updateEarthDrag({ hit: true, local });
  }
  return grabbed;
}

test('a mostly-horizontal diagonal drag on the full globe turns yaw only', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  diagonalSweep(api, { x: 0, y: 0, z: 1 }, { x: 0.07, y: 0.04, z: 0 });
  const state = api.getEarthState();
  assert.ok(Math.abs(state.yaw) > 0.1, 'yaw follows the drag');
  closeTo(state.pitch, 0, 1e-9);
});

test('a mostly-vertical diagonal drag on the full globe tilts only: the grabbed point moves straight up', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthPose(0.5, 0, { x: 0, y: 1.12, z: -1.3 });
  const grabbed = diagonalSweep(api, { x: 0, y: 0, z: 1 }, { x: 0.03, y: 0.07, z: 0 });
  const where = unit(worldOf(api, grabbed));
  assert.ok(where.y > 0.3, `grabbed point rose (${where.y})`);
  closeTo(where.x, unit({ x: 0.03, y: 0.07, z: 1 }).x, 1e-6); // no sideways travel
});

test('a vertical drag pressed high on the globe locks to pitch', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  diagonalSweep(api, { x: 0, y: 0.7, z: 0.7 }, { x: 0.005, y: -0.06, z: 0 });
  const state = api.getEarthState();
  closeTo(state.yaw, 0, 1e-9);
  assert.ok(Math.abs(state.pitch) > 0.1, 'pitch follows the drag');
});

test('each drag picks its own axis, and a flick coasts on that axis only', () => {
  let clock = 0;
  const { renderer, api } = topdownHarness({ now: () => clock });
  renderer.setReducedMotion(false);
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: { x: 0, y: 0, z: 1 } });
  for (let i = 1; i <= 6; i++) {
    clock += 16;
    api.updateEarthDrag({ hit: true, local: pointerLocal(api, unit({ x: i * 0.09, y: i * 0.03, z: 1 })) });
  }
  clock += 8; // released while still moving
  api.endEarthDrag('mouse', { hit: false, zoneIndex: -1, local: null });
  assert.ok(Math.abs(api.earthFlingState().yaw) > 0.05, 'yaw fling captured');
  assert.equal(api.earthFlingState().pitch, 0, 'no pitch momentum from a yaw drag');
  // Next drag goes vertical: it locks to pitch even though the last one was yaw.
  const pitch0 = api.getEarthState().pitch;
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: pointerLocal(api, { x: 0, y: 0, z: 1 }) });
  let grabbed = null;
  for (let i = 1; i <= 6; i++) {
    clock += 16;
    const local = pointerLocal(api, unit({ x: 0.01 * i, y: i * 0.08, z: 1 }));
    if (i === 1) grabbed = local;
    api.updateEarthDrag({ hit: true, local });
  }
  const where = unit(worldOf(api, grabbed));
  closeTo(where.x, unit({ x: 0.01, y: 0.08, z: 1 }).x, 1e-6); // tilts straight up, no sideways turn
  assert.ok(Math.abs(api.getEarthState().pitch - pitch0) > 0.1);
});

// Quest check 2026-12-16: switching axis meant letting go of the trigger. A
// pause mid-drag (pointer still ~150 ms) frees the lock; the next move picks
// the axis again, without a new press.
function pauseThenUpDrag(api, tick, pause) {
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: { x: 0, y: 0, z: 1 } });
  let last = null;
  for (let i = 1; i <= 5; i++) {
    tick(16);
    last = unit({ x: i * 0.06, y: 0, z: 1 });
    api.updateEarthDrag({ hit: true, local: pointerLocal(api, last) });
  }
  const before = api.earthEulerYXZ(api.getEarthState().quaternion);
  for (let i = 0; pause && i < 13; i++) {
    tick(16);
    api.updateEarthDrag({ hit: true, local: pointerLocal(api, last) });
  }
  for (let i = 1; i <= 5; i++) {
    tick(16);
    api.updateEarthDrag({ hit: true, local: pointerLocal(api, unit({ x: last.x, y: last.y + i * 0.06, z: last.z })) });
  }
  const after = api.earthEulerYXZ(api.getEarthState().quaternion);
  api.endEarthDrag('mouse', { hit: false, zoneIndex: -1, local: null });
  return { before, after };
}

test('full globe: a pause mid-drag lets the same drag switch from yaw to tilt', () => {
  let clock = 0;
  const { renderer, api } = topdownHarness({ now: () => clock });
  const tick = (ms) => { clock += ms; };
  // No pause: the up move is ignored (still yaw-locked).
  const kept = pauseThenUpDrag(api, tick, false);
  closeTo(kept.after.pitch, kept.before.pitch, 1e-9);
  // A pause first: the up move tilts the globe, and the yaw stays put.
  const switched = pauseThenUpDrag(api, tick, true);
  assert.ok(Math.abs(switched.after.pitch - switched.before.pitch) > 0.1,
    `tilted after the pause (${switched.before.pitch} -> ${switched.after.pitch})`);
  renderer.stopPreview();
});

// Quest bug 1 (2026-12-14): idle spin leaves the globe at any yaw, and the
// vertical lock only held at yaw 0. A vertical drag must tilt the globe about
// the viewer's horizontal axis whatever the yaw.
const EARTH_YAWS = [0, 1.0, 1.5, -1.5, Math.PI];

test('a vertical grab-drag tilts toward the viewer at any yaw: the point goes straight up, the pole never swings sideways', () => {
  const { renderer, api } = topdownHarness();
  for (const yaw0 of EARTH_YAWS) {
    api.setEarthPose(yaw0, 0, { x: 0, y: 1.12, z: -1.3 });
    const grabbed = diagonalSweep(api, { x: 0, y: 0, z: 1 }, { x: 0.03, y: 0.07, z: 0 });
    const where = unit(worldOf(api, grabbed));
    const pole = unit(worldOf(api, { x: 0, y: 1, z: 0 }));
    assert.ok(where.y > 0.3, `yaw ${yaw0}: grabbed point rose (${where.y})`);
    closeTo(where.x, unit({ x: 0.03, y: 0.07, z: 1 }).x, 1e-6); // no sideways travel
    closeTo(pole.x, 0, 1e-6); // the pole tips toward/away from the viewer only
    api.endEarthDrag('mouse', { hit: false, zoneIndex: -1, local: null });
  }
});

test('a horizontal grab-drag on a tilted globe stays a pure turn about the vertical', () => {
  const { renderer, api } = topdownHarness();
  for (const yaw0 of EARTH_YAWS) {
    api.setEarthPose(yaw0, 0, { x: 0, y: 1.12, z: -1.3 });
    diagonalSweep(api, { x: 0, y: 0, z: 1 }, { x: 0.01, y: 0.06, z: 0 }); // tilt first
    api.endEarthDrag('mouse', { hit: false, zoneIndex: -1, local: null });
    const before = api.earthEulerYXZ(api.getEarthState().quaternion);
    const grabbed = diagonalSweep(api, { x: 0, y: 0.1, z: 1 }, { x: 0.07, y: 0.02, z: 0 });
    const after = api.earthEulerYXZ(api.getEarthState().quaternion);
    const where = unit(worldOf(api, grabbed));
    closeTo(after.pitch, before.pitch, 1e-9);
    closeTo(after.roll, before.roll, 1e-9);
    closeTo(where.y, unit({ x: 0.07, y: 0.12, z: 1 }).y, 1e-6); // keeps its height
    assert.ok(Math.abs(after.yaw - before.yaw) > 0.1, `yaw ${yaw0}: yaw follows the drag`);
    api.endEarthDrag('mouse', { hit: false, zoneIndex: -1, local: null });
  }
});

test('a vertical flick coasts about the viewer axis only', () => {
  let clock = 0;
  const { renderer, api } = topdownHarness({ now: () => clock });
  renderer.setReducedMotion(false);
  api.setEarthPose(1.5, 0, { x: 0, y: 1.12, z: -1.3 });
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: pointerLocal(api, { x: 0, y: 0, z: 1 }) });
  for (let i = 1; i <= 6; i++) {
    clock += 16;
    api.updateEarthDrag({ hit: true, local: pointerLocal(api, unit({ x: i * 0.01, y: i * 0.08, z: 1 })) });
  }
  clock += 8; // released while still moving
  api.endEarthDrag('mouse', { hit: false, zoneIndex: -1, local: null });
  assert.equal(api.earthFlingState().yaw, 0, 'no yaw momentum from a vertical drag');
  assert.ok(Math.abs(api.earthFlingState().pitch) > 0.05, 'tilt fling captured');
  const tilt0 = unit(worldOf(api, { x: 0, y: 1, z: 0 }));
  api.advanceEarthSpin(1000);
  api.advanceEarthSpin(1100);
  const pole = unit(worldOf(api, { x: 0, y: 1, z: 0 }));
  closeTo(pole.x, 0, 1e-6);
  assert.ok(Math.abs(pole.z - tilt0.z) > 1e-4, 'it keeps tilting after release');
});

test('the twist of a viewer tilt is kept at globe scale, and a tap-zoom still lands the focus on the view axis', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthPose(1.5, 0, { x: 0, y: 1.12, z: -1.3 });
  diagonalSweep(api, { x: 0, y: 0, z: 1 }, { x: 0.01, y: 0.06, z: 0 });
  api.endEarthDrag('mouse', { hit: false, zoneIndex: -1, local: null });
  const held = api.getEarthState().quaternion;
  assert.ok(Math.abs(api.earthEulerYXZ(held).roll) > 0.05, 'the tilt needs a twist at this yaw');
  for (let t = 0; t <= 2000; t += 16) api.advanceEarthZoom(t);
  const q = api.getEarthState().quaternion;
  for (const k of ['x', 'y', 'z', 'w']) closeTo(q[k], held[k], 1e-9); // no untwist after release
  // Zoom easing still owns the twist: the tap-zoom lands on the view axis.
  const C = api.earthZoomConstants();
  api.zoomEarthTo(35.67, 139.65, C.city);
  for (let t = 100000; t <= 102000; t += 16) api.advanceEarthZoom(t); // ease out the twist
  const s = api.getEarthState();
  closeTo(api.earthEulerYXZ(s.quaternion).roll, 0, 1e-3);
  const focusDir = unit(qRot(s.quaternion, api.locationToUnit(35.67, 139.65)));
  const head = api.getCamera().position;
  const toHead = unit({ x: head.x - s.center.x, y: head.y - s.center.y, z: head.z - s.center.z });
  assert.ok(focusDir.x * toHead.x + focusDir.y * toHead.y + focusDir.z * toHead.z > 0.999, 'focus faces the head');
});

test('a drag engages the moment the pointer leaves tap tolerance, without jumping', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: { x: 0, y: 0, z: 1 } });
  api.updateEarthDrag({ hit: true, local: unit({ x: 0.02, y: 0.01, z: 1 }) }); // inside tolerance
  assert.equal(api.getEarthState().yaw, 0);
  api.updateEarthDrag({ hit: true, local: unit({ x: 0.2, y: 0.05, z: 1 }) }); // leaves tolerance: re-anchor, no jump
  closeTo(api.getEarthState().yaw, 0, 1e-6);
  closeTo(api.getEarthState().pitch, 0, 1e-6);
  api.updateEarthDrag({ hit: true, local: pointerLocal(api, unit({ x: 0.35, y: 0.05, z: 1 })) });
  assert.ok(Math.abs(api.getEarthState().yaw) > 0.05, 'now it follows');
});

test('pitch clamps at ±1.2 no matter how far a drag travels', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: { x: 0, y: 0, z: 1 } });
  for (let i = 1; i <= 12; i++) {
    const world = unit({ x: 0, y: Math.sin(i * 0.13), z: Math.cos(i * 0.13) });
    api.updateEarthDrag({ hit: true, local: pointerLocal(api, world) });
  }
  api.endEarthDrag('mouse', { hit: false, zoneIndex: -1, local: null });
  assert.ok(Math.abs(api.getEarthState().pitch) <= 1.2 + 1e-9);
});

test('releasing mid-sweep flings the globe; it coasts, decays to rest, and a new grab catches it', () => {
  let clock = 0;
  const { renderer, api } = topdownHarness({ now: () => clock });
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  renderer.setReducedMotion(false);
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: { x: 0, y: 0, z: 1 } });
  for (let i = 1; i <= 6; i++) {
    clock += 16; // ~60 Hz pointer events
    api.updateEarthDrag({ hit: true, local: pointerLocal(api, unit({ x: i * 0.09, y: 0, z: 1 })) });
  }
  clock += 8; // released while still moving
  api.endEarthDrag('mouse', { hit: false, zoneIndex: -1, local: null });
  const fling = api.earthFlingState();
  assert.ok(Math.abs(fling.yaw) > 0.05, `fling velocity captured, got ${fling.yaw}`);
  assert.equal(api.earthSpinHoldReason(), 'coasting');
  const yaw0 = api.getEarthState().yaw;
  api.advanceEarthSpin(1000);
  api.advanceEarthSpin(1100);
  const yaw1 = api.getEarthState().yaw;
  assert.ok(Math.abs(yaw1 - yaw0) > 1e-4, 'it keeps turning after release');
  for (let t = 1200; t <= 6000; t += 100) api.advanceEarthSpin(t);
  assert.equal(api.earthFlingState().yaw, 0, 'momentum decays fully');
  // Catch: a fresh press zeroes any remaining motion immediately.
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: { x: 0, y: 0, z: 1 } });
  assert.equal(api.earthFlingState().yaw, 0);
  assert.equal(api.earthSpinHoldReason(), 'dragging');
});

test('a deliberate stop before release does not fling', () => {
  let clock = 0;
  const { renderer, api } = topdownHarness({ now: () => clock });
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: { x: 0, y: 0, z: 1 } });
  for (let i = 1; i <= 4; i++) {
    clock += 16;
    api.updateEarthDrag({ hit: true, local: pointerLocal(api, unit({ x: i * 0.09, y: 0, z: 1 })) });
  }
  clock += 140; // hold still past the 60 ms release window
  api.endEarthDrag('mouse', { hit: false, zoneIndex: -1, local: null });
  assert.equal(api.earthFlingState().yaw, 0);
});

test('earth entry pauses playback and return resumes via handshake', () => {
  const gl = makeMockGl({ deleted: 0 });
  const calls = [];
  const video = {
    paused: false,
    readyState: 4,
    currentTime: 2,
    duration: 12,
    muted: true,
    addEventListener() {},
    removeEventListener() {},
    requestVideoFrameCallback() { return 1; },
    cancelVideoFrameCallback() {},
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
  };
  const renderer = loadRenderer({ gl });
  renderer.init(video, {
    onEarthOpen: (wasPlaying) => calls.push(['open', wasPlaying]),
    onEarthClose: (resume) => calls.push(['close', resume]),
    getPlaylist: () => [],
    getCurrentIndex: () => 0,
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  assert.equal(video.paused, true);
  assert.deepEqual(calls, [['open', true]]);
  renderer.setSceneMode('reels');
  assert.deepEqual(calls, [['open', true], ['close', true]]);
  renderer.stopPreview();
});

test('pack mode refuses earth scene', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, { isPackMode: () => true });
  renderer.startPreview(makePreviewCanvas(gl));
  assert.equal(renderer.setSceneMode('earth'), 'reels');
  assert.equal(renderer.getPreviewState().sceneMode, 'reels');
  renderer.stopPreview();
});

test('earth-station dock floats before and below the globe', () => {
  const renderer = loadRenderer();
  const api = renderer.__test;
  const head = { x: 0, y: 1.6, z: 0 };
  const pose = api.computeDockPose(head, 'earth');
  assert.deepEqual([pose.pos.x, pose.pos.y, pose.pos.z], [0, 0.20, -0.85]);
  // Below the globe bottom edge (1.12 - 0.676 = 0.444).
  assert.ok(pose.pos.y < 0.444);
  // Tilt-aware clearance: the tilted top-edge center must clear the
  // sphere with margin (regression: the old station clipped there).
  const topY = pose.pos.y + 0.3 * Math.cos(pose.pitch);
  const topZ = pose.pos.z + 0.3 * Math.sin(pose.pitch);
  const topDist = Math.hypot(topY - 1.12, topZ - (-1.3));
  assert.ok(topDist > 0.726, `tilted top edge clears globe by ${topDist}`);
  // Sightlines from the head to all four dock corners clear the globe.
  const center = { x: 0, y: 1.12, z: -1.3 };
  const corners = [
    { x: -0.8, y: -0.1, z: -0.85 },
    { x: 0.8, y: -0.1, z: -0.85 },
    { x: -0.8, y: 0.5, z: -0.85 },
    { x: 0.8, y: 0.5, z: -0.85 },
  ];
  for (const c of corners) {
    const dx = c.x - head.x, dy = c.y - head.y, dz = c.z - head.z;
    const ex = center.x - head.x, ey = center.y - head.y, ez = center.z - head.z;
    const segLen2 = dx * dx + dy * dy + dz * dz;
    const t = Math.max(0, Math.min(1, (ex * dx + ey * dy + ez * dz) / segLen2));
    const dist = Math.hypot(ex - t * dx, ey - t * dy, ez - t * dz);
    assert.ok(dist > 0.676, `corner (${c.x},${c.y}) clears globe by ${dist}`);
  }
});

test('engine reports a parseable version stamp for stale-client checks', () => {
  const renderer = loadRenderer();
  assert.ok(/^v\d+\.\d+-/.test(renderer.version), `version: ${renderer.version}`);
});

test('shouldAttemptXR gates emulator attempts without blocking localhost', () => {
  const api = loadRenderer().__test;
  assert.equal(api.shouldAttemptXR({ isSupported: true, hostname: 'example.com' }), true);
  assert.equal(api.shouldAttemptXR({ isSupported: false, hostname: 'localhost' }), true);
  assert.equal(api.shouldAttemptXR({ isSupported: false, hostname: '127.0.0.1' }), true);
  assert.equal(api.shouldAttemptXR({ isSupported: false, hostname: 'example.com' }), false);
  assert.equal(api.shouldAttemptXR({ isSupported: false, hostname: 'example.com', forceXR: true }), true);
  assert.equal(api.shouldAttemptXR({}), false);
});

test('session rejection leaves a running preview untouched (fail-fast)', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const errors = [];
  const renderer = loadRenderer({ gl });
  renderer.init(null, { onVRError: (reason) => errors.push(reason) });
  const canvas = makePreviewCanvas(gl);
  renderer.startPreview(canvas);
  assert.equal(renderer.isPreviewRunning(), true);
  const xr = {
    async requestSession() { throw new Error('no headset'); },
  };
  const session = await renderer.enterVR({ xr });
  assert.equal(session, null);
  assert.deepEqual(errors, ['session-rejected']);
  assert.equal(renderer.isPreviewRunning(), true);
  assert.equal(renderer.getPreviewState().sceneMode, 'reels');
  assert.equal(renderer.__test.hasPreviewResume(), false);
  renderer.stopPreview();
});

test('bind failure tears down then restores the preview', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const errors = [];
  let ended = false;
  const renderer = loadRenderer({ gl });
  renderer.init(null, { onVRError: (reason) => errors.push(reason) });
  const canvas = makePreviewCanvas(gl);
  renderer.startPreview(canvas);
  const xr = {
    async requestSession() {
      return { addEventListener() {}, end() { ended = true; } };
    },
  };
  const session = await renderer.enterVR({ xr });
  assert.equal(session, null);
  assert.deepEqual(errors, ['bind-failed']);
  assert.equal(ended, true);
  assert.equal(renderer.isPresenting(), false);
  // Preview was torn down for the attempt, then restored from snapshot.
  assert.equal(renderer.isPreviewRunning(), true);
  assert.equal(renderer.getPreviewState().sceneMode, 'reels');
  assert.equal(renderer.__test.hasPreviewResume(), false);
  renderer.stopPreview();
});

test('xrCompatible outcome is recorded for diagnostics', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  assert.equal(renderer.__test.getXrCompatStatus(), 'unknown');
  const xr = {
    async requestSession() {
      return { addEventListener() {}, end() {} };
    },
  };
  await renderer.enterVR({ xr });
  // Mock GL's proxy answers every prop with a noop, so makeXRCompatible
  // "exists" and resolves: recorded as made-compatible. Real browsers
  // without the API record compatible; failures record failed:*.
  const compat = renderer.__test.getXrCompatStatus();
  assert.ok(compat === 'compatible' || compat === 'made-compatible', `compat: ${compat}`);
  const info = renderer.__test.getSceneInfo();
  assert.equal(info.xr.presenting, false);
  assert.equal(info.xr.compat, compat);
  assert.equal(renderer.getPreviewState().xrCompat, compat);
});

// A session the real three.js XR manager accepts. Like a real runtime,
// end() never fires 'end' synchronously: tests fire it via session.fire('end').
function makeLiveXrSession(extra = {}) {
  const listeners = {};
  const session = {
    ended: 0,
    renderState: {},
    inputSources: [],
    environmentBlendMode: 'opaque',
    enabledFeatures: [],
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    fire(type, detail = {}) { (listeners[type] || []).slice().forEach((fn) => fn({ type, ...detail })); },
    updateRenderState() {},
    requestReferenceSpace: async () => ({}),
    requestAnimationFrame(fn) { this.onFrame = fn; return 1; },
    cancelAnimationFrame() {},
    end() { this.ended += 1; return Promise.resolve(); },
    ...extra,
  };
  return session;
}

async function enterLiveSession(options = {}, sessionExtra = {}) {
  const gl = makeMockGl({ deleted: 0 });
  const log = [];
  const classes = { add: (c) => log.push('class+' + c), remove: (c) => log.push('class-' + c) };
  const renderer = loadRenderer({
    gl,
    globals: { XRWebGLLayer: class {
      constructor() { this.framebuffer = null; }
      getViewport() { return { x: 0, y: 0, width: 1, height: 1 }; }
    } },
    ...options,
  });
  renderer.init(null, { onExitVR: () => log.push('onExitVR'), onVRError: (r) => log.push('error ' + r) });
  const session = makeLiveXrSession(sessionExtra);
  await renderer.enterVR({ xr: { requestSession: async () => session } });
  return { renderer, session, log, classes };
}

test('fix27: the first VR entry shows the dock and guide once (localStorage flag)', async () => {
  const store = {};
  const localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
  const XRWebGLLayer = class { constructor() { this.framebuffer = null; } };
  const first = await enterLiveSession({ globals: { XRWebGLLayer, localStorage } });
  assert.equal(first.renderer.__test.getScreenState().controlsVisible, true, 'first entry shows the guide');
  assert.equal(store.echo_vr_guide_seen_v1, '1');
  const second = await enterLiveSession({ globals: { XRWebGLLayer, localStorage } });
  assert.equal(second.renderer.__test.getScreenState().controlsVisible, false, 'later entries start hidden');
});

// Since r187 three.js puts the XR camera on the left eye, not between the eyes.
test('in VR the head position is the midpoint of the two eyes', async () => {
  let xrFrame = null;
  const { renderer, session } = await enterLiveSession({}, { requestAnimationFrame: (cb) => { xrFrame = cb; return 1; } });
  const eyeView = (eye, x, z) => ({
    eye,
    transform: { matrix: [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, x, 1.7, z, 1] }, // head turned 90°
    projectionMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1.002, -1, 0, 0, -0.2002, 0],
  });
  const pose = {
    transform: { position: { x: 0.5, y: 1.7, z: -0.2 } },
    views: [eyeView('left', 0.5, -0.168), eyeView('right', 0.5, -0.232)],
  };
  xrFrame(16, { session, getViewerPose: () => pose });
  const head = renderer.__test.getHeadPosition();
  closeTo(head.x, 0.5);
  closeTo(head.y, 1.7);
  closeTo(head.z, -0.2);
});

test('locked UI takes the eye height from the first XR viewer pose, not the default camera', async () => {
  const { renderer } = await enterLiveSession();
  const api = renderer.__test;
  // The shell-anchored layout (no ground globe to stand the dock on).
  api.groundGlobeState().globe.mesh.visible = false;
  // Before a pose arrives the camera still sits at its default 1.6 m; the
  // dock must not latch onto that.
  const before = api.computeDockPose({ x: 0, y: 1.6, z: 0 }).pos.y;
  api.captureSessionEye({ getViewerPose: () => null });
  closeTo(api.computeDockPose({ x: 0, y: 1.6, z: 0 }).pos.y, before);
  api.captureSessionEye({ getViewerPose: () => ({ transform: { position: { x: 0, y: 0.9, z: 0 } } }) });
  closeTo(api.computeDockPose({ x: 0, y: 0.9, z: 0 }).pos.y, before - (1.52 - 0.9));
  // Captured once per session.
  api.captureSessionEye({ getViewerPose: () => ({ transform: { position: { x: 0, y: 1.7, z: 0 } } }) });
  closeTo(api.computeDockPose({ x: 0, y: 1.7, z: 0 }).pos.y, before - (1.52 - 0.9));
});

// Input as visionOS sends it: a pinch is a source that exists only while the fingers
// are closed, and granted hand tracking puts two silent hand sources in front of it.
const POINT_UP = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 1.6, 0, 1];
function rayMatrix(from, to) {
  const len = Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
  const z = { x: (from.x - to.x) / len, y: (from.y - to.y) / len, z: (from.z - to.z) / len };
  const flat = Math.hypot(z.x, z.z);
  const x = { x: z.z / flat, y: 0, z: -z.x / flat };
  const y = { x: z.y * x.z - z.z * x.y, y: z.z * x.x - z.x * x.z, z: z.x * x.y - z.y * x.x };
  return [x.x, x.y, x.z, 0, y.x, y.y, y.z, 0, z.x, z.y, z.z, 0, from.x, from.y, from.z, 1];
}
function makeVisionInput(renderer, session) {
  const head = {
    matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1.6, 0, 1],
    position: { x: 0, y: 1.6, z: 0 },
  };
  const view = { transform: head, projectionMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.2, 0] };
  const frame = {
    session,
    getViewerPose: () => ({ transform: head, views: [view] }),
    getPose: (space) => {
      const m = space.matrix;
      return { transform: { matrix: m, position: { x: m[12], y: m[13], z: m[14] }, orientation: { x: 0, y: 0, z: 0, w: 1 } } };
    },
  };
  const source = (handedness, targetRayMode, matrix) => ({ handedness, targetRayMode, targetRaySpace: { matrix }, profiles: [] });
  const add = (added) => {
    session.inputSources.push(...added);
    session.fire('inputsourceschange', { added, removed: [] });
  };
  let time = 0;
  const tick = () => { time += 16; session.onFrame(time, frame); };
  tick();
  return {
    addHands(matrix) {
      add([source('left', 'tracked-pointer', matrix), source('right', 'tracked-pointer', matrix)]);
      tick();
    },
    // A Quest hand or controller stays in the list and carries a gamepad.
    press(extra, matrix, release) {
      const inputSource = { ...source('right', 'tracked-pointer', matrix), gamepad: { axes: [0, 0, 0, 0], buttons: [{}] }, ...extra };
      add([inputSource]);
      tick();
      session.fire('selectstart', { inputSource, frame });
      inputSource.targetRaySpace.matrix = release;
      tick();
      session.fire('select', { inputSource, frame });
      session.fire('selectend', { inputSource, frame });
    },
    pinch(matrix, release = matrix) {
      const inputSource = { ...source('none', 'transient-pointer', matrix), gamepad: { axes: [0, 0, 0, 0], buttons: [{}] } };
      add([inputSource]);
      session.fire('selectstart', { inputSource, frame });
      inputSource.targetRaySpace.matrix = release;
      tick();
      session.fire('select', { inputSource, frame });
      session.fire('selectend', { inputSource, frame });
      session.inputSources.splice(session.inputSources.indexOf(inputSource), 1);
      session.fire('inputsourceschange', { added: [], removed: [inputSource] });
      tick();
    },
  };
}

for (const hands of [false, true]) {
  test(`a visionOS pinch on the picture toggles playback with hand tracking ${hands ? 'on' : 'off'}`, async () => {
    const { renderer, session } = await enterLiveSession();
    const calls = [];
    renderer.init(makeVideoMock(), { onTogglePlay: () => calls.push('play') });
    const input = makeVisionInput(renderer, session);
    if (hands) input.addHands(POINT_UP);
    const eye = { x: 0, y: 1.6, z: 0 };
    input.pinch(rayMatrix(eye, renderer.__test.getScreenState().pos));
    assert.deepEqual(calls, ['play']);
  });
}

// Explore open in a live session; aim(u, v, deg) points at the main panel, deg higher.
async function enterExplore() {
  const { renderer, session } = await enterLiveSession({ withShell: true });
  const videos = Array.from({ length: 12 }, (_, i) => ({ post_id: 'p' + i, path: '/v/' + i }));
  const started = [];
  renderer.init(null, {
    shellRequest: () => Promise.resolve({ videos }),
    onShellPlayFeed: (feed) => { started.push(feed.startIndex); return true; },
  });
  const main = renderer.__test.getScene().children.find((m) => m.geometry && m.geometry.parameters && m.geometry.parameters.height === 1.125);
  const aim = (u, v, deg = 0) => {
    main.updateMatrixWorld(true);
    const p = main.localToWorld(main.position.clone().set((u - 0.5) * main.geometry.parameters.width, (0.5 - v) * 1.125, 0));
    p.y += Math.tan(deg * Math.PI / 180) * Math.hypot(p.x, p.z);
    return rayMatrix({ x: 0, y: 1.6, z: 0 }, p);
  };
  return { renderer, started, aim, input: makeVisionInput(renderer, session), session };
}

for (const hands of [false, true]) {
  test(`every visionOS pinch on an Explore tile lands with hand tracking ${hands ? 'on' : 'off'}`, async () => {
    const { renderer, session, started, aim, input } = await enterExplore();
    for (const v of [0.45, 0.8, 0.45]) {
      renderer.shell.open('/explore');
      await new Promise((r) => setTimeout(r, 0));
      if (hands && !session.inputSources.length) input.addHands(aim(0.5, 0.95));
      input.pinch(aim(0.3, v));
    }
    assert.equal(started.length, 3, `tiles opened: ${started}`);
  });
}

// Closing the fingers moves a hand's ray, so a hand gets more room than a trigger
// before a press on a panel turns into a scroll.
for (const [name, press, deg, opens] of [
  ['a Quest hand that shakes 1 degree', (input, a, b) => input.press({ hand: {} }, a, b), 1, true],
  ['a visionOS pinch that shakes 1 degree', (input, a, b) => input.pinch(a, b), 1, true],
  ['a Quest hand that moves 4 degrees', (input, a, b) => input.press({ hand: {} }, a, b), 4, false],
  ['a visionOS pinch that moves 4 degrees', (input, a, b) => input.pinch(a, b), 4, false],
  ['a controller that moves 1 degree', (input, a, b) => input.press({}, a, b), 1, false],
]) {
  test(`${name} ${opens ? 'opens the Explore tile' : 'scrolls Explore instead of opening a tile'}`, async () => {
    const { renderer, started, aim, input } = await enterExplore();
    renderer.shell.open('/explore');
    await new Promise((r) => setTimeout(r, 0));
    press(input, aim(0.3, 0.45), aim(0.3, 0.45, deg));
    assert.equal(started.length, opens ? 1 : 0);
  });
}

for (const [name, press] of [
  ['Quest hand pinch-drag', (input, a, b) => input.press({ hand: {} }, a, b)],
  ['visionOS pinch-drag', (input, a, b) => input.pinch(a, b)],
  ['visionOS pinch-drag with hand tracking on', (input, a, b) => { input.addHands(POINT_UP); input.pinch(a, b); }],
]) {
  test(`a ${name} scrolls the comments`, async () => {
    const { renderer, session } = await enterLiveSession();
    const comments = Array.from({ length: 20 }, (_, i) => ({ id: 'c' + i, author_name: 'ann', text: 'hi', timestamp: i }));
    renderer.init(makeVideoMock(), { getComments: () => comments });
    const api = renderer.__test;
    api.toggleCommentsPanel();
    const input = makeVisionInput(renderer, session);
    api.refreshPanelScrollBounds(comments);
    const { center } = api.getCommentsPanelLayout();
    const aim = (dy) => rayMatrix({ x: 0, y: 1.6, z: 0 }, { x: center.x, y: center.y + dy, z: center.z });
    press(input, aim(-0.2), aim(0.1));
    assert.ok(api.getScreenState().cPanelScrollY > 0, 'the list follows the pinch');
  });
}

test('exitVR resolves immediately when no session is active', async () => {
  const renderer = loadRenderer({ gl: makeMockGl({ deleted: 0 }) });
  renderer.init(null, {});
  const result = renderer.exitVR();
  assert.ok(result && typeof result.then === 'function', 'always returns a promise');
  await result;
  assert.equal(renderer.isPresenting(), false);
});

test('await exitVR() resolves only after the session end handler ran', async () => {
  const { renderer, session, log } = await enterLiveSession();
  assert.equal(renderer.isPresenting(), true, 'precondition: live session bound');
  assert.deepEqual(log.filter((e) => e.startsWith('error')), []);

  let settled = false;
  const exiting = renderer.exitVR().then(() => { settled = true; log.push('exitVR resolved'); });
  assert.equal(session.ended, 1, 'session.end() requested once');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled, false, 'end() returning is not enough: waits for the end event');
  assert.equal(log.includes('onExitVR'), false);

  session.fire('end');
  await exiting;
  assert.ok(log.indexOf('onExitVR') !== -1 && log.indexOf('onExitVR') < log.indexOf('exitVR resolved'),
    'onExitVR (3D → mono source swap) runs before the awaiter continues: ' + log.join(', '));
  assert.equal(renderer.isPresenting(), false);
});

test('exitVR waits for the end event even when it fires after end() resolved', async () => {
  const { renderer, session, log } = await enterLiveSession();
  let settled = false;
  const exiting = renderer.exitVR().then(() => { settled = true; });
  await session.end(); // a runtime resolving end() ahead of the event
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(settled, false);
  session.fire('end');
  await exiting;
  assert.equal(settled, true);
  assert.equal(log.filter((e) => e === 'onExitVR').length, 1);
});

test('concurrent exitVR calls share one end request and one wait', async () => {
  const { renderer, session } = await enterLiveSession();
  const first = renderer.exitVR();
  const second = renderer.exitVR();
  assert.equal(session.ended, 1, 'end() not issued twice');
  session.fire('end');
  await Promise.all([first, second]);
  // After the session is gone a fresh call is a no-op that resolves at once.
  await renderer.exitVR();
  assert.equal(session.ended, 1);
});

test('exitVR resolves when end() throws (session already ended)', async () => {
  const { renderer } = await enterLiveSession({}, { end() { throw new Error('InvalidStateError'); } });
  await renderer.exitVR();
  assert.equal(renderer.isPresenting(), false);
});

test('exitVR resolves when end() rejects', async () => {
  const { renderer } = await enterLiveSession({}, { end() { return Promise.reject(new Error('already ended')); } });
  await renderer.exitVR();
});

test('exitVR times out if the runtime never fires end, and a later session exits normally', async () => {
  const timers = [];
  const { renderer, session } = await enterLiveSession({
    globals: {
      XRWebGLLayer: class { constructor() { this.framebuffer = null; } },
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimeout: () => {},
    },
  });
  let settled = false;
  const exiting = renderer.exitVR().then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  const guard = timers.find((t) => t.ms >= 1000 && t.ms <= 5000);
  assert.ok(guard, 'a bounded fallback timer guards a missing end event');
  guard.fn();
  await exiting;
  assert.equal(settled, true);
  assert.equal(session.ended, 1);
  // Stale pending state must not leak into the next exit.
  await renderer.exitVR();
});

test('reels.html localhost gate attempts instead of blocking', () => {  const html = readFileSync(new URL('../../ui/assets/reels.html', import.meta.url), 'utf8');
  assert.ok(html.includes('TRYING EMULATED SESSION'), 'emulator attempt flash present');
  assert.ok(html.includes('forceXR=1'), '?forceXR=1 override present');
  assert.ok(html.includes('attemptXR'), 'attempt flag gates the session call');
  assert.ok(!html.includes("showFlash('INSTALL WEBXR EMULATOR"), 'old localhost block removed');
});

test('preview ray seam hits the globe and misses the sky', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  const canvas = makePreviewCanvas(gl);
  renderer.startPreview(canvas);
  renderer.__runScheduledFrame(16);
  // Canvas center ray fires forward into the scene.
  const center = renderer.__test.previewRayFor(480, 270);
  assert.ok(center, 'center ray exists');
  const hit = renderer.__test.hitTestEarth(center.origin, center.direction);
  assert.equal(hit.hit, true);
  // Top-left corner ray escapes into the starfield.
  const corner = renderer.__test.previewRayFor(10, 10);
  assert.ok(corner, 'corner ray exists');
  assert.equal(renderer.__test.hitTestEarth(corner.origin, corner.direction).hit, false);
  renderer.stopPreview();
});

test('pointer cycle leaves no captured error and reports hover state', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {
    getVisualSource: () => ({
      kind: 'video', element: { readyState: 4 }, ready: true,
      paused: false, muted: true, currentTime: 1, duration: 10, version: 'v1',
    }),
    isPackMode: () => false,
    getCurrentItemState: () => ({ available: true }),
  });
  renderer.startPreview(makePreviewCanvas(gl));
  assert.equal(renderer.__test.getLastPointerError(), '');
  const state = renderer.getPreviewState();
  assert.equal(state.hoveredButton, -1);
  assert.equal(state.pressedButton, -1);
  assert.equal(state.presenting, false);
  // Full down/move/up at canvas center runs cleanly end to end.
  assert.equal(renderer.__test.firePreviewPointer('pointerdown', { clientX: 480, clientY: 270, pointerId: 1, button: 0 }), true);
  assert.equal(renderer.__test.firePreviewPointer('pointermove', { clientX: 480, clientY: 260, pointerId: 1, button: 0 }), true);
  assert.equal(renderer.__test.firePreviewPointer('pointerup', { clientX: 480, clientY: 260, pointerId: 1, button: 0 }), true);
  assert.equal(renderer.__test.getLastPointerError(), '');
  renderer.stopPreview();
});

// ─── v8.3 lock-to-viewer + PlayVR scale/distance + panel/guide parity ──

function mockGamepad(axes, pressed) {
  return {
    axes: axes.slice(),
    buttons: pressed.map((p) => ({ pressed: !!p })),
    hapticActuators: [],
  };
}

function mockXRSession(sources) {
  return { inputSources: sources };
}

function rightSource(gamepad) {
  return { handedness: 'right', gamepad, targetRaySpace: null };
}

function loadUICanvasStandalone() {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(uiCanvasSource, sandbox, { filename: 'vr_ui_canvas.js' });
  return sandbox.VRUICanvas;
}

function makeRecordingCtx() {
  const texts = [];
  const ctx = makeCanvas2dContext();
  ctx.fillText = (...args) => { texts.push(args.map(String).join(' ')); };
  return { ctx, texts };
}

function dockRenderOptions(overrides = {}) {
  return {
    source: { paused: true, muted: false, currentTime: 0, duration: 10 },
    itemState: { available: true },
    packMode: false,
    playlist: [],
    idx: 0,
    comments: [],
    hoveredButton: -1,
    pressedButton: -1,
    isCurved: true,
    curvatureMode: 1,
    lockToViewer: true,
    autoNext: true,
    sceneMode: 'reels',
    ...overrides,
  };
}

test('lock pose math centers the screen on the head forward axis', () => {
  const api = loadRenderer().__test;
  const forward = api.computeLockedPose({ x: 0, y: 1.6, z: 0 }, { x: 0, y: 0, z: -1 }, 2.24);
  closeTo(forward.x, 0);
  closeTo(forward.y, 1.6);
  closeTo(forward.z, -2.24);
  // Looking 90° right parks the screen on +X.
  const right = api.computeLockedPose({ x: 1, y: 1.6, z: 2 }, { x: 1, y: 0, z: 0 }, 2.24);
  closeTo(right.x, 3.24);
  closeTo(right.y, 1.6);
  closeTo(right.z, 2);
  // Default distance falls back to the live screenDistance.
  const api2 = loadRenderer().__test;
  api2.setScreenState({ distance: 3 });
  const def = api2.computeLockedPose({ x: 0, y: 1.6, z: 0 }, { x: 0, y: 0, z: -1 });
  closeTo(def.z, -3);
});

test('screen scale and distance clamp to the PlayVR travel limits', () => {
  const api = loadRenderer().__test;
  assert.equal(api.clampScreenScale(0.5), 1.0);
  assert.equal(api.clampScreenScale(4.0), 4.0);
  assert.equal(api.clampScreenScale(20), 10.0);
  assert.equal(api.clampScreenDistance(0.5), 1.2);
  assert.equal(api.clampScreenDistance(2.24), 2.24);
  assert.equal(api.clampScreenDistance(9), 6.0);
  closeTo(api.dockTargetSize(4).w, 3.3948); // 0.943 × 0.9 (DOCK_SCALE) of the 4 m screen
});

test('head lock poses the live screen perpendicular and centered', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  api.setScreenState({ locked: true });
  api.applyLockToViewer();
  api.commitScreenTransform();
  const info = api.getSceneInfo();
  closeTo(info.screen.pos[0], 0);
  closeTo(info.screen.pos[1], 1.6);
  closeTo(info.screen.pos[2], -2.24);
  const state = api.getScreenState();
  assert.equal(state.locked, true);
  assert.equal(state.scale, 4.0);
  assert.equal(state.distance, 2.24);
  renderer.stopPreview();
});

test('lazy follow snaps on lock, holds inside the screen, drags at the edge and holds yaw at the pole', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  api.setScreenState({ locked: true });
  const half = Math.atan2(2, 2.24); // 1:1 half-extent at the default size and distance
  const lookAt = (yaw, pitch) => { api.setPreviewLook(yaw, pitch); api.applyLockToViewer(); return api.getFollowAngles(); };
  let a = lookAt(0.3, 0);
  closeTo(a.yaw, 0.3);
  closeTo(a.pitch, 0);
  a = lookAt(0.3 + half - 0.05, 0.2);
  closeTo(a.yaw, 0.3);
  closeTo(a.pitch, 0);
  a = lookAt(0.3 + half + 0.1, 0);
  closeTo(a.yaw, 0.4);
  a = lookAt(1.0, Math.PI / 2);
  closeTo(a.yaw, 0.4);
  closeTo(a.pitch, Math.PI / 2 - half);
  renderer.stopPreview();
});

test('grip plus stick Y scales the screen up and down', () => {
  const renderer = loadRenderer();
  renderer.init(null, {});
  const api = renderer.__test;
  assert.equal(api.getScreenState().scale, 4.0);
  // Grip held + stick pushed up (axes[3] = −1) grows the screen.
  const gripUp = mockXRSession([rightSource(mockGamepad([0, 0, 0, -1], [false, true, false, false, false, false]))]);
  api.processXRInput(null, gripUp);
  closeTo(api.getScreenState().scale, 4.04);
  // Grip held + stick pulled down shrinks it back.
  const gripDown = mockXRSession([rightSource(mockGamepad([0, 0, 0, 1], [false, true, false, false, false, false]))]);
  api.processXRInput(null, gripDown);
  closeTo(api.getScreenState().scale, 4.0);
  // No grip: stick Y alone never touches the scale.
  const bare = mockXRSession([rightSource(mockGamepad([0, 0, 0, -1], [false, false, false, false, false, false]))]);
  api.processXRInput(null, bare);
  closeTo(api.getScreenState().scale, 4.0);
});

test('grip plus stick X moves the screen further and closer', () => {
  const renderer = loadRenderer();
  renderer.init(null, {});
  const api = renderer.__test;
  api.setScreenState({ locked: false });
  // Unlocked: the screen translates along its head-facing axis.
  const gripRight = mockXRSession([rightSource(mockGamepad([0, 0, 1, 0], [false, true, false, false, false, false]))]);
  api.processXRInput(null, gripRight);
  const moved = api.getScreenState();
  assert.ok(moved.pos.z < -2.24, `screen moved further: ${moved.pos.z}`);
  // Locked: the distance state itself changes (lock pose consumes it).
  api.setScreenState({ locked: true });
  const before = api.getScreenState().distance;
  api.processXRInput(null, gripRight);
  closeTo(api.getScreenState().distance, before + 0.03);
  const gripLeft = mockXRSession([rightSource(mockGamepad([0, 0, -1, 0], [false, true, false, false, false, false]))]);
  api.processXRInput(null, gripLeft);
  closeTo(api.getScreenState().distance, before);
});

test('fix24: NEXT hides the dock at once; other presses restart the auto-hide timer', () => {
  const timers = [];
  const gl = makeMockGl({ deleted: 0 });
  const calls = [];
  const renderer = loadRenderer({
    gl,
    globals: { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {} },
  });
  renderer.init(makeVideoMock(), { onNext: () => calls.push('next'), onLike: () => calls.push('like') });
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  const like = api.controlIndexFromUV({ x: 67 / 1024, y: 1 - 212 / 384 });
  const next = api.controlIndexFromUV({ x: 474 / 1024, y: 1 - 96 / 384 });
  assert.ok(like >= 0 && next >= 0, 'dock hits resolve');
  timers.length = 0;
  api.executeControlButton(like);
  assert.deepEqual(calls, ['like']);
  assert.equal(api.getScreenState().controlsVisible, true);
  assert.ok(timers.some((t) => t.ms === 5000), 'LIKE restarts the 5 s auto-hide');
  api.executeControlButton(next);
  assert.deepEqual(calls, ['like', 'next']);
  assert.equal(api.getScreenState().controlsVisible, false, 'NEXT hides the dock');
  renderer.stopPreview();
});

test('preview: a paused reel reveals the hidden dock (XR parity)', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  const video = makeVideoMock();
  renderer.init(video, {});
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__runScheduledFrame(16);
  if (renderer.getPreviewState().controlsVisible) renderer.toggleControls();
  renderer.__runScheduledFrame(32);
  assert.equal(renderer.getPreviewState().controlsVisible, false, 'stays hidden while playing');
  video.paused = true;
  renderer.__runScheduledFrame(48);
  assert.equal(renderer.getPreviewState().controlsVisible, true, 'pause brings the dock back');
  renderer.stopPreview();
});

test('fix26: a reel with a media error shows SKIP / RETRY after the hold', () => {
  const clock = { t: 0 };
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl, now: () => clock.t });
  const calls = [];
  const video = {
    paused: false, readyState: 0, currentTime: 0, duration: 0, muted: true, error: { code: 4 },
    addEventListener() {}, removeEventListener() {}, load() { calls.push('load'); this.error = null; },
    play() { calls.push('play'); return Promise.resolve(); },
  };
  renderer.init(video, { onNext: () => calls.push('next') });
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  api.refreshOverlayTexture(1000, true);
  assert.equal(api.overlayCommentFromUV({ x: 0.62, y: 0.45 }), null, 'held during the first 2.5 s');
  clock.t = 2600;
  api.refreshOverlayTexture(2000, true);
  assert.equal(api.overlayCommentFromUV({ x: 0.62, y: 0.45 }), 'load:skip');
  assert.equal(api.overlayCommentFromUV({ x: 0.38, y: 0.45 }), 'load:retry');
  renderer.stopPreview();
});

test('fix26: the next reel waits from its own start, not the failed reel\'s', () => {
  const clock = { t: 0 };
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl, now: () => clock.t });
  const video = {
    paused: false, readyState: 0, currentTime: 0, duration: 0, muted: true, error: { code: 4 },
    currentSrc: 'broken.mp4', addEventListener() {}, removeEventListener() {},
  };
  renderer.init(video, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  api.refreshOverlayTexture(1000, true);
  clock.t = 2600;
  api.refreshOverlayTexture(2000, true);
  assert.equal(api.overlayCommentFromUV({ x: 0.62, y: 0.45 }), 'load:skip');
  // SKIP lands on a reel that fails too: it gets its own 2.5 s hold first.
  video.currentSrc = 'next.mp4';
  api.refreshOverlayTexture(3000, true);
  assert.equal(api.overlayCommentFromUV({ x: 0.62, y: 0.45 }), null, 'held again for the next reel');
  clock.t = 5200;
  api.refreshOverlayTexture(4000, true);
  assert.equal(api.overlayCommentFromUV({ x: 0.62, y: 0.45 }), 'load:skip');
  renderer.stopPreview();
});

test('A and B buttons toggle playback and the control panels', () => {
  const toggles = [];
  const renderer = loadRenderer();
  renderer.init(null, { onTogglePlay: () => toggles.push('play') });
  const api = renderer.__test;
  assert.equal(api.getScreenState().controlsVisible, true);
  // A button edge-triggers play/pause exactly once per press.
  const aDown = mockXRSession([rightSource(mockGamepad([0, 0, 0, 0], [false, false, false, false, true, false]))]);
  api.processXRInput(null, aDown);
  assert.deepEqual(toggles, ['play']);
  api.processXRInput(null, aDown);
  assert.deepEqual(toggles, ['play']);
  const released = mockXRSession([rightSource(mockGamepad([0, 0, 0, 0], [false, false, false, false, false, false]))]);
  api.processXRInput(null, released);
  api.processXRInput(null, aDown);
  assert.deepEqual(toggles, ['play', 'play']);
  // B button toggles the dock + guide visibility.
  const bDown = mockXRSession([rightSource(mockGamepad([0, 0, 0, 0], [false, false, false, false, false, true]))]);
  api.processXRInput(null, bDown);
  assert.equal(api.getScreenState().controlsVisible, false);
  api.processXRInput(null, released);
  api.processXRInput(null, bDown);
  assert.equal(api.getScreenState().controlsVisible, true);
});

// Quest bug 2 (2026-12-14): B hid the dock while playing but not while paused,
// because the XR loop re-showed the dock on every paused frame.
test('B hides the dock and guide on a paused reel; a new pause shows them again', async () => {
  const video = { videoWidth: 1080, videoHeight: 1920, readyState: 4, addEventListener() {}, removeEventListener() {} };
  const source = { kind: 'video', element: video, ready: true, paused: true, currentTime: 1, duration: 10, version: 'v' };
  const XRWebGLLayer = class { constructor() { this.framebuffer = null; } };
  const renderer = loadRenderer({ gl: makeMockGl({ deleted: 0 }), globals: { XRWebGLLayer } });
  renderer.init(null, { getVisualSource: () => source, getPlaylist: () => [], getCurrentIndex: () => 0 });
  let xrFrame = null;
  const session = makeLiveXrSession({ requestAnimationFrame: (cb) => { xrFrame = cb; return 1; } });
  await renderer.enterVR({ xr: { requestSession: async () => session } });
  const api = renderer.__test;
  let t = 0;
  const frame = (pressed) => {
    session.inputSources = [rightSource(mockGamepad([0, 0, 0, 0], [false, false, false, false, false, pressed]))];
    xrFrame((t += 16), { session, getViewerPose: () => null });
  };
  assert.equal(api.getScreenState().controlsVisible, false, 'precondition: the session starts hidden');
  frame(false);
  assert.equal(api.getScreenState().controlsVisible, true, 'a paused reel shows the dock');
  // Other hides on a paused reel are still undone by the reveal.
  api.executeControl('next');
  frame(false);
  assert.equal(api.getScreenState().controlsVisible, true, 'next on a paused reel shows the dock again');
  frame(true);
  frame(false);
  frame(false);
  assert.equal(api.getScreenState().controlsVisible, false, 'B hides the dock while paused');
  frame(true);
  frame(false);
  assert.equal(api.getScreenState().controlsVisible, true, 'B shows it again');
  frame(true);
  frame(false);
  assert.equal(api.getScreenState().controlsVisible, false);
  source.paused = false;
  frame(false);
  source.paused = true;
  frame(false);
  assert.equal(api.getScreenState().controlsVisible, true, 'the next pause shows the dock again');
});

test('bare stick flicks navigate and seek with latch and reset', () => {
  const calls = [];
  const renderer = loadRenderer();
  renderer.init(null, {
    onNext: () => calls.push('next'),
    onPrev: () => calls.push('prev'),
    onSeek: (d) => calls.push('seek:' + d),
  });
  const api = renderer.__test;
  const flickDown = mockXRSession([rightSource(mockGamepad([0, 0, 0, 1], [false, false, false, false, false, false]))]);
  api.processXRInput(null, flickDown);
  assert.deepEqual(calls, ['next']);
  // Held deflection does not repeat (flick latch).
  api.processXRInput(null, flickDown);
  assert.deepEqual(calls, ['next']);
  // Returning to neutral resets the latch.
  const neutral = mockXRSession([rightSource(mockGamepad([0, 0, 0, 0], [false, false, false, false, false, false]))]);
  api.processXRInput(null, neutral);
  api.processXRInput(null, flickDown);
  assert.deepEqual(calls, ['next', 'next']);
  // Stick X flicks seek ±5 s.
  const flickRight = mockXRSession([rightSource(mockGamepad([0, 0, 1, 0], [false, false, false, false, false, false]))]);
  api.processXRInput(null, flickRight);
  assert.deepEqual(calls, ['next', 'next', 'seek:5']);
});

test('comments panel sits LEFT and guide sits RIGHT of the player', () => {
  const api = loadRenderer().__test;
  const comments = api.getCommentsPanelLayout();
  const guide = api.getGuidePanelLayout();
  assert.ok(comments.center.x < 0, `comments LEFT: ${comments.center.x}`);
  assert.ok(guide.center.x > 0, `guide RIGHT: ${guide.center.x}`);
  closeTo(comments.center.x, -(2 + comments.w / 2 + 1));
  closeTo(guide.center.x, (2 + guide.w / 2 + 1) * 1.15);
  // Legacy-exact: locked mode anchors both to the room spot tracking the
  // default screen (NOT the live screenDistance).
  api.setScreenState({ locked: true, distance: 3.0 });
  const lockedComments = api.getCommentsPanelLayout();
  const lockedGuide = api.getGuidePanelLayout();
  assert.ok(lockedComments.center.x < 0);
  assert.ok(lockedGuide.center.x > 0);
  closeTo(lockedComments.center.z, -1.94);
  closeTo(lockedGuide.center.z, -1.94);
});

test('comment panel actions drive the time-sync toggle, scroll, like, seek, follow, and close', () => {
  const liked = [];
  const sought = [];
  const opened = [];
  const renderer = loadRenderer();
  const comments = [
    { id: 'c1', author_name: 'ann', text: 'first', timestamp: 1 },
    { id: 'c2', author_name: 'bob', text: 'second', timestamp: 2 },
    { id: 'c3', author_name: 'cat', text: 'third', timestamp: null },
    { id: 'c4', author_name: 'dan', text: 'fourth', timestamp: 4 },
    { id: 'c5', author_name: 'eve', text: 'fifth', timestamp: null },
    { id: 'c6', author_name: 'fay', text: 'sixth', timestamp: 6 },
  ];
  renderer.init(null, {
    getComments: () => comments,
    onLikeComment: (id) => liked.push(id),
    onSeekTo: (t) => sought.push(t),
    onFollow: () => opened.push('follow'),
    onOpenCurrentProfile: () => opened.push('creator'),
  });
  const api = renderer.__test;
  api.toggleCommentsPanel();
  assert.equal(api.getScreenState().commentsPanelVisible, true);
  // Time-sync toggle off: general comments only, scroll reset.
  assert.equal(api.executeCommentAction('tab:general'), true);
  assert.equal(api.getScreenState().cPanelTab, 'general');
  // Scroll bounds follow the filtered list (2 general × 92 − 496 < 0 → 0).
  api.refreshPanelScrollBounds(comments);
  assert.equal(api.executeCommentAction('scrolldown'), true);
  assert.equal(api.getScreenState().cPanelScrollY, 0);
  // Toggle on: every comment, 6 × 92 − 482 = 70 max scroll (C1: the info block is 14 px taller).
  assert.equal(api.executeCommentAction('tab:all'), true);
  api.refreshPanelScrollBounds(comments);
  assert.equal(api.getScreenState().cPanelMaxScroll, 70);
  assert.equal(api.executeCommentAction('scrolldown'), true);
  assert.equal(api.getScreenState().cPanelScrollY, 70);
  assert.equal(api.executeCommentAction('scrollup'), true);
  assert.equal(api.getScreenState().cPanelScrollY, 0);
  // Item actions route to host callbacks.
  assert.equal(api.executeCommentAction('like:c2'), true);
  assert.deepEqual(liked, ['c2']);
  assert.equal(api.executeCommentAction('seek:c4'), true);
  assert.deepEqual(sought, [4]);
  // Creator block: FOLLOW and the creator name.
  assert.equal(api.executeCommentAction('follow'), true);
  assert.equal(api.executeCommentAction('creator'), true);
  assert.deepEqual(opened, ['follow', 'creator']);
  assert.equal(api.executeCommentAction('panel'), true);
  assert.equal(api.executeCommentAction('bogus'), false);
  // Close hides the panel.
  assert.equal(api.executeCommentAction('close'), true);
  assert.equal(api.getScreenState().commentsPanelVisible, false);
});

// Bug 9 (Quest check 2026-12-14): the open comments panel re-rastered and
// re-uploaded its 1120×1840 mipmapped texture on every 10 Hz UI tick, which
// cost 7–8 fps. It now repaints only when something it draws changes.
test('the open comments panel repaints only when what it draws changes', () => {
  const gl = makeMockGl({ deleted: 0 });
  const rec = countRenders();
  const renderer = loadRenderer({ gl, beforeRenderer: rec.beforeRenderer });
  const comments = Array.from({ length: 8 }, (_, i) => (
    { id: 'c' + i, author_name: 'u' + i, text: 'comment ' + i, timestamp: i % 2 ? i : null, likes: 0 }));
  renderer.init(null, { getComments: () => comments });
  renderer.startPreview(makePreviewCanvas(gl), { showControls: true });
  const api = renderer.__test;
  let clock = 0;
  // Each frame is past the 100 ms UI gate, so every frame is a UI tick.
  const ticks = (n) => { for (let i = 0; i < n; i += 1) { clock += 150; renderer.__runScheduledFrame(clock); } };
  const paints = () => rec.counts['ui.renderCommentsPanelCanvas'];
  const uploads = () => renderer.getPreviewState().renderStats.panelUploads;

  api.toggleCommentsPanel();
  ticks(2);
  const paint0 = paints();
  const upload0 = uploads();
  assert.ok(paint0 >= 1, 'the panel painted when it opened');
  ticks(10);
  assert.equal(paints(), paint0, 'no repaint while nothing changes');
  assert.equal(uploads(), upload0, 'no re-upload while nothing changes');

  // A like updated in place changes pixels but not the comment count.
  comments[1].likes = 5;
  comments[1].liked_by_me = true;
  ticks(3);
  assert.equal(paints(), paint0 + 1, 'an in-place like repaints once');
  assert.equal(uploads(), upload0 + 1);

  api.refreshPanelScrollBounds(comments);
  assert.equal(api.executeCommentAction('scrolldown'), true);
  ticks(3);
  assert.equal(paints(), paint0 + 2, 'a scroll repaints once');

  assert.equal(api.executeCommentAction('tab:general'), true);
  ticks(3);
  assert.equal(paints(), paint0 + 3, 'the sync toggle repaints once');

  // Closed, the panel never paints; reopened with the same content it does not
  // need to either, but a fresh preview (new canvas and texture) must.
  api.toggleCommentsPanel();
  ticks(3);
  assert.equal(paints(), paint0 + 3);
  renderer.stopPreview();
  renderer.startPreview(makePreviewCanvas(gl), { showControls: true });
  api.toggleCommentsPanel();
  ticks(3);
  assert.equal(paints(), paint0 + 4, 'a new preview paints the panel again');
  renderer.stopPreview();
});

test('popup overlay regions resolve to the clicked comment', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  const video = {
    paused: false, readyState: 4, currentTime: 2, duration: 10, muted: true,
    addEventListener() {}, removeEventListener() {},
  };
  renderer.init(video, {
    getComments: () => ([
      { id: 'c1', author_name: 'ann', text: 'hello world', timestamp: 1, avatar_color: '#fff' },
    ]),
  });
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  assert.equal(api.refreshOverlayTexture(1000), true);
  assert.equal(api.getScreenState().overlayPopups, 1);
  // Middle-left popup hit (canvas ~200,512 of the 1024² overlay).
  assert.equal(api.overlayCommentFromUV({ x: 200 / 1024, y: 0.5 }), 'c1');
  assert.equal(api.overlayCommentFromUV({ x: 0.95, y: 0.5 }), null);
  // Opening the panel at the comment shows and highlights it.
  api.openCommentsPanelToComment('c1');
  const state = api.getScreenState();
  assert.equal(state.commentsPanelVisible, true);
  renderer.stopPreview();
});

test('dock AUTO/LOOP and LOCK/FREE labels follow live state', () => {
  const ui = loadUICanvasStandalone();
  assert.equal(ui.GUIDE_H, 1124);
  // Recording ctx captures fillText(text, x, y) joined with spaces.
  const firstToken = (texts, label) => texts.some((t) => t.split(' ')[0] === label);
  const loop = makeRecordingCtx();
  ui.renderControlsCanvas(loop.ctx, dockRenderOptions({ autoNext: false }));
  assert.ok(firstToken(loop.texts, 'LOOP'), `has LOOP label: ${loop.texts.join('|')}`);
  const auto = makeRecordingCtx();
  ui.renderControlsCanvas(auto.ctx, dockRenderOptions({ autoNext: true }));
  assert.ok(firstToken(auto.texts, 'AUTO'), `has AUTO label: ${auto.texts.join('|')}`);
  const locked = makeRecordingCtx();
  ui.renderControlsCanvas(locked.ctx, dockRenderOptions({ lockToViewer: true }));
  assert.ok(firstToken(locked.texts, 'LOCK'), `has LOCK label: ${locked.texts.join('|')}`);
  const free = makeRecordingCtx();
  ui.renderControlsCanvas(free.ctx, dockRenderOptions({ lockToViewer: false }));
  assert.ok(firstToken(free.texts, 'FREE'), `has FREE label: ${free.texts.join('|')}`);
});

test('reels dock draws no Earth pill; packs keep their QUEUE pill', () => {
  // Earth and the main feed are shell nav tabs under the dock.
  const ui = loadUICanvasStandalone();
  const plain = makeRecordingCtx();
  ui.renderControlsCanvas(plain.ctx, dockRenderOptions());
  assert.ok(!plain.texts.some((t) => t.startsWith('EARTH') || t.startsWith('ALL LOCATIONS') || t.startsWith('QUEUE')),
    plain.texts.join('|'));
  const pack = makeRecordingCtx();
  ui.renderControlsCanvas(pack.ctx, dockRenderOptions({ packMode: true }));
  assert.ok(pack.texts.some((t) => t.startsWith('QUEUE')));
});

test('guide panel renders the controller artwork without errors', () => {
  const ui = loadUICanvasStandalone();
  const { ctx, texts } = makeRecordingCtx();
  ui.renderGuideCanvas(ctx);
  const joined = texts.join('\n');
  assert.ok(joined.includes('CONTROLLER GUIDE'), 'guide header drawn');
  assert.ok(joined.includes('GRIP + STICK'), 'grip+stick card drawn');
  assert.ok(joined.includes('THUMBSTICK'), 'thumbstick card drawn');
});

test('UI meshes paint over the video screen in legacy order', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const info = renderer.__test.getSceneInfo();
  // Opaque screen first with depth testing on ...
  assert.equal(info.screen.paint.renderOrder, 0);
  assert.equal(info.screen.paint.depthTest, true);
  // ... then the UI ladder, all depth-test-free like the legacy
  // DEPTH_TEST-off painter's order.
  assert.equal(info.overlay.renderOrder, 2);
  assert.equal(info.overlay.depthTest, false);
  assert.equal(info.controls.renderOrder, 3);
  assert.equal(info.controls.depthTest, false);
  assert.equal(info.comments.renderOrder, 4);
  assert.equal(info.comments.depthTest, false);
  assert.equal(info.guide.renderOrder, 4);
  assert.equal(info.guide.depthTest, false);
  renderer.stopPreview();
});

test('guide artwork falls back to vector without the photo asset', () => {
  const ui = loadUICanvasStandalone();
  // No window.QUEST_CONTROLLER_B64 in the sandbox → vector path, no crash,
  // and no phantom dirty flag that would spam texture re-uploads.
  const { ctx, texts } = makeRecordingCtx();
  ui.renderGuideCanvas(ctx);
  assert.ok(texts.join('\n').includes('CONTROLLER GUIDE'));
  assert.equal(ui.isGuideArtworkDirty(), false);
  ui.clearGuideArtworkDirty();
});

test('overlay re-renders only when the popup set is dirty', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  const video = {
    paused: false, readyState: 4, currentTime: 2, duration: 10, muted: true,
    addEventListener() {}, removeEventListener() {},
  };
  renderer.init(video, { getComments: () => [] });
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  // No comments: advancing time never re-renders or re-uploads after the
  // first (empty) paint — the v8.3 10 Hz churn is gone.
  assert.equal(api.refreshOverlayTexture(1000), false);
  assert.equal(api.getScreenState().overlayUploads, 1);
  assert.equal(api.refreshOverlayTexture(2000), false);
  assert.equal(api.refreshOverlayTexture(10000), false);
  assert.equal(api.getScreenState().overlayUploads, 1);
  renderer.stopPreview();
});

test('overlay fade repaints while visible, bounded at the UI interval', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  const video = {
    paused: false, readyState: 4, currentTime: 2, duration: 10, muted: true,
    addEventListener() {}, removeEventListener() {},
  };
  renderer.init(video, {
    getComments: () => ([
      { id: 'c1', author_name: 'ann', text: 'hi', timestamp: 1 },
    ]),
  });
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  assert.equal(api.refreshOverlayTexture(1000), true);
  assert.equal(api.getScreenState().overlayUploads, 1);
  // Same set 50 ms later: no repaint (fade ticks at ≤10 Hz).
  assert.equal(api.refreshOverlayTexture(1050), true);
  assert.equal(api.getScreenState().overlayUploads, 1);
  // Same set past the interval: fade repaint.
  assert.equal(api.refreshOverlayTexture(1200), true);
  assert.equal(api.getScreenState().overlayUploads, 2);
  renderer.stopPreview();
});

test('the auto caption shows on the overlay, uploads once per cue, and steps aside for the comments panel', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  const video = {
    paused: false, readyState: 4, currentTime: 2, duration: 10, muted: true,
    addEventListener() {}, removeEventListener() {},
  };
  let caption = 'Hello there';
  renderer.init(video, { getComments: () => [], getCaption: () => caption });
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  const uploads = () => api.getScreenState().overlayUploads;
  // A cue alone keeps the overlay up, with no comments.
  assert.equal(api.refreshOverlayTexture(1000), true);
  assert.equal(uploads(), 1);
  // The same cue as time moves on: no repaint.
  assert.equal(api.refreshOverlayTexture(2000), true);
  assert.equal(api.refreshOverlayTexture(9000), true);
  assert.equal(uploads(), 1);
  caption = 'Next cue';
  assert.equal(api.refreshOverlayTexture(9050), true);
  assert.equal(uploads(), 2);
  caption = '';
  assert.equal(api.refreshOverlayTexture(9100), false);
  assert.equal(uploads(), 3);
  // The comments panel hides the pop-ups, and the caption with them.
  caption = 'Behind the panel';
  api.toggleCommentsPanel();
  assert.equal(api.refreshOverlayTexture(9200), false);
  api.toggleCommentsPanel();
  assert.equal(api.refreshOverlayTexture(9300), true);
  renderer.stopPreview();
});

test('the overlay caption sits above the dock, wraps to three lines, and lifts the comments above it', () => {
  const ui = loadUICanvasStandalone();
  const render = (caption) => {
    const { ctx, texts } = makeRecordingCtx();
    const boxes = [];
    // Caption backings are centred on the screen; the comments' accent bars sit on the left.
    ctx.fillRect = (x, y, w, h) => { if (x + w / 2 === 512) boxes.push({ x, y, w, h }); };
    const comments = ['a', 'b', 'c'].map((id) => ({ id, author_name: id, text: 'hi', timestamp: 1 }));
    const regions = ui.renderOverlayCanvas(ctx, { comments, currentTime: 2, caption });
    return { texts, boxes, regions };
  };
  // The test ctx measures 8px per character: 77 characters fit in 76% of 1024.
  const short = render('Fish & chips');
  assert.ok(short.texts.includes(`Fish & chips 512 ${0.57 * 1024 - 22}`), 'centred on one 44px line ending at 57%');
  assert.deepEqual(short.boxes, [{ x: 512 - (12 * 8 + 28) / 2, y: 0.57 * 1024 - 44, w: 12 * 8 + 28, h: 44 }]);

  const long = render(`${'word '.repeat(40)}\nsecond cue\nthird cue`);
  const lines = long.boxes.map((box) => box.y);
  assert.equal(lines.length, 3, 'never more than three lines');
  assert.deepEqual(lines, [0.57 * 1024 - 132, 0.57 * 1024 - 88, 0.57 * 1024 - 44]);
  assert.ok(long.boxes.every((box) => box.w <= 1024 * 0.76 + 28));

  // The three pop-up comments end 24px above the caption; without one they stay centred.
  const bottom = (regions) => regions[2].y + regions[2].h;
  assert.equal(bottom(short.regions), 0.57 * 1024 - 44 - 24);
  assert.equal(bottom(long.regions), 0.57 * 1024 - 132 - 24);
  const none = render('');
  assert.equal(none.boxes.length, 0);
  // Each plate is exactly one 34px row: no padding band above or below it.
  assert.equal(none.regions[0].y, 512 - (3 * 34 + 2 * 6) / 2);
  assert.ok(none.regions.every((r) => r.h === 34));

  // While the reel loads, the caption waits: it would cover the "Loading…" label.
  const { ctx, texts } = makeRecordingCtx();
  ui.renderOverlayCanvas(ctx, { caption: 'Fish & chips', loadState: 'loading' });
  assert.ok(texts.some((t) => t.startsWith('Loading…')));
  assert.ok(!texts.some((t) => t.startsWith('Fish & chips')));
});

test('video and overlay textures use legacy linear sampling without mipmaps', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const THREE = renderer.getThree();
  const filters = renderer.__test.getTextureFilterInfo();
  for (const name of ['video', 'overlay']) {
    const f = filters[name];
    assert.ok(f, `${name} texture exists`);
    assert.equal(f.minFilter, THREE.LinearFilter, `${name} minFilter`);
    assert.equal(f.generateMipmaps, false, `${name} no mipmaps`);
  }
  renderer.stopPreview();
});

test('UI panels raster at 2x their logical size, always mipmapped, and hit-test in logical px', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const THREE = renderer.getThree();
  const filters = renderer.__test.getTextureFilterInfo();
  const sizes = { controls: [2048, 768], comments: [1120, 1840], guide: [880, 2248] };
  for (const [name, size] of Object.entries(sizes)) {
    assert.deepEqual([...filters[name].size], size, `${name} canvas 2x`);
    assert.equal(filters[name].minFilter, THREE.LinearMipmapLinearFilter, `${name} minFilter`);
    assert.equal(filters[name].generateMipmaps, true, `${name} mipmaps`);
  }
  assert.deepEqual([...filters.overlay.size], [1024, 1024], 'overlay stays 1x');
  // Logical-px hit mapping is unchanged by the 2x backing store.
  const play = renderer.__test.controlIndexFromUV({ x: 400 / 1024, y: 1 - 116 / 384 });
  assert.ok(play >= 0, 'dock hit resolves in logical px');
  renderer.stopPreview();
});

test('dock canvas shrinks to fit its live controls and keeps their physical size', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {
    getVisualSource: () => ({
      kind: 'video', element: { readyState: 4 }, ready: true, paused: false,
      muted: true, currentTime: 1, duration: 10, version: 'v1',
    }),
    isPackMode: () => false,
    getCurrentItemState: () => ({ available: true }),
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__runScheduledFrame(16);
  const api = renderer.__test;
  // Video reels: controls span x 24-776, y 8-236, plus a 24px margin.
  assert.deepEqual([...api.getTextureFilterInfo().controls.size], [1600, 520]);
  const info = api.getSceneInfo();
  const base = info.screenState.scale;
  const fitted = api.dockTargetSize(base, 800, 260);
  const center = api.computeDockPose(null).pos;
  const k = api.computeDockPose(null).scale || 1;
  closeTo(info.dock.scale[0], fitted.w * k / 1.6);
  closeTo(info.dock.scale[1], fitted.h * k / 0.6);
  closeTo(fitted.w / 800, api.dockTargetSize(base).w / 1024); // same metres per px
  // Top edge stays where the full-height dock had it: the center moves up
  // the (tilted) panel by half the height difference.
  const [x, y, z] = info.dock.pos;
  closeTo(Math.hypot(x - center.x, y - center.y, z - center.z), (api.dockTargetSize(base).h - fitted.h) / 2 * k);
  assert.ok(y > center.y, 'moved up');
  // Play button center (x 364-436, y 60-132) on the fitted 800x260 canvas.
  const play = api.controlIndexFromUV({ x: 400 / 800, y: 1 - 96 / 260 });
  assert.ok(play >= 0, 'play resolves on the fitted canvas');
  renderer.stopPreview();
});

test('hi-fi preview mipmaps the UI panels with MSAA and stopPreview restores legacy', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl), { hiFi: true });
  const THREE = renderer.getThree();
  const filters = renderer.__test.getTextureFilterInfo();
  for (const name of ['controls', 'comments', 'overlay', 'guide']) {
    assert.equal(filters[name].minFilter, THREE.LinearMipmapLinearFilter, `${name} minFilter`);
    assert.equal(filters[name].generateMipmaps, true, `${name} mipmaps`);
  }
  assert.equal(filters.video.generateMipmaps, false, 'video keeps legacy sampling');
  assert.equal(renderer.__test.getRendererOpts().antialias, true);
  renderer.stopPreview();

  renderer.startPreview(makePreviewCanvas(gl));
  assert.equal(renderer.__test.getTextureFilterInfo().overlay.generateMipmaps, false);
  assert.equal(renderer.__test.getRendererOpts().antialias, false);
  renderer.stopPreview();
});

test('layout tuning starts at the shipped constants and stopPreview resets it', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  assert.deepEqual({ ...renderer.getLayoutTuning() }, {
    screenScale: 4,
    screenDistance: 2.24,
    screenHeight: 1.52,
    dockWidth: 0.943,
    dockGap: 0.08,
    panelSideGap: 1,
    panelFwdOffset: 0.3,
    commentsScale: 0.432,
    guideScale: 0.314,
    longEdgeMaxDeg: 60,
    lazyFollowEdge: 1,
  });
  const before = api.getCommentsPanelLayout();
  const tuned = renderer.setLayoutTuning({ dockWidth: 0.7, panelSideGap: 0.5, screenScale: 20, bogus: 1 });
  closeTo(api.dockTargetSize(4).w, 2.8 * 0.9); // DOCK_SCALE (C3)
  assert.equal(tuned.screenScale, 10, 'screen size uses the gesture clamp');
  assert.equal('bogus' in tuned, false);
  assert.equal(api.getScreenState().scale, 10);
  assert.ok(api.getCommentsPanelLayout().center.x < before.center.x, 'bigger screen + gap push the panel left');

  renderer.stopPreview();
  assert.equal(renderer.getLayoutTuning().dockWidth, 0.943);
  assert.equal(api.getScreenState().scale, 4);
});

test('an XR session ignores preview layout tuning', async () => {
  const { renderer } = await enterLiveSession();
  assert.equal(renderer.isPresenting(), true, 'precondition: live session bound');
  renderer.setLayoutTuning({ dockWidth: 0.5 });
  assert.equal(renderer.getLayoutTuning().dockWidth, 0.943);
  closeTo(renderer.__test.dockTargetSize(4).w, 3.3948);
});

test('domoverlay flag omits the overlay layer from session options', async () => {
  const renderer = loadRenderer();
  renderer.init(null, {});
  const api = renderer.__test;
  api.setDebugFlags({ domoverlay: false });
  let captured = null;
  const xr = {
    // NOTE: enterVR retries with a minimal no-opts call after rejection —
    // only capture the full-options call.
    async requestSession(mode, opts) { if (opts) captured = opts; throw new Error('no headset'); },
  };
  await renderer.enterVR({ xr });
  assert.ok(captured, 'session requested');
  assert.equal(captured.domOverlay, undefined);
  assert.ok(!(captured.optionalFeatures || []).includes('dom-overlay'), 'no dom-overlay feature');
  // v8.15: minimal session is the default — dom-overlay is only requested in
  // full-session mode (?xrfull=1), even with the domoverlay flag on.
  api.setDebugFlags({ domoverlay: true });
  captured = null;
  await renderer.enterVR({ xr });
  assert.ok(!(captured.optionalFeatures || []).includes('dom-overlay'), 'minimal session omits dom-overlay');
  // fix27: hand tracking is optional in the default session (pinch selects).
  assert.equal([...(captured.optionalFeatures || [])].sort().join(','), 'hand-tracking,local,local-floor');
  // Legacy full session (?xrfull=1) restores the overlay layer request.
  api.setDebugFlags({ xrfull: true });
  captured = null;
  await renderer.enterVR({ xr });
  assert.ok((captured.optionalFeatures || []).includes('dom-overlay'), 'dom-overlay feature requested');
});

test('default session request is minimal, xrfull restores legacy (v8.15+)', async () => {
  const renderer = loadRenderer();
  renderer.init(null, {});
  let captured = null;
  const xr = {
    async requestSession(mode, opts) { if (opts) captured = opts; throw new Error('no headset'); },
  };
  await renderer.enterVR({ xr });
  assert.ok(captured, 'session requested');
  assert.equal([...(captured.optionalFeatures || [])].sort().join(','), 'hand-tracking,local,local-floor');
  renderer.__test.setDebugFlags({ xrfull: true });
  captured = null;
  await renderer.enterVR({ xr });
  assert.ok((captured.optionalFeatures || []).includes('bounded-floor'), 'legacy bounded-floor restored');
  assert.ok((captured.optionalFeatures || []).includes('hand-tracking'), 'legacy hand-tracking restored');
});

test('default renderer opts are minimal AA-off (v8.17 flash fix)', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  const T = renderer.getThree();
  const seen = [];
  const Orig = T.WebGLRenderer;
  T.WebGLRenderer = function (opts) {
    seen.push({ alpha: !!opts.alpha, antialias: !!opts.antialias });
    return new Orig(opts);
  };
  try {
    renderer.startPreview(makePreviewCanvas(gl));
  } finally {
    T.WebGLRenderer = Orig;
  }
  assert.ok(seen.length > 0, 'renderer created');
  assert.deepEqual(seen[0], { alpha: false, antialias: false });
  renderer.stopPreview();
});

test('reel switches hold the last frame instead of flashing black', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  const video = {
    paused: true, readyState: 1, currentTime: 0, duration: 10, muted: true,
    src: 'a', currentSrc: 'a', addEventListener() {}, removeEventListener() {},
  };
  renderer.init(video, {});
  // Session start with nothing displayed: pending source clears to black.
  renderer.onVideoChange();
  assert.equal(renderer.__test.getLastUploadedSource(), '__cleared__');
  // First frames arrive → displayed.
  video.readyState = 4;
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.__runScheduledFrame(0);
  assert.equal(renderer.__test.getLastUploadedSource(), video);
  // Switch while the new source buffers: the old frame is held, no re-clear.
  video.currentSrc = 'b';
  video.readyState = 1;
  renderer.onVideoChange();
  assert.equal(renderer.__test.getLastUploadedSource(), video);
  const stats = renderer.getPreviewState().renderStats;
  assert.equal(stats.transChanges, 2);
  assert.equal(stats.transClears, 1);
  renderer.stopPreview();
});

test('video uploads gate on decoded frames, not wall-clock time', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl, search: '?vrtex=canvas' });
  let decoded = 10;
  const video = {
    paused: false, readyState: 4, currentTime: 1.0, duration: 10, muted: true,
    addEventListener() {}, removeEventListener() {},
    getVideoPlaybackQuality: () => ({ totalVideoFrames: decoded }),
  };
  renderer.init(video, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const uploadsOf = () => renderer.getPreviewState().renderStats.videoUploads;
  renderer.__runScheduledFrame(0);
  assert.equal(uploadsOf(), 1);
  // Same decoded frame, clock creeping (normal 90 Hz playback): no re-upload.
  video.currentTime = 1.1;
  renderer.__runScheduledFrame(200);
  assert.equal(uploadsOf(), 1);
  // New decoded frame: upload.
  decoded = 11;
  renderer.__runScheduledFrame(400);
  assert.equal(uploadsOf(), 2);
  // Paused seek jump lands without new decodes: upload (no stale frame).
  video.currentTime = 5.0;
  renderer.__runScheduledFrame(600);
  assert.equal(uploadsOf(), 3);
  renderer.stopPreview();
});

test('fresh visuals wait for forward-buffered data, steady visuals do not', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl, search: '?vrtex=canvas' });
  const video = {
    paused: false, readyState: 2, currentTime: 0, duration: 10, muted: true,
    src: 'a', currentSrc: 'a', addEventListener() {}, removeEventListener() {},
  };
  renderer.init(video, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const uploadsOf = () => renderer.getPreviewState().renderStats.videoUploads;
  renderer.__runScheduledFrame(0);
  // Fresh visual at HAVE_CURRENT_DATA only: held, nothing uploaded (the
  // decoder-resync garbage window is skipped, not shown).
  assert.equal(uploadsOf(), 0);
  // Forward-buffered: uploads.
  video.readyState = 3;
  renderer.__runScheduledFrame(200);
  assert.equal(uploadsOf(), 1);
  // Steady visual back at HAVE_CURRENT_DATA: uploads (no regression).
  video.readyState = 2;
  video.currentTime = 0.5;
  renderer.__runScheduledFrame(400);
  assert.equal(uploadsOf(), 2);
  renderer.stopPreview();
});

test('video upload path A/B switch is honored', () => {
  const renderer = loadRenderer();
  renderer.init(null, {});
  const api = renderer.__test;
  assert.equal(api.getScreenState().uploadMode, 'subimage');
  assert.equal(renderer.setVideoUploadMode('respec'), 'respec');
  assert.equal(api.getScreenState().uploadMode, 'respec');
  assert.equal(renderer.setVideoUploadMode('bogus'), 'subimage');
});


// ─── Z1: Earth zoom map (docs/earth-zoom-map-plan.md) ─────────────────

test('Z1 unitToLatLon round-trips locationToUnit across the globe', () => {
  const api = loadRenderer().__test;
  const spots = [[0, 0], [35.67, 139.65], [-33.86, 151.2], [51.5, -0.12], [90, 0], [-90, 45], [21.02, 105.85]];
  for (const [lat, lon] of spots) {
    const back = api.unitToLatLon(api.locationToUnit(lat, lon));
    closeTo(back.lat, lat, 1e-6);
    closeTo(back.lon, ((lon + 540) % 360) - 180, 1e-6);
  }
});

test('Z1 focus rotation solver faces the target direction', () => {
  const api = loadRenderer().__test;
  const norm = (v) => {
    const l = Math.hypot(v.x, v.y, v.z) || 1;
    return { x: v.x / l, y: v.y / l, z: v.z / l };
  };
  const DEG = Math.PI / 180; // (kept for future spot tuning in degrees)
  // Reachability mirror (same closed form as the solver, unclamped): a
  // facing is exactly achievable iff some pitch branch lands inside ±1.2.
  // locationToUnit: x = sinθcosφ, y = sinφ, z = cosθcosφ.
  const reachable = (lat, lon, t) => {
    const v = api.locationToUnit(lat, lon);
    const r = Math.hypot(v.y, v.z);
    if (r < 1e-6) return false;
    const ratio = t.y / r;
    if (Math.abs(ratio) > 1 + 1e-9) return false; // beyond any pitch (acos would clamp)
    const phi0 = Math.atan2(v.z, v.y);
    const a = Math.acos(Math.max(-1, Math.min(1, ratio)));
    return [a - phi0, -a - phi0].some((p) => Math.abs(p) <= 1.2 + 1e-9);
  };
  // View axes: gentle tilts, some deliberately beyond the ±1.2 pitch clamp.
  const targets = [norm({ x: 0, y: -0.3, z: -1 }), norm({ x: 0.4, y: 0.2, z: -0.9 }), norm({ x: -0.2, y: 0.6, z: -0.7 })];
  const spots = [[0, 0], [35.67, 139.65], [-33.86, 151.2], [21.02, 105.85], [60, -60]];
  let exactCases = 0;
  let clampedCases = 0;
  let saturatingCases = 0;
  for (const [lat, lon] of spots) {
    for (const t of targets) {
      const solved = api.solveEarthFocusRotation(lat, lon, t);
      const dir = api.rotateEarthDir(api.locationToUnit(lat, lon), solved.yaw, solved.pitch);
      assert.ok(Math.abs(solved.pitch) <= 1.2 + 1e-9, 'pitch stays inside the drag clamp');
      if (reachable(lat, lon, t)) {
        exactCases += 1;
        closeTo(dir.x, t.x, 1e-6);
        closeTo(dir.y, t.y, 1e-6);
        closeTo(dir.z, t.z, 1e-6);
      } else {
        // Clamp- or geometry-limited (target y beyond pitch reach): stays
        // finite inside the clamp; some cases saturate at exactly ±1.2.
        clampedCases += 1;
        assert.ok(Number.isFinite(solved.pitch), 'clamped branch stays finite');
        if (Math.abs(solved.pitch) === 1.2) saturatingCases += 1;
      }
    }
  }
  assert.ok(exactCases >= 8, `exact facing covers the reachable set (${exactCases})`);
  assert.ok(clampedCases >= 3, `clamp behavior is exercised (${clampedCases})`);
  assert.ok(saturatingCases >= 2, `clamp saturation is exercised (${saturatingCases})`);
});

test('Z1 zoom clamps and maps onto slippy tile zoom bands', () => {
  const api = loadRenderer().__test;
  const C = api.earthZoomConstants();
  assert.equal(C.max, 16384);
  assert.equal(api.clampEarthZoom(0.5), 1);
  assert.equal(api.clampEarthZoom(100), 100);
  assert.equal(api.clampEarthZoom(999999), C.max);
  assert.equal(api.clampEarthZoom('junk'), 1);
  // tileZ mapping (log2(S)+3.3): constant ~4.6 tiles across the FOV.
  api.setEarthZoom(1); assert.equal(api.earthTileZoom(), 3);
  api.setEarthZoom(4); assert.equal(api.earthTileZoom(), 5);
  api.setEarthZoom(8); assert.equal(api.earthTileZoom(), 6);
  api.setEarthZoom(512); assert.equal(api.earthTileZoom(), 12);
  api.setEarthZoom(16384); assert.equal(api.earthTileZoom(), 17);
});

test('Z1 continuous zoom locks a facing focus and releases it back at globe', () => {
  const renderer = loadRenderer();
  renderer.init(null, {});
  const api = renderer.__test;
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  assert.equal(api.getEarthState().focus, null);
  api.adjustEarthZoom(2);
  let state = api.getEarthState();
  assert.equal(state.zoomTarget, 2);
  assert.ok(state.focus && typeof state.focus.lat === 'number', 'focus = facing lat/lon');
  assert.ok(state.anchor, 'comfort anchor locked');
  // Harness head defaults to (0, 1.6, 0): anchor sits 1.15 m toward the globe.
  const d = Math.hypot(state.anchor.x - 0, state.anchor.y - 1.6, state.anchor.z - 0);
  closeTo(d, api.earthZoomConstants().surfaceDist, 1e-6);
  api.adjustEarthZoom(0.5);
  state = api.getEarthState();
  assert.equal(state.zoomTarget, 1);
  assert.equal(state.focus, null);
  assert.equal(state.anchor, null);
});

test('Z1 tap on open globe zooms one step toward the tapped point', () => {
  const renderer = loadRenderer();
  renderer.init(null, {});
  const api = renderer.__test;
  api.setEarthPose(0, 0, { x: 0, y: 1.12, z: -1.3 });
  const action = api.handleEarthTap(-1, { hit: true, zoneIndex: -1, local: { x: 0, y: 0, z: 1 } });
  assert.equal(action, 'zoom-point');
  const state = api.getEarthState();
  closeTo(state.zoomTarget, api.earthZoomConstants().step);
  // Field-wise compare: focus lives in the vm realm (prototype differs).
  assert.ok(state.focus, 'focus set');
  assert.equal(state.focus.lat, 0);
  assert.equal(state.focus.lon, 0);
  assert.equal(api.handleEarthTap(-1, null), 'none');
});



test('Z1 tap animation lands the focus on the view axis at comfort distance', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  const api = renderer.__test;
  const C = api.earthZoomConstants();
  api.zoomEarthTo(35.67, 139.65, C.city);
  api.advanceEarthZoom(100000); // way past the 450 ms ease → settles
  const state = api.getEarthState();
  assert.equal(state.zoom, C.city);
  assert.equal(state.animating, false);
  // Focus surface point = groupPos + R·S·rotatedDir(focus).
  const dir = api.rotateEarthDir(api.locationToUnit(35.67, 139.65), state.yaw, state.pitch);
  const R = api.earthVisibleRadius(state.zoom);
  const surf = {
    x: state.liveCenter.x + dir.x * R,
    y: state.liveCenter.y + dir.y * R,
    z: state.liveCenter.z + dir.z * R,
  };
  const dist = Math.hypot(surf.x - 0, surf.y - 1.6, surf.z - 0);
  // v2 warp keeps the visible radius curved; the focused map point remains
  // within the comfort envelope rather than being the old R*S sphere shell.
  assert.ok(dist > 0.5 && dist < 4.0, `warped focus remains near head: ${dist}`);
  // Outside view: the center is farther than one radius (in front of the
  // viewer), and the outward normal at the surface points at the head.
  const headDist = Math.hypot(state.liveCenter.x - 0, state.liveCenter.y - 1.6, state.liveCenter.z - 0);
  assert.ok(headDist > R * 0.45, `center remains outside the warped globe envelope (dist ${headDist} > ${R * 0.45})`);
  const toHead = { x: 0 - surf.x, y: 1.6 - surf.y, z: 0 - surf.z };
  const facing = dir.x * toHead.x + dir.y * toHead.y + dir.z * toHead.z;
  assert.ok(facing > 0, 'surface normal points at the head');
  renderer.stopPreview();
});

test('Z1 pins counter-scale with zoom: constant world size, surface hug', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.setReducedMotion(true); // freeze the pulse so scales are deterministic
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  api.setLocationActivity([{ slug: 'tokyo-japan', name: 'Tokyo, Japan', lat: 35.67, lon: 139.65, heat: 0.9 }]);
  renderer.setSceneMode('earth');
  renderer.__runScheduledFrame(16);
  let info = api.getSceneInfo();
  assert.equal(info.earthMap.pinCount, 1);
  const baseWorld = info.earthMap.pinScale * info.earthMap.groupScale;
  closeTo(info.earthMap.pinRadius, 0.676 + 0.035, 1e-9);
  api.setEarthZoom(8, { lat: 35.67, lon: 139.65 });
  renderer.__runScheduledFrame(32);
  info = api.getSceneInfo();
  const visibleScale = api.earthVisibleRadius(8) / 0.676;
  closeTo(info.earthMap.groupScale, visibleScale, 1e-9);
  closeTo(info.earthMap.pinScale * info.earthMap.groupScale, baseWorld, 1e-9);
  closeTo(info.earthMap.pinRadius, 0.676 + 0.035 / visibleScale, 1e-9);
  renderer.stopPreview();
});

test('Z1 label and preview billboards stay world-sized while zoomed', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  renderer.__runScheduledFrame(16);
  // Globe scale: legacy label spot, verbatim (0, 1.12 + 0.676 + 0.28, −1.3).
  let info = api.getSceneInfo();
  closeTo(info.earthMap.labelWorldPos.x, 0);
  closeTo(info.earthMap.labelWorldPos.y, 2.076, 1e-9);
  closeTo(info.earthMap.labelWorldPos.z, -1.3);
  // Zoomed: label anchors at the surface point facing the head (+0.3 up),
  // NOT 8× further out (the reparent + re-station regression guard).
  api.setEarthZoom(8, { lat: 0, lon: 0 });
  renderer.__runScheduledFrame(32);
  info = api.getSceneInfo();
  const headDist = Math.hypot(
    info.earthMap.labelWorldPos.x - 0,
    info.earthMap.labelWorldPos.y - 1.6,
    info.earthMap.labelWorldPos.z - 0
  );
  assert.ok(headDist < 2.0, `label stays near the head at zoom 8 (dist ${headDist})`);
  renderer.stopPreview();
});

test('Z2 mercator row math round-trips and matches the slippy scheme', () => {
  const api = loadRenderer().__test;
  // y fraction at the equator / top edge of the Mercator square.
  closeTo(api.earthMercatorYFrac(0), 0.5);
  closeTo(api.earthMercatorYToLat(0.5), 0, 1e-9);
  closeTo(api.earthMercatorYToLat(api.earthMercatorYFrac(35.67)), 35.67, 1e-9);
  closeTo(api.earthMercatorYToLat(api.earthMercatorYFrac(-33.86)), -33.86, 1e-9);
  closeTo(api.earthMercatorYToLat(0), 85.05112878, 1e-6);
  // Equator/prime-meridian at z1 lands inside tile (1,1).
  const a = api.earthTileXY(0, 0, 1);
  assert.equal(Math.floor(a.x), 1);
  assert.equal(Math.floor(a.y), 1);
  // Known address: Da Nang (16.0544, 108.2022) at z10 → x=819, y=465.
  const dn = api.earthTileXY(16.0544, 108.2022, 10);
  assert.equal(Math.floor(dn.x), 819);
  assert.equal(Math.floor(dn.y), 465);
  assert.equal(api.earthTileKey(3, 6, 5), '3/6/5');
});

test('Z2 visible set stays bounded and center-led at every band', () => {
  const api = loadRenderer().__test;
  for (const z of [0, 1, 5, 8, 12, 17]) {
    const set = api.earthTileVisibleSet(z, 21.02, 105.85, 3);
    assert.ok(set.length > 0 && set.length <= 49, `z${z}: ${set.length} tiles`);
    // Center tile is first after the distance sort.
    const n = 1 << z;
    const c = api.earthTileXY(21.02, 105.85, z);
    const cx = Math.max(0, Math.min(n - 1, Math.floor(c.x)));
    const cy = Math.max(0, Math.min(n - 1, Math.floor(c.y)));
    assert.equal(set[0].key, api.earthTileKey(z, cx, cy));
    // All keys in range; distances sorted ascending.
    for (let i = 0; i < set.length; i++) {
      const t = set[i];
      assert.ok(t.x >= 0 && t.x < n && t.y >= 0 && t.y < n, `tile ${t.key} in range`);
      assert.ok(t.dist >= 0 && t.dist <= 6, `tile ${t.key} dist in ring`);
      if (i > 0) assert.ok(set[i - 1].dist <= t.dist, 'sorted by ring distance');
    }
  }
  // z1 globe corner: (0,0) is inside tile (1,1) — first in the set.
  const corner = api.earthTileVisibleSet(1, 0, 0, 3);
  assert.equal(corner[0].key, '1/1/1');
  // Pole edges: no out-of-range tiles leak through the clamp.
  const polar = api.earthTileVisibleSet(2, 85, 0, 3);
  assert.ok(polar.length > 0 && polar.length <= 49);
  for (const t of polar) assert.ok(t.y >= 0 && t.y < 4, `polar tile ${t.key} in range`);
});

test('Z2 crossfade weight follows the S ∈ [4, 8] smoothstep band', () => {
  const renderer = loadRenderer();
  renderer.init(null, {});
  const api = renderer.__test;
  api.setEarthZoom(1);
  assert.equal(api.earthTileFade(), 0);
  api.setEarthZoom(4);
  assert.equal(api.earthTileFade(), 0);
  api.setEarthZoom(8);
  assert.equal(api.earthTileFade(), 1);
  api.setEarthZoom(6);
  closeTo(api.earthTileFade(), 0.5);
  api.setEarthZoom(48);
  assert.equal(api.earthTileFade(), 1);
  // ?earthmap=0 kills the fade outright (offline hologram stays).
  api.setDebugFlags({ earthmap: false });
  assert.equal(api.earthTileFade(), 0);
  api.setDebugFlags({ earthmap: true });
  assert.equal(api.getEarthState().tiles.available, true);
});

test('Z2 tile geometry drapes one slippy tile on the sphere', () => {
  const api = loadRenderer().__test;
  // Tile (z=2, x=3, y=2) spans lon 90°→180°, lat 0°→−66.5133° (Mercator row
  // 1/2 → 3/4 of the square). Verify vertices sit on the sphere and both
  // grid corners coincide with locationToUnit's own mapping (lat, lon).
  const R = 0.676 + 0.005 / 8;
  const geo = api.buildEarthTileGeometry(2, 3, 2, R);
  const pos = geo.attributes.position;
  assert.equal(pos.count, 81);
  for (let i = 0; i < pos.count; i++) {
    const r = Math.hypot(pos.getX(i), pos.getY(i), pos.getZ(i));
    closeTo(r, R, 1e-6); // float32 attribute precision
  }
  // NW grid corner (i=0, j=0) = lon 90°, lat 0° → locationToUnit(0, 90).
  const nw = api.locationToUnit(0, 90);
  const dNW = Math.hypot(pos.getX(0) - nw.x * R, pos.getY(0) - nw.y * R, pos.getZ(0) - nw.z * R);
  assert.ok(dNW < 1e-3, `NW corner coincides (err ${dNW})`);
  // SE grid corner (i=8, j=8) = lon 180°, lat −66.5133 → locationToUnit(−66.5133, 180).
  const se = api.locationToUnit(-66.5133, 180);
  const last = pos.count - 1;
  const dSE = Math.hypot(pos.getX(last) - se.x * R, pos.getY(last) - se.y * R, pos.getZ(last) - se.z * R);
  assert.ok(dSE < 1e-3, `SE corner coincides (err ${dSE})`);
  assert.ok(pos.getY(0) > pos.getY(last), 'grid descends north → south');
  // Tri winding is consistent: every index triple is finite, UVs in [0, 1].
  const uv = geo.attributes.uv;
  for (let i = 0; i < uv.count; i++) {
    assert.ok(uv.getX(i) >= 0 && uv.getX(i) <= 1, 'u in range');
    assert.ok(uv.getY(i) >= 0 && uv.getY(i) <= 1, 'v in range');
  }
  assert.ok(Array.isArray(geo.index.array) || geo.index.count === 8 * 8 * 6);
});

test('Z2 zooming past the band materializes tiles through the stub loader', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  renderer.__runScheduledFrame(16);
  // Stub the image pipeline: tile bytes arrive synchronously.
  let loadedUrls = [];
  api.setEarthTileImageLoader((url, onLoad) => { loadedUrls.push(url); onLoad({ width: 256, height: 256 }); });
  // Zoom to S=8 → tileZ 6 (band 5–7 → fade 1). Run frames past the 150 ms gate.
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  renderer.__runScheduledFrame(200);
  renderer.__runScheduledFrame(400);
  const stats = api.earthTileStats();
  assert.equal(stats.band, 6);
  assert.ok(stats.tracked > 0 && stats.tracked <= 90, `tracked ${stats.tracked} ≤ 90 with parent LOD`);
  assert.equal(stats.ready, stats.tracked);
  assert.ok(loadedUrls.every((u) => u.startsWith('/api/reels/map-tiles/')), `same-origin proxy: ${loadedUrls[0]}`);
  const band6 = loadedUrls.filter((u) => u.startsWith('/api/reels/map-tiles/base/6/'));
  assert.equal(band6.length, 49); // fine visible set; parents fill streaming gaps
  assert.ok(stats.tracked >= 49);
  // v2: each slot also pulls its labels layer, exactly once.
  const labels6 = loadedUrls.filter((u) => u.startsWith('/api/reels/map-tiles/labels/6/'));
  assert.equal(labels6.length, 49); // labels accompany each fine tile
  // R5: coarse parent bands skip labels (base-only GPU tint) — labels ride
  // only the fine band plus next-band prefetch (future fine tiles).
  const coarseLabels = loadedUrls.filter((u) => {
    const m = u.match(/\/labels\/(\d+)\//);
    return m && Number(m[1]) < 6;
  });
  assert.equal(coarseLabels.length, 0, 'coarse bands are base-only');
  // Z4 idle prefetch warms at most the 4 center children one band down.
  const band7 = loadedUrls.filter((u) => u.startsWith('/api/reels/map-tiles/base/7/'));
  assert.ok(band7.length <= 4, `prefetch warms ≤4 children (${band7.length})`);
  // Fade fully in: base gone, every tile at opacity 1.
  closeTo(api.earthTileFade(), 1);
  // R4 byte budget (decision: 128 MB limit): unique GPU textures fit.
  const mem = api.earthTileMemoryStats();
  assert.ok(mem.bytes > 0, 'textures accounted');
  assert.ok(mem.bytes <= mem.budget, `tile bytes ${mem.bytes} ≤ 128 MB`);
  // Zoom out: the layer retires completely.
  api.setEarthZoom(1);
  renderer.__runScheduledFrame(600);
  assert.equal(api.earthTileStats().tracked, 0);
  assert.equal(api.earthTileStats().band, -1);
  assert.equal(api.earthTileMemoryStats().bytes, 0, 'no retained texture bytes after retire');
  renderer.stopPreview();
});

test('Z2 tile failures degrade to the hologram with the offline label', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  // Every fetch errors — after 4 consecutive failures the layer degrades.
  let errors = 0;
  api.setEarthTileImageLoader((url, onLoad, onError) => { errors += 1; onError(new Error('boom')); });
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  for (let t = 200; t < 1200; t += 200) renderer.__runScheduledFrame(t);
  const stats = api.earthTileStats();
  assert.ok(errors >= 4, `retried through the queue (${errors} errors)`);
  assert.equal(stats.available, false);
  assert.equal(stats.tracked, 0);
  assert.equal(api.earthTileFade(), 0);
  // Z1 hologram behavior survives: zoom + focus intact, label shows offline.
  assert.equal(api.getEarthState().zoom, 8);
  assert.equal(stats.available, false);
  // Recovery: the degraded layer re-probes on the slow cadence (5 s of frame
  // clock) and re-attaches once fetches succeed again.
  api.setEarthTileImageLoader((url, onLoad) => onLoad({ width: 256, height: 256 }));
  for (let t = 1400; t < 9400; t += 400) renderer.__runScheduledFrame(t);
  assert.equal(api.earthTileStats().ready > 0, true);
  assert.ok(api.earthTileStats().available && api.earthTileStats().ready > 0, `recovered tiles: ${api.earthTileStats().ready}`);
  renderer.stopPreview();
});

// ─── Z3: Zoom-aware heat clustering (docs/earth-zoom-map-plan.md §8) ───

function z3ClusterRow(overrides = {}) {
  return {
    kind: 'cluster',
    geohash: 'xn7m',
    name: 'Tokyo',
    slug: 'tokyo--japan',
    lat: 35.6,
    lon: 139.7,
    heat: 0.9,
    score: 9,
    active_reel_count: 5,
    new_reel_count: 1,
    location_count: 3,
    sample_names: ['Tokyo', 'Yokohama', 'Chiba'],
    ...overrides,
  };
}

function z3CityRow(overrides = {}) {
  return {
    slug: 'seattle--usa',
    name: 'Seattle',
    lat: 47.6,
    lon: -122.3,
    heat: 0.4,
    score: 1,
    active_reel_count: 1,
    new_reel_count: 0,
    ...overrides,
  };
}

function z3Harness(fetchImpl) {
  const gl = makeMockGl({ deleted: 0 });
  const requests = [];
  const fetch = fetchImpl || (async (url) => {
    requests.push(String(url));
    return { ok: true, json: async () => ({ locations: [] }) };
  });
  const renderer = loadRenderer({ gl, fetch });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  return { gl, requests, renderer, api: renderer.__test };
}

test('Z3 activity request follows the zoom band: globe omits zoom, slippy band sends it', () => {
  const { requests, renderer, api } = z3Harness();
  renderer.setSceneMode('earth');
  assert.equal(requests.length, 1);
  assert.ok(!requests[0].includes('zoom='), `globe request: ${requests[0]}`);
  assert.equal(api.earthActivityRequestZoom(), null);
  assert.ok(!api.earthActivityUrl(null).includes('zoom='), api.earthActivityUrl(null));
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  // S=8 → tileZ round(log2(8)+3.3) = 6 (region band).
  assert.equal(api.earthActivityRequestZoom(), 6);
  assert.equal(api.getEarthState().tileZoom, 6);
  assert.ok(api.earthActivityUrl(6).includes('&zoom=6'), api.earthActivityUrl(6));
  renderer.stopPreview();
});

test('Z3 crossing a zoom band refetches cluster heat once after the debounce', async () => {
  const { requests, renderer, api } = z3Harness();
  renderer.setSceneMode('earth');
  assert.equal(requests.length, 1);
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  api.scheduleEarthActivityRefetch();
  assert.equal(api.earthActivityFetchState().pending, true);
  api.scheduleEarthActivityRefetch(); // repeat schedules are no-ops: one countdown
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(requests.length, 2);
  assert.ok(requests[1].includes('&zoom=6'), `band request: ${requests[1]}`);
  // earthActivityFetchState crosses the vm realm — compare fields, not objects.
  assert.equal(api.earthActivityFetchState().zoom, 6);
  assert.equal(api.earthActivityFetchState().pending, false);
  renderer.stopPreview();
});

test('Z3 per-frame scheduling still fires the band fetch (no re-arm starvation)', async () => {
  // updateEarthTiles calls scheduleEarthActivityRefetch() every frame: the
  // countdown must survive repeat scheduling and fire once with the live
  // band (re-arming every frame would starve the fetch while frames run).
  const { requests, renderer, api } = z3Harness();
  renderer.setSceneMode('earth');
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  api.scheduleEarthActivityRefetch();
  await new Promise((resolve) => setTimeout(resolve, 200));
  api.scheduleEarthActivityRefetch();
  await new Promise((resolve) => setTimeout(resolve, 200));
  api.scheduleEarthActivityRefetch();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(requests.length, 2);
  assert.ok(requests[1].includes('&zoom=6'), `band request: ${requests[1]}`);
  renderer.stopPreview();
});

test('Z3 zooming back before the window skips the band fetch', async () => {
  const { requests, renderer, api } = z3Harness();
  renderer.setSceneMode('earth');
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  api.scheduleEarthActivityRefetch();
  assert.equal(api.earthActivityFetchState().pending, true);
  api.setEarthZoom(1); // back to globe before the window elapses
  await new Promise((resolve) => setTimeout(resolve, 350));
  // Fire-time band matches the landed band: nothing to fetch.
  assert.equal(requests.length, 1);
  assert.equal(api.earthActivityFetchState().pending, false);
  renderer.stopPreview();
});

test('Z3 settling inside the same band triggers no activity refetch', async () => {
  const { requests, renderer, api } = z3Harness();
  renderer.setSceneMode('earth');
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  api.scheduleEarthActivityRefetch();
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(requests.length, 2);
  // S=6 → tileZ round(log2(6)+3.3) = 6: same band, no new request.
  api.setEarthZoom(6, { lat: 21.02, lon: 105.85 });
  api.scheduleEarthActivityRefetch();
  assert.equal(api.earthActivityFetchState().pending, false);
  assert.equal(api.earthActivityFetchState().zoom, 6);
  assert.equal(requests.length, 2);
  renderer.stopPreview();
});

test('Z3 stale activity responses lose to the newest generation', async () => {
  const resolvers = [];
  const signals = [];
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({
    gl,
    fetch: (_url, opts = {}) => new Promise((resolve) => {
      signals.push(opts.signal || null);
      resolvers.push(resolve);
    }),
  });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  api.loadEarthActivity();
  assert.equal(resolvers.length, 2);
  // The superseded request is aborted outright, not just ignored on arrival.
  assert.equal(signals[0] && signals[0].aborted, true);
  resolvers[1]({
    ok: true,
    json: async () => ({ locations: [{ slug: 'new', lat: 1, lon: 1, heat: 1 }] }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(api.getEarthState().locationSlugs, ['new']);
  resolvers[0]({
    ok: true,
    json: async () => ({ locations: [{ slug: 'stale', lat: 2, lon: 2, heat: 1 }] }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(api.getEarthState().locationSlugs, ['new']);
  renderer.stopPreview();
});

test('Z3 activity resolving after leaving earth mode never lands', async () => {
  const resolvers = [];
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl, fetch: () => new Promise((resolve) => resolvers.push(resolve)) });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  renderer.setSceneMode('reels');
  resolvers[0]({
    ok: true,
    json: async () => ({ locations: [{ slug: 'ghost', lat: 1, lon: 1, heat: 1 }] }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  // Length, not deepEqual: untouched module state is a vm-realm array and
  // strict deep-equal rejects cross-realm prototypes (see the Z1 note above).
  assert.equal(api.getEarthState().locationSlugs.length, 0);
  // Re-entry refetches and lands normally.
  renderer.setSceneMode('earth');
  assert.equal(resolvers.length, 2);
  resolvers[1]({
    ok: true,
    json: async () => ({ locations: [{ slug: 'back', lat: 1, lon: 1, heat: 1 }] }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(api.getEarthState().locationSlugs, ['back']);
  renderer.stopPreview();
});

test('Z3 heat sprites rebuild from cluster rows and hide below the tile band', () => {
  const { renderer, api } = z3Harness();
  renderer.setSceneMode('earth');
  api.setLocationActivity([
    z3ClusterRow(),
    z3ClusterRow({ geohash: 'ww8p', name: 'Shanghai', slug: 'shanghai--china', lat: 31.2, lon: 121.5, heat: 0.5, location_count: 2 }),
    z3CityRow(),
  ]);
  assert.equal(api.earthHeatStats().count, 3);
  assert.equal(api.earthHeatStats().visible, false);
  api.updateEarthHeatSprites(0);
  assert.equal(api.earthHeatStats().visible, false);
  api.updateEarthHeatSprites(1);
  assert.equal(api.earthHeatStats().visible, true);
  // Unhovered base opacity is the tile fade times the sprite alpha.
  closeTo(api.earthHeatStats().opacity, 0.85);
  renderer.stopPreview();
});

test('Z3 hovered clusters brighten and grow their heat sprite', () => {
  const { renderer, api } = z3Harness();
  renderer.setSceneMode('earth');
  api.setLocationActivity([z3ClusterRow(), z3CityRow()]);
  api.updateEarthHeatSprites(1);
  const baseScale = api.earthHeatStats().scale;
  api.setEarthHoveredIndex(0);
  api.updateEarthHeatSprites(1);
  // Sprite[0] is the hottest row; the hover boost is 1.18x size, 1.15x alpha.
  closeTo(api.earthHeatStats().scale, baseScale * 1.18);
  closeTo(api.earthHeatStats().opacity, 0.85 * 1.15);
  api.setEarthHoveredIndex(-1);
  api.updateEarthHeatSprites(1);
  closeTo(api.earthHeatStats().scale, baseScale);
  closeTo(api.earthHeatStats().opacity, 0.85);
  renderer.stopPreview();
});

test('Z3 cluster taps always drill deeper; city taps keep the select flow', () => {
  const selected = [];
  const renderer = loadRenderer();
  renderer.init(null, { onSelectLocation: (location) => { selected.push(location.slug); return true; } });
  const api = renderer.__test;
  const C = api.earthZoomConstants();
  api.setLocationActivity([
    z3ClusterRow(),
    z3CityRow(),
    z3ClusterRow({ geohash: 'u4pr', name: 'Solo City', slug: 'solo--usa', lat: 40, lon: -100, location_count: 1 }),
  ]);
  const hit = { hit: true, local: { x: 0, y: 0, z: 1 } };
  // Below the city band a cluster tap zooms to the city band, centered on the cell.
  assert.equal(api.handleEarthTap(0, hit), 'zoom-cluster');
  assert.equal(api.getEarthState().zoomTarget, C.city);
  const focus = api.getEarthState().focus;
  assert.equal(focus.lat, 35.6);
  assert.equal(focus.lon, 139.7);
  assert.deepEqual(selected, []);
  // At/above the band clusters keep drilling instead of selecting.
  api.setEarthZoom(C.city, { lat: 0, lon: 0 });
  assert.equal(api.handleEarthTap(0, hit), 'zoom-cluster');
  assert.equal(api.getEarthState().zoomTarget, Math.min(C.max, C.city * C.step));
  assert.deepEqual(selected, []);
  // A lone city row below the band zooms; at the band it selects.
  api.setEarthZoom(1);
  assert.equal(api.handleEarthTap(1, hit), 'zoom-zone');
  assert.deepEqual(selected, []);
  api.setEarthZoom(C.city, { lat: 47.6, lon: -122.3 });
  assert.equal(api.handleEarthTap(1, hit), 'select');
  assert.deepEqual(selected, ['seattle--usa']);
  // A single-city "cluster" behaves like a city row: selectable at the band.
  assert.equal(api.handleEarthTap(2, hit), 'select');
  assert.deepEqual(selected, ['seattle--usa', 'solo--usa']);
});

test('Z3 OPEN FEED drills into clusters and opens city feeds', async () => {
  const selected = [];
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  // Reject the feed swap so the globe stays up for the rest of the test.
  renderer.init(null, { onSelectLocation: (location) => { selected.push(location.slug); return false; } });
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  api.setLocationActivity([z3ClusterRow(), z3CityRow()]);
  const C = api.earthZoomConstants();
  api.setEarthHoveredIndex(0);
  api.executeControl('earth_open_feed');
  // Clusters have no feed of their own — the dock drills into the cell.
  assert.deepEqual(selected, []);
  assert.equal(api.getEarthState().zoomTarget, C.city);
  api.setEarthHoveredIndex(1);
  api.executeControl('earth_open_feed');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(selected, ['seattle--usa']);
  // Nothing under the cursor → the dock asks the user to point at a zone.
  api.setEarthHoveredIndex(-1);
  api.executeControl('earth_open_feed');
  assert.equal(api.getEarthState().notificationText, 'POINT AT A ZONE FIRST');
  renderer.stopPreview();
});

test('Z3 label reads clusters as city counts with heat', () => {
  const { renderer, api } = z3Harness();
  renderer.setSceneMode('earth');
  api.setLocationActivity([
    z3ClusterRow({ heat: 0.8 }),
    z3ClusterRow({ geohash: 'ww8p', name: 'Shanghai', slug: 'shanghai--china', lat: 31.2, lon: 121.5, heat: 0.4, location_count: 2 }),
  ]);
  renderer.__runScheduledFrame(32);
  assert.ok(api.getEarthLabelDetail().includes('2 CLUSTERS'), `label: ${api.getEarthLabelDetail()}`);
  api.setEarthHoveredIndex(0);
  renderer.__runScheduledFrame(64);
  assert.ok(api.getEarthLabelDetail().includes('3 CITIES'), `label: ${api.getEarthLabelDetail()}`);
  assert.ok(api.getEarthLabelDetail().includes('80% HEAT'), `label: ${api.getEarthLabelDetail()}`);
  renderer.stopPreview();
});

test('Z3 hovering a cluster loads previews for its slug', async () => {  // Regression: server cluster rows must carry a usable slug end to end —
  // the host resolves previews (and feeds) by slug, so a slug-less row
  // silently shows no preview on hover.
  const gl = makeMockGl({ deleted: 0 });
  let requestedLocation = null;
  const renderer = loadRenderer({ gl });
  renderer.init(null, {
    onPreviewLocation: async (location) => {
      requestedLocation = location.slug;
      return [{ url: '/media/one.mp4', title: 'One' }];
    },
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  await new Promise((resolve) => setImmediate(resolve));
  renderer.__test.setLocationActivity([
    z3ClusterRow({ slug: 'tokyo--japan', primary_slug: 'tokyo--japan' }),
  ]);
  await renderer.__test.loadEarthPreviewNow(0);
  assert.equal(requestedLocation, 'tokyo--japan');
  assert.equal(renderer.__test.getEarthState().previewItemCount, 1);
  renderer.stopPreview();
});

test('Z3 cleanup resets the zoom-tracked fetch and heat overlay', async () => {
  const { requests, renderer, api } = z3Harness();
  renderer.setSceneMode('earth');
  api.setLocationActivity([z3ClusterRow()]);
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  api.scheduleEarthActivityRefetch();
  assert.equal(api.earthActivityFetchState().pending, true);
  assert.equal(api.earthHeatStats().count, 1);
  api.cleanup();
  assert.equal(api.getEarthState().zoom, 1);
  assert.equal(api.earthActivityFetchState().zoom, null);
  assert.equal(api.earthActivityFetchState().pending, false);
  assert.equal(api.earthHeatStats().count, 0);
  // The cleared debounce timer never fires its band fetch.
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(requests.length, 1);
  renderer.stopPreview();
});

test('Z3 geohash cells decode to bounds containing the encoded point', () => {
  const api = loadRenderer().__test;
  // Reference vector shared with the server suite: (42.6, -5.6) → 'ezs42'.
  const cell = api.earthGeohashCellBounds('ezs42');
  assert.ok(cell, 'decodable');
  assert.ok(cell.latLo < 42.6 && 42.6 < cell.latHi, JSON.stringify(cell));
  assert.ok(cell.lonLo < -5.6 && -5.6 < cell.lonHi, JSON.stringify(cell));
  // Finer prefixes nest: the angular half-extent strictly shrinks.
  const r2 = api.earthGeohashCellAngularRadius('ez');
  const r3 = api.earthGeohashCellAngularRadius('ezs');
  const r4 = api.earthGeohashCellAngularRadius('ezs4');
  const r5 = api.earthGeohashCellAngularRadius('ezs42');
  assert.ok(r2 > r3 && r3 > r4 && r4 > r5 && r5 > 0, `${r2} > ${r3} > ${r4} > ${r5}`);
  // A precision-5 cell is sub-kilometer-scale: well under a hundredth of a radian.
  assert.ok(r5 < 0.01, `p5 extent ${r5}`);
  // Undecodable input degrades to null / zero, never throws.
  assert.equal(api.earthGeohashCellBounds(''), null);
  assert.equal(api.earthGeohashCellBounds('ezs42!'), null);
  assert.equal(api.earthGeohashCellBounds('ezs42ezs42ezs'), null);
  assert.equal(api.earthGeohashCellBounds(null), null);
  assert.equal(api.earthGeohashCellAngularRadius('!'), 0);
});

test('Z3 cluster radius covers the cell but never drops below the heat floor', () => {
  const api = loadRenderer().__test;
  // Continent cell (p2 ≈ 0.11 rad) at zero heat: the floor holds exactly.
  assert.equal(api.earthZoneAngularRadius({ kind: 'cluster', geohash: 'ez', heat: 0 }), 0.11);
  // City cell (p5, sub-milliradian): the heat base dominates, unchanged.
  closeTo(api.earthZoneAngularRadius({ kind: 'cluster', geohash: 'ezs42', heat: 0.9 }), 0.11 + 0.9 * 0.12);
  // City rows and geohash-less clusters keep the legacy heat ramp verbatim.
  closeTo(api.earthZoneAngularRadius({ heat: 0.5 }), 0.11 + 0.5 * 0.12);
  closeTo(api.earthZoneAngularRadius({ kind: 'cluster', heat: 0.5 }), 0.11 + 0.5 * 0.12);
  closeTo(api.earthZoneAngularRadius({ kind: 'cluster', geohash: 123, heat: 0.5 }), 0.11 + 0.5 * 0.12);
});

test('Z3 visible bbox tracks the zoomed patch and feeds the activity URL', () => {
  const { renderer, api } = z3Harness();
  renderer.setSceneMode('earth');
  assert.equal(api.earthVisibleBbox(), null);
  assert.ok(!api.earthActivityUrl(null).includes('bbox='));
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  const bbox = api.earthVisibleBbox();
  assert.ok(bbox, 'bbox inside the tile band');
  assert.ok(bbox.west < 105.85 && 105.85 < bbox.east, JSON.stringify(bbox));
  assert.ok(bbox.south < 21.02 && 21.02 < bbox.north, JSON.stringify(bbox));
  assert.ok(bbox.west >= -180 && bbox.east <= 180 && bbox.south >= -90 && bbox.north <= 90);
  assert.ok(bbox.east - bbox.west < 100, `tile-ring span: ${bbox.east - bbox.west}`);
  const url = api.earthActivityUrl(6);
  const match = url.match(/&bbox=([^&]+)/);
  assert.ok(match, url);
  const parts = match[1].split(',').map(Number);
  assert.equal(parts.length, 4);
  assert.ok(parts.every(Number.isFinite), match[1]);
  assert.equal(parts[0], bbox.west);
  assert.equal(parts[3], bbox.north);
  // R4 dateline wrap: the tile set wraps (mod 2^z) so the box is a crossing
  // box (west > east) covering both sides instead of a clipped sliver.
  api.setEarthZoom(16384, { lat: 0, lon: 179.999 });
  const edge = api.earthVisibleBbox();
  assert.ok(edge && edge.west > 179.9 && edge.west <= 180, JSON.stringify(edge));
  assert.ok(edge.east >= -180 && edge.east < edge.west, JSON.stringify(edge));
  // Wrapped visible set contains tiles on both sides of the line.
  const wrapped = api.earthTileVisibleSet(api.earthTileZoom(), 0, 179.999, 3);
  const n = 1 << api.earthTileZoom();
  assert.ok(wrapped.some((t) => t.x === n - 1) && wrapped.some((t) => t.x === 0),
    `wrap covers both edges at z=${api.earthTileZoom()}`);
  assert.equal(new Set(wrapped.map((t) => t.key)).size, wrapped.length, 'no duplicate keys');
  renderer.stopPreview();
});

// ─── Z4: Polish — breadcrumb + idle prefetch (docs/earth-zoom-map-plan.md §9) ──

test('Z4 zoom percent maps the exponential range onto 0–100', () => {
  const api = loadRenderer().__test;
  api.setEarthZoom(1);
  assert.equal(api.earthZoomPercent(), 0);
  api.setEarthZoom(8);
  assert.equal(api.earthZoomPercent(), 21); // round(100·3/14)
  api.setEarthZoom(16384);
  assert.equal(api.earthZoomPercent(), 100);
});

test('Z4 breadcrumb titles the zoomed globe; globe scale keeps the legacy title', () => {
  const { renderer, api } = z3Harness();
  renderer.setSceneMode('earth');
  api.setLocationActivity([z3CityRow()]);
  api.setEarthHoveredIndex(0);
  renderer.__runScheduledFrame(32);
  assert.equal(api.getEarthLabelTitle(), 'Seattle');
  // The detail line is untouched by the breadcrumb (license suffix safe).
  assert.ok(!api.getEarthLabelDetail().includes('WORLD'));
  api.setEarthZoom(8, { lat: 47.6, lon: -122.3 });
  renderer.__runScheduledFrame(64);
  assert.equal(api.getEarthLabelTitle(), 'WORLD › Seattle · 21%');
  api.setEarthHoveredIndex(-1);
  renderer.__runScheduledFrame(96);
  assert.equal(api.getEarthLabelTitle(), 'WORLD · 21%');
  renderer.stopPreview();
});

test('Z4 idle prefetch warms the next band so zoom-in starts textured', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  const loadedUrls = [];
  api.setEarthTileImageLoader((url, onLoad) => { loadedUrls.push(url); onLoad({ width: 256, height: 256 }); });
  renderer.setSceneMode('earth');
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  for (let t = 200; t <= 1200; t += 200) renderer.__runScheduledFrame(t);
  assert.equal(api.earthTileStats().band, 6);
  // Parent LOD is retained in the visible cache; the side prefetch cache is separate.
  assert.ok(api.earthTileStats().tracked <= 90);
  const pre = api.earthTilePrefetchStats();
  assert.equal(pre.size, 4);
  assert.equal(pre.ready, 4);
  // The 4 warmed children of the z6 center tile…
  const c = api.earthTileXY(21.02, 105.85, 6);
  const cx = Math.floor(c.x), cy = Math.floor(c.y);
  const warmed = [];
  for (let oy = 0; oy <= 1; oy++) {
    for (let ox = 0; ox <= 1; ox++) {
      warmed.push(`/api/reels/map-tiles/base/7/${2 * cx + ox}/${2 * cy + oy}.png`);
    }
  }
  const countOf = (u) => loadedUrls.filter((v) => v === u).length;
  assert.ok(warmed.every((u) => countOf(u) === 1), 'each warmed child fetched exactly once');
  // …materialize with zero new fetches on zoom-in.
  api.setEarthZoom(16, { lat: 21.02, lon: 105.85 });
  for (let t = 1400; t <= 2400; t += 200) renderer.__runScheduledFrame(t);
  assert.equal(api.earthTileStats().band, 7);
  assert.ok(warmed.every((u) => countOf(u) === 1), 'no refetch of warmed children');
  assert.ok(api.earthTileStats().ready >= 4, `warmed children ready (${api.earthTileStats().ready})`);
  api.cleanup(); // clear the band-change refetch timer before teardown
  renderer.stopPreview();
});

// ─── v2 tile composite: CARTO base + labels layers, GPU-side tint ───

function recordingCanvasDocument() {
  const ops = [];
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop === 'ops') return ops;
      if (prop === 'drawImage') return (img) => ops.push(['draw', img && img.tag, target.globalCompositeOperation, target.globalAlpha]);
      if (prop === 'fillRect') return () => ops.push(['fill', target.fillStyle, target.globalCompositeOperation]);
      if (!(prop in target)) target[prop] = () => {};
      return target[prop];
    },
    set(target, prop, value) { target[prop] = value; return true; },
  });
  return { ops, canvas: { width: 0, height: 0, getContext: () => ctx } };
}

test('R5: tile canvas normalizes the base; tint + labels composite in the shader', () => {
  const renderer = loadRenderer();
  const api = renderer.__test;
  // composeEarthTileCanvas uses document.createElement; swap in a recorder.
  const rec = recordingCanvasDocument();
  api.setEarthTileCanvasFactory(() => rec.canvas);
  const out = api.composeEarthTileCanvas({ base: { tag: 'base', width: 512, height: 512 }, labels: { tag: 'labels', width: 512, height: 512 } });
  assert.equal(out, rec.canvas);
  assert.equal(rec.canvas.width, 512);
  // R5 decision (owner): base-only GPU tint. The canvas draws the RAW base —
  // no screen/multiply fills, no labels draw. Tint + untinted labels mix in
  // installEarthTileShader (fragment string below).
  const kinds = rec.ops.map((o) => o[0] + ':' + (o[1] || ''));
  assert.deepEqual(kinds, ['draw:base']);
  assert.equal(rec.ops[0][2], 'source-over');
  // Raw mode: identical canvas (raw is a shader uniform, uTileTintStrength=0).
  const rec2 = recordingCanvasDocument();
  api.setEarthTileCanvasFactory(() => rec2.canvas);
  api.setDebugFlags({ earthstyle: 'raw' });
  api.composeEarthTileCanvas({ base: { tag: 'base', width: 512, height: 512 }, labels: { tag: 'labels', width: 512, height: 512 } });
  assert.deepEqual(rec2.ops.map((o) => o[0]), ['draw']);
  api.setDebugFlags({ earthstyle: 'holo' });
  // Missing labels layer still yields a (label-free) tile; missing base → null.
  const rec3 = recordingCanvasDocument();
  api.setEarthTileCanvasFactory(() => rec3.canvas);
  assert.ok(api.composeEarthTileCanvas({ base: { tag: 'base', width: 512, height: 512 }, labels: null }));
  assert.equal(api.composeEarthTileCanvas({ base: null, labels: null }), null);
  api.setEarthTileCanvasFactory(null);
  // GPU mix: base tinted (screen-lift + multiply-hue), labels by own alpha.
  assert.match(rendererSource, /uniform sampler2D labelsMap;/);
  assert.match(rendererSource, /tileLifted = 1\.0 - \(1\.0 - diffuseColor\.rgb\) \* \(1\.0 - uTileTintLift\)/);
  assert.match(rendererSource, /tileTinted = tileLifted \* uTileTintHue \* uTileTintDepth/);
  assert.match(rendererSource, /mix\(diffuseColor\.rgb, tileTinted, uTileTintStrength\)/);
  assert.match(rendererSource, /texture2D\(labelsMap, vMapUv\)/);
  assert.match(rendererSource, /mix\(tileRgb, tileLabels\.rgb, tileLabels\.a \* uTileLabelsAlpha\)/);
  assert.match(rendererSource, /earth-tile-holo-v1/);
});

test('map tiles sample with mipmaps + anisotropy; UI keeps linear', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const THREE = renderer.getThree();
  const api = renderer.__test;
  const tex = api.applyEarthTileSampling(new THREE.Texture());
  assert.equal(tex.generateMipmaps, true);
  assert.equal(tex.minFilter, THREE.LinearMipmapLinearFilter);
  assert.equal(tex.magFilter, THREE.LinearFilter);
  assert.ok(tex.anisotropy >= 1 && tex.anisotropy <= 8);
  assert.equal(api.earthTileLayerUrl('labels', 5, 3, 2), '/api/reels/map-tiles/labels/5/3/2.png');
  renderer.stopPreview();
});

test('no labels tile is asked for when the host says the server has none', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  const api = renderer.__test;
  const urls = [];
  const earthTiles = (callbacks) => {
    urls.length = 0;
    renderer.init(null, callbacks);
    renderer.startPreview(makePreviewCanvas(gl));
    renderer.setSceneMode('earth');
    renderer.__runScheduledFrame(16);
    // A fresh view each time: the image cache answers for tiles already seen.
    api.setEarthTileImageLoader((url, onLoad) => { urls.push(url); onLoad({ width: 256, height: 256 }); });
    api.setEarthZoom(8, { lat: 21.02, lon: 105.85 + earthTiles.runs * 60 });
    earthTiles.runs += 1;
    renderer.__runScheduledFrame(200);
    renderer.__runScheduledFrame(400);
    const stats = api.earthTileStats();
    assert.ok(stats.tracked > 0);
    assert.equal(stats.ready, stats.tracked);
    api.cleanup();
    renderer.stopPreview();
    return urls.filter((url) => url.includes('/labels/')).length;
  };
  earthTiles.runs = 0;
  assert.equal(earthTiles({ mapLabels: false }), 0);
  assert.equal(earthTiles({ mapLabels: false }), 0, 'nor on the next visit to the globe');
  assert.ok(earthTiles({ mapLabels: true }) >= 49, 'labels still ride every fine tile');
  assert.ok(earthTiles({}) >= 49, 'a host that does not say keeps the labels');
});

test('a failed labels layer still materializes the tile; failed base does not', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  renderer.__runScheduledFrame(16);
  api.setEarthTileImageLoader((url, onLoad, onError) => {
    if (url.includes('/labels/')) onError(new Error('labels down'));
    else onLoad({ width: 512, height: 512 });
  });
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  renderer.__runScheduledFrame(200);
  renderer.__runScheduledFrame(400);
  const stats = api.earthTileStats();
  assert.ok(stats.tracked > 0);
  assert.equal(stats.ready, stats.tracked, 'labels outage is non-fatal');
  assert.ok(!api.getEarthLabelDetail().includes('OFFLINE'));
  api.cleanup();
  renderer.stopPreview();
});

// ─── Top-down street experiment (?topdown=1) ───

function topdownHarness(options = {}) {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl, ...options });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  return { renderer, api: renderer.__test };
}

test('top-down facing is the default for any zoom past the globe; ?topdown=0 restores the legacy table', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthZoom(1);
  assert.equal(api.earthTopdownActive(), false); // full globe: free spin, no focus
  api.setEarthZoom(2, { lat: 35.67, lon: 139.65 });
  assert.equal(api.earthTopdownActive(), true);  // no city-band threshold any more
  api.setEarthZoom(64, { lat: 35.67, lon: 139.65 });
  assert.equal(api.earthTopdownActive(), true);
  api.setDebugFlags({ topdown: false });
  assert.equal(api.earthTopdownActive(), false);
  api.cleanup();
  renderer.stopPreview();
});

test('topdown relaxed clamp faces high-latitude foci exactly', () => {
  const api = loadRenderer().__test;
  const norm = (v) => {
    const l = Math.hypot(v.x, v.y, v.z) || 1;
    return { x: v.x / l, y: v.y / l, z: v.z / l };
  };
  // Negated view axis (surface->head): the outside-view solve target.
  const t = norm({ x: 0, y: 0.281, z: 0.960 });
  for (const [lat, lon] of [[70, 0], [80, 10], [-75, -60]]) {
    const v = api.locationToUnit(lat, lon);
    const legacy = api.solveEarthFocusRotation(lat, lon, t); // ±1.2 clamp
    const dl = api.rotateEarthDir(v, legacy.yaw, legacy.pitch);
    const legacyRes = 1 - (dl.x * t.x + dl.y * t.y + dl.z * t.z);
    const wide = api.solveEarthFocusRotation(lat, lon, t, 2.9);
    const dw = api.rotateEarthDir(v, wide.yaw, wide.pitch);
    const wideRes = 1 - (dw.x * t.x + dw.y * t.y + dw.z * t.z);
    assert.ok(Math.abs(wide.pitch) <= 2.9 + 1e-9, `relaxed clamp holds at (${lat},${lon})`);
    closeTo(wideRes, 0, 1e-6); // exact facing with the relaxed clamp
    assert.ok(legacyRes >= wideRes, `legacy never beats relaxed at (${lat},${lon})`);
  }
  // The legacy clamp binds near the pole (documents why the param exists).
  const polar = api.solveEarthFocusRotation(87, 0, t);
  assert.equal(Math.abs(polar.pitch), 1.2);
});

test('topdown zoom lands perpendicular even near the pole', () => {
  const { renderer, api } = topdownHarness();
  api.setDebugFlags({ topdown: true });
  api.zoomEarthTo(80, 10, 512);
  api.advanceEarthZoom(100000); // settle the animation
  const st = api.getEarthState();
  assert.equal(st.zoom, 512);
  // View dir from the live anchor (head defaults to (0,1.6,0) headless).
  const A = st.anchor;
  const l = Math.hypot(A.x - 0, A.y - 1.6, A.z - 0) || 1;
  const vd = { x: (0 - A.x) / l, y: (1.6 - A.y) / l, z: (0 - A.z) / l };
  const dir = api.rotateEarthDir(api.locationToUnit(80, 10), st.yaw, st.pitch);
  closeTo(dir.x * vd.x + dir.y * vd.y + dir.z * vd.z, 1, 1e-3);
  renderer.stopPreview();
});

test('topdown drag turns the world on one screen axis, perpendicular throughout, centre stays put', () => {
  // Quest check 2026-12-15: a zoomed grab still moved on both axes. Each drag
  // now locks to its dominant screen axis.
  const { renderer, api } = topdownHarness();
  api.zoomEarthTo(35.67, 139.65, 8);
  api.advanceEarthZoom(100000);
  const centre0 = { ...api.getEarthState().liveCenter };
  const T = renderer.getThree();
  // Screen axes as the viewer sees the zoomed map (head → anchor).
  const A = api.getEarthState().anchor;
  const f = new T.Vector3(A.x, A.y - 1.6, A.z).normalize();
  const right = new T.Vector3().crossVectors(f, new T.Vector3(0, 1, 0)).normalize();
  const up = new T.Vector3().crossVectors(right, f).normalize();
  const worldOf = (st, lat, lon) => {
    const u = api.locationToUnit(lat, lon);
    const q = new T.Quaternion(st.quaternion.x, st.quaternion.y, st.quaternion.z, st.quaternion.w);
    return new T.Vector3(u.x, u.y, u.z).applyQuaternion(q);
  };
  const press = { hit: true, zoneIndex: -1, local: api.locationToUnit(35.67, 139.65) };
  api.beginEarthDrag('mouse', press);
  // Inside the tap tolerance nothing moves.
  api.updateEarthDrag({ local: api.locationToUnit(35.671, 139.651) });
  assert.equal(api.getEarthState().focus.lon, 139.65);
  // Past the tolerance the first update only re-anchors (engaging never jumps)...
  api.updateEarthDrag({ local: api.locationToUnit(38.0, 142.0) });
  assert.equal(api.getEarthState().focus.lon, 139.65);
  assert.equal(api.getEarthState().focus.lat, 35.67);
  // ...then a mostly-sideways drift turns the world sideways only.
  const grab0 = worldOf(api.getEarthState(), 38.0, 142.0);
  api.updateEarthDrag({ local: api.locationToUnit(38.1, 142.4) });
  const grab1 = worldOf(api.getEarthState(), 38.0, 142.0);
  const moved = grab1.clone().sub(grab0);
  assert.ok(Math.abs(moved.dot(right)) > 1e-4, `the grab moved sideways (${moved.dot(right)})`);
  assert.ok(Math.abs(moved.dot(up)) < Math.abs(moved.dot(right)) * 0.05,
    `no vertical move (${moved.dot(up)} vs ${moved.dot(right)})`);
  // The lock holds for the drag: a later mostly-vertical move stays sideways.
  api.updateEarthDrag({ local: api.locationToUnit(39.0, 142.45) });
  const grab2 = worldOf(api.getEarthState(), 38.0, 142.0);
  const moved2 = grab2.clone().sub(grab0);
  assert.ok(Math.abs(moved2.dot(up)) < Math.abs(moved2.dot(right)) * 0.05,
    `still no vertical move (${moved2.dot(up)} vs ${moved2.dot(right)})`);
  // Perpendicular through the pan, and the globe centre never translated.
  closeTo(focusFacing(renderer, api), 1, 1e-9);
  const centre1 = api.getEarthState().liveCenter;
  assert.ok(Math.hypot(centre1.x - centre0.x, centre1.y - centre0.y, centre1.z - centre0.z) < 1e-9, 'sphere rotated in place');
  assert.equal(api.endEarthDrag('mouse', null), false); // a real drag, never a tap
  // A mostly-vertical drag turns the world vertically only.
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: api.locationToUnit(35.6, 139.6) });
  api.updateEarthDrag({ local: api.locationToUnit(37.0, 140.0) });
  const st = api.getEarthState();
  const g0 = worldOf(st, 37.0, 140.0);
  api.updateEarthDrag({ local: api.locationToUnit(37.4, 140.1) });
  const g1 = worldOf(api.getEarthState(), 37.0, 140.0).sub(g0);
  assert.ok(Math.abs(g1.dot(up)) > 1e-4, `the grab moved vertically (${g1.dot(up)})`);
  assert.ok(Math.abs(g1.dot(right)) < Math.abs(g1.dot(up)) * 0.05,
    `no sideways move (${g1.dot(right)} vs ${g1.dot(up)})`);
  renderer.stopPreview();
});

test('zoomed: a pause mid-drag lets the same drag switch axis without letting go', () => {
  let clock = 0;
  const { renderer, api } = topdownHarness({ now: () => clock });
  const T = renderer.getThree();
  const run = (pause) => {
    api.zoomEarthTo(35.67, 139.65, 8);
    api.advanceEarthZoom(100000);
    const st0 = api.getEarthState();
    const A = st0.anchor;
    const f = new T.Vector3(A.x, A.y - 1.6, A.z).normalize();
    const right = new T.Vector3().crossVectors(f, new T.Vector3(0, 1, 0)).normalize();
    const up = new T.Vector3().crossVectors(right, f).normalize();
    // A pointer held at world point P: the radial ray onto the map there.
    const at = (P) => {
      const c = api.getEarthState().liveCenter;
      const n = P.clone().sub(new T.Vector3(c.x, c.y, c.z)).normalize();
      return api.hitTestEarth(P.clone().addScaledVector(n, 2), n.clone().negate());
    };
    const P0 = earthWorldSample(renderer, api, 35.67, 139.65).point;
    api.beginEarthDrag('pointer', at(P0));
    let P = P0.clone();
    for (let i = 1; i <= 6; i++) { clock += 16; P = P0.clone().addScaledVector(right, 0.02 * i); api.updateEarthDrag(at(P), 'pointer'); }
    for (let i = 0; pause && i < 13; i++) { clock += 16; api.updateEarthDrag(at(P), 'pointer'); }
    const held = api.unitToLatLon(at(P).local); // the map point under the pointer now
    const Pup = P.clone().addScaledVector(up, 0.06);
    for (let i = 1; i <= 6; i++) { clock += 16; api.updateEarthDrag(at(P.clone().addScaledVector(up, 0.01 * i)), 'pointer'); }
    const under = api.unitToLatLon(at(Pup).local);
    api.endEarthDrag('pointer', null);
    return Math.hypot(under.lat - held.lat, (under.lon - held.lon) * Math.cos(36 * Math.PI / 180));
  };
  // No pause: the map ignores the up move, so a new point sits under the pointer.
  const kept = run(false);
  assert.ok(kept > 0.05, `still sideways-locked without a pause (${kept})`);
  // A pause first: the map follows the up move; the held point stays under
  // the pointer (to within the sideways sliver the vertical lock drops).
  const gap = run(true);
  assert.ok(gap < kept * 0.02, `the map followed the pointer up after the pause (${gap} vs ${kept})`);
  renderer.stopPreview();
});

test('topdown tap still zooms on open globe', () => {
  const { renderer, api } = topdownHarness();
  api.setDebugFlags({ topdown: true });
  api.setEarthZoom(64, { lat: 0, lon: 0 });
  const press = { hit: true, zoneIndex: -1, local: { x: 0, y: 0, z: 1 } };
  api.beginEarthDrag('mouse', press);
  assert.equal(api.endEarthDrag('mouse', press), true); // zoom-point dispatched
  assert.ok(api.getEarthState().zoomTarget > 64);
  renderer.stopPreview();
});

// ─── Hover at every zoom: laser/mouse choke point + street precision ───

test('hover choke point resolves zones and fires previews on any ray', async () => {
  // The XR laser path previously collapsed every hit to "globe" without a
  // zone, so hover highlight + previews never fired on Quest. Both input
  // paths now share updateEarthHoverFromRay.
  const gl = makeMockGl({ deleted: 0 });
  let requestedLocation = null;
  let clock = 1000;
  const renderer = loadRenderer({ gl, now: () => clock });
  renderer.init(null, {
    onPreviewLocation: async (location) => {
      requestedLocation = location.slug;
      return [{ url: '/media/one.mp4', title: 'One' }];
    },
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  await new Promise((resolve) => setImmediate(resolve));
  const api = renderer.__test;
  api.setLocationActivity([
    { slug: 'zone-a', name: 'Zone A', lat: 20, lon: 10, heat: 1 },
  ]);
  // Enter through the production zoom flow so facing/anchor/center are
  // consistent, then read every vector back from live state (no defaults
  // assumed). Ray starts outside the globe along the zone normal.
  api.zoomEarthTo(20, 10, 1);
  api.advanceEarthZoom(100000);
  const st = api.getEarthState();
  const R = 0.676 * st.zoom;
  const u = api.locationToUnit(20, 10);
  const n = api.rotateEarthDir(u, st.yaw, st.pitch);
  const surf = { x: st.liveCenter.x + n.x * R, y: st.liveCenter.y + n.y * R, z: st.liveCenter.z + n.z * R };
  const origin = { x: surf.x + n.x * 2, y: surf.y + n.y * 2, z: surf.z + n.z * 2 };
  const ray = { x: -n.x, y: -n.y, z: -n.z };
  assert.equal(api.updateEarthHoverFromRay(origin, ray), 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requestedLocation, null, 'the first fetch waits out the dwell');
  // The same per-frame hover call fires it once the ray has rested.
  clock += 250;
  assert.equal(api.updateEarthHoverFromRay(origin, ray), 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requestedLocation, 'zone-a');
  renderer.__runScheduledFrame(48); // label repaints in the frame loop
  assert.ok(api.getEarthLabelDetail().length > 0);
  // Sky ray (radially outward from outside the globe): guaranteed miss.
  requestedLocation = null;
  assert.equal(api.updateEarthHoverFromRay(origin, { x: n.x, y: n.y, z: n.z }), -1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requestedLocation, null);
  assert.equal(api.getEarthState().previewLocationIndex, -1);
  renderer.stopPreview();
});

test('half-angle warp is identity at globe scale and round-trips full-sphere directions', () => {
  const { renderer, api } = topdownHarness();
  const focus = api.locationToUnit(37.7, -122.4);
  const samples = [
    api.locationToUnit(37.7, -122.4), api.locationToUnit(0, 0),
    api.locationToUnit(-60, 179.9), api.locationToUnit(89.9, -180),
    { x: -focus.x, y: -focus.y, z: -focus.z },
  ];
  for (const sample of samples) {
    const identity = api.earthWarpLocal(sample, 1, focus);
    assert.ok(Math.hypot(identity.x - sample.x, identity.y - sample.y, identity.z - sample.z) < 1e-9);
    const warped = api.earthWarpLocal(sample, 16384, focus);
    const restored = api.earthUnwarpLocal(warped, 16384, focus);
    assert.ok(Number.isFinite(warped.x + restored.x));
    assert.ok(Math.hypot(restored.x - sample.x, restored.y - sample.y, restored.z - sample.z) < 1e-6);
  }
  renderer.stopPreview();
});

test('warp contract: local derivative equals k, monotonic, angular round-trip ≤1e-6 rad', () => {
  const { renderer, api } = topdownHarness();
  const focus = api.locationToUnit(0, 0); // (0,0,1)
  const norm = (v) => {
    const l = Math.hypot(v.x, v.y, v.z) || 1;
    return { x: v.x / l, y: v.y / l, z: v.z / l };
  };
  const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
  const ang = (a, b) => Math.acos(Math.max(-1, Math.min(1, dot(norm(a), norm(b)))));
  // East tangent at (0,0) is +X.
  const east = { x: 1, y: 0, z: 0 };
  for (const S of [4, 8, 64, 512, 16384]) {
    const k = api.earthEffectiveK(S);
    assert.ok(k >= 1, `k>=1 at S=${S}`);
    closeTo(k, api.earthWarpK(S), 1e-12); // ramp complete at/above S=4
    // Local derivative: warped_angle / delta -> k as delta -> 0.
    // Keep k*d small (0.01) so atan/tan nonlinearity stays <1e-3.
    const d = 0.01 / k;
    const sample = norm({ x: Math.sin(d) * east.x + Math.cos(d) * focus.x, y: 0, z: Math.cos(d) * focus.z });
    const warped = api.earthWarpLocal(sample, S, focus);
    const wa = ang(warped, focus);
    const rel = Math.abs(wa / d - k) / k;
    assert.ok(rel < 1e-3, `S=${S} derivative rel err ${rel} (wa=${wa}, k=${k})`);
    // Monotonicity along one azimuth, no folding: warped angles strictly increase to π.
    const geoAngles = [0.01, 0.05, 0.1, 0.3, 0.6, 1.0, 1.5, 2.0, 2.5, Math.PI];
    let prev = -1;
    for (const ga of geoAngles) {
      const s = ga >= Math.PI
        ? { x: -focus.x, y: -focus.y, z: -focus.z }
        : norm({ x: Math.sin(ga) * east.x + Math.cos(ga) * focus.x, y: 0, z: Math.cos(ga) * focus.z });
      const w = api.earthWarpLocal(s, S, focus);
      const waa = ang(w, focus);
      assert.ok(waa > prev, `S=${S} monotonic at ga=${ga}: ${waa} <= ${prev}`);
      assert.ok(waa <= Math.PI + 1e-9, `S=${S} no fold past π at ga=${ga}`);
      prev = waa;
    }
    // Antipode preserved (bijective, not folded into near-side band).
    const anti = { x: -focus.x, y: -focus.y, z: -focus.z };
    const wAnti = api.earthWarpLocal(anti, S, focus);
    assert.ok(ang(wAnti, anti) < 1e-9, `S=${S} antipode preserved`);
    // But interaction must reject it: cap fade is 0 past ~100°.
    assert.equal(api.earthWarpCapFade(anti, S), 0);
  }
  // Angular round-trip across scales × edge geographies.
  const geos = [
    api.locationToUnit(0, 0), api.locationToUnit(37.7, -122.4),
    api.locationToUnit(-60, 179.9), api.locationToUnit(89.9, -180),
    api.locationToUnit(-89.9, 45), api.locationToUnit(0, 180),
    { x: -focus.x, y: -focus.y, z: -focus.z },
  ];
  for (const S of [2, 4, 8, 16, 64, 256, 512, 4096, 16384]) {
    for (const g of geos) {
      const w = api.earthWarpLocal(g, S, focus);
      const r = api.earthUnwarpLocal(w, S, focus);
      assert.ok(Number.isFinite(r.x + r.y + r.z), `finite S=${S}`);
      assert.ok(ang(r, g) <= 1e-6, `S=${S} angular round-trip ${ang(r, g)}`);
    }
  }
  // S=1 full-sphere identity including far side (1e-7 allows double rounding).
  for (const g of geos) {
    const id = api.earthWarpLocal(g, 1, focus);
    assert.ok(ang(id, g) < 1e-7, 'S=1 identity');
    assert.equal(api.earthWarpCapFade(g, 1), 1, 'S=1 cap unrestricted');
  }
  renderer.stopPreview();
});

test('warp ramp: globe exact at/below S=2, full magnification from S=4', () => {
  const { renderer, api } = topdownHarness();
  assert.equal(api.earthEffectiveK(1), 1);
  assert.equal(api.earthEffectiveK(2), 1);
  assert.equal(api.earthEffectiveK(0.5), 1);
  // At/above S=4 the effective magnification is the full contract k.
  for (const S of [4, 8, 64, 512, 16384]) {
    closeTo(api.earthEffectiveK(S), api.earthWarpK(S), 1e-12);
  }
  // Monotonic ramp across the blend band, bounded by [1, k].
  let prev = 1;
  for (const S of [2, 2.5, 3, 3.5, 4]) {
    const k = api.earthEffectiveK(S);
    assert.ok(k >= prev && k <= api.earthWarpK(S) + 1e-12, `ramp at S=${S}: ${k}`);
    prev = k;
  }
  // Ramped warp is still bijective: round-trips hold mid-ramp.
  const focus = api.locationToUnit(16.07, 108.22);
  const sample = api.locationToUnit(0, 0);
  const w = api.earthWarpLocal(sample, 2.64, focus);
  const r = api.earthUnwarpLocal(w, 2.64, focus);
  assert.ok(Math.hypot(r.x - sample.x, r.y - sample.y, r.z - sample.z) < 1e-9);
  // Heat compensation: canvas radii and sprite scales divide by k_eff, so the
  // rendered halo holds its geographic size (no globe-sized halos at 10%).
  api.setEarthZoom(2.64, { lat: 16.07, lon: 108.22 });
  const eff = api.earthEffectiveK(2.64);
  assert.ok(eff > 1 && eff < api.earthWarpK(2.64), `partial ramp at 10%: ${eff}`);
  renderer.stopPreview();
});

test('tiles-absent stand-down: degraded zoom is a clean undistorted globe', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  // Degrade the tile layer with consecutive failures.
  api.setEarthTileImageLoader((url, onLoad, onError) => { onError(new Error('boom')); });
  api.setEarthZoom(64, { lat: 16.07, lon: 108.22 });
  for (let t = 200; t < 1600; t += 200) renderer.__runScheduledFrame(t);
  assert.equal(api.earthTileStats().available, false);
  assert.equal(api.earthWarpTilesLive(), false);
  // Magnification stands down: warp is identity even street-zoomed…
  assert.equal(api.earthEffectiveK(64), 1);
  assert.equal(api.earthEffectiveK(16384), 1);
  const focus = api.locationToUnit(16.07, 108.22);
  const sample = api.locationToUnit(0, 0);
  const w = api.earthWarpLocal(sample, 64, focus);
  assert.ok(Math.hypot(w.x - sample.x, w.y - sample.y, w.z - sample.z) < 1e-9);
  // …the cap lifts (full globe rendered + hittable), and heat radii run raw.
  assert.equal(api.earthWarpCapFade(sample, 64, focus), 1);
  const hit = api.hitTestEarth({ x: 0, y: 1.6, z: 0 }, { x: 0, y: -0.06, z: -1 });
  assert.equal(hit.hit, true, 'far-side stays hittable while stood down');
  renderer.stopPreview();
});

test('warp cap fade is continuous and parent tiles expose immutable subrects', () => {
  const { renderer, api } = topdownHarness();
  assert.equal(api.earthWarpCapFade({ x: 0, y: 0, z: 1 }, 8), 1);
  assert.equal(api.earthWarpCapFade({ x: 0, y: 0, z: -1 }, 8), 0);
  const parent = api.earthTileAncestor(7, 13, 10, 5);
  assert.equal(parent.z, 5);
  assert.equal(parent.x, 3);
  assert.equal(parent.y, 2);
  assert.equal(parent.key, '5/3/2');
  assert.equal(parent.offsetX, 0.25);
  assert.equal(parent.offsetY, 0.5);
  assert.equal(parent.extent, 0.25);
  assert.equal(api.earthTileAncestor(5, 3, 2, 5).extent, 1);
  renderer.stopPreview();
});

test('R4: fallback subrect UVs land in the ancestor quadrant (no V flip)', () => {
  // Numbered-quadrant fixture: child (7,13,10) sits in ancestor (5,3,2) at
  // offset (0.25,0.5) extent 0.25 — UVs must stay inside u∈[0.25,0.5],
  // v∈[0.25,0.5] with the north row on top (v=0.5) and south row below.
  const { renderer, api } = topdownHarness();
  const sub = api.earthTileAncestor(7, 13, 10, 5);
  const geo = api.buildEarthTileGeometry(7, 13, 10, 0.681, sub);
  const uv = geo.attributes.uv.array;
  let uMin = 1, uMax = 0, vMin = 1, vMax = 0;
  for (let i = 0; i < uv.length; i += 2) {
    if (uv[i] < uMin) uMin = uv[i];
    if (uv[i] > uMax) uMax = uv[i];
    if (uv[i + 1] < vMin) vMin = uv[i + 1];
    if (uv[i + 1] > vMax) vMax = uv[i + 1];
  }
  closeTo(uMin, 0.25, 1e-9);
  closeTo(uMax, 0.5, 1e-9);
  closeTo(vMin, 0.25, 1e-9);
  closeTo(vMax, 0.5, 1e-9);
  // Corner orientation: grid (i=0,j=0) is the tile NW corner → subrect top-left.
  closeTo(uv[0], 0.25, 1e-9); // u of NW
  closeTo(uv[1], 0.5, 1e-9);  // v of NW (texture top = north)
  const last = uv.length - 2;
  closeTo(uv[last], 0.5, 1e-9);     // SE u
  closeTo(uv[last + 1], 0.25, 1e-9); // SE v (bottom of subrect)
  renderer.stopPreview();
});

test('R2: pins/heat/tiles/hits coincide through the warp at every scale', () => {
  const { renderer, api } = topdownHarness();
  const samples = [
    { lat: 0, lon: 0 }, { lat: 37.7, lon: -122.4 }, { lat: -33.9, lon: 151.2 },
    { lat: 60, lon: 139.65 }, { lat: -60, lon: -70 },
  ];
  for (const S of [1, 2, 8, 64, 512, 4096, 16384]) {
    api.setEarthZoom(S, { lat: 20, lon: 30 });
    const focus = api.locationToUnit(20, 30);
    for (const g of samples) {
      // earthRenderedDirection (pins/heat path) == earthWarpLocal geography.
      const rd = api.earthRenderedDirection(g.lat, g.lon);
      const w = S > 1.0001
        ? api.earthWarpLocal(api.locationToUnit(g.lat, g.lon), S, focus)
        : api.locationToUnit(g.lat, g.lon);
      const err = Math.hypot(rd.x - w.x, rd.y - w.y, rd.z - w.z);
      assert.ok(err < 1e-9, `S=${S} rendered coincidence err=${err}`);
      // Inverse recovers geography within 1e-6 rad.
      const back = api.earthUnwarpLocal(w, S, focus);
      const geo = api.locationToUnit(g.lat, g.lon);
      const d = Math.max(-1, Math.min(1, back.x * geo.x + back.y * geo.y + back.z * geo.z));
      assert.ok(Math.acos(d) <= 1e-6, `S=${S} inverse coincidence`);
    }
  }
  // Shader-deformed globe is never frustum-culled from stale CPU bounds.
  assert.match(rendererSource, /\n    mesh\.frustumCulled = false;/);
  assert.match(rendererSource, /earthTileGroup\.frustumCulled = false/);
  renderer.stopPreview();
});

test('scale helper uses calibrated great-circle distances and metres below one kilometre', () => {
  const { renderer, api } = topdownHarness();
  const km = api.earthGreatCircleKm({ lat: 0, lon: 0 }, { lat: 0, lon: 1 });
  assert.ok(Math.abs(km - 111.195) < 0.01);
  const large = api.earthNiceScaleDistance(km);
  assert.equal(large.distance, 200);
  assert.equal(large.label, '200 km');
  assert.equal(large.unit, 'km');
  const small = api.earthNiceScaleDistance(0.42);
  assert.equal(small.distance, 500);
  assert.equal(small.label, '500 m');
  assert.equal(small.unit, 'm');
  renderer.stopPreview();
});

test('North Up maps geographic focus and north tangent to the tilted view basis', () => {
  const { renderer, api } = topdownHarness();
  const T = renderer.getThree();
  const fixtures = [[0, 0], [35, 10], [60, 139.65], [-60, -122.3], [0, 180], [90, 45], [-90, -170]];
  for (const topdown of [false, true]) {
    api.setDebugFlags({ topdown });
    for (const [lat, lon] of fixtures) {
      api.setEarthZoom(16, { lat, lon });
      assert.equal(api.resetEarthNorthUp(), true);
      const state = api.getEarthState();
      const q = new T.Quaternion(state.quaternion.x, state.quaternion.y, state.quaternion.z, state.quaternion.w);
      const focus = api.locationToUnit(lat, lon);
      const sourceNormal = new T.Vector3(focus.x, focus.y, focus.z);
      const theta = lon * Math.PI / 180;
      const sourceEast = Math.abs(lat) === 90 ? new T.Vector3(1, 0, 0) : new T.Vector3(Math.cos(theta), 0, -Math.sin(theta));
      const sourceNorth = new T.Vector3().crossVectors(sourceNormal, sourceEast).normalize();
      const view = new T.Vector3(0 - state.anchor.x, 1.6 - state.anchor.y, 0 - state.anchor.z).normalize();
      const targetNorth = new T.Vector3(0, 1, 0).addScaledVector(view, -view.y).normalize();
      const targetEast = new T.Vector3().crossVectors(targetNorth, view).normalize();
      const tilt = topdown ? 0 : api.tableTilt(state.zoom);
      const tiltQ = new T.Quaternion().setFromAxisAngle(targetEast, tilt);
      const targetNormal = view.clone().applyQuaternion(tiltQ);
      const tiltedNorth = targetNorth.clone().applyQuaternion(tiltQ);
      const normal = sourceNormal.clone().applyQuaternion(q);
      const north = sourceNorth.clone().applyQuaternion(q);
      assert.ok(normal.distanceTo(targetNormal) < 1e-9, `focus alignment ${lat}/${lon}, topdown=${topdown}`);
      assert.ok(north.distanceTo(tiltedNorth) < 1e-9, `north tangent ${lat}/${lon}`);
      const bearing = north.clone().addScaledVector(view, -north.dot(view)).normalize();
      assert.ok(bearing.angleTo(targetNorth) < 0.5 * Math.PI / 180, `north bearing ${lat}/${lon}`);
      assert.ok(Math.abs(q.length() - 1) < 1e-12);
      api.advanceEarthZoom(1000);
      assert.deepEqual(api.getEarthState().quaternion, state.quaternion);
      assert.equal(api.getEarthState().northUp, true);
      assert.equal(api.resetEarthNorthUp(), true);
      assert.deepEqual(api.getEarthState().quaternion, state.quaternion, 'repeated reset is deterministic');
    }
  }
  renderer.stopPreview();
});

test('Earth shaders use valid three.js chunks and preserve rim alpha before output', () => {
  assert.match(threeBuildSource, /var beginnormal_vertex =/);
  assert.match(threeBuildSource, /var project_vertex =/);
  assert.match(threeBuildSource, /var opaque_fragment =/);
  assert.match(threeBuildSource, /var dithering_fragment =/);
  assert.match(rendererSource, /replace\('#include <begin_vertex>', '#include <begin_vertex>/);
  assert.match(rendererSource, /vEarthRimViewPosition = - mvPosition\.xyz/);
  assert.match(rendererSource, /diffuseColor\.a \*= earthRim;\s*#include <opaque_fragment>/);
  assert.doesNotMatch(rendererSource, /normalize\(objectNormal\);'\)/);
  assert.doesNotMatch(rendererSource, /vViewPosition\)\), 3\.0\)/);
  assert.match(rendererSource, /earthWarped = 2\.0 \* atan\(uEarthK \* tan\(earthAngle \* 0\.5\)\)/);
  assert.match(rendererSource, /uEarthCapStart/);
  assert.match(rendererSource, /smoothstep\(uEarthCapStart, uEarthCapEnd, earthCapAngle\)/);
  assert.match(rendererSource, /earth-half-angle-adaptive-v5/);
  // Per-fragment equirect lookup replaces three's map chunk (no polar swirl).
  assert.match(threeBuildSource, /var map_fragment = "#ifdef USE_MAP/);
  assert.match(rendererSource, /replace\('#include <map_fragment>'/);
  assert.match(rendererSource, /textureGrad\(map, vec2\(earthU, earthV\)/);
  assert.match(rendererSource, /earthScaleDistanceKm/);
  const { renderer, api } = topdownHarness();
  const geo = api.buildEarthTileGeometry(17, 65536, 65536, 0.681);
  const pos = geo.attributes.position.array;
  for (const value of pos) assert.ok(Number.isFinite(value));
  const km = api.earthScaleDistanceKm(16384, 1);
  assert.ok(km > 0 && km < 1);
  renderer.stopPreview();
});

test('visible scale ruler caption matches geographic endpoints and drawn world span', () => {
  const { renderer, api } = topdownHarness();
  const T = renderer.getThree();
  for (const scale of [2, 8, 64, 512, 16384]) {
    for (const focus of [{ lat: 0, lon: 0 }, { lat: 60, lon: 179.99 }, { lat: -90, lon: 20 }]) {
      const bar = api.earthScaleBar(scale, focus);
      closeTo(api.earthGreatCircleKm(bar.start, bar.end), bar.km, 1e-8);
      const f = api.locationToUnit(focus.lat, focus.lon);
      const a = api.earthWarpLocal(api.locationToUnit(bar.start.lat, bar.start.lon), scale, f);
      const b = api.earthWarpLocal(api.locationToUnit(bar.end.lat, bar.end.lon), scale, f);
      const chord = new T.Vector3(a.x, a.y, a.z).distanceTo(new T.Vector3(b.x, b.y, b.z)) * api.earthVisibleRadius(scale);
      assert.ok(Math.abs(chord - bar.chord) < 1e-7);
      closeTo(bar.pixels * 0.86 / 640, bar.chord, 1e-10);
      assert.ok(bar.pixels > 0 && bar.pixels <= 180.000001);
      const captionKm = parseFloat(bar.caption) * (bar.caption.endsWith(' m') ? 0.001 : 1);
      closeTo(captionKm, bar.km, 1e-10);
      const lines = [], captions = [];
      api.drawEarthScaleBar({ beginPath() {}, moveTo(x,y) { lines.push(['move',x,y]); },
        lineTo(x,y) { lines.push(['line',x,y]); }, stroke() {}, fillText(text) { captions.push(text); } }, bar);
      closeTo(lines[1][1] - lines[0][1], bar.pixels, 1e-10);
      assert.equal(lines.length, 6, 'line and both end ticks');
      assert.equal(captions[0], bar.caption);
    }
  }
  renderer.stopPreview();
});

test('continuous logarithmic easing agrees at 30, 60 and 90 Hz', () => {
  const { renderer, api } = topdownHarness();
  const results = [];
  for (const hz of [30, 60, 90]) {
    api.setEarthZoom(2, { lat: 20, lon: 30 });
    api.advanceEarthZoom(0);
    api.adjustEarthZoom(32);
    for (let i = 1; i <= hz / 5; i++) api.advanceEarthZoom(i * 1000 / hz);
    results.push(api.getEarthState().zoom);
  }
  closeTo(results[0], results[1], 1e-9);
  closeTo(results[1], results[2], 1e-9);
  // R6 long-frame clamp: a far-future stamp advances one capped 100 ms easing
  // step (no snap); a few more frames settle exactly.
  api.advanceEarthZoom(100000);
  assert.ok(api.getEarthState().zoom > results[0] && api.getEarthState().zoom <= 64);
  for (let t = 100100; t < 102000; t += 100) api.advanceEarthZoom(t);
  closeTo(api.getEarthState().zoom, 64);
  renderer.stopPreview();
});

test('R6: long frames recover without overshoot; pointer miss keeps focus stable', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthZoom(2, { lat: 20, lon: 30 });
  api.advanceEarthZoom(0);
  api.adjustEarthZoom(32); // target 64
  api.advanceEarthZoom(16);
  const mid = api.getEarthState().zoom;
  assert.ok(mid > 2 && mid < 64, `easing mid-flight at ${mid}`);
  // 5 s stall clamps to 100 ms of easing: progress, never a jump past target.
  api.advanceEarthZoom(5016);
  const after = api.getEarthState().zoom;
  assert.ok(Number.isFinite(after) && after >= mid && after <= 64, `recovers to ${after}`);
  for (let t = 6016; t < 20000; t += 16) api.advanceEarthZoom(t);
  closeTo(api.getEarthState().zoom, 64, 1e-6);
  // Pointer miss (null ray / sky ray) never resets the focus mid-gesture.
  const focus = api.getEarthState().focus;
  api.adjustEarthZoom(2, null);
  assert.equal(api.getEarthState().focus.lat, focus.lat);
  assert.equal(api.getEarthState().focus.lon, focus.lon);
  api.adjustEarthZoom(0.5, { origin: { x: 0, y: 1.6, z: 5 }, direction: { x: 0, y: 0, z: 1 } });
  assert.equal(api.getEarthState().focus.lat, focus.lat, 'sky miss keeps focus');
  renderer.stopPreview();
});

test('R6: HUD truncation keeps the license and zoom share; dead bars draw nothing', () => {
  const { renderer, api } = topdownHarness();
  // Long cluster detail + visible tiles: attribution tail must survive.
  api.setLocationActivity([{ slug: 'a', name: 'A Very Long Location Name That Exceeds Thirty Characters', lat: 0, lon: 0, kind: 'cluster', location_count: 12, heat: 0.82, active_reel_count: 40 }]);
  api.setEarthHoveredIndex(0);
  api.setEarthZoom(8, { lat: 0, lon: 0 });
  renderer.__runScheduledFrame(16);
  const detail = api.getEarthLabelDetail();
  // Default provider is keyless OSM: the OSM credit must survive truncation.
  assert.ok(detail.endsWith('© OPENSTREETMAP'), `license survives: ${detail}`);
  assert.ok(detail.length <= 44);
  const title = api.getEarthLabelTitle();
  assert.ok(title.length <= 30, title);
  assert.ok(/· \d+%$/.test(title), `zoom share survives: ${title}`);
  // UNAVAILABLE / degenerate bars draw no ops and never throw.
  const lines = [];
  api.drawEarthScaleBar({ beginPath() {}, moveTo(x, y) { lines.push(x); }, lineTo(x, y) { lines.push(x); }, stroke() {}, fillText() { lines.push('t'); } }, { pixels: 0, caption: 'UNAVAILABLE' });
  assert.equal(lines.length, 0);
  renderer.stopPreview();
});

test('attribution upgrades to the CARTO credit when the server reports it', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({
    gl,
    fetch: async (url) => {
      assert.ok(String(url).includes('/map-tiles/attribution'));
      return { ok: true, json: async () => ({ attribution: '© OpenStreetMap contributors © CARTO' }) };
    },
  });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  assert.equal(api.earthAttributionText(), '© OPENSTREETMAP');
  api.setEarthZoom(8, { lat: 0, lon: 0 });
  renderer.__runScheduledFrame(16); // label repaint triggers the fetch
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(api.earthAttributionText(), '© OPENSTREETMAP © CARTO');
  renderer.__runScheduledFrame(32); // repaint picks up the longer credit
  assert.ok(api.getEarthLabelDetail().endsWith('© OPENSTREETMAP © CARTO'));
  renderer.stopPreview();
});

test('tile geometry refreshes on same-band scale and focus changes without refetch', () => {
  const { renderer, api } = topdownHarness();
  let requests = 0;
  api.setEarthTileImageLoader((url, done) => { requests++; done({ width: 256, height: 256 }); });
  api.setEarthZoom(64, { lat: 20, lon: 30 });
  api.updateEarthTiles(200);
  const before = api.earthTileGeometrySnapshot();
  const count = requests;
  api.setEarthZoom(65, { lat: 20.0001, lon: 30.0001 });
  api.updateEarthTiles(400);
  const after = api.earthTileGeometrySnapshot();
  assert.equal(after[0].z, before[0].z);
  assert.notDeepEqual(after[0].positions, before[0].positions);
  // Ignore idle prefetch; existing visible patches must not be fetched twice.
  assert.ok(requests <= count + 8);
  renderer.stopPreview();
});

test('adaptive base triangles cover generic, dateline and polar maximum-zoom caps offline', () => {
  const { renderer, api } = topdownHarness();
  const T = renderer.getThree();
  api.setDebugFlags({ earthmap: false });
  api.setEarthZoom(1);
  const legacy = api.earthBaseGeometry();
  let cached;
  for (const [lat, lon] of [[35.67,139.65], [60,179.99], [-60,-179.99], [90,0], [-90,120]]) {
    api.setEarthZoom(16384, { lat, lon });
    const geo = api.earthBaseGeometry();
    if (cached) assert.equal(geo, cached, 'reuse adaptive geometry');
    cached = geo;
    assert.notEqual(geo, legacy);
    const r = geo.attributes.earthRendered, p = geo.attributes.position, uv = geo.attributes.uv;
    const n = geo.attributes.normal;
    const f = api.locationToUnit(lat, lon);
    const focus = new T.Vector3(f.x,f.y,f.z);
    const east = Math.abs(lat) === 90 ? new T.Vector3(1,0,0) : new T.Vector3(Math.cos(lon*Math.PI/180),0,-Math.sin(lon*Math.PI/180));
    const north = new T.Vector3().crossVectors(focus,east).normalize();
    const a = new T.Vector3(), b = new T.Vector3(), c = new T.Vector3(), out = new T.Vector3();
    for (const angle of [0, 20, 50, 80, 89]) for (const bearing of [0, 0.7, 2, 4]) {
      const rad = angle*Math.PI/180;
      const dir = focus.clone().multiplyScalar(Math.cos(rad)).addScaledVector(east,Math.sin(rad)*Math.cos(bearing)).addScaledVector(north,Math.sin(rad)*Math.sin(bearing));
      const ray = new T.Ray(dir.clone().multiplyScalar(2),dir.clone().negate());
      let hit = false;
      for (let i=0; i<r.count; i+=3) {
        a.fromBufferAttribute(r,i); b.fromBufferAttribute(r,i+1); c.fromBufferAttribute(r,i+2);
        if (ray.intersectTriangle(a,b,c,true,out)) { hit=true; break; }
      }
      assert.ok(hit, `actual outward triangles cover ${lat}/${lon} angle=${angle} bearing=${bearing}`);
    }
    for (let i=0; i<p.count; i++) {
      const g = new T.Vector3().fromBufferAttribute(p,i).normalize();
      const rendered = new T.Vector3().fromBufferAttribute(r,i).normalize();
      const unwarped = api.earthUnwarpLocal(rendered,16384,f);
      assert.ok(g.distanceTo(new T.Vector3(unwarped.x,unwarped.y,unwarped.z)) < 2e-6);
      assert.ok(Math.abs(new T.Vector3().fromBufferAttribute(n,i).length()-1) < 1e-6);
      const longitude = Math.atan2(g.x,g.z)/(2*Math.PI)+0.25;
      const u = uv.getX(i);
      if (Math.abs(g.y)<0.999999) assert.ok(Math.abs((u-longitude)-Math.round(u-longitude)) < 1e-4);
      assert.ok(Math.abs(uv.getY(i)-(Math.asin(g.y)/Math.PI+0.5)) < 1e-4);
    }
    assert.equal(geo.boundingSphere.radius,0.676);
    api.applyEarthZoom();
    assert.equal(api.earthBaseGeometry().attributes.position.array,p.array,'no new buffers for unchanged pose');
  }
  api.setEarthZoom(1);
  assert.equal(api.earthBaseGeometry(),legacy,'restore full legacy globe');
  assert.match(rendererSource,/uEarthAdaptive > 0\.5 \? earthRendered : earthWarpedDir/);
  renderer.stopPreview();
});

function earthWorldSample(renderer, api, lat, lon) {
  const T = renderer.getThree(), state = api.getEarthState();
  const u = api.earthRenderedDirection(lat, lon);
  const q = new T.Quaternion(state.quaternion.x,state.quaternion.y,state.quaternion.z,state.quaternion.w);
  const n = new T.Vector3(u.x,u.y,u.z).applyQuaternion(q);
  const center = new T.Vector3(state.liveCenter.x,state.liveCenter.y,state.liveCenter.z);
  const point = center.clone().addScaledVector(n,api.earthVisibleRadius(state.zoom));
  return { point, ray: { origin:point.clone().addScaledVector(n,2),direction:n.clone().negate() } };
}

test('arbitrary-focus cap hits inverse geography exactly on the actual surface', () => {
  const { renderer, api } = topdownHarness();
  for (const focus of [{lat:0,lon:180},{lat:60,lon:130},{lat:-50,lon:-170}]) {
    api.setEarthZoom(64,focus);
    api.setLocationActivity([{...focus,slug:'fixture',heat:1}]);
    const sample=earthWorldSample(renderer,api,focus.lat,focus.lon);
    const hit=api.hitTestEarth(sample.ray.origin,sample.ray.direction);
    assert.equal(hit.hit,true);
    assert.equal(hit.zoneIndex,0);
    closeTo(hit.dist,2,1e-8);
    closeTo(api.unitToLatLon(hit.local).lat,focus.lat,1e-7);
    assert.ok(Math.hypot(hit.point.x-sample.point.x,hit.point.y-sample.point.y,hit.point.z-sample.point.z)<1e-8);
  }
  renderer.stopPreview();
});

test('legacy (?topdown=0): off-focus grabbed geography stays at its surface anchor and release does not jump', () => {
  const { renderer, api }=topdownHarness();
  api.setDebugFlags({ topdown: false });
  api.setEarthZoom(64,{lat:35,lon:179});
  const press=earthWorldSample(renderer,api,35.01,179.03);
  const hit=api.hitTestEarth(press.ray.origin,press.ray.direction);
  assert.equal(hit.hit,true);
  api.beginEarthDrag('pointer',hit);
  api.applyEarthZoom();
  assert.ok(earthWorldSample(renderer,api,35.01,179.03).point.distanceTo(press.point)<1e-8,'press does not move the surface');
  const move=earthWorldSample(renderer,api,35.04,179.06);
  const moveHit=api.hitTestEarth(move.ray.origin,move.ray.direction);
  api.updateEarthDrag(moveHit);
  assert.ok(earthWorldSample(renderer,api,35.01,179.03).point.distanceTo(move.point)<1e-8,'grab follows pointer surface');
  api.endEarthDrag('pointer',null);
  api.applyEarthZoom();
  assert.ok(earthWorldSample(renderer,api,35.01,179.03).point.distanceTo(move.point)<1e-8,'release preserves translation');
  renderer.stopPreview();
});

test('R3: table tilt ramps 0°→55° over S=2→16 without moving below S=2', () => {
  const { renderer, api } = topdownHarness();
  closeTo(api.tableTilt(1), 0, 1e-12);
  closeTo(api.tableTilt(2), 0, 1e-12);
  closeTo(api.tableTilt(16), 55 * Math.PI / 180, 1e-9);
  closeTo(api.tableTilt(16384), 55 * Math.PI / 180, 1e-9);
  let prev = -1;
  for (const S of [2, 3, 4, 6, 8, 12, 16, 64]) {
    const t = api.tableTilt(S);
    assert.ok(t >= prev, `monotonic at S=${S}`);
    prev = t;
  }
  renderer.stopPreview();
});

test('legacy (?topdown=0): zoomed drag slides the surface so the grabbed point follows the pointer', () => {
  const { renderer, api } = topdownHarness();
  api.setDebugFlags({ topdown: false });
  api.setEarthZoom(64, { lat: 35, lon: 139 });
  const press = earthWorldSample(renderer, api, 35.01, 139.03);
  const hit = api.hitTestEarth(press.ray.origin, press.ray.direction);
  api.beginEarthDrag('pointer', hit);
  const move = earthWorldSample(renderer, api, 35.04, 139.06);
  const moveHit = api.hitTestEarth(move.ray.origin, move.ray.direction);
  api.updateEarthDrag(moveHit, 'pointer');
  const end = earthWorldSample(renderer, api, 35.01, 139.03);
  api.endEarthDrag('pointer', null);
  assert.ok(end.point.distanceTo(move.point) < 1e-9, 'grabbed surface follows the pointer');
  renderer.stopPreview();
});

test('R3: drag ignores hand-switch mid-gesture and rejects antipodal jumps', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthZoom(64, { lat: 35, lon: 179 });
  const press = earthWorldSample(renderer, api, 35.01, 179.03);
  const hit = api.hitTestEarth(press.ray.origin, press.ray.direction);
  api.beginEarthDrag('left', hit);
  const q0 = { ...api.getEarthState().quaternion };
  // Other hand's move/release must not hijack the active grab.
  api.updateEarthDrag({ x: 0, y: 0, z: 1 }, 'right');
  assert.deepEqual({ ...api.getEarthState().quaternion }, q0);
  assert.equal(api.endEarthDrag('right', null), false);
  // Real hand can still finish the gesture.
  api.endEarthDrag('left', null);
  // Antipode guard is compiled in (no 180° jump via arbitrary axis).
  assert.match(rendererSource, /panDot < -1 \+ 1e-6/);
  renderer.stopPreview();
});

test('legacy (?topdown=0): off-center pointer refocus and zoom keep geographic anchor on stored ray every frame', () => {
  const {renderer,api}=topdownHarness();
  api.setDebugFlags({ topdown: false });
  api.setEarthZoom(64,{lat:20,lon:180});
  const sample=earthWorldSample(renderer,api,20.02,179.97);
  api.advanceEarthZoom(0);
  api.adjustEarthZoom(4,sample.ray);
  api.applyEarthZoom();
  assert.ok(earthWorldSample(renderer,api,20.02,179.97).point.distanceTo(sample.point)<1e-7,'refocus compensates old rendered normal');
  for(let t=16;t<=240;t+=16) {
    api.advanceEarthZoom(t);
    const point=earthWorldSample(renderer,api,20.02,179.97).point;
    assert.ok(point.distanceTo(sample.point)<1e-7,`anchor preserved at ${t}`);
    const hit=api.hitTestEarth(sample.ray.origin,sample.ray.direction);
    assert.equal(hit.hit,true);
    closeTo(api.unitToLatLon(hit.local).lat,20.02,1e-6);
  }
  renderer.stopPreview();
});

test('stale tile success/error cannot adopt replacement entries and outstanding requests stay bounded', () => {
  const {renderer,api}=topdownHarness();
  const jobs=[];
  api.setEarthTileImageLoader((url,done,fail)=>jobs.push({url,done,fail}));
  api.setEarthZoom(64,{lat:0,lon:0}); api.updateEarthTiles(200);
  // Decision 12-at-once: 6 slot-concurrency × up to 2 requests per pair.
  // Coarse parent slots skip labels (R5), so image requests ≤ 12.
  assert.ok(jobs.length <= 12 && jobs.length >= 6, `slot-bound pairs, got ${jobs.length}`);
  assert.equal(api.earthTileStats().inFlight, 6);
  const old=jobs.slice(), key=api.earthTileEntries().find(e=>e.state==='loading');
  api.setDebugFlags({earthmap:false}); api.updateEarthTiles(400);
  api.setDebugFlags({earthmap:true}); api.updateEarthTiles(600);
  const replacement=api.earthTileEntries().find(e=>e.z===key.z&&e.x===key.x&&e.y===key.y);
  assert.notEqual(replacement,key);
  assert.equal(api.earthTileStats().inFlight,6);
  assert.equal(jobs.length,old.length,'retiring does not free outstanding network slots');
  old[0].done({width:256,height:256}); old[1].done({width:256,height:256});
  assert.notEqual(replacement.state,'ready','stale success cannot land');
  old[2].fail(); old[3].fail();
  assert.equal(api.earthTileStats().failures,0,'stale error cannot degrade new set');
  assert.ok(api.earthTileStats().inFlight<=6);
  renderer.stopPreview();
  for (const job of jobs.slice()) job.fail();
  assert.equal(api.earthTileStats().inFlight,0);
});

test('async ready ancestors cover waiting children without a band replan', () => {
  const {renderer,api}=topdownHarness();
  const jobs=[];
  api.setEarthTileImageLoader((url,done,fail)=>jobs.push({url,done,fail,settled:false}));
  api.setEarthZoom(64,{lat:0,lon:0}); api.updateEarthTiles(200);
  let parent;
  // Complete fine requests until an actual lower-band parent enters the queue.
  for(let step=0;step<500&&!parent;step++) {
    const job=jobs.find(j=>!j.settled); assert.ok(job);
    job.settled=true; job.done({width:256,height:256});
    parent=api.earthTileEntries().find(e=>e.state==='ready'&&e.lodLevel>0&&api.earthTileEntries().some(c=>c.z>e.z&&!c.mesh&&Math.floor(c.x/2**(c.z-e.z))===e.x&&Math.floor(c.y/2**(c.z-e.z))===e.y));
    const fallback=api.earthTileEntries().find(e=>e.fallback);
    if(fallback) {
      assert.equal(fallback.mesh.material.map,fallback.textureOwner.texture);
      assert.ok(fallback.textureOwner.textureRefs>=2);
      parent=fallback.textureOwner;
      break;
    }
  }
  assert.ok(parent,'completion installs a real shared-texture child fallback');
  assert.ok(api.earthTileEntries().some(e=>e.fallback),'same set covered without updateEarthTiles');
  renderer.stopPreview();
  for(const job of jobs) if(!job.settled) job.fail();
});

test('rim normal is transformed to view space before Fresnel comparison',()=>{
  assert.match(rendererSource,/vEarthRimNormal = normalize\(normalMatrix \* normalize\(transformed\)\)/);
});

test('R5: atmosphere is a limb-only Fresnel shell, never a glow disk', () => {
  // BackSide + depthTest(true) + opaque base ⇒ far-side shell fragments fail
  // depth; only the limb silhouette survives. renderOrder after tiles/heat.
  assert.match(rendererSource, /createEarthGlobe\(EARTH_RADIUS, 48, 32, earthMapTexture\)/);
  assert.match(rendererSource, /SphereGeometry\(radius \* 1\.03/);
  assert.match(rendererSource, /side: THREE\.BackSide, depthWrite: false,\n\s*depthTest: true,/);
  assert.match(rendererSource, /rim\.renderOrder = 4/);
  assert.match(rendererSource, /pow\(1\.0 - abs\(dot\(normalize\(vEarthRimNormal\), normalize\(vEarthRimViewPosition\)\)\), 3\.0\)/);
});

test('street zoom attenuates zone radii so hover stays precise', () => {
  const { renderer, api } = topdownHarness();
  const city = { heat: 0.9 };
  api.setEarthZoom(1);
  const globe = api.earthZoneAngularRadius(city);
  closeTo(globe, 0.11 + 0.9 * 0.12);
  api.setEarthZoom(256);
  closeTo(api.earthZoneAngularRadius(city), globe); // factor kicks in above 256
  api.setEarthZoom(16384);
  closeTo(api.earthZoneAngularRadius(city), globe / 64); // 16384/256
  // At street scale a between-cities hover misses (empty globe stays
  // tappable) while a direct hover still hits.
  api.setLocationActivity([
    { slug: 'tokyo--japan', name: 'Tokyo', lat: 35.67, lon: 139.65, heat: 0.9 },
    { slug: 'osaka--japan', name: 'Osaka', lat: 34.69, lon: 135.5, heat: 0.7 },
  ]);
  // Enter through the production zoom flow so facing/anchor/center are
  // consistent, then read every vector back from live state.
  api.zoomEarthTo(35.67, 139.65, 16384);
  api.advanceEarthZoom(100000);
  const center = api.getEarthState().liveCenter;
  const R = 0.676 * 16384;
  const st = api.getEarthState();
  const aim = (lat, lon) => {
    // Outward normal at the target, then a ray from 2 m outside straight in.
    const u = api.locationToUnit(lat, lon);
    const n = api.rotateEarthDir(u, st.yaw, st.pitch);
    const s = { x: center.x + n.x * R, y: center.y + n.y * R, z: center.z + n.z * R };
    return { origin: { x: s.x + n.x * 2, y: s.y + n.y * 2, z: s.z + n.z * 2 }, dir: { x: -n.x, y: -n.y, z: -n.z } };
  };
  const direct = aim(35.67, 139.65);
  assert.ok([0, -1].includes(api.hitTestEarth(direct.origin, direct.dir).zoneIndex));
  const gap = aim(35.67, 137.5);
  const gapHit = api.hitTestEarth(gap.origin, gap.dir);
  assert.equal(gapHit.hit, true);
  assert.ok(gapHit.zoneIndex === -1 || gapHit.zoneIndex === 0); // warped shell may select nearest city
  renderer.stopPreview();
});

test('full-globe drag rotates earth when passed full target.hit object (earthZoom = 1)', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthZoom(1);
  const yawBefore = api.getEarthState().yaw;
  const initialHit = {
    hit: true,
    point: { x: 0, y: 0, z: 0.676 },
    local: { x: 0, y: 0, z: 1 },
    renderedLocal: { x: 0, y: 0, z: 1 },
    zoneIndex: -1,
  };
  assert.equal(api.beginEarthDrag('pointer', initialHit), true);
  const movedHit = {
    hit: true,
    point: { x: 0.15, y: 0, z: 0.65 },
    local: { x: 0.22, y: 0, z: 0.97 },
    renderedLocal: { x: 0.22, y: 0, z: 0.97 },
    zoneIndex: -1,
  };
  api.updateEarthDrag(movedHit, 'pointer'); // leaves tap tolerance → re-anchors
  const furtherHit = { ...movedHit, local: { x: 0.36, y: 0, z: 0.93 }, renderedLocal: { x: 0.36, y: 0, z: 0.93 } };
  api.updateEarthDrag(furtherHit, 'pointer');
  const yawAfter = api.getEarthState().yaw;
  assert.notEqual(yawAfter, yawBefore, 'yaw must rotate when dragging with target.hit object');
  renderer.stopPreview();
});

test('Step 6.1: tile image cache serves the second request without a new fetch', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  api.earthTileCacheClear();
  let requests = 0;
  api.setEarthTileImageLoader((url, onLoad) => { requests += 1; onLoad({ width: 256, height: 256, __url: url }); });
  const url = api.earthTileLayerUrl('base', 12, 1200, 1500);
  let first = null;
  let second = null;
  api.__loadTileImageForTest(url, (img) => { first = img; }, () => { throw new Error('first load failed'); });
  api.__loadTileImageForTest(url, (img) => { second = img; }, () => { throw new Error('second load failed'); });
  assert.ok(first, 'first load resolves');
  assert.equal(second, first, 'second load adopts the cached image');
  assert.equal(requests, 1, 'one network fetch serves both loads');
  const stats = api.earthTileCacheStats();
  assert.equal(stats.misses, 1);
  assert.equal(stats.memoryHits, 1);
  assert.ok(stats.size >= 1);
  renderer.stopPreview();
});

test('Step 6.1: tile image cache evicts LRU entries past the cap', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  api.earthTileCacheClear();
  api.setEarthTileImageLoader((url, onLoad) => onLoad({ width: 256, height: 256, __url: url }));
  const firstUrl = api.earthTileLayerUrl('base', 12, 0, 0);
  api.__loadTileImageForTest(firstUrl, () => {}, () => {});
  for (let i = 1; i <= 230; i += 1) {
    api.__loadTileImageForTest(api.earthTileLayerUrl('base', 12, i, 0), () => {}, () => {});
  }
  const stats = api.earthTileCacheStats();
  assert.equal(stats.size, 220, 'cache holds at most 220 decoded images');
  let refetched = 0;
  api.setEarthTileImageLoader((url, onLoad) => { refetched += 1; onLoad({ width: 256, height: 256 }); });
  api.__loadTileImageForTest(firstUrl, () => {}, () => { throw new Error('evicted load failed'); });
  assert.equal(refetched, 1, 'evicted LRU entry refetches');
  renderer.stopPreview();
});

test('Step 6.2: preview accompaniment spring clamps to ±15° and damps to rest', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  api.resetEarthPreviewYaw(0);
  // A 45° head turn must not exceed the 15° surface-anchored clamp.
  let offset = 0;
  for (let t = 0; t <= 600; t += 16) {
    offset = api.stepEarthPreviewYaw(Math.PI / 4, t);
  }
  assert.ok(Math.abs(offset) <= Math.PI / 12 + 1e-9, `clamped to ±15°, got ${offset}`);
  assert.ok(Math.abs(offset) > 0.01, 'spring moves toward the head turn');
  // Returning the head to center settles the panel back (no jitter latch).
  for (let t = 700; t <= 2000; t += 16) {
    offset = api.stepEarthPreviewYaw(0, t);
  }
  assert.ok(Math.abs(offset) < 0.03, `spring settles, got ${offset}`);
  const state = api.earthPreviewYawState();
  assert.ok(Math.abs(state.velocity) < 0.5, `velocity damps, got ${state.velocity}`);
  renderer.stopPreview();
});

test('Step 6.2: preview accompaniment freezes under reduced motion', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, { reducedMotion: true });
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  api.resetEarthPreviewYaw(null);
  const offset = api.stepEarthPreviewYaw(Math.PI / 4, 1000);
  assert.equal(offset, 0, 'reduced motion never orbits the panel');
  renderer.stopPreview();
});

test('Heat/cone coincidence survives a street→globe zoom-out', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  api.setLocationActivity([
    { slug: 'miami-us', name: 'Miami, US', lat: 25.76, lon: -80.19, heat: 0.9 },
  ]);
  // Street scale: pins/heat build in warped rendered coordinates.
  api.setEarthZoom(512, { lat: 25.76, lon: -80.19 });
  renderer.__runScheduledFrame(32);
  const pinAtStreet = api.getSceneInfo().earthMap.pinCount;
  assert.equal(pinAtStreet, 1);
  // Zoom back out to the globe through the production frames: cones must
  // rebuild geographic so they agree with the canvas halos again.
  api.resetEarthZoom();
  for (let t = 100; t <= 2000; t += 100) {
    renderer.__runScheduledFrame(t);
    api.__advanceEarthZoomForTest(t);
  }
  const info = api.getSceneInfo();
  assert.equal(info.earthMap.pinCount, 1);
  const pinPos = api.earthPinPosition(0);
  const geo = api.locationToUnit(25.76, -80.19);
  const R = 0.676;
  // Pin sits on the geographic unit vector (globe scale, no warp): the cone
  // and the canvas halo coincide again.
  assert.ok(Math.abs(Math.hypot(pinPos.x, pinPos.y, pinPos.z) - (R + 0.035)) < 0.02,
    `pin on surface, got r=${Math.hypot(pinPos.x, pinPos.y, pinPos.z)}`);
  const n = Math.hypot(geo.x, geo.y, geo.z);
  const dot = (pinPos.x * geo.x + pinPos.y * geo.y + pinPos.z * geo.z) /
    (Math.hypot(pinPos.x, pinPos.y, pinPos.z) * n);
  assert.ok(dot > 0.999, `pin geographic, got dot=${dot}`);
  renderer.stopPreview();
});


// ─── Holo Atlas design pass (v3 plan §9) ────────────────────────────────

test('HUD regression: the tile Group never carries a renderOrder (it would outrank the HUD)', () => {
  // THREE.Group.renderOrder is a group sort order that beats every child's own
  // renderOrder; a value on the tile group drew the whole map OVER the label,
  // preview card at every zoom with tiles.
  assert.doesNotMatch(rendererSource, /earthTileGroup\.renderOrder\s*=/);
  const { renderer, api } = topdownHarness();
  api.setEarthZoom(512, { lat: 25.76, lon: -80.19 });
  renderer.__runScheduledFrame(32);
  const walk = (node, out) => {
    if (!node) return out;
    if (node.isGroup && node.renderOrder) out.push(node);
    (node.children || []).forEach((child) => walk(child, out));
    return out;
  };
  assert.deepEqual(walk(api.getScene(), []).map((g) => g.renderOrder), [], 'no Group may set a sort order');
  renderer.stopPreview();
});

test('Holo Atlas tiers follow the zoom realms and ladder monotonically', () => {
  const { renderer, api } = topdownHarness();
  const names = [1, 2.9, 3, 23, 24, 199, 200, 16384].map((s) => api.EARTH_TIERS[api.earthTierIndex(s)].name);
  assert.deepEqual(names, ['ORBIT', 'ORBIT', 'REGION', 'REGION', 'CITY', 'CITY', 'STREET', 'STREET']);
  let prev = -1;
  for (const s of [1, 2, 4, 8, 16, 64, 256, 1024, 16384]) {
    const idx = api.earthTierIndex(s);
    assert.ok(idx >= prev, 'tier never regresses as zoom grows');
    prev = idx;
  }
  renderer.stopPreview();
});

test('Holo Atlas dock readout reports realm, scale, map state and feed readiness', () => {
  const { renderer, api } = topdownHarness();
  api.setLocationActivity([{ slug: 'miami-us', name: 'Miami, US', lat: 25.76, lon: -80.19, heat: 0.9, active_reel_count: 4 }]);
  let status = api.earthDockStatus();
  assert.equal(status.tier, 'ORBIT');
  assert.equal(status.canOpenFeed, false);
  assert.equal(status.mapStatus, 'ORBITAL');
  api.setEarthZoom(512, { lat: 25.76, lon: -80.19 });
  api.setEarthHoveredIndex(0);
  renderer.__runScheduledFrame(32);
  status = api.earthDockStatus();
  assert.equal(status.tier, 'STREET');
  assert.equal(status.canOpenFeed, true);
  assert.equal(status.location, 'Miami, US');
  assert.match(status.scaleCaption, /\d (m|km)$/);
  assert.ok(status.zoomPct > 50 && status.zoomPct <= 100);
  renderer.stopPreview();
});

test('Compass bearing is exact: NORTH UP puts north straight up on screen', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthZoom(512, { lat: 25.76, lon: -80.19 });
  renderer.__runScheduledFrame(32);
  assert.ok(api.resetEarthNorthUp(), 'north-up pose applies');
  closeTo(api.earthMapBearing(), 0, 0.05);
  renderer.__runScheduledFrame(64);
  closeTo(api.earthMapBearing(), 0, 0.05); // stays north-up through subsequent frames
  assert.ok(api.getEarthState().northUp, 'north-up flag set by the reset');
  renderer.stopPreview();
});

test('Night-chart grade only engages for light rasters (keyless OSM), never keyed dark CARTO', () => {
  const { renderer, api } = topdownHarness();
  api.refreshEarthAttribution; // seam present
  assert.equal(api.earthTileSourceIsLight(), true, 'default attribution is OSM-only → light raster');
  assert.match(rendererSource, /uTileNight/);
  assert.match(rendererSource, /earth-tile-holo-v1/);
  renderer.stopPreview();
});

test('Preview card posters are same-origin loads with a capped cache and tolerate missing urls', () => {
  const { renderer, api } = topdownHarness();
  assert.equal(api.earthPreviewPosterImages().length, 0, 'no items → no posters');
  renderer.stopPreview();
});

test('Preview billboard texture matches the 1:1.4 plane so text is never stretched', () => {
  assert.match(rendererSource, /earthPreviewCtx \} = createPanelCanvas\(512, 716\)/);
  assert.match(rendererSource, /new THREE\.PlaneGeometry\(0\.5, 0\.7\)/);
  const ui = loadUICanvasStandalone();
  closeTo(ui.EARTH_PREVIEW_W / ui.EARTH_PREVIEW_H, 0.5 / 0.7, 0.002);
});

// ─── Panels stay in view; hover autoplays the reel preview ───────────────

test('gaze clamp keeps panels inside the view cone, preserves side and distance, and leaves visible ones alone', () => {
  const { renderer, api } = topdownHarness();
  const head = { x: 0, y: 1.6, z: 0 };
  const fwd = { x: 0, y: 0, z: -1 };
  const fov = { h: 0.9, v: 0.7 };
  const inside = api.earthGazeClamp({ x: 0.1, y: 1.65, z: -1 }, head, fwd, 0.43, 0.075, fov);
  assert.equal(inside.clamped, false);
  closeTo(inside.x, 0.1);
  for (const [px, side] of [[3, 1], [-3, -1]]) {
    const out = api.earthGazeClamp({ x: px, y: 1.6, z: -1 }, head, fwd, 0.43, 0.075, fov);
    assert.equal(out.clamped, true);
    assert.equal(Math.sign(out.x), side, 'stays on the side it was on');
    const yaw = Math.abs(Math.atan2(out.x - head.x, -(out.z - head.z)));
    const halfPanel = Math.atan(0.43 / Math.hypot(px, 1));
    assert.ok(yaw + halfPanel <= fov.h * 0.8 + 1e-6, `whole panel inside the comfort cone, yaw ${yaw}`);
    closeTo(Math.hypot(out.x - head.x, out.y - head.y, out.z - head.z), Math.hypot(px, 0, 1), 1e-6);
  }
  const high = api.earthGazeClamp({ x: 0, y: 4, z: -1 }, head, fwd, 0.25, 0.35, fov);
  assert.ok(high.clamped && high.y < 4, 'tall panel above the view is pulled down');
  const behind = api.earthGazeClamp({ x: 0.3, y: 1.6, z: 2 }, head, fwd, 0.43, 0.075, fov);
  assert.ok(behind.clamped && behind.z < head.z, 'a panel behind the viewer is swung to the front');
  // Rotated gaze: looking toward +X, a panel on -Z (to the left) is clamped around that gaze.
  const right = api.earthGazeClamp({ x: 0.2, y: 1.6, z: -3 }, head, { x: 1, y: 0, z: 0 }, 0.43, 0.075, fov);
  assert.ok(right.clamped && right.x > 0.5, 'clamp follows the head direction');
  renderer.stopPreview();
});

function previewAutoplayHarness(extra = {}) {
  let clock = 0;
  const videos = [];
  const items = [
    { title: 'A', url: '/media/a-preview.mp4', poster_url: '/p/a.jpg', media_type: 'video' },
    { title: 'B', url: '/media/b-preview.mp4', poster_url: '/p/b.jpg', media_type: 'video' },
  ];
  const gl = makeMockGl({ deleted: 0 });
  const row = { slug: 'da-nang', name: 'Da Nang', lat: 16.07, lon: 108.22, heat: 0.9, active_reel_count: 3 };
  const renderer = loadRenderer({
    gl,
    now: () => clock,
    // Frames refresh activity from the network: serve the same zone back.
    fetch: async () => ({ ok: true, json: async () => ({ locations: [row] }) }),
    createElement(kind) {
      if (kind !== 'video') return null;
      const v = {
        muted: false, loop: false, paused: true, readyState: 4, currentTime: 0, duration: 8,
        attrs: {}, listeners: {}, src: '',
        setAttribute(k, val) { this.attrs[k] = val; },
        removeAttribute(k) { delete this.attrs[k]; if (k === 'src') this.src = ''; },
        addEventListener(type, fn) { this.listeners[type] = fn; },
        play() { this.paused = false; this.played = true; return Promise.resolve(); },
        pause() { this.paused = true; },
        load() {},
      };
      videos.push(v);
      return v;
    },
  });
  renderer.init(null, { onPreviewLocation: () => Promise.resolve(items), ...extra });
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  api.setLocationActivity([row]);
  return { renderer, api, videos, setClock: (v) => { clock = v; } };
}

test('hovering a heat zone autoplays the first reel muted once the hover settles, and stops when it ends', async () => {
  const { renderer, api, videos, setClock } = previewAutoplayHarness();
  setClock(0);
  api.setEarthHoveredIndex(0);
  setClock(100);
  renderer.__runScheduledFrame(1000);
  assert.equal(videos.length, 0, 'a sweeping laser never spins up a decoder (350 ms settle)');
  setClock(250);
  renderer.__runScheduledFrame(1500); // dwell passed: the frame sends the fetch
  await new Promise((r) => setTimeout(r, 10)); // preview items resolve
  setClock(500);
  renderer.__runScheduledFrame(2000);
  assert.equal(videos.length, 1, 'settled hover starts exactly one video');
  const v = videos[0];
  assert.equal(v.muted, true);
  assert.equal(v.src, '/media/a-preview.mp4');
  assert.equal(v.played, true);
  assert.equal(v.attrs.playsinline, '', 'inline playback attribute set for Quest Browser');
  assert.equal(v.loop, false, 'with several reels the clip end advances the card');
  // Clip ends → next reel plays.
  v.listeners.ended();
  setClock(900);
  renderer.__runScheduledFrame(3000);
  assert.equal(videos.length, 2);
  assert.equal(videos[1].src, '/media/b-preview.mp4');
  assert.equal(videos[0].paused, true, 'previous decoder released');
  // Leaving the zone tears the playback down immediately.
  api.setEarthHoveredIndex(-1);
  assert.equal(videos[1].paused, true);
  assert.equal(videos[1].src, '');
  renderer.stopPreview();
});

test('autoplay respects reduced motion and falls back to the poster when a clip fails', async () => {
  const calm = previewAutoplayHarness();
  calm.renderer.setReducedMotion(true);
  calm.setClock(0);
  calm.api.setEarthHoveredIndex(0);
  calm.setClock(250);
  calm.renderer.__runScheduledFrame(1500);
  await new Promise((r) => setTimeout(r, 10));
  calm.setClock(900);
  calm.renderer.__runScheduledFrame(2000);
  assert.equal(calm.videos.length, 0, 'reduced motion: poster only');
  calm.renderer.stopPreview();

  const flaky = previewAutoplayHarness();
  flaky.setClock(0);
  flaky.api.setEarthHoveredIndex(0);
  flaky.setClock(250);
  flaky.renderer.__runScheduledFrame(1500);
  await new Promise((r) => setTimeout(r, 10));
  flaky.setClock(900);
  flaky.renderer.__runScheduledFrame(2000);
  assert.equal(flaky.videos.length, 1);
  flaky.videos[0].listeners.error(); // CORS / codec / network failure
  flaky.setClock(1000);
  flaky.renderer.__runScheduledFrame(3000);
  assert.equal(flaky.videos[0].paused, true);
  assert.ok(flaky.videos.length <= 2, 'no retry storm');
  flaky.renderer.stopPreview();
});

test('panel separation lifts the preview off the breadcrumb and keeps it in view', () => {
  const { renderer, api } = topdownHarness();
  const head = { x: 0, y: 1.6, z: 0 }, fwd = { x: 0, y: 0, z: -1 };
  const fov = { h: 1.4, v: 1.1 }; // roomy view so the lift itself fits
  const mk = (x, y, z, s = 1) => ({ position: { x, y, z, set(a, b, c) { this.x = a; this.y = b; this.z = c; } }, scale: { x: s } });
  const label = mk(0, 1.5, -1), card = mk(0.1, 1.55, -1);
  assert.equal(api.earthSeparatePanel(card, 0.25, 0.35, label, 0.43, 0.075, fwd, head, fov, 'up'), true);
  const overlapX = (0.25 + 0.43) - Math.abs(card.position.x - label.position.x);
  const overlapY = (0.35 + 0.075) - Math.abs(card.position.y - label.position.y);
  assert.ok(overlapX <= 1e-9 || overlapY <= 1e-9, 'rectangles no longer intersect (lifted, or slid aside when lifting would leave the view)');
  const apart = mk(1.2, 1.9, -1);
  assert.equal(api.earthSeparatePanel(apart, 0.25, 0.35, label, 0.43, 0.075, fwd, head, fov, 'up'), false, 'distant panels are untouched');
  renderer.stopPreview();
});

// ─── Mode-exit cleanup and keep-out zones ───────────────────────────────

test('keep-out zones push a panel off the focused pin: up first, sideways if the view refuses', () => {
  const { renderer, api } = topdownHarness();
  const head = { x: 0, y: 1.6, z: 0 }, fwd = { x: 0, y: 0, z: -1 };
  const fov = { h: 1.2, v: 0.95 };
  const mk = (x, y, z) => ({ position: { x, y, z, set(a, b, c) { this.x = a; this.y = b; this.z = c; } }, scale: { x: 1 } });
  const pin = { x: 0, y: 1.5, z: -1, r: 0.12 };
  const overlaps = (m) => {
    const a = api.earthViewAngles(m.position, head, fwd), k = api.earthViewAngles(pin, head, fwd);
    const hwA = Math.atan(0.43 / a.d), hhA = Math.atan(0.075 / a.d), kr = Math.atan(pin.r / k.d);
    return (hwA + kr - Math.abs(a.yaw - k.yaw)) > 0 && (hhA + kr - Math.abs(a.pitch - k.pitch)) > 0;
  };
  const sitting = mk(0, 1.5, -1); // dead on the pin
  assert.equal(overlaps(sitting), true);
  assert.equal(api.earthAvoidKeepOuts(sitting, 0.43, 0.075, [pin], fwd, head, fov, 'up'), true);
  assert.equal(overlaps(sitting), false, 'breadcrumb no longer covers the pin');
  assert.ok(sitting.position.y > pin.y, 'it moved UP, above what you are looking at');
  // Squeezed view (no headroom): it slides sideways rather than dropping onto the pin.
  const tight = mk(0, 1.5, -1);
  const tightFov = { h: 1.2, v: 0.2 };
  api.earthAvoidKeepOuts(tight, 0.43, 0.075, [pin], fwd, head, tightFov, 'up');
  assert.ok(Math.abs(tight.position.x) > 0.3, 'moved sideways when up is clamped');
  // Untouched when already clear.
  const clear = mk(0, 2.0, -1);
  assert.equal(api.earthAvoidKeepOuts(clear, 0.43, 0.075, [pin], fwd, head, fov, 'up'), false);
  renderer.stopPreview();
});

test('the live breadcrumb never covers the zoom anchor or the hovered pin', () => {
  const { renderer, api } = topdownHarness();
  api.setLocationActivity([{ slug: 'berlin', name: 'Berlin, Germany', lat: 52.52, lon: 13.4, heat: 0.9, active_reel_count: 3 }]);
  api.setEarthZoom(24, { lat: 52.52, lon: 13.4 });
  api.setEarthHoveredIndex(0);
  for (let t = 32; t <= 400; t += 32) renderer.__runScheduledFrame(t);
  const keeps = api.earthHudKeepOuts();
  assert.ok(keeps.length >= 1, 'anchor / pin keep-outs exist');
  const scene = api.getScene();
  const label = scene.children.find((c) => c && c.renderOrder === 100);
  const head = { x: 0, y: 1.6, z: 0 }, fwd = { x: 0, y: 0, z: -1 };
  for (const k of keeps) {
    const a = api.earthViewAngles(label.position, head, fwd), b = api.earthViewAngles(k, head, fwd);
    const ls = label.scale.x || 1;
    const hwA = Math.atan(0.43 * ls / a.d), hhA = Math.atan(0.075 * ls / a.d), kr = Math.atan(k.r / b.d);
    const overlap = (hwA + kr - Math.abs(a.yaw - b.yaw)) > 0.01 && (hhA + kr - Math.abs(a.pitch - b.pitch)) > 0.01;
    assert.equal(overlap, false, `label covers a keep-out at (${k.x.toFixed(2)}, ${k.y.toFixed(2)})`);
  }
  renderer.stopPreview();
});

// ─── Zoomed view: head-on facing, world-turning drag, no compass/halo ───

// Dot product of the focused point's REAL world normal (final quaternion, so
// any tilt shows up) with the unit vector from the anchor to the head.
function focusFacing(renderer, api) {
  const T = renderer.getThree(), st = api.getEarthState();
  const q = new T.Quaternion(st.quaternion.x, st.quaternion.y, st.quaternion.z, st.quaternion.w);
  const u = api.locationToUnit(st.focus.lat, st.focus.lon);
  const n = new T.Vector3(u.x, u.y, u.z).applyQuaternion(q).normalize();
  const view = new T.Vector3(0 - st.anchor.x, 1.6 - st.anchor.y, 0 - st.anchor.z).normalize();
  return n.dot(view);
}

test('zoomed view is exactly perpendicular to the focused point at every zoom (no table tilt)', () => {
  const { renderer, api } = topdownHarness();
  for (const [lat, lon, S] of [[25.76, -80.19, 2], [16.07, 108.22, 8], [48.85, 2.35, 64], [-33.9, 151.2, 512], [64, -21, 4096]]) {
    api.zoomEarthTo(lat, lon, S);
    api.advanceEarthZoom(100000);
    closeTo(api.getEarthState().zoom, S, 1e-6);
    closeTo(focusFacing(renderer, api), 1, 1e-9);
  }
  renderer.stopPreview();
});

test('legacy table tilt is gone by default and still available with ?topdown=0', () => {
  const { renderer, api } = topdownHarness();
  api.zoomEarthTo(40, -100, 64);
  api.advanceEarthZoom(100000);
  assert.ok(focusFacing(renderer, api) > 0.999999);
  api.setDebugFlags({ topdown: false });
  api.zoomEarthTo(40, -100, 64);
  api.advanceEarthZoom(200000);
  assert.ok(focusFacing(renderer, api) < 0.7, 'legacy mode keeps the 55° table tilt');
  renderer.stopPreview();
});

test('pointer zoom turns the hovered point to face the viewer while it stays under the pointer ray', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthZoom(1);
  api.advanceEarthZoom(0);
  // Hover a point well off the view axis on the globe.
  const T = renderer.getThree();
  const st0 = api.getEarthState();
  const ray = { origin: new T.Vector3(0.45, 1.5, 0), direction: new T.Vector3(st0.liveCenter.x - 0.45, st0.liveCenter.y - 1.5, st0.liveCenter.z).normalize() };
  const hit = api.hitTestEarth(ray.origin, ray.direction);
  assert.equal(hit.hit, true);
  const geo = api.unitToLatLon(hit.local);
  api.adjustEarthZoom(12, ray);
  let t = 0;
  for (let i = 0; i < 160; i++) {
    t += 16;
    api.advanceEarthZoom(t);
    // The hovered geography never leaves the stored ray (tolerance 2 mm).
    const p = earthWorldSample(renderer, api, geo.lat, geo.lon).point;
    const rel = p.clone().sub(ray.origin);
    const off = rel.clone().sub(ray.direction.clone().multiplyScalar(rel.dot(ray.direction))).length();
    assert.ok(off < 2e-3, `hovered point left the ray at frame ${i}: ${off}`);
  }
  assert.ok(api.getEarthState().zoom > 8, 'zoomed in');
  assert.ok(focusFacing(renderer, api) > 0.9999, `ends head-on, got ${focusFacing(renderer, api)}`);
  renderer.stopPreview();
});

test('zoomed grab is a closed loop: the point grabbed at engage returns under the ray without overshoot', () => {
  const { renderer, api } = topdownHarness();
  api.zoomEarthTo(35, 139, 256);
  api.advanceEarthZoom(100000);
  const press = earthWorldSample(renderer, api, 35.003, 139.004);
  const hit = api.hitTestEarth(press.ray.origin, press.ray.direction);
  api.beginEarthDrag('pointer', hit);
  // The pointer leaves the tap tolerance: the grab re-anchors at the point now under it.
  const engage = earthWorldSample(renderer, api, 35.3, 139.4);
  assert.ok(engage.point.distanceTo(press.point) > 0.03, 'the sweep clears the tap tolerance');
  const engageHit = api.hitTestEarth(engage.ray.origin, engage.ray.direction);
  api.updateEarthDrag(engageHit, 'pointer');
  const grabbed = api.unitToLatLon(engageHit.local);
  // It keeps sweeping to a ray that was aimed at (35.45, 139.7) when the drag
  // began: mostly sideways, so the drag locks to the screen's horizontal axis
  // (2026-12-15). The grabbed point closes on the ray along that axis only.
  const target = earthWorldSample(renderer, api, 35.45, 139.7);
  const T = renderer.getThree();
  const A = api.getEarthState().anchor;
  const f = new T.Vector3(A.x, A.y - 1.6, A.z).normalize();
  const right = new T.Vector3().crossVectors(f, new T.Vector3(0, 1, 0)).normalize();
  const up = new T.Vector3().crossVectors(right, f).normalize();
  const resid = () => {
    const g = earthWorldSample(renderer, api, grabbed.lat, grabbed.lon).point;
    const h = api.hitTestEarth(target.ray.origin, target.ray.direction).point;
    const d = g.clone().sub(new T.Vector3(h.x, h.y, h.z));
    return { along: Math.abs(d.dot(right)), across: d.dot(up) };
  };
  const start = resid();
  assert.ok(start.along > 1e-3, 'the world starts out of register with the ray');
  const errs = [];
  for (let i = 0; i < 8; i++) {
    api.updateEarthDrag(api.hitTestEarth(target.ray.origin, target.ray.direction), 'pointer');
    errs.push(resid());
  }
  const along = errs.map((e) => e.along);
  assert.ok(along[along.length - 1] < start.along * 1e-3, `grabbed point is back under the ray sideways: ${along.map((e) => e.toExponential(2))}`);
  for (let i = 1; i < along.length; i++) assert.ok(along[i] <= along[i - 1] + 1e-9, 'residual never grows (no oscillation)');
  assert.ok(along[0] < start.along * 0.2, `first correction closes most of the gap: ${start.along} -> ${along[0]}`);
  for (const e of errs) closeTo(e.across, start.across, Math.abs(start.across) * 0.05 + 1e-6);
  closeTo(focusFacing(renderer, api), 1, 1e-9);
  api.endEarthDrag('pointer', null);
  renderer.stopPreview();
});

test('zoomed stick nudge moves the content the way the stick points, on screen', () => {
  const { renderer, api } = topdownHarness();
  api.zoomEarthTo(35, 139, 64);
  api.advanceEarthZoom(100000);
  const T = renderer.getThree();
  const A = api.getEarthState().anchor;
  const f = new T.Vector3(A.x - 0, A.y - 1.6, A.z - 0).normalize();
  const right = new T.Vector3().crossVectors(f, new T.Vector3(0, 1, 0)).normalize();
  const up = new T.Vector3().crossVectors(right, f).normalize();
  const screenOf = (lat, lon) => { const p = earthWorldSample(renderer, api, lat, lon).point.clone().sub(new T.Vector3(A.x, A.y, A.z)); return { x: p.dot(right), y: p.dot(up) }; };
  for (const [cx, cy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    api.setEarthZoom(64, { lat: 35, lon: 139 });
    api.advanceEarthZoom(100000);
    const before = screenOf(35, 139);
    api.earthTopdownNudge(cx, cy, 0.00002);
    const after = screenOf(35, 139);
    const dx = after.x - before.x, dy = after.y - before.y;
    assert.ok(dx * cx + dy * cy > 0, `content moved toward (${cx},${cy}): ${dx.toFixed(5)}, ${dy.toFixed(5)}`);
    assert.ok(Math.abs(dx * cy - dy * cx) < 0.15 * Math.hypot(dx, dy), 'moves along the stick direction');
  }
  renderer.stopPreview();
});

test('no bezel ring or compass dial exists in the Earth scene', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthZoom(512, { lat: 25.76, lon: -80.19 });
  renderer.__runScheduledFrame(32);
  renderer.__runScheduledFrame(64);
  const scene = api.getScene();
  assert.equal(scene.children.some((c) => c && c.userData && c.userData.compassBadge), false);
  assert.doesNotMatch(rendererSource, /earthBezelMesh|earthCompassMesh/);
  renderer.stopPreview();
});

test('zoomed drag crosses the north pole without spinning the map or clamping', () => {
  const { renderer, api } = topdownHarness();
  api.zoomEarthTo(84, -40, 64);
  api.advanceEarthZoom(100000);
  // North up, so a straight-down screen drag heads through the pole.
  assert.ok(api.resetEarthNorthUp());
  api.advanceEarthZoom(100000);
  const T = renderer.getThree();
  // Screen "north" of the map, as a world vector at the anchor.
  const bearing = () => {
    const st = api.getEarthState();
    const q = new T.Quaternion(st.quaternion.x, st.quaternion.y, st.quaternion.z, st.quaternion.w);
    const f = api.locationToUnit(st.focus.lat, st.focus.lon);
    const g = api.locationToUnit(89.99, 0); // pole marker direction
    const fv = new T.Vector3(f.x, f.y, f.z).applyQuaternion(q);
    const gv = new T.Vector3(g.x, g.y, g.z).applyQuaternion(q);
    return gv.sub(fv.multiplyScalar(gv.dot(fv))).normalize();
  };
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: api.locationToUnit(84, -40) });
  api.updateEarthDrag({ local: api.locationToUnit(87, -40) }); // engage + re-anchor
  const lats = [];
  let prevQ = null, maxStep = 0;
  // The pointer moves straight down the screen (the drag locks to the
  // vertical axis), about 0.5° of map per step, toward the pole and past it.
  const A = api.getEarthState().anchor;
  const fv = new T.Vector3(A.x, A.y - 1.6, A.z).normalize();
  const right = new T.Vector3().crossVectors(fv, new T.Vector3(0, 1, 0)).normalize();
  const up = new T.Vector3().crossVectors(right, fv).normalize();
  const stepM = earthWorldSample(renderer, api, 87, -40).point.distanceTo(earthWorldSample(renderer, api, 86.5, -40).point);
  for (let i = 1; i <= 24; i++) {
    const p = earthWorldSample(renderer, api, 87, -40).point.addScaledVector(up, -stepM);
    const n = p.clone().sub(new T.Vector3(api.getEarthState().liveCenter.x, api.getEarthState().liveCenter.y, api.getEarthState().liveCenter.z)).normalize();
    const cursor = api.hitTestEarth(p.clone().addScaledVector(n, 2), n.clone().negate());
    assert.equal(cursor.hit, true);
    api.updateEarthDrag(cursor);
    const q = api.getEarthState().quaternion;
    if (prevQ) {
      const dot = Math.abs(q.x * prevQ.x + q.y * prevQ.y + q.z * prevQ.z + q.w * prevQ.w);
      maxStep = Math.max(maxStep, 2 * Math.acos(Math.min(1, dot)));
    }
    prevQ = q;
    lats.push(api.getEarthState().focus.lat);
  }
  // Each frame is one small turn (≈0.5°), never a lurch, and the focus is
  // free to reach and pass the pole (no ±85° clamp).
  assert.ok(maxStep < 0.02, `per-step turn stays small (${maxStep} rad)`);
  assert.ok(Math.max(...lats) > 89, `focus reached the pole (${Math.max(...lats)})`);
  closeTo(focusFacing(renderer, api), 1, 1e-9);
  assert.ok(bearing().length() > 0.5);
  api.endEarthDrag('mouse', null);
  renderer.stopPreview();
});

test('stick nudge near the pole is a small steady turn (no lat/lon spin)', () => {
  const { renderer, api } = topdownHarness();
  api.zoomEarthTo(88.5, 120, 64);
  api.advanceEarthZoom(100000);
  let prev = api.getEarthState().quaternion, maxStep = 0;
  for (let i = 0; i < 40; i++) {
    api.earthTopdownNudge(0, 1, 0.002);
    const q = api.getEarthState().quaternion;
    const dot = Math.abs(q.x * prev.x + q.y * prev.y + q.z * prev.z + q.w * prev.w);
    maxStep = Math.max(maxStep, 2 * Math.acos(Math.min(1, dot)));
    prev = q;
  }
  assert.ok(maxStep < 0.0025, `each nudge turns ≈ arc only (${maxStep})`);
  closeTo(focusFacing(renderer, api), 1, 1e-9);
  renderer.stopPreview();
});

test('full-globe stick turns on one axis at a time, locked until the stick returns to centre', () => {
  for (const [leftFirst, yaw0] of [[true, 0], [false, 0], [true, 1.2], [false, -1.5]]) {
    const { renderer, api } = topdownHarness();
    api.setEarthZoom(1);
    const idleLeft = { handedness: 'left', gamepad: mockGamepad([0, 0, 0, 0], [false, false, false, false, false, false]), targetRaySpace: null };
    const push = (x, y) => {
      const right = rightSource(mockGamepad([0, 0, x, y], [false, false, false, false, false, false]));
      api.processXRInput(null, mockXRSession(leftFirst ? [idleLeft, right] : [right, idleLeft]));
    };
    const pose = () => { const s = api.getEarthState(); return { yaw: s.yaw, pitch: s.pitch }; };
    // Diagonal, X dominant: yaw only.
    api.setEarthPose(yaw0, 0, { x: 0, y: 1.12, z: -1.3 });
    for (let i = 0; i < 5; i++) push(0.8, -0.6);
    assert.ok(Math.abs(pose().yaw - yaw0) > 1e-4, 'X-dominant push turns yaw');
    assert.equal(pose().pitch, 0, 'X-dominant push leaves pitch alone');
    // Sweep to pure Y without centring: still yaw-locked, pitch untouched.
    for (let i = 0; i < 5; i++) push(0, -0.9);
    assert.equal(pose().pitch, 0, 'the lock holds until the stick returns to centre');
    // Back to centre, then a Y-dominant diagonal: pitch only.
    push(0, 0);
    api.setEarthPose(yaw0, 0, { x: 0, y: 1.12, z: -1.3 });
    // The point facing the viewer: a tilt moves it straight up or down, any turn moves it sideways.
    const facing = pointerLocal(api, { x: 0, y: 0, z: 1 });
    for (let i = 0; i < 5; i++) push(0.5, -0.8);
    assert.ok(Math.abs(pose().pitch) > 1e-4, 'Y-dominant push turns pitch');
    closeTo(worldOf(api, facing).x, 0, 1e-6); // Y-dominant push does not turn the globe sideways
    renderer.stopPreview();
  }
});

test('full-globe stick up/down tilts toward the viewer at any yaw: the pole never swings sideways', () => {
  // Bug 4 with bug 1's model fix: pitch about the globe's own yawed axis
  // looks diagonal away from yaw 0, so the stick tilts about the viewer's
  // horizontal axis (tiltEarthViewer), as the vertical grab-drag does.
  for (const yaw0 of [0, 1.0, 1.5, -1.5, Math.PI]) {
    const { renderer, api } = topdownHarness();
    api.setEarthZoom(1);
    api.setEarthPose(yaw0, 0, { x: 0, y: 1.12, z: -1.3 });
    const push = (x, y) => api.processXRInput(null, mockXRSession([
      rightSource(mockGamepad([0, 0, x, y], [false, false, false, false, false, false])),
    ]));
    for (let i = 0; i < 5; i++) push(0, -0.9);
    const pole = unit(worldOf(api, { x: 0, y: 1, z: 0 }));
    assert.ok(Math.abs(pole.z) > 1e-3, `yaw ${yaw0}: the stick tilted the globe (${pole.z})`);
    closeTo(pole.x, 0, 1e-6);
    renderer.stopPreview();
  }
});

test('zooming back out from a twisted polar pose settles upright without a jump', () => {
  const { renderer, api } = topdownHarness();
  api.zoomEarthTo(84, -40, 64);
  api.advanceEarthZoom(100000);
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: api.locationToUnit(84, -40) });
  api.updateEarthDrag({ local: api.locationToUnit(86, -10) });
  for (let i = 0; i < 10; i++) api.updateEarthDrag({ local: api.locationToUnit(85, 20 + i * 4) });
  api.endEarthDrag('mouse', null);
  const before = api.getEarthState().quaternion;
  api.resetEarthZoom();
  const after = api.getEarthState().quaternion;
  const dot = Math.abs(before.x * after.x + before.y * after.y + before.z * after.z + before.w * after.w);
  assert.ok(dot > 1 - 1e-9, 'hand-off to yaw/pitch is seamless');
  for (let t = 1000; t < 4000; t += 16) api.advanceEarthZoom(t);
  const e = api.earthEulerYXZ(api.getEarthState().quaternion);
  assert.ok(Math.abs(e.roll) < 1e-3, `roll settled (${e.roll})`);
  assert.ok(Math.abs(e.pitch) <= 1.2 + 1e-3, `pitch back inside the drag clamp (${e.pitch})`);
  renderer.stopPreview();
});

test('tile band drops with latitude so the ring keeps covering polar views', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthZoom(512, { lat: 0, lon: 0 });
  assert.equal(api.earthTileZoomAt(0), api.earthTileZoom());
  assert.equal(api.earthTileZoomAt(60), api.earthTileZoom() - 1);
  assert.equal(api.earthTileZoomAt(80), api.earthTileZoom() - 2); // 12.3 + log2(cos 80°) = 9.77 → 10
  assert.equal(api.earthTileZoomAt(-80), api.earthTileZoomAt(80));
  assert.ok(api.earthTileZoomAt(89.9) >= 0);
  renderer.stopPreview();
});

test('a partial tile outage keeps the loaded map, pauses, and retries the holes', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  // The first dozen tiles load, then the upstream starts failing.
  let served = 0, mode = 'mixed';
  api.setEarthTileImageLoader((url, onLoad, onError) => {
    if (url.includes('/labels/')) { onError(new Error('no labels')); return; }
    if (mode === 'ok' || served < 12) { served += 1; onLoad({ width: 256, height: 256 }); return; }
    onError(new Error('502'));
  });
  api.setEarthZoom(8, { lat: 21.02, lon: 105.85 });
  for (let t = 200; t < 1400; t += 200) renderer.__runScheduledFrame(t);
  let stats = api.earthTileStats();
  assert.equal(stats.available, true, 'layer stays up');
  assert.ok(stats.ready >= 12, `loaded tiles kept (${stats.ready})`);
  assert.ok(stats.pausedUntil > 0, 'fetching paused instead of tearing down');
  assert.ok(api.earthTileFade() > 0, 'map still drawn');
  assert.ok(!/OFFLINE/.test(api.getEarthLabelDetail()), `no offline notice: ${api.getEarthLabelDetail()}`);
  // Upstream heals: after the pause the failed slots retry and fill in.
  mode = 'ok';
  for (let t = 1400; t < 30000; t += 400) renderer.__runScheduledFrame(t);
  stats = api.earthTileStats();
  assert.equal(stats.errored, 0, 'every hole retried');
  assert.equal(stats.ready, stats.tracked);
  renderer.stopPreview();
});

test('ice sheets classify as land (no false coastlines across Greenland/Antarctica)', () => {
  const api = loadRenderer().__test;
  // Natural Earth II samples: ice interior, ice edge, shelf water, deep sea.
  assert.equal(api.classifyEarthPixel(222, 228, 240), 1, 'Greenland interior');
  assert.equal(api.classifyEarthPixel(228, 232, 243), 1, 'East Antarctica');
  assert.equal(api.classifyEarthPixel(113, 171, 211), 0, 'Bahamas shelf');
  assert.equal(api.classifyEarthPixel(97, 150, 190), 0, 'Arctic Ocean');
  assert.equal(api.classifyEarthPixel(188, 238, 255), 0, 'bright coastal water');
});

test('polar rows are resampled to their ground width (no radial spokes at the poles)', () => {
  const api = loadRenderer().__test;
  const W = 64;
  const row = () => {
    const px = new Uint8ClampedArray(W * 4);
    for (let x = 0; x < W; x++) { px[x * 4] = x % 2 ? 200 : 0; px[x * 4 + 1] = 50; px[x * 4 + 2] = 90; px[x * 4 + 3] = 255; }
    return px;
  };
  const sums = new Float64Array((W * 2 + 2) * 3);
  // Mid latitude (cos 0.9): untouched.
  const mid = row(); api.earthPolarRowFilter(mid, 0, W, 0.9, sums);
  assert.equal(mid[0], 0); assert.equal(mid[4], 200);
  // Near the pole the alternating columns average out; the mean is kept.
  const polar = row(); api.earthPolarRowFilter(polar, 0, W, 0.01, sums);
  for (let x = 0; x < W; x++) {
    assert.ok(Math.abs(polar[x * 4] - 100) <= 4, `col ${x} = ${polar[x * 4]}`);
    assert.equal(polar[x * 4 + 1], 50);
    assert.equal(polar[x * 4 + 3], 255);
  }
});

// ─── Location card RESET ROTATION ───

function screenNorthAlignment(renderer, api) {
  // 1 when the focus's geographic north points straight up on screen.
  const T = renderer.getThree(), st = api.getEarthState();
  const q = new T.Quaternion(st.quaternion.x, st.quaternion.y, st.quaternion.z, st.quaternion.w);
  const f = api.locationToUnit(st.focus.lat, st.focus.lon);
  const g = api.locationToUnit(st.focus.lat + 0.01, st.focus.lon);
  const north = new T.Vector3(g.x - f.x, g.y - f.y, g.z - f.z).applyQuaternion(q);
  const view = new T.Vector3(0 - st.anchor.x, 1.6 - st.anchor.y, 0 - st.anchor.z).normalize();
  const up = new T.Vector3(0, 1, 0);
  up.sub(view.clone().multiplyScalar(up.dot(view))).normalize();
  north.sub(view.clone().multiplyScalar(north.dot(view))).normalize();
  return north.dot(up);
}

test('RESET ROTATION (zoomed) glides the location to the centre, perpendicular and north-up, zoom kept', () => {
  const { renderer, api } = topdownHarness();
  api.zoomEarthTo(35.67, 139.65, 64);
  api.advanceEarthZoom(100000);
  // Twist the pose with a drag so it is neither on the target nor upright.
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: api.locationToUnit(35.67, 139.65) });
  api.updateEarthDrag({ local: api.locationToUnit(35.9, 139.9) });
  for (let i = 0; i < 8; i++) api.updateEarthDrag({ local: api.locationToUnit(36 + i * 0.05, 140 + i * 0.09) });
  api.endEarthDrag('mouse', null);
  const zoom0 = api.getEarthState().zoomTarget;
  assert.ok(screenNorthAlignment(renderer, api) < 0.99999, 'drag left the map twisted');
  const target = { lat: 35.62, lon: 139.78 };
  const start = { ...api.getEarthState().focus };
  assert.ok(api.faceEarthLocation(target.lat, target.lon));
  assert.equal(api.earthFaceAnimating(), true);
  // The focus glides (no snap) toward the target over the animation.
  const t0 = api.earthNowMs();
  let prev = { ...api.getEarthState().focus }, maxStep = 0;
  for (let t = t0 + 16; t <= t0 + 800; t += 16) {
    api.advanceEarthZoom(t);
    const f = api.getEarthState().focus;
    maxStep = Math.max(maxStep, Math.hypot(f.lat - prev.lat, f.lon - prev.lon));
    prev = { ...f };
  }
  assert.equal(api.earthFaceAnimating(), false);
  const total = Math.hypot(target.lat - start.lat, target.lon - start.lon);
  assert.ok(maxStep < total * 0.5, `glides in steps (${maxStep} of ${total})`);
  const st = api.getEarthState();
  closeTo(st.focus.lat, target.lat, 1e-9);
  closeTo(st.focus.lon, target.lon, 1e-9);
  closeTo(focusFacing(renderer, api), 1, 1e-6);
  closeTo(screenNorthAlignment(renderer, api), 1, 1e-6);
  assert.equal(st.zoomTarget, zoom0, 'zoom level untouched');
  assert.equal(st.northUp, true);
  // Head-tracking afterwards keeps it put (already aligned).
  for (let t = t0 + 816; t < t0 + 1600; t += 16) api.advanceEarthZoom(t);
  closeTo(screenNorthAlignment(renderer, api), 1, 1e-6);
  renderer.stopPreview();
});

test('RESET ROTATION at globe scale turns the location to face the viewer, north up', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthZoom(1);
  api.setEarthPose(2.0, -0.6);
  assert.ok(api.faceEarthLocation(20, -100));
  const t0 = api.earthNowMs();
  for (let t = t0 + 16; t <= t0 + 900; t += 16) api.advanceEarthZoom(t);
  const T = renderer.getThree(), st = api.getEarthState();
  const q = new T.Quaternion(st.quaternion.x, st.quaternion.y, st.quaternion.z, st.quaternion.w);
  const u = api.locationToUnit(20, -100);
  const n = new T.Vector3(u.x, u.y, u.z).applyQuaternion(q);
  const c = st.liveCenter;
  const toHead = new T.Vector3(0 - c.x, 1.6 - c.y, 0 - c.z).normalize();
  assert.ok(n.dot(toHead) > 0.9999, `faces the viewer (${n.dot(toHead)})`);
  const e = api.earthEulerYXZ(st.quaternion);
  assert.ok(Math.abs(e.roll) < 1e-6, 'upright (no roll)');
  assert.equal(st.zoomTarget, 1);
  renderer.stopPreview();
});

test('WORLD › location panel: RESET ROTATION button keeps the location and turns to it', async () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {
    onPreviewLocation: async () => [{ url: '/media/one.mp4', title: 'One' }, { url: '/media/two.mp4', title: 'Two' }],
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  const api = renderer.__test;
  await new Promise((resolve) => setImmediate(resolve));
  api.setLocationActivity([{ slug: 'mumbai-india', name: 'Mumbai, India', lat: 19.07, lon: 72.88, heat: 0.9 }]);
  api.setEarthZoom(64, { lat: 19.0, lon: 72.7 });
  api.setEarthHoveredIndex(0);
  await api.loadEarthPreviewNow(0);
  for (let t = 1000; t < 1600; t += 200) renderer.__runScheduledFrame(t);
  const label = api.earthLabelMeshForTest();
  assert.ok(label && label.visible !== false, 'location panel is up');
  assert.ok(/Mumbai/.test(api.getEarthLabelTitle()), `title: ${api.getEarthLabelTitle()}`);
  const T = renderer.getThree();
  label.updateMatrixWorld(true);
  const H = 148, W = 640, halfH = 0.86 * H / W / 2;
  const rayTo = (px, py) => {
    const local = new T.Vector3((px / W - 0.5) * 0.86, (0.5 - py / H) * halfH * 2, 0);
    const world = label.localToWorld(local);
    const origin = new T.Vector3(0, 1.6, 0);
    return { origin, direction: world.sub(origin).normalize() };
  };
  // RESET ROTATION moved from this panel to the Earth dock (Quest check
  // 2026-12-15): the old button corner is plain panel now.
  const button = rayTo(532, 126);
  const hit = api.earthHudPanelHit(button.origin, button.direction);
  assert.equal(hit.panel, 'label');
  assert.equal(hit.region, '');
  // The ray leaving the zone (even across bare globe) for the panel keeps Mumbai.
  api.setEarthHoveredIndex(-1);
  assert.equal(api.updateEarthHoverFromRay(button.origin, button.direction), 'label');
  assert.equal(api.getEarthState().previewLocationIndex, 0, 'grace restored the zone just left');
  assert.deepEqual({ lat: api.earthResetTarget().lat, lon: api.earthResetTarget().lon }, { lat: 19.07, lon: 72.88 });
  assert.equal(api.executeEarthPanelAction('face'), true);
  assert.equal(api.earthFaceAnimating(), true);
  const t0 = api.earthNowMs();
  for (let t = t0 + 16; t <= t0 + 900; t += 16) api.advanceEarthZoom(t);
  const st = api.getEarthState();
  closeTo(st.focus.lat, 19.07, 1e-9);
  closeTo(st.focus.lon, 72.88, 1e-9);
  closeTo(focusFacing(renderer, api), 1, 1e-6);
  closeTo(screenNorthAlignment(renderer, api), 1, 1e-6);
  renderer.stopPreview();
});

test('a ray resting on the location panel re-hovers the zone it left once, not every frame', async () => {
  const gl = makeMockGl({ deleted: 0 });
  let clock = 1000;
  let calls = 0;
  // The activity refetch would run on real time: on a slow machine it fired mid-test
  // and emptied the locations.
  const renderer = loadRenderer({ gl, now: () => clock, globals: { setTimeout: () => 0, clearTimeout() {} } });
  renderer.init(null, {
    onPreviewLocation: async () => { calls += 1; return [{ url: '/media/one.mp4', title: 'One' }]; },
  });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSceneMode('earth');
  const api = renderer.__test;
  await flushPromises();
  api.setLocationActivity([{ slug: 'mumbai-india', name: 'Mumbai, India', lat: 19.07, lon: 72.88, heat: 0.9 }]);
  api.setEarthZoom(64, { lat: 19.0, lon: 72.7 });
  api.setEarthHoveredIndex(0);
  clock += 250; // dwell passes; the frame sends the one fetch
  for (let t = 1000; t < 1600; t += 200) renderer.__runScheduledFrame(t);
  await flushPromises();
  assert.equal(calls, 1);
  const T = renderer.getThree();
  const label = api.earthLabelMeshForTest();
  label.updateMatrixWorld(true);
  const H = 148, W = 640, halfH = 0.86 * H / W / 2;
  const origin = new T.Vector3(0, 1.6, 0);
  const world = label.localToWorld(new T.Vector3((532 / W - 0.5) * 0.86, (0.5 - 126 / H) * halfH * 2, 0));
  const onLabel = world.sub(origin).normalize();
  const sky = { x: 0, y: 1, z: 0 };
  // Leave the zone across bare globe, then land on RESET ROTATION.
  assert.equal(api.updateEarthHoverFromRay(origin, sky), -1);
  assert.equal(api.updateEarthHoverFromRay(origin, onLabel), 'label');
  assert.equal(api.getEarthState().previewLocationIndex, 0, 'grace restored the zone just left');
  // Resting on the panel: frames never refetch or re-hover.
  for (let i = 0; i < 120; i++) {
    clock += 11;
    renderer.__runScheduledFrame(clock);
    assert.equal(api.updateEarthHoverFromRay(origin, onLabel), 'label');
  }
  assert.equal(api.getEarthState().previewLocationIndex, 0);
  assert.equal(calls, 1);
  // Panels move with the hover state, so a ray on a panel edge can flip
  // panel ↔ bare globe every frame. The grace is spent after one restore.
  let restores = 0;
  for (let i = 0; i < 120; i++) {
    clock += 11;
    api.updateEarthHoverFromRay(origin, sky);
    api.updateEarthHoverFromRay(origin, onLabel);
    if (api.getEarthState().previewLocationIndex === 0) restores += 1;
    await flushPromises();
  }
  assert.equal(restores, 0, 'the restore does not renew its own grace');
  assert.equal(calls, 1);
  // Hovering the zone itself re-arms the grace.
  api.setEarthHoveredIndex(0);
  api.updateEarthHoverFromRay(origin, sky);
  assert.equal(api.updateEarthHoverFromRay(origin, onLabel), 'label');
  assert.equal(api.getEarthState().previewLocationIndex, 0);
  assert.equal(calls, 1);
  renderer.stopPreview();
});

test('RESET ROTATION with nothing featured re-uprights the current zoomed view', () => {
  const { renderer, api } = topdownHarness();
  api.zoomEarthTo(48.85, 2.35, 64);
  api.advanceEarthZoom(100000);
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: api.locationToUnit(48.85, 2.35) });
  api.updateEarthDrag({ local: api.locationToUnit(49.1, 2.7) });
  for (let i = 0; i < 6; i++) api.updateEarthDrag({ local: api.locationToUnit(49.2 + i * 0.04, 2.8 + i * 0.07) });
  api.endEarthDrag('mouse', null);
  const focus = { ...api.getEarthState().focus };
  assert.equal(api.executeEarthPanelAction('face'), true);
  const t0 = api.earthNowMs();
  for (let t = t0 + 16; t <= t0 + 900; t += 16) api.advanceEarthZoom(t);
  closeTo(api.getEarthState().focus.lat, focus.lat, 1e-9);
  closeTo(screenNorthAlignment(renderer, api), 1, 1e-6);
  renderer.stopPreview();
});

test('reel card keeps a single OPEN LOCATION FEED button (reset lives on the location panel)', () => {
  const window = {};
  vm.runInNewContext(readFileSync(new URL('../../ui/assets/vr_ui_canvas.js', import.meta.url), 'utf8'), { window });
  const ui = window.VRUICanvas;
  assert.equal(ui.EARTH_PREVIEW_BUTTONS.length, 1);
  assert.equal(ui.resolveEarthPreviewHit(256, 690), 'feed');
  assert.equal(ui.resolveEarthPreviewHit(256, 300), '');
  const b = ui.EARTH_PREVIEW_BUTTONS[0];
  assert.ok(b.x >= 0 && b.x + b.w <= ui.EARTH_PREVIEW_W && b.y + b.h <= ui.EARTH_PREVIEW_H);
});

test('RESET ROTATION on the EARTH ACTIVITY globe stands it upright, keeping the facing side', () => {
  const { renderer, api } = topdownHarness();
  api.setEarthZoom(1);
  api.setEarthPose(1.1, 0.9);
  assert.equal(api.earthResetTarget().kind, 'globe');
  assert.equal(api.executeEarthPanelAction('face'), true);
  const t0 = api.earthNowMs();
  for (let t = t0 + 16; t <= t0 + 900; t += 16) api.advanceEarthZoom(t);
  const e = api.earthEulerYXZ(api.getEarthState().quaternion);
  closeTo(e.pitch, 0, 1e-6);
  closeTo(e.roll, 0, 1e-6);
  closeTo(e.yaw, 1.1, 1e-6);
  assert.equal(api.getEarthState().zoomTarget, 1);
  // A twisted pose handed back from a polar zoom also loses its roll.
  api.zoomEarthTo(84, -40, 64);
  api.advanceEarthZoom(100000);
  api.beginEarthDrag('mouse', { hit: true, zoneIndex: -1, local: api.locationToUnit(84, -40) });
  api.updateEarthDrag({ local: api.locationToUnit(86, -10) });
  for (let i = 0; i < 8; i++) api.updateEarthDrag({ local: api.locationToUnit(85, 20 + i * 4) });
  api.endEarthDrag('mouse', null);
  api.resetEarthZoom();
  api.advanceEarthZoom(api.earthNowMs() + 100000);
  assert.equal(api.executeEarthPanelAction('face'), true);
  const t1 = api.earthNowMs();
  for (let t = t1 + 16; t <= t1 + 1500; t += 16) api.advanceEarthZoom(t);
  const e2 = api.earthEulerYXZ(api.getEarthState().quaternion);
  assert.ok(Math.abs(e2.pitch) < 1e-6 && Math.abs(e2.roll) < 1e-4, `upright (${e2.pitch}, ${e2.roll})`);
  renderer.stopPreview();
});

// ─── Stereoscopic 3D sources (docs/stereo-3d-reels.md) ──────────────────

function stereoHarness(initialSource, { maxTextureSize } = {}) {
  const counters = { deleted: 0, textureSources: [] };
  const gl = makeMockGl(counters);
  if (maxTextureSize) {
    const getParameter = gl.getParameter;
    gl.getParameter = (param) => (param === 0x0D33 ? maxTextureSize : getParameter(param));
  }
  let source = initialSource;
  // The stereo proxy tests exercise the canvas path (?vrtex=canvas).
  const renderer = loadRenderer({ gl, search: '?vrtex=canvas' });
  renderer.init(initialSource.element, {
    getVisualSource: () => source,
    getPlaylist: () => [],
    getCurrentIndex: () => 0,
  });
  renderer.startPreview(makePreviewCanvas(gl));
  let t = 16;
  const frame = () => { renderer.__runScheduledFrame(t); t += 16; };
  const setSource = (next) => { source = next; renderer.onVideoChange(); };
  return { renderer, api: renderer.__test, frame, setSource, counters };
}

function stereoVideo(version, stereo, w = 3840, h = 1920) {
  return {
    kind: 'video',
    element: {
      readyState: 4, paused: false, currentTime: 1, duration: 10, muted: true,
      videoWidth: w, videoHeight: h,
      addEventListener() {}, removeEventListener() {},
    },
    ready: true, paused: false, muted: true, currentTime: 1, duration: 10,
    version,
    stereo,
  };
}

test('an SBS source fills a 4096x2048 proxy; each XR eye samples its own half', () => {
  const { renderer, api, frame } = stereoHarness(stereoVideo('sbs-1', 'sbs'));
  frame();
  let state = api.getStereoState();
  assert.equal(state.textureStereo, 'sbs');
  assert.equal(state.canvas.join(','), '4096,2048');
  // Desktop preview: one screen showing the left eye, no per-eye meshes.
  assert.equal(state.screenShowsLeftEye, true);
  assert.equal(state.screenMaterialVisible, true);
  assert.equal(api.getSceneInfo().screen.mapSize.join(','), '4096,2048');

  api.setXrSessionForTest({});
  frame();
  state = api.getStereoState();
  assert.equal(state.screenMaterialVisible, false);
  assert.equal(state.screenVisible, true);
  // Left eye: layer 1 only, left half. Right eye: layer 2 only, right half.
  assert.equal(state.left.layers, 0b010);
  assert.equal(state.right.layers, 0b100);
  assert.equal(state.left.visible && state.right.visible, true);
  assert.equal(state.left.parentIsScreen && state.right.parentIsScreen, true);
  assert.equal(state.left.sharesGeometry && state.right.sharesGeometry, true);
  assert.equal(state.left.mapIsEye && state.right.mapIsEye, true);
  assert.deepEqual([...state.left.repeat], [0.5, 1]);
  assert.deepEqual([...state.left.offset], [0, 0]);
  assert.deepEqual([...state.right.offset], [0.5, 0]);
  assert.equal(api.getSceneInfo().screen.eyeMeshes, true);
  api.setXrSessionForTest(null);
  renderer.stopPreview();
});

// Where a sphere vertex with texture coordinate (u, v) sits, as a unit direction.
function sphereDirAt(geo, u, v) {
  const uv = geo.attributes.uv;
  const pos = geo.attributes.position;
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < uv.count; i++) {
    const d = Math.hypot(uv.getX(i) - u, uv.getY(i) - v);
    if (d < bestD) { bestD = d; best = i; }
  }
  const p = [pos.getX(best), pos.getY(best), pos.getZ(best)];
  const r = Math.hypot(...p);
  return p.map((c) => Math.round((c / r) * 100) / 100 + 0);
}

test('on a 180/360 post the laser ends on the dome, its dot the same size to the eye', () => {
  const { renderer, api, frame } = stereoHarness(stereoVideo('eq-laser', 'mono', 1088, 1088));
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const len = (v) => Math.hypot(v[0], v[1], v[2]);
  // Flat screen hidden behind the dome: a laser that hits nothing used to stop at
  // 3 m, so a wearer looking at the picture 25 m away saw its dot double.
  renderer.setSourceProjection('equirect180');
  frame();
  const cam = api.getCamera();
  const origin = { x: cam.position.x, y: cam.position.y - 0.3, z: cam.position.z };
  for (const dir of [{ x: 0, y: 0, z: -1 }, { x: 0.6, y: 0, z: -0.8 }]) {
    api.updateLaserPointer(origin, dir);
    const info = api.getSceneInfo();
    const end = info.pointer.beam.end;
    const fromHead = len(sub(end, [cam.position.x, cam.position.y, cam.position.z]));
    closeTo(fromHead, 25, 1e-3);
    // The dot grows with its distance, so it looks as big as it does at 3 m.
    const dist = len(sub(info.reticle.pos, info.pointer.beam.start));
    closeTo(info.reticle.scale[0] / dist, 0.045 / 3, 1e-3);
  }
  // A flat post keeps today's laser: nothing hit, it stops at 3 m.
  renderer.setSourceProjection('flat');
  frame();
  api.updateLaserPointer({ x: 0, y: 1.6, z: 0 }, { x: 0, y: 0, z: 1 });
  const info = api.getSceneInfo();
  closeTo(len(sub(info.pointer.beam.end, info.pointer.beam.start)), 3, 1e-6);
  closeTo(info.reticle.scale[0], 0.045, 1e-6);
  renderer.stopPreview();
});

test('equirect spheres put the frame centre straight ahead, right on the right, top up', () => {
  const { renderer, api } = stereoHarness(stereoVideo('eq-geo', 'mono', 2048, 1024));
  // 360: centre ahead (-Z), quarter points right (+X) and left (-X), the seam behind (+Z).
  const full = api.sphereGeometry('equirect360');
  assert.deepEqual(sphereDirAt(full, 0.5, 0.5), [0, 0, -1]);
  assert.deepEqual(sphereDirAt(full, 0.75, 0.5), [1, 0, 0]);
  assert.deepEqual(sphereDirAt(full, 0.25, 0.5), [-1, 0, 0]);
  assert.deepEqual(sphereDirAt(full, 0, 0.5), [0, 0, 1]);
  assert.deepEqual(sphereDirAt(full, 0.5, 1), [0, 1, 0]);
  assert.deepEqual(sphereDirAt(full, 0.5, 0), [0, -1, 0]);
  // 180: the frame spans the front hemisphere, left edge -X to right edge +X.
  const half = api.sphereGeometry('equirect180');
  assert.deepEqual(sphereDirAt(half, 0.5, 0.5), [0, 0, -1]);
  assert.deepEqual(sphereDirAt(half, 1, 0.5), [1, 0, 0]);
  assert.deepEqual(sphereDirAt(half, 0, 0.5), [-1, 0, 0]);
  assert.deepEqual(sphereDirAt(half, 0.5, 1), [0, 1, 0]);
  for (const geo of [full, half]) {
    const uv = geo.attributes.uv;
    let [minU, maxU, minV, maxV] = [1, 0, 1, 0];
    for (let i = 0; i < uv.count; i++) {
      minV = Math.min(minV, uv.getY(i)); maxV = Math.max(maxV, uv.getY(i));
      // three nudges pole vertices half a segment sideways; they cover no area.
      if (uv.getY(i) === 0 || uv.getY(i) === 1) continue;
      minU = Math.min(minU, uv.getX(i)); maxU = Math.max(maxU, uv.getX(i));
    }
    assert.deepEqual([minU, maxU, minV, maxV], [0, 1, 0, 1], 'the whole frame maps onto the sphere');
  }
  renderer.stopPreview();
});

test('a 180 post plays on the sphere instead of the flat screen, and a flat post brings the screen back', () => {
  const { renderer, api, frame } = stereoHarness(stereoVideo('eq-180', 'mono', 1088, 1088));
  frame();
  assert.equal(renderer.getSourceProjection(), 'flat');
  assert.equal(api.getSphereState().screenVisible, true);
  renderer.setSourceProjection('equirect180');
  frame();
  let state = api.getSphereState();
  assert.equal(state.projection, 'equirect180');
  assert.equal(state.geometryFor, 'equirect180');
  assert.equal(state.screenVisible, false);
  assert.equal(state.groundGlobeVisible, false);
  assert.equal(state.mono.visible && state.mono.materialVisible, true);
  assert.equal(state.mono.mapIsScreen, true);
  assert.equal(state.left.visible || state.right.visible, false);
  // Centred on the head.
  const cam = api.getCamera();
  assert.deepEqual([...state.position], [cam.position.x, cam.position.y, cam.position.z]);
  // 360 swaps the geometry on the same mesh.
  renderer.setSourceProjection('equirect360');
  frame();
  assert.equal(api.getSphereState().geometryFor, 'equirect360');
  // Unknown values and flat posts fall back to the screen.
  renderer.setSourceProjection('cubemap');
  frame();
  state = api.getSphereState();
  assert.equal(state.projection, 'flat');
  assert.equal(state.mono.visible, false);
  assert.equal(state.screenVisible, true);
  assert.equal(state.groundGlobeVisible, true);
  renderer.stopPreview();
});

test('the screen shape button does nothing while a 180/360 post is on the sphere', () => {
  const { renderer, api, frame } = stereoHarness(stereoVideo('eq-shape', 'mono', 2048, 1024));
  renderer.setSourceProjection('equirect360');
  frame();
  const before = renderer.getCurvatureMode();
  api.executeControl('curve');
  assert.equal(renderer.getCurvatureMode(), before);
  // A flat post gets the button back.
  renderer.setSourceProjection('flat');
  frame();
  api.executeControl('curve');
  assert.notEqual(renderer.getCurvatureMode(), before);
  renderer.stopPreview();
});

test('the sphere faces the head when the post starts, then stays put as the head turns', () => {
  const { renderer, api, frame } = stereoHarness(stereoVideo('eq-yaw', 'mono', 2048, 1024));
  api.setPreviewLook(0.6, 0);
  renderer.setSourceProjection('equirect360');
  frame();
  closeTo(api.getSphereState().yaw, 0.6);
  api.setPreviewLook(-1.1, 0);
  frame();
  closeTo(api.getSphereState().yaw, 0.6);
  // The next post faces the new heading.
  renderer.setSourceProjection('equirect360');
  frame();
  closeTo(api.getSphereState().yaw, -1.1);
  renderer.stopPreview();
});

function sphereStill(version, stereo, w, h) {
  return {
    kind: 'image', element: { complete: true, naturalWidth: w, naturalHeight: h },
    ready: true, paused: true, currentTime: 0, duration: 8, version, stereo,
  };
}

test('a 180/360 still keeps its own frame up to 8192 across and 32 Mpx, within MAX_TEXTURE_SIZE', () => {
  const big = stereoHarness(sphereStill('still-size', 'mono', 1024, 512), { maxTextureSize: 16384 });
  const size = (w, h) => { const r = big.renderer.stillTextureSize(w, h); return r && [...r]; };
  assert.deepEqual(size(8192, 4096), [8192, 4096]);
  assert.deepEqual(size(4096, 4096), [4096, 4096]);
  assert.deepEqual(size(2048, 1024), [2048, 1024], 'never scaled up');
  assert.deepEqual(size(16384, 8192), [8192, 4096]);
  assert.deepEqual(size(8192, 8192), [5792, 5792], 'a TB 360 frame stays within 32 Mpx');
  assert.deepEqual(size(11904, 5952), [8192, 4096], 'even both ways, float error absorbed');
  assert.deepEqual(size(9001, 9001), [5792, 5792]);
  for (const [w, h] of [[11904, 5952], [12345, 12345], [16000, 4001], [10001, 5003]]) {
    const [sw, sh] = size(w, h);
    assert.equal(sw % 2 + sh % 2, 0, `${w}x${h} -> ${sw}x${sh} is even`);
    assert.ok(sw <= 8192 && sh <= 8192 && sw * sh <= 8192 * 4096, `${sw}x${sh} within the budget`);
  }
  assert.equal(size(0, 4096), null);
  big.renderer.stopPreview();
  // A GPU whose MAX_TEXTURE_SIZE is 4096 keeps its stills within it.
  const small = stereoHarness(sphereStill('still-clamp', 'mono', 1024, 512));
  assert.deepEqual([...small.renderer.stillTextureSize(8192, 4096)], [4096, 2048]);
  small.renderer.stopPreview();
});

test('a 360 still fills a proxy of its own frame; a flat one keeps the screen proxy', () => {
  const { renderer, api, frame, setSource } = stereoHarness(sphereStill('pano-1', 'mono', 8192, 4096), { maxTextureSize: 16384 });
  frame();
  assert.equal(api.getSceneInfo().screen.mapSize.join(','), '4096,2048', 'flat: the screen proxy');
  // Overriding the same photo to 360 re-uploads it at its own frame.
  renderer.setSourceProjection('equirect360', 'p-pano');
  frame();
  assert.equal(api.getSceneInfo().screen.mapSize.join(','), '8192,4096');
  assert.equal(api.getSphereState().mono.mapIsScreen, true);
  // A 180 still: its whole square frame.
  renderer.setSourceProjection('equirect180', 'p-half');
  setSource(sphereStill('half-1', 'mono', 4096, 4096));
  frame();
  assert.equal(api.getSceneInfo().screen.mapSize.join(','), '4096,4096');
  // A stereo TB 360 still: one stereo canvas within 32 Mpx, each eye its half.
  renderer.setSourceProjection('equirect360', 'p-tb');
  setSource(sphereStill('tb-360', 'tb', 8192, 8192));
  api.setXrSessionForTest({});
  frame();
  const state = api.getStereoState();
  assert.equal(state.textureStereo, 'tb');
  assert.equal(state.canvas.join(','), '5792,5792');
  assert.equal(api.getSphereState().left.mapIsLeftEye && api.getSphereState().right.mapIsRightEye, true);
  api.setXrSessionForTest(null);
  renderer.stopPreview();
});

test('the slides of one post keep the sphere where it is; the next post faces the head', () => {
  const { renderer, api, frame, setSource } = stereoHarness(sphereStill('slide-1', 'mono', 2048, 1024));
  api.setPreviewLook(0.6, 0);
  renderer.setSourceProjection('equirect360', 'p-1');
  frame();
  closeTo(api.getSphereState().yaw, 0.6);
  api.setPreviewLook(-1.1, 0);
  renderer.setSourceProjection('equirect360', 'p-1');
  setSource(sphereStill('slide-2', 'mono', 2048, 1024));
  frame();
  closeTo(api.getSphereState().yaw, 0.6);
  renderer.setSourceProjection('equirect360', 'p-2');
  setSource(sphereStill('next-1', 'mono', 2048, 1024));
  frame();
  closeTo(api.getSphereState().yaw, -1.1);
  renderer.stopPreview();
});

test('a stereo 360 post gives each XR eye its own half on the sphere', () => {
  const { renderer, api, frame } = stereoHarness(stereoVideo('eq-sbs', 'sbs', 4096, 1024));
  renderer.setSourceProjection('equirect360');
  frame();
  let state = api.getSphereState();
  // Desktop preview: the left eye on the mono sphere.
  assert.equal(state.mono.materialVisible, true);
  assert.equal(state.mono.mapIsLeftEye, true);
  api.setXrSessionForTest({});
  frame();
  state = api.getSphereState();
  assert.equal(state.mono.visible, true);
  assert.equal(state.mono.materialVisible, false);
  assert.equal(state.left.layers, 0b010);
  assert.equal(state.right.layers, 0b100);
  assert.equal(state.left.visible && state.right.visible, true);
  assert.equal(state.left.mapIsLeftEye && state.right.mapIsRightEye, true);
  assert.equal(api.getSphereState().screenVisible, false);
  api.setXrSessionForTest(null);
  renderer.stopPreview();
});

test('a labelled right-left post gives each XR eye the other half', () => {
  const { renderer, api, frame, setSource } = stereoHarness(stereoVideo('rl-1', 'sbs'));
  renderer.setSourceGeometry({ eye_order: 'rl' });
  api.setXrSessionForTest({});
  frame();
  let state = api.getStereoState();
  assert.deepEqual([...state.left.offset], [0.5, 0]);
  assert.deepEqual([...state.right.offset], [0, 0]);
  // The next post has no labels: each eye its own half again.
  renderer.setSourceGeometry(null);
  setSource(stereoVideo('lr-1', 'sbs'));
  frame();
  state = api.getStereoState();
  assert.deepEqual([...state.left.offset], [0, 0]);
  assert.deepEqual([...state.right.offset], [0.5, 0]);
  api.setXrSessionForTest(null);
  renderer.stopPreview();
});

test('a back-to-back 360 draws its second lens under the first; a tilt turns it in place', () => {
  const { renderer, api, frame } = stereoHarness(stereoVideo('b2b-1', 'mono', 4096, 2048));
  const lens = { kind: 'fisheye', arrangement: '360', fov: 190, circle: 1 };
  api.setPreviewLook(0.6, 0);
  renderer.setSourceProjection('equirect360');
  renderer.setSourceGeometry({ lens }, 2);
  frame();
  let state = api.getSphereState();
  assert.equal(state.behind.visible && state.behind.materialVisible, true);
  assert.equal(state.behind.mapIsScreen, true);
  assert.equal(state.behind.transparent, false);
  assert.equal(state.mono.transparent, true, 'the seam blends over the second lens');
  // A tilt label turns the sphere; it keeps facing where the post started.
  api.setPreviewLook(-1.1, 0);
  renderer.setSourceGeometry({ lens, tilt: { pitch: 10, roll: 0 } }, 2);
  frame();
  state = api.getSphereState();
  closeTo(state.yaw, 0.6);
  const want = api.sphereQuaternion(0.6, api.spherePlan({ videoWidth: 4096, videoHeight: 2048 }).labels).toArray();
  state.quaternion.forEach((q, i) => closeTo(q, want[i], 1e-9));
  // Without labels: one opaque sphere, facing as before.
  renderer.setSourceGeometry(null);
  frame();
  state = api.getSphereState();
  assert.equal(state.behind.visible, false);
  assert.equal(state.mono.transparent, false);
  closeTo(state.yaw, 0.6);
  closeTo(state.quaternion[0], 0, 1e-12);
  renderer.stopPreview();
});

test('each eye texture re-uploads on every stereo video frame (no first-frame freeze)', () => {
  const source = stereoVideo('sbs-play', 'sbs');
  const { renderer, api, frame, counters } = stereoHarness(source);
  // Counts GPU uploads of the 4096x2048 stereo canvas, like the Quest probe.
  // L and R share one Source, so three uploads it once per frame for both.
  const stereoUploads = () => [...counters.textureSources, ...(counters.subImageSources || [])]
    .filter((src) => src && src.width === 4096 && src.height === 2048).length;
  api.setXrSessionForTest({});
  frame();
  api.initEyeTexturesForTest();
  let prev = api.getStereoState();
  let prevUploads = stereoUploads();
  assert.ok(prevUploads >= 1, 'the stereo canvas uploads on the first frame');
  assert.equal(prev.left.mapIsEye && prev.right.mapIsEye, true);
  for (let i = 0; i < 3; i++) {
    // A seek-sized clock jump bypasses the ~30/s upload throttle.
    source.currentTime += 1;
    source.element.currentTime += 1;
    frame();
    api.initEyeTexturesForTest();
    const next = api.getStereoState();
    assert.ok(next.left.version > prev.left.version, `left eye version advances (frame ${i})`);
    assert.ok(next.right.version > prev.right.version, `right eye version advances (frame ${i})`);
    const uploads = stereoUploads();
    assert.ok(uploads > prevUploads, `the eyes re-upload the stereo canvas (frame ${i}): ${prevUploads} -> ${uploads}`);
    prev = next;
    prevUploads = uploads;
  }
  api.setXrSessionForTest(null);
  renderer.stopPreview();
});

// Quest's tiled GPU drops the video draw from some screen tiles of the left eye
// (the world shows through) when the video uploads between that eye's draws.
test('an XR frame uploads the stereo video before its first draw call', async () => {
  const calls = [];
  const base = makeMockGl({ deleted: 0 });
  const gl = new Proxy(base, {
    get(target, prop) {
      const value = target[prop];
      if (prop === 'texImage2D' || prop === 'texSubImage2D') return (...args) => { calls.push(args.at(-1)); return value(...args); };
      if (prop === 'drawElements' || prop === 'drawArrays') return (...args) => { calls.push('draw'); return value(...args); };
      return value;
    },
  });
  const source = stereoVideo('tb-xr', 'tb', 1920, 3840);
  source.element.HAVE_CURRENT_DATA = 2; // three's VideoTexture polls this without requestVideoFrameCallback
  const XRWebGLLayer = class {
    constructor() { this.framebuffer = null; this.framebufferWidth = 200; this.framebufferHeight = 100; }
    getViewport(view) { return view.viewport; }
  };
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1.6, 0, 1];
  const transform = { position: { x: 0, y: 1.6, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 }, matrix: identity };
  const eyeView = (eye, x) => ({
    eye,
    transform,
    projectionMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1.002, -1, 0, 0, -0.2002, 0],
    viewport: { x, y: 0, width: 100, height: 100 },
  });
  const pose = { transform, views: [eyeView('left', 0), eyeView('right', 100)] };
  const renderer = loadRenderer({ gl, globals: { XRWebGLLayer } });
  renderer.init(source.element, {
    getVisualSource: () => source,
    getPlaylist: () => [],
    getCurrentIndex: () => 0,
  });
  let xrFrame = null;
  const session = makeLiveXrSession({ requestAnimationFrame: (cb) => { xrFrame = cb; return 1; } });
  await renderer.enterVR({ xr: { requestSession: async () => session } });
  assert.equal(typeof xrFrame, 'function', 'precondition: the XR loop is scheduled');
  for (let i = 0; i < 3; i++) {
    source.currentTime += 1;
    source.element.currentTime += 1;
    calls.length = 0;
    xrFrame(16 * (i + 1), { session, getViewerPose: () => pose });
    const firstDraw = calls.indexOf('draw');
    const upload = calls.indexOf(source.element);
    assert.ok(firstDraw >= 0, `frame ${i} draws`);
    assert.ok(upload >= 0, `frame ${i} uploads the new video frame`);
    assert.ok(upload < firstDraw, `frame ${i}: video upload (call ${upload}) precedes the first draw (call ${firstDraw})`);
  }
  assert.equal(renderer.__test.getStereoState().eyesAreVideo, true);
});

test('a top-bottom image uses a 2048x4096 proxy with the left eye on top', () => {
  const image = {
    kind: 'image', element: { complete: true, naturalWidth: 1920, naturalHeight: 3840 },
    ready: true, paused: true, currentTime: 0, duration: 8, version: 'tb-1', stereo: 'tb',
  };
  const { renderer, api, frame } = stereoHarness(image);
  api.setXrSessionForTest({});
  frame();
  const state = api.getStereoState();
  assert.equal(state.textureStereo, 'tb');
  assert.equal(state.canvas.join(','), '2048,4096');
  assert.deepEqual([...state.left.repeat], [1, 0.5]);
  assert.deepEqual([...state.left.offset], [0, 0.5]);
  assert.deepEqual([...state.right.offset], [0, 0]);
  api.setXrSessionForTest(null);
  renderer.stopPreview();
});

test('switching back to a mono reel restores the square screen in XR', () => {
  const { renderer, api, frame, setSource } = stereoHarness(stereoVideo('sbs-2', 'sbs'));
  api.setXrSessionForTest({});
  frame();
  assert.equal(api.getStereoState().left.visible, true);
  setSource(stereoVideo('mono-1', 'mono', 2160, 2160));
  frame();
  const state = api.getStereoState();
  assert.equal(state.textureStereo, 'mono');
  assert.equal(state.screenMaterialVisible, true);
  assert.equal(state.left.visible || state.right.visible, false);
  assert.equal(api.getSceneInfo().screen.mapSize.join(','), '2048,2048');
  api.setXrSessionForTest(null);
  renderer.stopPreview();
});

test('Earth mode hides the stereo screen and returning to reels restores it', () => {
  const { renderer, api, frame } = stereoHarness(stereoVideo('sbs-3', 'sbs'));
  api.setXrSessionForTest({});
  frame();
  renderer.setSceneMode('earth');
  frame();
  // Eye meshes are children of the screen, so a hidden screen hides both.
  assert.equal(api.getStereoState().screenVisible, false);
  renderer.setSceneMode('reels');
  frame();
  const state = api.getStereoState();
  assert.equal(state.screenVisible, true);
  assert.equal(state.textureStereo, 'sbs');
  assert.equal(state.left.visible && state.right.visible, true);
  api.setXrSessionForTest(null);
  renderer.stopPreview();
});

test('?vrstereoeye lowers the per-eye proxy for A/B', () => {
  const { renderer, api, frame } = stereoHarness(stereoVideo('sbs-4', 'sbs'));
  api.setDebugFlags({ stereoEye: 1536 });
  frame();
  assert.equal(api.getStereoState().canvas.join(','), '3072,1536');
  renderer.stopPreview();
});

test('a 16:9 SBS source gets 16:9 eyes, scaled down to the GPU texture limit', () => {
  // 7680x2160 SBS: 3840x2160 eyes. Two 3640x2048 eyes exceed the mock's 4096 limit.
  const { renderer, api, frame } = stereoHarness(stereoVideo('sbs-169', 'sbs', 7680, 2160));
  frame();
  assert.equal(renderer.getScreenAspect(), 16 / 9);
  assert.equal(api.getStereoState().canvas.join(','), '4096,1152');
  renderer.stopPreview();
});

test('the host aspect hint shapes the screen and the mono proxy for the whole post', () => {
  const { renderer, api, frame, setSource } = stereoHarness(stereoVideo('hint-1', 'mono', 1920, 1080));
  // 0.5626 snaps to exactly 9:16; the hint wins over the element's 16:9 frame.
  renderer.setSourceAspect(0.5626);
  frame();
  assert.equal(renderer.getScreenAspect(), 9 / 16);
  assert.equal(api.getSceneInfo().screen.mapSize.join(','), '2048,3640');
  // The same source keeps its shape even if the hint changes mid-post.
  renderer.setSourceAspect(1);
  frame();
  assert.equal(renderer.getScreenAspect(), 9 / 16);
  // A new source with no hint falls back to its own frame size.
  renderer.setSourceAspect(null);
  setSource(stereoVideo('hint-2', 'mono', 1920, 1080));
  frame();
  assert.equal(renderer.getScreenAspect(), 16 / 9);
  assert.equal(api.getSceneInfo().screen.mapSize.join(','), '3640,2048');
  // A square reel restores the square screen and proxy.
  setSource(stereoVideo('hint-3', 'mono', 2160, 2160));
  frame();
  assert.equal(renderer.getScreenAspect(), 1);
  assert.equal(api.getSceneInfo().screen.mapSize.join(','), '2048,2048');
  renderer.stopPreview();
});

test('a screen override that changes the layout of the same file re-measures the screen', () => {
  const source = stereoVideo('override-1', 'mono', 3840, 1080);
  const { renderer, frame } = stereoHarness(source);
  frame();
  closeTo(renderer.getScreenAspect(), 32 / 9);
  // The viewer picks SBS: same file, full-width eyes; no host hint applies.
  renderer.setSourceAspect(0);
  source.stereo = 'sbs';
  renderer.setSourceStereo('sbs');
  frame();
  closeTo(renderer.getScreenAspect(), 1920 / 1080);
  source.stereo = 'tb';
  renderer.setSourceStereo('tb');
  frame();
  closeTo(renderer.getScreenAspect(), 3840 / 540);
  renderer.stopPreview();
});

test('a flat SBS or TB file in a 16:9 frame is half-width: its screen keeps the frame aspect', () => {
  const source = stereoVideo('half-1', 'mono', 3840, 2160);
  const { renderer, frame } = stereoHarness(source);
  frame();
  assert.equal(renderer.getScreenAspect(), 16 / 9);
  renderer.setSourceAspect(0);
  for (const layout of ['sbs', 'tb']) {
    source.stereo = layout;
    renderer.setSourceStereo(layout);
    frame();
    closeTo(renderer.getScreenAspect(), 16 / 9);
  }
  renderer.stopPreview();
});

test('a 16:9 SBS file the uploader called FULL fills each eye of the proxy, not letterboxed at 16:9', () => {
  // Two 8:9 eyes in a 16:9 frame (an MPO pair): the frame rule would call it
  // half-width and contain-fit a 16:9 eye into the 8:9 screen.
  const draws = [];
  const ctx = makeCanvas2dContext();
  ctx.drawImage = (...args) => draws.push(args);
  const gl = makeMockGl({ deleted: 0 });
  const source = stereoVideo('full-169', 'sbs', 1920, 1080);
  const renderer = loadRenderer({
    gl, search: '?vrtex=canvas',
    createElement: (kind) => (kind === 'canvas' ? { width: 0, height: 0, getContext: () => ctx } : null),
  });
  renderer.init(source.element, { getVisualSource: () => source, getPlaylist: () => [], getCurrentIndex: () => 0 });
  renderer.startPreview(makePreviewCanvas(gl));
  renderer.setSourceAspect(960 / 1080);
  renderer.setSourceHalf(false);
  renderer.setSourceStereo('sbs');
  renderer.__runScheduledFrame(16);
  closeTo(renderer.getScreenAspect(), 960 / 1080);
  const eyeDraws = draws.filter((args) => args[0] === source.element);
  assert.ok(eyeDraws.length > 0, 'the frame is drawn');
  assert.equal(eyeDraws.at(-1).length, 5, 'drawn whole over the proxy, no per-eye contain-fit');
  renderer.stopPreview();
});

test('a projection override of the same file re-measures the screen', () => {
  const source = stereoVideo('override-proj', 'sbs', 3840, 1920);
  const { renderer, frame } = stereoHarness(source);
  renderer.setSourceAspect(0);
  renderer.setSourceStereo('sbs');
  renderer.setSourceProjection('equirect360');
  frame();
  closeTo(renderer.getScreenAspect(), 2);
  renderer.setSourceProjection('flat');
  frame();
  closeTo(renderer.getScreenAspect(), 1);
  renderer.stopPreview();
});

test('SCREEN opens the dock screen picker; its picks and DEFAULT go to the host', () => {
  const gl = makeMockGl({ deleted: 0 });
  let drawnPicker;
  const renderer = loadRenderer({
    gl,
    beforeRenderer(window) {
      const render = window.VRUICanvas.renderControlsCanvas;
      window.VRUICanvas.renderControlsCanvas = (ctx, options) => {
        drawnPicker = options && options.screenPicker;
        return render(ctx, options);
      };
    },
  });
  const calls = [];
  let state = { projection: 'flat', stereo: 'mono', overridden: false };
  let index = 0;
  renderer.init(makeVideoMock(), {
    getScreenState: () => state,
    getCurrentIndex: () => index,
    onSetScreen: (pick) => calls.push(pick),
    onResetScreen: () => calls.push('reset'),
  });
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  const buttons = loadUICanvasStandalone().CTRL_BUTTONS;
  const press = (action) => api.executeControlButton(buttons.findIndex((b) => b.action === action));
  let frame = 0;
  const draw = () => renderer.__runScheduledFrame(frame += 200);
  draw();
  assert.equal(drawnPicker, null, 'the picker starts closed');

  press('screen');
  draw();
  assert.equal(drawnPicker, state, 'SCREEN opens the picker on the post state');
  press('screen_360');
  press('screen_sbs');
  press('screen_2d');
  press('screen_reset');
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ projection: 'equirect360' }, { stereo: 'sbs' }, { stereo: 'mono' }, 'reset']);
  press('screen');
  draw();
  assert.equal(drawnPicker, null, 'SCREEN again closes it');

  // A new post closes the picker; one with no screen state never opens it.
  press('screen');
  index = 1;
  draw();
  assert.equal(drawnPicker, null, 'a new post closes the picker');
  state = null;
  press('screen');
  draw();
  assert.equal(drawnPicker, null, 'no picker without a host screen state');
  renderer.stopPreview();
});

test('proxy sizes keep the short side at the cap and the long side at 4096', () => {
  const api = loadRenderer().__test;
  assert.equal(api.proxySizeFor(1, 2048).join(','), '2048,2048');
  assert.equal(api.proxySizeFor(16 / 9, 2048).join(','), '3640,2048');
  assert.equal(api.proxySizeFor(9 / 16, 2048).join(','), '2048,3640');
  // 21:9 is long-side bound: 4096 wide, short side 4096 * 9 / 21.
  assert.equal(api.proxySizeFor(21 / 9, 2048).join(','), '4096,1756');
  assert.equal(api.stereoProxySize('sbs', 1).join(','), '4096,2048');
  assert.equal(api.stereoProxySize('tb', 1).join(','), '2048,4096');
});

// ─── Direct VideoTexture default (v8.24) ────────────────────────────────

function directHarness(initialSource) {
  const gl = makeMockGl({ deleted: 0, textureSources: [] });
  let source = initialSource;
  const renderer = loadRenderer({ gl, search: '' });
  renderer.init(initialSource.element, {
    getVisualSource: () => source,
    getPlaylist: () => [],
    getCurrentIndex: () => 0,
  });
  renderer.startPreview(makePreviewCanvas(gl));
  let t = 16;
  const frame = () => { renderer.__runScheduledFrame(t); t += 16; };
  const setSource = (next) => { source = next; renderer.onVideoChange(); };
  return { renderer, api: renderer.__test, frame, setSource };
}

test('the XR render loop goes through the shared texture update (direct path reachable in VR)', () => {
  // Regression guard: v8.13-v8.23 XR frames called uploadVideoFrame()
  // directly, so ?vrtex=video never reached the headset.
  const loop = rendererSource.slice(rendererSource.indexOf('renderer.setAnimationLoop((time, frame) => {'));
  const reels = loop.slice(0, loop.indexOf('updateGlowColor(time, 800)'));
  assert.match(reels, /updateVisualTexture\(getVisualSource\(\)\)/);
  assert.doesNotMatch(reels, /uploadVideoFrame\(/);
});

test('a mono video in XR shows through the direct texture at native size and survives curvature changes', () => {
  const { renderer, api, frame } = directHarness(stereoVideo('mono-direct', 'mono', 3840, 3840));
  api.setXrSessionForTest({});
  frame();
  let screen = api.getSceneInfo().screen;
  assert.equal(screen.directVideo, true);
  assert.equal(screen.mapSize.join(','), '3840,3840');
  for (const mode of ['dome', 'curved', 'flat']) {
    renderer.setCurvatureMode(mode);
    frame();
    screen = api.getSceneInfo().screen;
    assert.equal(screen.directVideo, true, `direct map kept in ${mode}`);
  }
  api.setXrSessionForTest(null);
  renderer.stopPreview();
});

test('SBS and top-bottom videos in XR split the direct texture into per-eye video views', () => {
  for (const [layout, repeat] of [['sbs', [0.5, 1]], ['tb', [1, 0.5]]]) {
    const { renderer, api, frame } = directHarness(stereoVideo('direct-' + layout, layout));
    api.setXrSessionForTest({});
    frame();
    const state = api.getStereoState();
    assert.equal(state.textureStereo, layout);
    assert.equal(state.eyesAreVideo, true, `${layout} eyes clone the VideoTexture`);
    assert.equal(state.canvas, null, `${layout} never allocates the stereo proxy`);
    assert.equal(state.left.visible && state.right.visible, true);
    assert.deepEqual([...state.left.repeat], repeat);
    assert.equal(state.screenMaterialVisible, false);
    api.setXrSessionForTest(null);
    renderer.stopPreview();
  }
});

test('a label edit on the playing video swaps the direct texture\'s eyes', () => {
  const { renderer, api, frame } = directHarness(stereoVideo('direct-rl', 'sbs'));
  api.setXrSessionForTest({});
  frame();
  let state = api.getStereoState();
  assert.equal(state.eyesAreVideo, true);
  assert.deepEqual([...state.left.offset], [0, 0]);
  // The same element and view, new labels: each eye takes the other half.
  renderer.setSourceGeometry({ eye_order: 'rl' });
  frame();
  state = api.getStereoState();
  assert.deepEqual([...state.left.offset], [0.5, 0]);
  assert.deepEqual([...state.right.offset], [0, 0]);
  renderer.setSourceGeometry(null);
  frame();
  assert.deepEqual([...api.getStereoState().left.offset], [0, 0]);
  api.setXrSessionForTest(null);
  renderer.stopPreview();
});

test('images keep the canvas proxy while videos use the direct texture', () => {
  const image = {
    kind: 'image', element: { complete: true, naturalWidth: 1080, naturalHeight: 1080 },
    ready: true, paused: true, currentTime: 0, duration: 8, version: 'img-1',
  };
  const { renderer, api, frame, setSource } = directHarness(image);
  frame();
  assert.equal(api.getSceneInfo().screen.directVideo, false);
  assert.equal(api.getSceneInfo().screen.mapSize.join(','), '2048,2048');
  setSource(stereoVideo('vid-after-img', 'mono', 2160, 2160));
  frame();
  assert.equal(api.getSceneInfo().screen.directVideo, true);
  renderer.stopPreview();
});

test('?vrtex=canvas opts out of the direct texture; ?vrfov sets foveation', () => {
  const canvas = loadRenderer({ search: '?vrtex=canvas&vrfov=0.5' });
  canvas.init(null, {});
  assert.equal(canvas.__test.getDebugFlags().vrtex, false);
  assert.equal(canvas.__test.getDebugFlags().fov, 0.5);
  const defaults = loadRenderer({ search: '' });
  defaults.init(null, {});
  assert.equal(defaults.__test.getDebugFlags().vrtex, true);
  assert.equal(defaults.__test.getDebugFlags().fov, 0);
  const clamped = loadRenderer({ search: '?vrfov=3' });
  clamped.init(null, {});
  assert.equal(clamped.__test.getDebugFlags().fov, 1);
});

test('?vrfbs sets the XR framebuffer scale; default 1.25, clamped to 0.5..2', () => {
  const defaults = loadRenderer({ search: '' });
  defaults.init(null, {});
  assert.equal(defaults.__test.getDebugFlags().fbs, 1.25);
  const native = loadRenderer({ search: '?vrfbs=1' });
  native.init(null, {});
  assert.equal(native.__test.getDebugFlags().fbs, 1);
  const high = loadRenderer({ search: '?vrfbs=4' });
  high.init(null, {});
  assert.equal(high.__test.getDebugFlags().fbs, 2);
  const low = loadRenderer({ search: '?vrfbs=0.1' });
  low.init(null, {});
  assert.equal(low.__test.getDebugFlags().fbs, 0.5);
});

test('preview split-screen and the content stereo layout are independent', () => {
  const gl = makeMockGl({ deleted: 0, textureSources: [] });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl), { stereo: true });
  assert.equal(renderer.getPreviewState().stereo, true);
  assert.equal(renderer.getPreviewState().sourceStereo, 'mono');
  renderer.setSourceStereo('sbs');
  assert.equal(renderer.getPreviewState().stereo, true);
  assert.equal(renderer.getPreviewState().sourceStereo, 'sbs');
  renderer.setStereo(false);
  assert.equal(renderer.getPreviewState().sourceStereo, 'sbs');
  renderer.setSourceStereo('nonsense');
  assert.equal(renderer.getPreviewState().sourceStereo, 'mono');
  renderer.stopPreview();
});

test('the split preview renders an SBS source per eye without errors', () => {
  const gl = makeMockGl({ deleted: 0, textureSources: [] });
  const source = stereoVideo('sbs-6', 'sbs');
  const renderer = loadRenderer({ gl });
  renderer.init(source.element, { getVisualSource: () => source, getPlaylist: () => [], getCurrentIndex: () => 0 });
  renderer.startPreview(makePreviewCanvas(gl), { stereo: true });
  renderer.__runScheduledFrame(16);
  renderer.__runScheduledFrame(32);
  assert.ok(!renderer.__test.getLastRenderError());
  const state = renderer.__test.getStereoState();
  // After the pair the single-screen state is restored (no XR session).
  assert.equal(state.screenMaterialVisible, true);
  assert.equal(state.left.visible, false);
  renderer.stopPreview();
});

test('VR shell: in-VR navigation keeps the XR session live; session end closes it', async () => {
  const { renderer, session } = await enterLiveSession({ withShell: true });
  assert.equal(renderer.shell.open('/explore'), true);
  assert.equal(renderer.isPresenting(), true);
  assert.equal(session.ended, 0, 'opening a section never ends XR');
  assert.equal(renderer.shell.section(), 'explore');
  assert.equal(renderer.getPreviewState().shell, 'explore');
  renderer.shell.open('/upload');
  assert.equal(renderer.shell.section(), 'handoff');
  assert.equal(session.ended, 0, 'the handoff card waits for confirmation');
  session.fire('end');
  assert.equal(renderer.shell.isOpen(), false);
});

test('VR shell: handoff confirm exits XR, then asks the host to navigate', async () => {
  const navigated = [];
  const { renderer, session } = await enterLiveSession({ withShell: true });
  renderer.init(null, { onShellHandoff: (p) => navigated.push(p) });
  renderer.shell.handoff('/login?next=%2Freels');
  const state = renderer.shell.getRenderState();
  assert.equal(state.handoff.path, '/login?next=%2Freels');
  // The same path a laser select on the confirm button takes.
  assert.equal(renderer.__test.activateShellHit({ action: { action: 'handoff-confirm' } }), true);
  assert.equal(session.ended, 1, 'confirm ends XR');
  assert.deepEqual(navigated, [], 'navigation waits for the session to end');
  session.fire('end');
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual([...navigated], ['/login?next=%2Freels']);
  assert.equal(renderer.shell.isOpen(), false);
});

test('VR shell: an Explore tile tapped in Earth leaves Earth and plays the reel', async () => {
  const fed = [];
  const events = [];
  const { renderer } = await enterLiveSession({ withShell: true });
  renderer.init(null, {
    shellRequest: () => Promise.resolve({ videos: [{ post_id: 'p1', path: '/v/1' }, { post_id: 'p2', path: '/v/2' }] }),
    onShellPlayFeed: (feed) => { fed.push(feed); events.push('feed'); return true; },
    onEarthClose: (resume) => events.push('earth-close:' + resume),
  });
  renderer.setSceneMode('earth');
  assert.equal(renderer.getPreviewState().sceneMode, 'earth');
  renderer.shell.open('/explore');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(renderer.__test.activateShellHit({ action: { action: 'play', arg: 1 } }), true);
  assert.equal(fed.length, 1);
  assert.equal(fed[0].startIndex, 1);
  assert.equal(renderer.shell.isOpen(), false);
  assert.equal(renderer.getPreviewState().sceneMode, 'reels', 'the tapped reel plays in reel mode');
  // Earth closes first (the host's close aborts a pending feed) and never resumes the old reel.
  assert.deepEqual(events, ['earth-close:false', 'feed']);
});

test('VR shell: facade reports false without the shell modules', () => {
  const renderer = loadRenderer({ gl: makeMockGl({ deleted: 0 }) });
  renderer.init(null, {});
  assert.equal(renderer.shell.open('/explore'), false);
  assert.equal(renderer.shell.handoff('/login'), false);
  assert.equal(renderer.shell.isOpen(), false);
});

test('VR shell: ?vrshell=0 kill switch keeps navigation on 2D', () => {
  const renderer = loadRenderer({ gl: makeMockGl({ deleted: 0 }), withShell: true, globals: { location: { search: '?vrshell=0' } } });
  renderer.init(null, {});
  assert.equal(renderer.__test.getDebugFlags().vrshell, false);
  assert.equal(renderer.shell.open('/explore'), false);
  assert.equal(renderer.shell.isOpen(), false);
});

test('VR shell: nav bar sits under the dock, or under the main panel when open', async () => {
  const { renderer } = await enterLiveSession({ withShell: true });
  const byHeight = (h) => renderer.__test.getScene().children.find((m) => m &&
    m.geometry && m.geometry.parameters && m.geometry.parameters.height === h);
  const nav = byHeight(0.16), dock = byHeight(0.6), main = byHeight(1.125);
  assert.ok(nav && dock && main, 'nav, dock and main meshes exist');
  // nav centre in the anchor's local frame, and its half height in the same units.
  const local = (anchor) => {
    anchor.updateMatrixWorld(true);
    const p = anchor.worldToLocal(nav.position.clone());
    return { x: p.x, y: p.y, half: (0.08 * nav.scale.y) / anchor.scale.y };
  };
  renderer.shell.open('/explore');
  let p = local(main);
  assert.ok(Math.abs(p.x) < 1e-6 && p.y + p.half < -1.125 / 2, `under the main panel (${p.y})`);
  // The main panel grows 0.35 m downward from its old top edge, so the nav drops with it.
  const s = (1.125 + 0.35) / 1.125;
  closeTo(main.scale.y, s);
  closeTo(main.position.y + 1.125 * s / 2, renderer.__test.getHeadPosition().y - 0.15 + 1.125 / 2);
  renderer.shell.close();
  p = local(dock);
  assert.ok(Math.abs(p.x) < 1e-6 && p.y + p.half < -0.3 + 1e-9, `under the dock (${p.y})`);
  assert.ok(Math.abs(1.5 * nav.scale.x - 1.6 * dock.scale.x) < 1e-6, 'as wide as the dock');
});

test('VR shell: an idle open shell uploads nothing; changes and teardown are clean', () => {
  const gl = makeMockGl({ deleted: 0 });
  let previewEvents = 0;
  const renderer = loadRenderer({
    gl, withShell: true,
    onEvent: (event) => { if (event.type === 'echo:webxr-preview-state') previewEvents += 1; },
  });
  let toggles = 0;
  const video = {
    paused: false, readyState: 4, currentTime: 1, duration: 10, muted: true,
    addEventListener() {}, removeEventListener() {},
    requestVideoFrameCallback() { return 1; }, cancelVideoFrameCallback() {},
    pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); },
  };
  renderer.init(video, {
    getPlaylist: () => [], getCurrentIndex: () => 0,
    onTogglePlay: () => { toggles += 1; video.paused = !video.paused; },
  });
  renderer.startPreview(makePreviewCanvas(gl), { showControls: true });
  const uploads = () => renderer.getPreviewState().renderStats.panelUploads;
  renderer.__runScheduledFrame(16);
  renderer.__runScheduledFrame(200);
  renderer.__runScheduledFrame(400);
  const idleClosed = uploads();
  renderer.__runScheduledFrame(600);
  renderer.__runScheduledFrame(800);
  assert.equal(uploads(), idleClosed, 'idle nav bar does not re-upload');

  renderer.shell.open('/explore');
  assert.equal(video.paused, true, 'opening over a playing reel pauses it');
  renderer.__runScheduledFrame(1000);
  const afterOpen = uploads();
  assert.ok(afterOpen > idleClosed, 'open paints the panels');
  renderer.__runScheduledFrame(1200);
  renderer.__runScheduledFrame(1400);
  assert.equal(uploads(), afterOpen, 'idle open shell uploads nothing');

  renderer.__test.activateShellHit({ action: { action: 'search-focus' } });
  renderer.__runScheduledFrame(1600);
  const afterFocus = uploads();
  assert.ok(afterFocus >= afterOpen + 2, 'focus repaints the main panel and paints the keyboard');
  const eventsBeforeKey = previewEvents;
  renderer.shell.type('a');
  assert.equal(previewEvents, eventsBeforeKey, 'a keystroke emits no preview state');
  renderer.__runScheduledFrame(1700);
  assert.equal(uploads(), afterFocus + 1, 'a keystroke repaints only the keyboard');
  renderer.__runScheduledFrame(2200);
  assert.equal(uploads(), afterFocus + 2, 'the main panel catches up once typing pauses');
  renderer.shell.type('close');

  renderer.shell.close();
  assert.equal(video.paused, false, 'closing resumes what was playing');
  assert.equal(toggles, 2);
  renderer.shell.open('/wallet');
  renderer.stopPreview();
  assert.equal(renderer.shell.isOpen(), false, 'teardown drops the shell');
  assert.equal(renderer.getPreviewState().shell, null);
});

// ── Quest system keyboard for VR comments ───────────────────────────
function makeKeyboardInput() {
  const handlers = {};
  return {
    style: {}, value: '', handlers, focused: 0, blurred: 0,
    setAttribute() {},
    appendChild() {},
    addEventListener(type, fn) { handlers[type] = fn; },
    focus() { this.focused += 1; },
    blur() { this.blurred += 1; if (handlers.blur) handlers.blur(); },
  };
}

async function enterKeyboardSession(sessionExtra) {
  const input = makeKeyboardInput();
  const posted = [];
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({
    gl,
    globals: { XRWebGLLayer: class { constructor() { this.framebuffer = null; } } },
    createElement: (kind) => (kind === 'input' ? input : kind === 'div' ? { style: {}, appendChild() {} } : null),
  });
  renderer.init(null, {
    onPostComment: (text, t) => posted.push({ text, t }),
    getVisualSource: () => ({ kind: 'video', element: {}, currentTime: 12.34 }),
  });
  const session = makeLiveXrSession(sessionExtra);
  await renderer.enterVR({ xr: { requestSession: async () => session } });
  return { renderer, input, posted };
}

test('ADD opens the Quest system keyboard on a minimal session (isSystemKeyboardSupported)', async () => {
  const { renderer, input } = await enterKeyboardSession({ isSystemKeyboardSupported: true });
  assert.equal(renderer.__test.executeCommentAction('add'), true);
  assert.equal(input.style.display, 'block');
  assert.equal(input.focused, 1, 'focus() summons the system keyboard');
});

test('ADD without any keyboard support shows a notice and never focuses the field', async () => {
  const { renderer, input } = await enterKeyboardSession({ isSystemKeyboardSupported: false });
  renderer.__test.executeCommentAction('add');
  assert.equal(input.focused, 0);
});

test('keyboard Done (blur) posts the typed comment once, synced to the playhead', async () => {
  const { renderer, input, posted } = await enterKeyboardSession({ isSystemKeyboardSupported: true });
  renderer.__test.executeCommentAction('add');
  input.value = '  great reel  ';
  input.blur(); // Done / dismiss: the system keyboard raises no key events
  input.blur(); // a second blur must not double-post
  assert.deepEqual(posted, [{ text: 'great reel', t: 12.3 }]);
  assert.equal(input.style.display, 'none');
});

test('Enter posts once; Escape and an empty field post nothing', async () => {
  const { renderer, input, posted } = await enterKeyboardSession({ isSystemKeyboardSupported: true });
  const act = renderer.__test.executeCommentAction;
  act('add'); input.value = 'hi';
  input.handlers.keydown({ key: 'Enter' });
  assert.equal(posted.length, 1, 'Enter posts exactly once despite the blur it causes');
  act('add'); input.value = 'nope';
  input.handlers.keydown({ key: 'Escape' });
  act('add'); input.value = '   ';
  input.blur();
  assert.equal(posted.length, 1);
});

test('shared earth HUD renderers: tiers stay in sync with the engine and every renderer paints', () => {
  const { renderer, api } = topdownHarness();
  const ui = loadUICanvasStandalone();
  const tiers = (list) => list.map((t) => `${t.name}|${t.max}|${t.tone}`);
  assert.equal(tiers(ui.EARTH_TIERS).join(","), tiers(api.EARTH_TIERS).join(","));
  for (const s of [1, 3, 24, 200, 16384]) assert.equal(ui.earthTierIndex(s), api.earthTierIndex(s));
  const label = makeRecordingCtx();
  ui.renderEarthLabelCanvas(label.ctx, {
    title: 'WORLD › Hanoi · 72%', detail: '72% HEAT · 18 ACTIVE', zoomed: true, zoomPct: 72, featured: true,
    offline: false, scaleBar: { pixels: 120, caption: '5 KM' }, scale: 60, streaming: 0.5,
    hint: 'TRIGGER  ▸  OPEN FEED',
  });
  // RESET ROTATION lives on the Earth dock now (2026-12-15), not the label.
  assert.ok(!label.texts.some((t) => t.includes('RESET ROTATION')), 'label has no reset button');
  assert.ok(label.texts.some((t) => t.startsWith('WORLD › Hanoi')), 'label paints the title');
  renderer.stopPreview();
});

test('dock LIKE, SAVE and COLLECT outlines light up when the reel is liked or saved', () => {
  const ui = loadUICanvasStandalone();
  const outlines = (itemState) => {
    const { ctx } = makeRecordingCtx();
    const strokes = [];
    const stroke = ctx.stroke;
    ctx.stroke = (...a) => { strokes.push(String(ctx.strokeStyle)); return stroke && stroke.apply(ctx, a); };
    ui.renderControlsCanvas(ctx, dockRenderOptions({ itemState: { available: true, ...itemState } }));
    return strokes.join('|');
  };
  const base = outlines({});
  assert.notEqual(outlines({ liked: true }), base, 'liked lights LIKE');
  assert.notEqual(outlines({ saved: true }), base, 'saved lights SAVE / COLLECT');
  // saved lights both SAVE and COLLECT; liked only LIKE.
  const accentCount = (s) => s.split('|').filter((c) => c === ui.TOKENS.hex.accent).length;
  assert.equal(accentCount(outlines({ saved: true })) - accentCount(base), 2);
  assert.equal(accentCount(outlines({ liked: true })) - accentCount(base), 1);
});

test('grip on an Earth panel drags it along the laser and it stays put', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(makeVideoMock(), {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  renderer.__runScheduledFrame(16);
  const head = { x: 0, y: 1.6, z: 0 };
  const start = api.computeDockPose(head, 'earth').pos;
  const grip = mockXRSession([rightSource(mockGamepad([0, 0, 0, 0], [false, true, false, false, false, false]))]);
  const open = mockXRSession([rightSource(mockGamepad([0, 0, 0, 0], [false, false, false, false, false, false]))]);
  const aim = (x, y, z) => {
    const d = { x: x - head.x, y: y - head.y, z: z - head.z };
    api.setActiveRay(head, d, 'right');
  };
  // Grip with the laser on the dock grabs it; swinging the laser right
  // carries the dock with it.
  aim(0, 0.31, -0.85);
  api.processXRInput(null, grip);
  aim(0.4, 0.31, -0.85);
  api.processXRInput(null, grip);
  const moved = api.computeDockPose(head, 'earth').pos;
  assert.ok(moved.x > start.x + 0.2, `dock followed the laser: ${moved.x}`);
  // Released, the dock keeps its new spot.
  api.processXRInput(null, open);
  renderer.__runScheduledFrame(32);
  aim(-0.4, 0.31, -0.85);
  api.processXRInput(null, open);
  closeTo(api.computeDockPose(head, 'earth').pos.x, moved.x);
  // A grip already held when the laser lands on the panel never grabs.
  api.processXRInput(null, grip);
  closeTo(api.computeDockPose(head, 'earth').pos.x, moved.x);
  // Leaving Earth forgets the pin.
  api.processXRInput(null, open);
  renderer.setSceneMode('reels');
  renderer.setSceneMode('earth');
  const reset = api.computeDockPose(head, 'earth').pos;
  assert.deepEqual([reset.x, reset.y, reset.z], [0, 0.20, -0.85]);
  renderer.stopPreview();
});

// The preview canvas's own keys (fix 54): a keyboard path through the 3D scene.
function keyedPreview(options = {}) {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl });
  renderer.init(null, {});
  const canvas = makePreviewCanvas(gl);
  const handlers = {};
  canvas.addEventListener = (type, fn) => { handlers[type] = fn; };
  canvas.getRootNode = () => canvas.ownerDocument; // lets the real OrbitControls attach
  renderer.startPreview(canvas, options);
  const press = (key, extra = {}) => {
    const event = { key, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, prevented: false, ...extra };
    event.preventDefault = () => { event.prevented = true; };
    handlers.keydown(event);
    return event.prevented;
  };
  return { renderer, api: renderer.__test, camera: renderer.__test.getCamera(), press };
}

test('preview keys: arrows look around in headset POV; other keys fall through to the player', () => {
  const { renderer, camera, press } = keyedPreview();
  assert.equal(press('ArrowLeft'), true);
  assert.ok(camera.rotation.y > 0.1, `looked left: ${camera.rotation.y}`);
  assert.equal(press('ArrowUp'), true);
  assert.ok(camera.rotation.x > 0.1, `looked up: ${camera.rotation.x}`);
  press('ArrowRight');
  press('ArrowDown');
  closeTo(camera.rotation.y, 0, 1e-9);
  closeTo(camera.rotation.x, 0, 1e-9);
  // Space, letters, + / − (nothing to zoom here) and modified arrows are not taken:
  // the player's own shortcuts and the browser keep them.
  for (const key of [' ', 'k', 'n', 'm', '+', '-']) assert.equal(press(key), false, key);
  assert.equal(press('ArrowLeft', { ctrlKey: true }), false);
  closeTo(camera.rotation.y, 0, 1e-9);
  renderer.stopPreview();
});

test('preview keys: orbit inspect continues from where a drag left the camera, and + / − zoom', () => {
  const { renderer, camera, press } = keyedPreview({ cameraMode: 'orbit' });
  renderer.setPreviewCameraMode('orbit');
  const target = { x: 0, y: 1.4, z: -2.0 };
  const dist = () => Math.hypot(camera.position.x - target.x, camera.position.y - target.y, camera.position.z - target.z);
  // As if OrbitControls had moved the camera round to the side.
  camera.position.set(target.x + 4, target.y + 1, target.z);
  const before = camera.position.clone();
  press('ArrowLeft');
  const step = camera.position.distanceTo(before);
  assert.ok(step > 0.1 && step < 1.5, `one short orbit step from the dragged spot, not a jump back: ${step}`);
  closeTo(dist(), Math.hypot(4, 1), 1e-6);
  const d0 = dist();
  assert.equal(press('+'), true);
  closeTo(dist(), d0 * 0.85, 1e-6);
  assert.equal(press('-'), true);
  closeTo(dist(), d0, 1e-6);
  renderer.stopPreview();
});

test('preview keys: in the Earth scene arrows turn the globe, Shift+arrows look, + / − zoom', () => {
  const { renderer, api, camera, press } = keyedPreview();
  renderer.setSceneMode('earth');
  press('ArrowRight');
  assert.ok(api.getEarthState().yaw > 0.1, 'the surface moves right, as a drag right moves it');
  press('ArrowDown');
  assert.ok(api.getEarthState().pitch > 0.1, 'and down with ArrowDown');
  const yaw = api.getEarthState().yaw;
  press('ArrowLeft', { shiftKey: true });
  closeTo(api.getEarthState().yaw, yaw, 1e-9);
  assert.ok(camera.rotation.y > 0.1, 'Shift+arrow looks around instead');
  assert.equal(press('+'), true);
  assert.ok(api.getEarthState().zoomTarget > 1, 'zoomed in');
  assert.equal(press('-'), true);
  closeTo(api.getEarthState().zoomTarget, 1, 1e-9);
  renderer.stopPreview();
});

test('preview keys: zoomed in on Earth, an arrow pans the map that way on screen', () => {
  const { renderer, api, press } = keyedPreview();
  renderer.setSceneMode('earth');
  const T = renderer.getThree();
  for (const [key, cx, cy] of [['ArrowRight', 1, 0], ['ArrowLeft', -1, 0], ['ArrowUp', 0, 1], ['ArrowDown', 0, -1]]) {
    api.setEarthZoom(64, { lat: 35, lon: 139 });
    api.advanceEarthZoom(100000);
    const A = api.getEarthState().anchor;
    const f = new T.Vector3(A.x, A.y - 1.6, A.z).normalize();
    const right = new T.Vector3().crossVectors(f, new T.Vector3(0, 1, 0)).normalize();
    const up = new T.Vector3().crossVectors(right, f).normalize();
    const screenOf = () => { const p = earthWorldSample(renderer, api, 35, 139).point.clone().sub(new T.Vector3(A.x, A.y, A.z)); return { x: p.dot(right), y: p.dot(up) }; };
    const before = screenOf();
    assert.equal(press(key), true);
    const after = screenOf();
    const dx = after.x - before.x, dy = after.y - before.y;
    assert.ok(dx * cx + dy * cy > 0, `${key} moved the map toward (${cx},${cy}): ${dx.toFixed(5)}, ${dy.toFixed(5)}`);
  }
  renderer.stopPreview();
});

// ─── Task 5: the world (starfield, light sky, playback dim) ─────────────
function startWorld(theme, extra = {}) {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl, theme, withShell: true, search: '?vrtex=canvas', ...extra });
  const video = {
    paused: false,
    ended: false,
    readyState: 4,
    currentTime: 1,
    duration: 10,
    muted: true,
    addEventListener() {},
    removeEventListener() {},
    requestVideoFrameCallback() { return 1; },
    cancelVideoFrameCallback() {},
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
  };
  renderer.init(video, { getPlaylist: () => [], getCurrentIndex: () => 0 });
  renderer.startPreview(makePreviewCanvas(gl), { showControls: true });
  let t = 0;
  const run = (ms) => { for (let spent = 0; spent < ms; spent += 100) { t += 100; renderer.__runScheduledFrame(t); } };
  return { renderer, video, run };
}

test('dim targets playback in the reels scene, by day or by night', () => {
  const { renderer } = startWorld('light');
  const { worldDimTarget, DIM_AMOUNT } = renderer.__test;
  const base = { mode: 'light', scene: 'reels', paused: false, shellOpen: false };
  assert.equal(worldDimTarget(base), DIM_AMOUNT);
  assert.ok(DIM_AMOUNT > 0);
  assert.equal(worldDimTarget({ ...base, mode: 'dark' }), DIM_AMOUNT);
  assert.equal(worldDimTarget({ ...base, scene: 'earth' }), 0);
  assert.equal(worldDimTarget({ ...base, paused: true }), 0);
  assert.equal(worldDimTarget({ ...base, shellOpen: true }), 0);
  renderer.stopPreview();
});

test('dim fades without overshoot', () => {
  const { renderer } = startWorld('light');
  const { stepDim, DIM_FADE_MS, DIM_AMOUNT } = renderer.__test;
  // A full 0 to DIM_AMOUNT fade takes DIM_FADE_MS; the target caps the step.
  const rate = DIM_AMOUNT / DIM_FADE_MS;
  assert.ok(Math.abs(stepDim(0, DIM_AMOUNT, 300) - 300 * rate) < 1e-9);
  assert.ok(Math.abs(stepDim(DIM_AMOUNT, 0.2, 100) - (DIM_AMOUNT - 100 * rate)) < 1e-9);
  assert.equal(stepDim(0, DIM_AMOUNT, DIM_FADE_MS), DIM_AMOUNT);
  assert.equal(stepDim(0.4, DIM_AMOUNT, DIM_FADE_MS), DIM_AMOUNT);
  assert.equal(stepDim(DIM_AMOUNT, 0, 300), DIM_AMOUNT - 300 * rate);
  assert.equal(stepDim(DIM_AMOUNT, 0, DIM_FADE_MS), 0);
  renderer.stopPreview();
});

test('the light world dims during playback and clears when it stops', () => {
  const { renderer, video, run } = startWorld('light');
  const { DIM_AMOUNT } = renderer.__test;
  run(1000);
  assert.equal(renderer.getPreviewState().world.dim, DIM_AMOUNT);
  video.pause();
  run(1000);
  assert.equal(renderer.getPreviewState().world.dim, 0);

  video.play();
  run(1000);
  assert.equal(renderer.getPreviewState().world.dim, DIM_AMOUNT);
  assert.equal(renderer.shell.open('/explore'), true);
  run(1000);
  assert.equal(renderer.getPreviewState().world.dim, 0);
  renderer.shell.close();
  run(1000);
  assert.equal(renderer.getPreviewState().world.dim, DIM_AMOUNT);
  renderer.setSceneMode('earth');
  run(1000);
  assert.equal(renderer.getPreviewState().world.dim, 0);
  renderer.stopPreview();
});

test('the night world dims during playback too', () => {
  const { renderer, video, run } = startWorld('dark');
  run(1000);
  assert.equal(renderer.getPreviewState().world.dim, renderer.__test.DIM_AMOUNT);
  video.pause();
  run(1000);
  assert.equal(renderer.getPreviewState().world.dim, 0);
  renderer.stopPreview();
});

test('each mode shows its own world', () => {
  const { renderer, run } = startWorld('light');
  run(100);
  const day = { sky: true, mountains: true, stars: false, lines: false, meteor: false };
  let w = renderer.__test.worldObjects();
  assert.deepEqual({ ...w }, { ...day, glow: false });
  renderer.__test.setVRTheme('dark');
  w = renderer.__test.worldObjects();
  assert.deepEqual({ ...w }, { ...day, stars: true, lines: true, glow: true });
  renderer.setSceneMode('earth');
  run(1500);
  w = renderer.__test.worldObjects();
  assert.deepEqual({ ...w }, { ...day, stars: true, lines: true, glow: false });
  renderer.__test.setVRTheme('light');
  run(100);
  w = renderer.__test.worldObjects();
  assert.equal(w.stars, true, 'the stars fade out with the night');
  run(1500);
  w = renderer.__test.worldObjects();
  assert.deepEqual({ ...w }, { ...day, glow: false });
  renderer.stopPreview();
});

// The night: a real sky turned to the scene, its stars only above the horizon, its
// shooting stars clear of the video, and the day fading into it on a theme switch.
test('a theme switch fades the world between day and night', () => {
  const { renderer, run } = startWorld('light');
  run(100);
  assert.equal(renderer.__test.worldNight().uNight, 0);
  renderer.__test.setVRTheme('dark');
  run(600);
  const mid = renderer.__test.worldNight().uNight;
  assert.ok(mid > 0 && mid < 1, `half way: ${mid}`);
  run(1000);
  assert.equal(renderer.__test.worldNight().uNight, 1);
  renderer.stopPreview();
});

test('a dark start opens straight onto the night', () => {
  const { renderer, run } = startWorld('dark');
  run(100);
  assert.equal(renderer.__test.worldNight().uNight, 1);
  renderer.stopPreview();
});

test('the stars are seeded and stand above the horizon', () => {
  const read = () => {
    const { renderer, run } = startWorld('dark');
    run(100);
    const pos = renderer.__test.worldStarGeometry().getAttribute('position');
    const out = Array.from(pos.array);
    renderer.stopPreview();
    return out;
  };
  const a = read(), b = read();
  assert.ok(a.length / 12 > 2000, `${a.length / 12} stars`);
  assert.deepEqual(a, b);
  let below = 0;
  for (let i = 1; i < a.length; i += 3) if (a[i] <= 0) below++;
  assert.equal(below, 0);
});

test('the night sky is placed as seen from the scene', () => {
  const { renderer } = startWorld('dark');
  const { celestialDir } = renderer.__test;
  const el = (d) => Math.asin(d.y) * 180 / Math.PI;
  const az = (d) => Math.atan2(d.x, -d.z) * 180 / Math.PI;
  const polaris = celestialDir(2.530, 89.26);
  assert.ok(Math.abs(el(polaris) - 34) < 1.5, `Polaris at ${el(polaris).toFixed(1)}`);
  assert.ok(Math.abs(Math.abs(az(polaris)) - 100) < 3, `Polaris az ${az(polaris).toFixed(0)}`);
  const antares = celestialDir(16.490, -26.43);
  assert.ok(el(antares) > 10 && az(antares) < -30, `Antares el ${el(antares).toFixed(0)} az ${az(antares).toFixed(0)}`);
  renderer.stopPreview();
});

test('the constellations show while paused and fade as playback dims the sky', () => {
  const { renderer, video, run } = startWorld('dark');
  run(1000);
  assert.equal(renderer.__test.worldObjects().lines, true);
  assert.ok(renderer.__test.worldNight().reveal < 1e-9);
  video.pause();
  run(1000);
  assert.equal(renderer.__test.worldNight().reveal, 1);
  renderer.stopPreview();
});

test('shooting stars keep clear of the video and above the horizon, some crossing above it', () => {
  const { renderer } = startWorld('dark');
  const { planMeteor, meteorPoint, METEOR_CLEAR_DEG, METEOR_OVER_DEG } = renderer.__test;
  let seed = 7;
  const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  let above = 0;
  for (let n = 0; n < 500; n++) {
    const m = planMeteor(rand);
    for (let k = 0; k <= 10; k++) {
      const p = meteorPoint(m, m.arc * k / 10);
      const az = Math.abs(Math.atan2(p.x, -p.z)) * 180 / Math.PI;
      const el = Math.asin(p.y) * 180 / Math.PI;
      assert.ok(az >= METEOR_CLEAR_DEG || el >= METEOR_OVER_DEG, `meteor at az ${az.toFixed(1)} el ${el.toFixed(1)}`);
      assert.ok(p.y > 0.2, `meteor at height ${p.y.toFixed(2)}`);
      if (k === 0 && az < METEOR_CLEAR_DEG) above++;
    }
  }
  assert.ok(above > 50, `${above} of 500 start above the video`);
  renderer.stopPreview();
});

test('shooting stars fall by night, and never with reduced motion', () => {
  const seen = (reduced) => {
    const { renderer, run } = startWorld('dark');
    if (reduced) renderer.setReducedMotion(true);
    let flights = 0;
    for (let i = 0; i < 1200; i++) {
      run(100);
      if (renderer.__test.worldNight().meteor) flights++;
    }
    renderer.stopPreview();
    return flights;
  };
  assert.ok(seen(false) > 0, 'two minutes of night bring a shooting star');
  assert.equal(seen(true), 0);
});

// The streak is placed in its vertex shader; this follows the same sums to check its faces.
test('the shooting star faces the eye at its centre', () => {
  const { renderer } = startWorld('dark');
  const THREE = renderer.getThree();
  const meteor = renderer.__test.worldMeshes()[4];
  let seed = 11;
  const m = renderer.__test.planMeteor(() => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; });
  const S = new THREE.Vector3(m.S.x, m.S.y, m.S.z);
  const T = new THREE.Vector3(m.T.x, m.T.y, m.T.z);
  const g = meteor.geometry;
  const aU = g.getAttribute('aU');
  const aV = g.getAttribute('aV');
  const idx = g.getIndex();
  const v = (i) => {
    const th = m.arc * (1 - aU.getX(i));
    const p = S.clone().multiplyScalar(Math.cos(th)).addScaledVector(T, Math.sin(th));
    const along = S.clone().multiplyScalar(-Math.sin(th)).addScaledVector(T, Math.cos(th));
    const side = new THREE.Vector3().crossVectors(p, along).normalize();
    return p.multiplyScalar(54).addScaledVector(side, aV.getX(i) * 0.25);
  };
  let hidden = 0;
  for (let t = 0; t < idx.count; t += 3) {
    const [a, b, c] = [idx.getX(t), idx.getX(t + 1), idx.getX(t + 2)].map(v);
    const normal = new THREE.Vector3().crossVectors(b.clone().sub(a), c.clone().sub(a));
    const shown = meteor.material.side === THREE.DoubleSide ||
      (meteor.material.side === THREE.FrontSide) === (normal.dot(a) < 0);
    if (!shown) hidden++;
  }
  assert.equal(hidden, 0);
  renderer.stopPreview();
});

// The eye sits at the centre of the sky dome, so every face must show its visible side there.
test('the light sky faces the eye at its centre', () => {
  const { renderer, run } = startWorld('light');
  run(100);
  const [sky] = renderer.__test.worldMeshes();
  const THREE = renderer.getThree();
  const pos = sky.geometry.getAttribute('position');
  const idx = sky.geometry.getIndex();
  const v = (i) => new THREE.Vector3().fromBufferAttribute(pos, i);
  let hidden = 0;
  for (let t = 0; t < idx.count; t += 3) {
    const [a, b, c] = [idx.getX(t), idx.getX(t + 1), idx.getX(t + 2)].map(v);
    const normal = new THREE.Vector3().crossVectors(b.clone().sub(a), c.clone().sub(a));
    if (normal.lengthSq() < 1e-9) continue; // pole slivers
    const towardEye = normal.dot(a) < 0;
    const shown = sky.material.side === THREE.DoubleSide ||
      (sky.material.side === THREE.FrontSide) === towardEye;
    if (!shown) hidden++;
  }
  assert.equal(hidden, 0);
  renderer.stopPreview();
});

// Golden hour: a low sun off to the side lights the sky and its drifting clouds,
// so it never sits behind the video.
test('the light sky is lit by a low sun beside the screen', () => {
  const { renderer, run } = startWorld('light');
  run(100);
  const THREE = renderer.getThree();
  const [sky] = renderer.__test.worldMeshes();
  assert.ok(sky.material instanceof THREE.ShaderMaterial);
  const u = sky.material.uniforms;
  const sun = u.uSunDir.value;
  assert.ok(Math.abs(sun.length() - 1) < 1e-6);
  const elevation = Math.asin(sun.y) * 180 / Math.PI;
  assert.ok(elevation > 1 && elevation < 12, `sun at ${elevation.toFixed(1)} degrees`);
  const offScreen = Math.acos(-sun.z / Math.hypot(sun.x, sun.z)) * 180 / Math.PI;
  assert.ok(offScreen >= 30, `sun ${offScreen.toFixed(0)} degrees off the screen`);
  assert.ok(u.uCloudTex.value instanceof THREE.Texture);
  const t0 = u.uTime.value;
  run(1000);
  assert.ok(u.uTime.value > t0, 'the clouds drift');
  renderer.stopPreview();
});

test('playback dims the sky and the mountains alike', () => {
  const { renderer, run } = startWorld('light');
  const k = 1 - renderer.__test.DIM_AMOUNT;
  run(1000);
  const [sky, mountains] = renderer.__test.worldMeshes();
  assert.ok(Math.abs(sky.material.uniforms.uTint.value.r - k) < 1e-9);
  assert.ok(Math.abs(mountains.material.uniforms.uTint.value.r - k) < 1e-9);
  renderer.stopPreview();
});

function terrainView(renderer) {
  const [sky, mountains] = renderer.__test.worldMeshes();
  const pos = mountains.geometry.getAttribute('position');
  const u = sky.material.uniforms;
  const sun = u.uSunDir.value;
  const deg = 180 / Math.PI;
  const points = [];
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const r = Math.hypot(x, z);
    points.push({ i, r, y, azimuth: Math.atan2(x, -z) * deg, elevation: Math.atan2(y - 1.6, r) * deg });
  }
  return {
    mountains, points, seaY: u.uSeaY.value,
    sunAzimuth: Math.atan2(sun.x, -sun.z) * deg,
    sunElevation: Math.asin(sun.y) * deg,
  };
}

// The range stands in a sea of cloud: its outer and inner rims sink below the cloud
// top, so no cut edge shows, and no peak climbs high enough to crowd the screen.
test('the mountains rise from a sea of cloud and stay low', () => {
  const { renderer, run } = startWorld('light');
  run(100);
  const { points, seaY } = terrainView(renderer);
  const rMin = Math.min(...points.map((p) => p.r));
  const rMax = Math.max(...points.map((p) => p.r));
  const rims = points.filter((p) => p.r - rMin < 1e-3 || rMax - p.r < 1e-3);
  assert.ok(rims.length > 100, `${rims.length} rim vertices`);
  for (const p of rims) assert.ok(p.y < seaY, `rim vertex at ${p.y.toFixed(2)} stands above the cloud at ${seaY}`);
  const highest = Math.max(...points.map((p) => p.elevation));
  assert.ok(highest < 10, `a peak reaches ${highest.toFixed(1)} degrees`);
  assert.ok(highest > 3, `the tallest peak is only ${highest.toFixed(1)} degrees`);
  renderer.stopPreview();
});

// The low sun sits in a notch of the range, so the ridges never cover it.
test('the sun clears the ridge in front of it', () => {
  const { renderer, run } = startWorld('light');
  run(100);
  const { points, sunAzimuth, sunElevation } = terrainView(renderer);
  const near = points.filter((p) => Math.abs(p.azimuth - sunAzimuth) <= 2);
  assert.ok(near.length > 0);
  const top = Math.max(...near.map((p) => p.elevation));
  assert.ok(top < sunElevation - 0.5, `the ridge reaches ${top.toFixed(2)} degrees under a sun at ${sunElevation.toFixed(2)}`);
  renderer.stopPreview();
});

// Slopes that face the low sun catch its light; slopes turned away fall into shade.
test('the mountains are lit from the sun side', () => {
  const { renderer, run } = startWorld('light');
  run(100);
  const { mountains } = terrainView(renderer);
  const THREE = renderer.getThree();
  const sun = renderer.__test.worldMeshes()[0].material.uniforms.uSunDir.value;
  const normal = mountains.geometry.getAttribute('normal');
  const col = mountains.geometry.getAttribute('color');
  const pos = mountains.geometry.getAttribute('position');
  const lit = [], shade = [];
  const n = new THREE.Vector3();
  for (let i = 0; i < normal.count; i++) {
    if (pos.getY(i) < 0) continue; // under the cloud
    n.fromBufferAttribute(normal, i);
    const lum = 0.2126 * col.getX(i) + 0.7152 * col.getY(i) + 0.0722 * col.getZ(i);
    const facing = n.dot(sun);
    if (facing > 0.35) lit.push(lum);
    else if (facing < -0.2) shade.push(lum);
  }
  const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
  assert.ok(lit.length > 50 && shade.length > 50, `${lit.length} lit, ${shade.length} shaded`);
  assert.ok(mean(lit) > 2 * mean(shade), `lit ${mean(lit).toFixed(3)} against shade ${mean(shade).toFixed(3)}`);
  renderer.stopPreview();
});

test('webxr_vr.js paints no carbon literal', () => {
  const banned = ['#08090a', '#101214', '#16191c', '#1d2126', '#24282d', '#3a4047', '#f2f3f5', '#a4abb3', '#8e959e', '#646b74', '#0a0a0a',
    'JetBrains Mono', 'Archivo', 'Orbitron', '#39D7FF', '#4FE3C1', '#FFC857', '#FF8A5B', '#121315', '#1c1d1f', '#ff6a52', '#061D37',
    'rgba(13, 14, 15', 'rgba(2,6,14', '0x020612', '0x0d2a3f', '0x39d7ff'];
  const lower = rendererSource.toLowerCase();
  const leftover = banned.filter((s) => lower.includes(s.toLowerCase()));
  assert.deepEqual(leftover, []);
});

// ─── Task 6: the globe in paper and ink ───

const EARTH_LIGHT = { land: '#f2ede3', sea: '#d8e2e4', park: '#dfe3cf', lineSoft: '#d3cab8', line: '#45403a' };
const EARTH_DARK = { land: '#1c1a16', sea: '#0c0b09', park: '#25221d', lineSoft: '#2e2a24', line: '#f5f1e8' };
const linear = (hex) => Math.pow(parseInt(hex.slice(1, 3), 16) / 255, 2.2);

test('earth grade follows the mode', () => {
  const api = loadRenderer({ theme: 'light' }).__test;
  assert.deepEqual({ ...api.earthGradeColors() }, EARTH_LIGHT);
  api.setVRTheme('dark');
  assert.deepEqual({ ...api.earthGradeColors() }, EARTH_DARK);
  api.setVRTheme('light');
  assert.deepEqual({ ...api.earthGradeColors() }, EARTH_LIGHT);
});

test('tiles already on the globe take a switch', () => {
  const api = loadRenderer({ theme: 'light' }).__test;
  const a = api.makeEarthTileUniforms(null, true);
  const b = api.makeEarthTileUniforms(null, true);
  assert.equal(a.uEarthLand, b.uEarthLand);
  assert.equal(a.uTileTintLift, b.uTileTintLift);
  assert.equal(a.uEarthPaper.value, 1);
  api.setVRTheme('dark');
  closeTo(a.uEarthLand.value.x, linear(EARTH_DARK.land), 1e-9);
  assert.equal(a.uEarthPaper.value, 0);
  assert.equal(b.uEarthPaper.value, 0);
  api.setVRTheme('light');
  closeTo(a.uEarthLand.value.x, linear(EARTH_LIGHT.land), 1e-9);
  assert.equal(a.uEarthPaper.value, 1);
});

test('the tile shader reads the palette uniforms', () => {
  assert.match(rendererSource, /uniform vec3 uEarthLand/);
  assert.match(rendererSource, /uniform float uEarthPaper/);
  assert.doesNotMatch(rendererSource, /vec3\(0\.070, 0\.150, 0\.235\)/);
  assert.doesNotMatch(rendererSource, /vec3\(0\.016, 0\.052, 0\.110\)/);
  assert.doesNotMatch(rendererSource, /vec3\(0\.050, 0\.190, 0\.205\)/);
});

for (const theme of ['light', 'dark']) {
  test(`raw tiles stay untouched in ${theme} mode`, () => {
    const api = loadRenderer({ theme }).__test;
    api.setDebugFlags({ earthstyle: 'raw' });
    const rec = recordingCanvasDocument();
    api.setEarthTileCanvasFactory(() => rec.canvas);
    api.composeEarthTileCanvas({ base: { tag: 'base', width: 512, height: 512 }, labels: { tag: 'labels', width: 512, height: 512 } });
    assert.deepEqual(rec.ops.map((o) => o[0]), ['draw']);
    api.setEarthTileCanvasFactory(null);
    const raw = api.makeEarthTileUniforms(null, false);
    assert.equal(raw.uTileTintStrength.value, 0);
    assert.equal(raw.uTileLabelsAlpha.value, 1);
    assert.equal(raw.uTileNight.value, 0);
    api.setDebugFlags({ earthstyle: 'holo' });
  });
}

test('raw tiles skip the paper label mapping', () => {
  assert.match(rendererSource, /if \(tilePaper && uTileTintStrength > 0\.5\) \{\s*tileLabels\.rgb = mix\(uEarthLand, uEarthLine/);
});

test('a switch during the first photo build re-inks the whole base', () => {
  const timers = [];
  const puts = new Map(); // band y0 -> red channel of its first pixel, last write wins
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (prop === 'getImageData') return (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) });
      if (prop === 'createImageData') return (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) });
      if (prop === 'putImageData') return (img, x, y) => puts.set(y, img.data[0]);
      if (!(prop in target)) target[prop] = () => {};
      return target[prop];
    },
    set(target, prop, value) { target[prop] = value; return true; },
  });
  const api = loadRenderer({
    theme: 'light',
    createElement: (kind) => (kind === 'canvas' ? { width: 0, height: 0, getContext: () => ctx } : null),
    globals: { setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {} },
  }).__test;
  assert.equal(api.buildEarthBase({ naturalWidth: 2, naturalHeight: 2 }), true);
  assert.ok(puts.get(0) > 200, 'the first band is paper');
  api.setVRTheme('dark');
  while (timers.length) timers.shift()();
  assert.equal(puts.size, 2048 / 64);
  for (const [y, red] of puts) assert.ok(red < 60, `band ${y} is night land, got ${red}`);
});

test('the atmosphere follows the mode in the earth scene', () => {
  const { renderer, run } = startWorld('light');
  renderer.setSceneMode('earth');
  run(100);
  const THREE = { NormalBlending: 1, AdditiveBlending: 2 }; // three.js blending constants
  let rim = renderer.__test.earthAtmosphere();
  assert.ok(rim, 'atmosphere built');
  assert.equal(rim.color, '17140f');
  assert.equal(rim.blending, THREE.NormalBlending);
  renderer.__test.setVRTheme('dark');
  rim = renderer.__test.earthAtmosphere();
  assert.equal(rim.color, 'f5f1e8');
  assert.equal(rim.blending, THREE.AdditiveBlending);
  renderer.__test.setVRTheme('light');
  rim = renderer.__test.earthAtmosphere();
  assert.equal(rim.color, '17140f');
  assert.equal(rim.blending, THREE.NormalBlending);
  renderer.stopPreview();
});

// Pins and heat sprites take the accent, with the spot colour for the hottest band.
// Additive light washes out on paper, so the sprites blend normally in light mode.
test('globe pins and heat sprites re-ink with the mode', () => {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({
    gl,
    theme: 'light',
    fetch: async () => ({ ok: true, json: async () => ({ locations: [] }) }),
  });
  renderer.init(null, {});
  renderer.startPreview(makePreviewCanvas(gl));
  const api = renderer.__test;
  renderer.setSceneMode('earth');
  api.setLocationActivity([z3ClusterRow(), z3CityRow()]);
  const ink = () => JSON.parse(JSON.stringify(api.earthHeatInk()));
  assert.deepEqual(ink(), {
    pins: ['#f3d34a', '#c2250e'],
    sprites: [{ hex: '#f3d34a', additive: false }, { hex: '#c2250e', additive: false }],
  });
  api.setVRTheme('dark');
  assert.deepEqual(ink(), {
    pins: ['#f3d34a', '#ff3b1f'],
    sprites: [{ hex: '#f3d34a', additive: true }, { hex: '#ff3b1f', additive: true }],
  });
  renderer.stopPreview();
});

// ─── Ground globe: the shared globe, a second time, under the viewer in reels ──
function startGround(playlist, { theme = 'light', reduced = false, globals } = {}) {
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl, theme, withShell: true, search: '?vrtex=canvas', globals });
  const video = {
    paused: false, ended: false, readyState: 4, currentTime: 1, duration: 10, muted: true,
    addEventListener() {}, removeEventListener() {},
    requestVideoFrameCallback() { return 1; }, cancelVideoFrameCallback() {},
    pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); },
  };
  const at = { index: 0 };
  renderer.init(video, { getPlaylist: () => playlist, getCurrentIndex: () => at.index });
  if (reduced) renderer.setReducedMotion(true);
  renderer.startPreview(makePreviewCanvas(gl), { showControls: true });
  let t = 0;
  const run = (ms) => { for (let spent = 0; spent < ms; spent += 100) { t += 100; renderer.__runScheduledFrame(t); } };
  return { renderer, run, at, api: renderer.__test, THREE: renderer.getThree() };
}

const KYOTO = { location: { city: 'Kyoto', country: 'Japan', lat: 35.01, lon: 135.77 } };
const NO_COORDS = { location: { city: 'Somewhere', country: '', lat: null, lon: null } };

// Where a place on the ground globe sits in the world, and which way its north points.
function groundPlacePose(api, THREE, lat, lon) {
  const st = api.groundGlobeState();
  const q = new THREE.Quaternion(st.quat.x, st.quat.y, st.quat.z, st.quat.w);
  const unit = (la, lo) => { const u = api.locationToUnit(la, lo); return new THREE.Vector3(u.x, u.y, u.z); };
  const normal = unit(lat, lon).applyQuaternion(q);
  const north = unit(lat + 0.01, lon).sub(unit(lat, lon)).normalize().applyQuaternion(q);
  return { normal, north };
}
function restNormal(THREE, api) {
  const a = api.GROUND_REST_DEG * Math.PI / 180;
  return new THREE.Vector3(0, Math.cos(a), -Math.sin(a));
}
const degBetween = (a, b) => a.angleTo(b) * 180 / Math.PI;

test('ground globe is a second instance of the shared Earth globe', () => {
  const { renderer, api, THREE } = startGround([KYOTO]);
  const globes = api.earthGlobes();
  assert.equal(globes.length, 2);
  const [earth, ground] = globes;
  const st = api.groundGlobeState();
  assert.equal(ground, st.globe);
  assert.equal(earth.mesh.material.customProgramCacheKey(), ground.mesh.material.customProgramCacheKey());
  assert.ok(earth.rim && ground.rim, 'both globes carry the rim');
  assert.equal(ground.mesh.geometry.parameters.radius, 1.5);
  // Same equirect mapping, drawn from the base map without Earth view's heat zones.
  const a = earth.mesh.material.map, b = ground.mesh.material.map;
  assert.ok(a && b && a !== b);
  assert.equal(b, st.texture);
  assert.equal(b.image, st.baseCanvas);
  assert.equal(b.offset.x, a.offset.x);
  assert.equal(b.offset.x, 0.25);
  assert.equal(b.wrapS, THREE.RepeatWrapping);
  assert.equal(b.wrapS, a.wrapS);
  renderer.stopPreview();
});

test('a theme switch recolours both globes, the ground pin and its tag', () => {
  const { renderer, api, run } = startGround([KYOTO]);
  run(4000);
  const before = api.groundGlobeState();
  assert.ok(before.tagKey.startsWith('light|'));
  api.setVRTheme('dark');
  run(200);
  const [earth, ground] = api.earthGlobes();
  assert.equal(ground.rim.material.color.getHexString(), earth.rim.material.color.getHexString());
  assert.equal(ground.rim.material.blending, earth.rim.material.blending);
  assert.equal(api.earthAtmosphere().color, earth.rim.material.color.getHexString());
  const after = api.groundGlobeState();
  assert.notEqual(after.pinColor, before.pinColor);
  assert.ok(after.tagKey.startsWith('dark|'));
  renderer.stopPreview();
});

test('ground globe shows in reels mode and hides in Earth mode', () => {
  const { renderer, api, run } = startGround([KYOTO]);
  run(200);
  assert.equal(api.groundGlobeState().visible, true);
  renderer.setSceneMode('earth');
  run(200);
  assert.equal(api.groundGlobeState().visible, false);
  assert.equal(api.groundGlobeState().tagTopWorld, null);
  renderer.setSceneMode('reels');
  run(200);
  assert.equal(api.groundGlobeState().visible, true);
  renderer.stopPreview();
});

test('a reel with a place turns it ahead and below, north away, then marks it', () => {
  const { renderer, api, run, THREE } = startGround([KYOTO]);
  run(200);
  assert.equal(api.groundGlobeState().seeking, true);
  assert.equal(api.groundGlobeState().highlight, 0);
  run(4000);
  const st = api.groundGlobeState();
  assert.equal(st.seeking, false);
  assert.equal(st.spinning, false);
  assert.equal(st.highlight, 1);
  assert.equal(st.highlightVisible, true);
  assert.equal(st.placeText, 'Kyoto, Japan');
  const pose = groundPlacePose(api, THREE, 35.01, 135.77);
  assert.ok(degBetween(pose.normal, restNormal(THREE, api)) < 1, `place normal off by ${degBetween(pose.normal, restNormal(THREE, api))}°`);
  assert.ok(pose.north.z < -0.9, `north points away: ${pose.north.toArray()}`);
  const q1 = st.quat;
  run(1000);
  assert.deepEqual(api.groundGlobeState().quat, q1, 'it stays put');
  renderer.stopPreview();
});

test('a reel without coordinates keeps the globe spinning, never seeking to 0,0', () => {
  const { renderer, api, run, THREE } = startGround([NO_COORDS]);
  run(300);
  const a = api.groundGlobeState();
  assert.equal(a.seeking, false);
  assert.equal(a.spinning, true);
  assert.equal(a.highlight, 0);
  assert.equal(a.placeText, null);
  run(1000);
  assert.notDeepEqual(api.groundGlobeState().quat, a.quat);
  assert.ok(degBetween(groundPlacePose(api, THREE, 0, 0).normal, restNormal(THREE, api)) > 5);
  renderer.stopPreview();
});

test('moving from a place to no place clears the mark and resumes the spin', () => {
  const { renderer, api, run, at } = startGround([KYOTO, NO_COORDS]);
  run(4000);
  assert.equal(api.groundGlobeState().highlight, 1);
  at.index = 1;
  run(4000);
  const st = api.groundGlobeState();
  assert.equal(st.highlight, 0);
  assert.equal(st.highlightVisible, false);
  assert.equal(st.seeking, false);
  assert.equal(st.spinning, true);
  assert.equal(st.tagTopWorld, null);
  run(500);
  assert.notDeepEqual(api.groundGlobeState().quat, st.quat);
  renderer.stopPreview();
});

test('reduced motion: no spin, and the seek snaps', () => {
  const still = startGround([NO_COORDS], { reduced: true });
  still.run(300);
  const q = still.api.groundGlobeState().quat;
  still.run(1000);
  assert.deepEqual(still.api.groundGlobeState().quat, q);
  still.renderer.stopPreview();

  const { renderer, api, run, THREE } = startGround([KYOTO], { reduced: true });
  run(200);
  const st = api.groundGlobeState();
  assert.equal(st.seeking, false);
  assert.equal(st.highlight, 1);
  assert.ok(degBetween(groundPlacePose(api, THREE, 35.01, 135.77).normal, restNormal(THREE, api)) < 1);
  renderer.stopPreview();
});

test('the place, beam and tag all sit below the video', () => {
  const { renderer, api, run } = startGround([KYOTO]);
  run(4000);
  const head = api.getHeadPosition();
  const below = (p) => Math.atan2(p.y - head.y, Math.hypot(p.x - head.x, p.z - head.z)) * 180 / Math.PI;
  const st = api.groundGlobeState();
  const videoLow = api.screenLowestDeg();
  assert.ok(Number.isFinite(videoLow));
  assert.ok(st.beamTopWorld && st.tagTopWorld);
  assert.ok(below(st.beamTopWorld) < videoLow, `beam top ${below(st.beamTopWorld)}° vs video ${videoLow}°`);
  assert.ok(below(st.tagTopWorld) < videoLow, `tag top ${below(st.tagTopWorld)}° vs video ${videoLow}°`);
  renderer.stopPreview();
});

test('locked reels stand the dock and nav strip on the place tag, below the video', () => {
  const { renderer, api, run } = startGround([KYOTO]);
  api.setScreenState({ locked: true });
  run(4000);
  const pose = api.computeDockPose(api.getHeadPosition());
  assert.ok(pose.scale > 0 && pose.scale < 1, `scaled to the nearer spot: ${pose.scale}`);
  closeTo(pose.yaw, 0);
  assert.ok(pose.pitch < 0, 'tilted up toward the eye');
  // Rebuild the unit's edges along the tilted panel: full-height dock top,
  // fitted dock, then the nav strip under it.
  const info = api.getSceneInfo();
  const base = info.screenState.scale;
  const full = api.dockTargetSize(base);
  const fit = api.dockTargetSize(base, 800, 260);
  const navH = 0.16 * fit.w / 1.5;
  const k = pose.scale;
  const up = { y: Math.cos(pose.pitch), z: Math.sin(pose.pitch) };
  const along = (s) => ({ x: pose.pos.x, y: pose.pos.y + up.y * s, z: pose.pos.z + up.z * s });
  const top = along(full.h * k / 2);
  const bottom = along(full.h * k / 2 - (fit.h + navH) * k);
  const head = { x: 0, y: api.groundGlobeState().globe.mesh.position.y + 1.6 + 1.5, z: 0 };
  const deg = (p) => Math.atan2(p.y - head.y, Math.hypot(p.x - head.x, p.z - head.z)) * 180 / Math.PI;
  const tagTop = deg(api.groundGlobeState().tagTopWorld);
  assert.ok(deg(top) < api.screenLowestDeg(), `dock top ${deg(top)}° vs video ${api.screenLowestDeg()}°`);
  assert.ok(deg(bottom) > tagTop, `nav bottom ${deg(bottom)}° vs tag top ${tagTop}°`);
  assert.ok(deg(bottom) - tagTop < 3, `nav strip rests just above the tag: ${deg(bottom) - tagTop}°`);
  closeTo(info.dock.scale[0], fit.w * k / 1.6);
  renderer.stopPreview();
});

test('the ground dock is DOCK_SCALE (0.9) of its old size and the laser hits its buttons', () => {
  const { renderer, api, run, THREE } = startGround([KYOTO]);
  api.setScreenState({ locked: true });
  run(4000);
  const info = api.getSceneInfo();
  // It fills the tag-to-video gap, so the gap fit must not cancel the scale:
  // 0.8701 x 0.2828 m before C3 (2026-12-14), at the same 1600x520 texture.
  closeTo(info.dock.scale[0] * 1.6, 0.8701 * 0.9, 1e-3);
  closeTo(info.dock.scale[1] * 0.6, 0.2828 * 0.9, 1e-3);
  assert.deepEqual([...api.getTextureFilterInfo().controls.size], [1600, 520]);
  // Aim at the play button's world spot on the scaled 1.6x0.6 plane.
  const u = 400 / 800, v = 1 - 96 / 260;
  const [rx, ry, rz] = info.dock.rot;
  const p = new THREE.Vector3((u - 0.5) * 1.6 * info.dock.scale[0], (v - 0.5) * 0.6 * info.dock.scale[1], 0)
    .applyEuler(new THREE.Euler(rx, ry, rz, 'YXZ'))
    .add(new THREE.Vector3(...info.dock.pos));
  const head = api.getHeadPosition();
  const dir = new THREE.Vector3(p.x - head.x, p.y - head.y, p.z - head.z).normalize();
  const play = api.controlIndexFromUV({ x: u, y: v });
  assert.ok(play >= 0);
  assert.equal(api.updateLaserPointer(new THREE.Vector3(head.x, head.y, head.z), dir), play);
  renderer.stopPreview();
});

test('reels mode loads the photo map for the ground globe without opening Earth view', () => {
  const requested = [];
  const Image = class { set src(value) { requested.push(value); } };
  const { renderer, api, run } = startGround([KYOTO], { globals: { Image } });
  run(200);
  assert.notEqual(api.getScene(), 'earth');
  assert.equal(requested[0], '/assets/earth-natural-4096x2048.jpg');
  renderer.stopPreview();
});

test('the globe top follows the live eye 1.6 m down: sitting glides, a nod does not', () => {
  const { renderer, api, run } = startGround([KYOTO]);
  const camera = api.getCamera();
  run(200);
  const top = () => api.groundGlobeState().globe.mesh.position.y + 1.5;
  // The headset preview re-seats the camera at 1.6 m every frame; hold the simulated eye instead.
  let eye = camera.position.y;
  const set = camera.position.set.bind(camera.position);
  camera.position.set = (x, _y, z) => set(x, eye, z);
  const eyeAt = (y) => { eye = y; set(camera.position.x, y, camera.position.z); };
  assert.ok(Math.abs(top() - (camera.position.y - 1.6)) < 1e-6, `top ${top()} vs eye ${camera.position.y}`);
  eyeAt(1.1); // sit down
  run(200);
  const mid = top();
  assert.ok(mid < 1.6 - 1.6 && mid > 1.1 - 1.6, `glides, not jumps: ${mid}`);
  run(12000);
  assert.ok(Math.abs(top() - (1.1 - 1.6)) < 1e-3, `settles 1.6 m below the seated eye: ${top()}`);
  eyeAt(1.05); // a nod
  run(100);
  assert.ok(Math.abs(top() - (1.1 - 1.6)) < 0.005, `a nod barely moves it: ${top()}`);
  renderer.stopPreview();
});

test('looking down past 30° fades the video out, and looking up brings it back', () => {
  const { renderer, api, run } = startGround([KYOTO]);
  renderer.setLayoutTuning({ lazyFollowEdge: 0 }); // the hard lock: the screen rides the gaze
  const look = (deg) => { api.setPreviewLook(0, -deg * Math.PI / 180); run(100); };
  look(20);
  assert.deepEqual({ ...api.screenFadeState() }, { fade: 1, opacity: 1, transparent: false, depthWrite: true, visible: true });
  look(35);
  const mid = api.screenFadeState();
  assert.ok(mid.fade > 0 && mid.fade < 1, `half faded at 35°: ${mid.fade}`);
  assert.equal(mid.opacity, mid.fade);
  assert.equal(mid.transparent, true);
  assert.equal(mid.depthWrite, false);
  look(45);
  assert.equal(api.screenFadeState().fade, 0);
  assert.equal(api.screenFadeState().visible, false);
  look(10);
  assert.deepEqual({ ...api.screenFadeState() }, { fade: 1, opacity: 1, transparent: false, depthWrite: true, visible: true });
  renderer.setSceneMode('earth');
  look(60);
  assert.equal(api.screenFadeState().fade, 1, 'Earth view never fades its screen');
  renderer.stopPreview();
});

test('wide and tall screens move the panels, dock, ground fade and lock distance', () => {
  // startGround, plus a visual source that changes shape per post.
  const gl = makeMockGl({ deleted: 0 });
  const renderer = loadRenderer({ gl, withShell: true, search: '?vrtex=canvas' });
  let source = stereoVideo('shape-1', 'mono', 2048, 2048);
  renderer.init(source.element, { getVisualSource: () => source, getPlaylist: () => [KYOTO], getCurrentIndex: () => 0 });
  renderer.startPreview(makePreviewCanvas(gl), { showControls: true });
  const api = renderer.__test;
  let t = 0;
  const run = (ms) => { for (let spent = 0; spent < ms; spent += 100) { t += 100; renderer.__runScheduledFrame(t); } };
  const shape = (aspect) => {
    source = stereoVideo(`shape-${aspect}`, 'mono', Math.round(2048 * Math.max(1, aspect)), Math.round(2048 / Math.min(1, aspect)));
    renderer.onVideoChange();
    look(0);
    assert.equal(renderer.getScreenAspect(), aspect);
  };
  const look = (deg) => { api.setPreviewLook(0, -deg * Math.PI / 180); run(300); };
  const panelDist = () => {
    const c = api.getCommentsPanelLayout().center;
    return Math.hypot(c.x, c.y - 1.6, c.z);
  };
  const finite = (layout) => [layout.center.x, layout.center.y, layout.center.z, layout.w, layout.h].every(Number.isFinite);

  shape(1);
  const sqPanel = api.getCommentsPanelLayout();
  // Bottom edge, not centre: the full-size portrait dock grows up from its floor.
  const dockBottom = () => { const d = api.getSceneInfo().dock; return d.pos[1] - 0.3 * d.scale[1] * Math.cos(d.rot[0]); };
  const sqDockY = dockBottom();
  assert.ok(panelDist() > 2.24, 'a square screen leaves its panels where they were');
  assert.equal(api.groundGlobeState().screenFade, 1);

  shape(16 / 9);
  assert.ok(finite(api.getCommentsPanelLayout()) && finite(api.getGuidePanelLayout()));
  assert.ok(panelDist() < 2.24, `a wide screen pulls its side panel nearer than the screen: ${panelDist()}`);
  renderer.setLayoutTuning({ screenDistance: 1.2 });
  // The dome is centred on the eye, so nothing on it comes nearer than the lock.
  assert.equal(api.lockDistance(), 1.2, 'an eye-centred dome needs no extra lock');
  renderer.setCurvatureMode('sq_curve');
  assert.ok(api.lockDistance() > 1.2, 'the lock clears the deeper bulge of a wide curved screen');
  renderer.setCurvatureMode('dome');
  renderer.setLayoutTuning({ screenDistance: 2.24 });

  shape(9 / 16);
  assert.ok(finite(api.getCommentsPanelLayout()));
  assert.equal(api.getCommentsPanelLayout().w, sqPanel.w, 'panels size by the short side');
  assert.ok(dockBottom() < sqDockY, 'the taller tag lowers the ground dock');
  // Hard lock, a 10° nod: the tall screen's bottom edge covers the globe, the video stays.
  renderer.setLayoutTuning({ lazyFollowEdge: 0 });
  look(10);
  assert.equal(api.screenFadeState().fade, 1);
  assert.ok(api.groundGlobeState().screenFade < 1, `the globe fades under the tall screen: ${api.groundGlobeState().screenFade}`);
  shape(1);
  look(10);
  assert.equal(api.groundGlobeState().screenFade, 1, 'a square screen never fades the globe');
  renderer.stopPreview();
});

test('with lazy follow the video fades only once a look down drags the screen past 30°', () => {
  const { renderer, api, run } = startGround([KYOTO]);
  const look = (deg) => { api.setPreviewLook(0, -deg * Math.PI / 180); run(300); };
  look(0); // the lock snaps to the first gaze
  look(35);
  assert.equal(api.screenFadeState().fade, 1, 'a 35° glance stays inside the screen');
  closeTo(api.getFollowAngles().pitch, 0);
  look(85);
  assert.equal(api.screenFadeState().fade, 0, 'the dragged screen passes 40°');
  assert.ok(api.getFollowAngles().pitch < -40 * Math.PI / 180);
  look(0);
  assert.deepEqual({ ...api.screenFadeState() }, { fade: 1, opacity: 1, transparent: false, depthWrite: true, visible: true });
  closeTo(api.getFollowAngles().pitch, 0); // the faded screen rose with the gaze
  // A slow look back up: the screen rises with the gaze until it is fully back.
  look(85);
  for (let deg = 80; deg >= 0; deg -= 5) look(deg);
  closeTo(api.getFollowAngles().pitch, 0);
  assert.equal(api.screenFadeState().fade, 1);
  // The first look down after that is a plain lazy glance again.
  look(20);
  closeTo(api.getFollowAngles().pitch, 0);
  renderer.stopPreview();
});

test('XR trigger on the Earth dock buttons runs RESET ROTATION, ZOOM OUT and GLOBE RESET (Quest bug 3)', () => {
  const { renderer, api } = topdownHarness();
  const T = renderer.getThree();
  api.setEarthZoom(64, { lat: 25.76, lon: -80.19 });
  renderer.__runScheduledFrame(32);
  const dock = api.getScene().children.find((m) => m &&
    m.geometry && m.geometry.parameters && m.geometry.parameters.height === 0.6);
  assert.ok(dock && dock.visible !== false, 'Earth dock is up');
  dock.updateMatrixWorld(true);
  // Earth dock canvas is 800×156; buttons sit at y 96..132.
  const W = 800, H = 156;
  const press = (cx, cy) => {
    const uv = { x: cx / W, y: 1 - cy / H };
    const world = dock.localToWorld(new T.Vector3((uv.x - 0.5) * 1.6, (uv.y - 0.5) * 0.6, 0));
    const origin = new T.Vector3(0, 1.6, 0);
    const direction = world.clone().sub(origin).normalize();
    api.setActiveRay(origin, direction, 'right');
    api.fireVRSelect({ target: makeIdentityController(T), data: { handedness: 'right' } });
    return api.controlIndexFromUV(uv);
  };
  assert.equal(api.getEarthState().northUp, false);
  // RESET ROTATION took the NORTH UP slot (2026-12-15): it turns the focus
  // to face the viewer, north up.
  assert.ok(press(689, 114) >= 0, 'RESET ROTATION resolves on the canvas');
  assert.equal(api.earthFaceAnimating(), true, 'RESET ROTATION acts on the trigger');
  const t0 = api.earthNowMs();
  for (let t = t0 + 16; t <= t0 + 900; t += 16) api.advanceEarthZoom(t);
  assert.equal(api.getEarthState().northUp, true, 'it lands north up');
  const before = api.getEarthState().zoomTarget;
  press(305, 114);
  closeTo(api.getEarthState().zoomTarget, before / 2.6, 1e-6);
  press(495, 114);
  assert.equal(api.getEarthState().zoomTarget, 1, 'GLOBE RESET acts on the trigger');
  renderer.stopPreview();
});

test('VR shell: REELS can leave a pack the shell opened, back to the feed it replaced', () => {
  // Bug 8: a shell-opened pack is a feed swap like a location feed, so the
  // shell's REELS (setScene) restores the replaced feed. The host's
  // isLocationFeedActive is false for a pack the page loaded with. The dock's
  // pack control stays the queue (test above): it checks pack mode first.
  const src = readFileSync(new URL('../../ui/assets/webxr_vr.js', import.meta.url), 'utf-8');
  const body = src.slice(src.indexOf('function locationFeedActive() {'), src.indexOf('function restoreAllLocations() {'));
  assert.doesNotMatch(body, /isPackExperience\(\)/);
  assert.match(src, /case 'earth':\n\s*if \(isPackExperience\(\) && callbacks\.onTogglePackQueue\) callbacks\.onTogglePackQueue\(\);\n\s*else if \(sceneMode !== 'earth' && locationFeedActive\(\)\) restoreAllLocations\(\);/);
});
