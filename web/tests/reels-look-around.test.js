import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { englishT } from './player-i18n.js';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', '..', 'ui', 'assets', 'reels.html'), 'utf-8');
const lensSource = readFileSync(join(here, '..', '..', 'ui', 'assets', 'vr_lens.js'), 'utf-8');

function block(name) {
  const match = html.match(new RegExp(`// <${name}>\\n([\\s\\S]*?)// </${name}>`));
  assert.ok(match, `${name} markers present`);
  return match[1];
}

function pair() {
  return { x: 0, y: 0, set(x, y) { this.x = x; this.y = y; } };
}

// Just enough three.js to build the sphere and record what it was given.
function fakeThree() {
  class Texture {
    constructor(source) { this.source = source; this.repeat = pair(); this.repeat.set(1, 1); this.offset = pair(); this.colorSpace = ''; }
    dispose() { this.disposed = true; }
  }
  return {
    SRGBColorSpace: 'srgb',
    LinearFilter: 'linear',
    MathUtils: { degToRad: (d) => (d * Math.PI) / 180, radToDeg: (r) => (r * 180) / Math.PI },
    Vector2: class { constructor() { this.x = 0; this.y = 0; } },
    Texture,
    VideoTexture: class extends Texture {},
    SphereGeometry: class {
      constructor(radius, w, h, phiStart, phiLength) { this.phiStart = phiStart; this.phiLength = phiLength; this.attributes = {}; }
      scale(x, y, z) { this.scaled = [x, y, z]; }
      dispose() { this.disposed = true; }
    },
    MeshBasicMaterial: class { constructor(opts) { Object.assign(this, opts); } dispose() { this.disposed = true; } },
    Mesh: class { constructor(geometry, material) { this.geometry = geometry; this.material = material; this.renderOrder = 0; } },
    Group: class {
      constructor() { this.children = []; this.quaternion = { copy(q) { this.value = q; return this; } }; }
      add(child) { this.children.push(child); }
    },
    Scene: class { add(mesh) { this.mesh = mesh; } },
    PerspectiveCamera: class {
      constructor(fov, aspect) { this.fov = fov; this.aspect = aspect; }
      updateProjectionMatrix() {}
      lookAt() {}
    },
    WebGLRenderer: class {
      constructor() { this.size = { x: 0, y: 0 }; }
      setPixelRatio() {}
      getSize(v) { v.x = this.size.x; v.y = this.size.y; return v; }
      setSize(x, y) { this.size = { x, y }; }
      render() {}
      dispose() { this.disposed = true; }
    },
  };
}

function fakeElement() {
  const listeners = {};
  return {
    hidden: true,
    attributes: {},
    clientWidth: 400,
    clientHeight: 800,
    removed: false,
    classList: { add() {}, remove() {} },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    fire(type, event = {}) {
      const record = { stopped: false, prevented: false, stoppedNow: false };
      (listeners[type] || []).forEach((fn) => fn({
        stopPropagation() { record.stopped = true; },
        stopImmediatePropagation() { record.stoppedNow = true; },
        preventDefault() { record.prevented = true; },
        ...event,
      }));
      return record;
    },
    getContext: () => ({}),
    setPointerCapture() {},
    remove() { this.removed = true; },
  };
}

// VRLens with its real labels, recording what the sphere is built from.
// The neutral sphere is the real one; a lens sphere is a stand-in (a
// back-to-back pair: a lens behind, and a blended one ahead).
function recordingLens(context) {
  vm.runInContext(lensSource, context);
  const real = context.window.VRLens;
  const calls = { spheres: [], turns: [] };
  return {
    calls,
    isNeutral: real.isNeutral,
    labels: real.labels,
    orientation(THREE, labels) { calls.turns.push(labels); return { labels }; },
    buildSphere(THREE, options) {
      calls.spheres.push(options);
      const lens = options.labels.lens;
      if (!lens || !(options.windowAspect > 0)) return real.buildSphere(THREE, options);
      const pair = lens.arrangement === '360';
      const ahead = new THREE.SphereGeometry(options.radius);
      if (pair) ahead.attributes.color = {};
      return { ahead, behind: pair ? new THREE.SphereGeometry(options.radius) : null };
    },
  };
}

function loadLook(items) {
  const button = fakeElement();
  const canvases = [];
  const calls = { cleared: 0, armed: 0 };
  // The video area: listens like an element and takes the look canvas.
  const wrap = Object.assign(fakeElement(), { appendChild() {} });
  // Timers run only when a test advances the clock.
  const clock = { now: 0, timers: [] };
  const context = {
    setTimeout(fn, ms) { const timer = { fn, at: clock.now + ms }; clock.timers.push(timer); return timer; },
    clearTimeout(timer) { clock.timers = clock.timers.filter((t) => t !== timer); },
    console,
    THREE: fakeThree(),
    WebXRVR: { presenting: false, isPresenting() { return this.presenting; } },
    document: {
      getElementById: (id) => (id === 'lookAroundBtn' ? button : null),
      createElement: () => { const canvas = fakeElement(); canvases.push(canvas); return canvas; },
    },
    window: { devicePixelRatio: 1 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    Image: class { set src(value) { this.url = value; } },
    videoWrap: wrap,
    video: {},
    reelsImage: { currentSrc: '/media/uploads/pano.jpg' },
    videoData: items,
    idx: 0,
    imageTimer: null,
    screenKey: (item) => item.post_id,
    isImageItem: (item) => !!item && item.media_type === 'image',
    clearImageTimer() { calls.cleared += 1; context.imageTimer = null; },
    armImageTimer() { calls.armed += 1; context.imageTimer = 7; },
  };
  context.__t = englishT;
  vm.createContext(context);
  context.VRLens = recordingLens(context);
  // lookSourceKey lives with playbackFor (reels-stereo); the swap is
  // recorded as the post look mode asked for and whether it was on yet.
  vm.runInContext(`let lookSourceKey = '';
    const sourceSwaps = [];
    function syncStereoSource() { sourceSwaps.push([lookSourceKey, look.on]); }
    ${block('reels-eye-window')}\n${block('reels-look-around')}
    this.api = { look, syncLookAround, startLookAround, stopLookAround, clampLook, sourceSwaps, lookSource: () => lookSourceKey };`, context);
  const advance = (ms) => {
    clock.now += ms;
    const due = clock.timers.filter((t) => t.at <= clock.now);
    clock.timers = clock.timers.filter((t) => t.at > clock.now);
    due.forEach((t) => t.fn());
  };
  return { ...context.api, context, button, canvases, calls, wrap, advance, lens: context.VRLens };
}

const pano360 = { post_id: 'a', media_type: 'video', projection: 'equirect360', url: '/a.mp4' };
const pano180 = { post_id: 'b', media_type: 'image', projection: 'equirect180', url: '/b.jpg' };
const flat = { post_id: 'c', media_type: 'video', projection: 'flat', url: '/c.mp4' };

test('LOOK AROUND shows on 180° and 360° posts in 2D only', () => {
  const { syncLookAround, button, context } = loadLook([pano360]);
  syncLookAround({ url: pano360.url }, pano360);
  assert.equal(button.hidden, false);
  syncLookAround({ url: flat.url }, flat);
  assert.equal(button.hidden, true);
  syncLookAround({ url: pano180.url }, pano180);
  assert.equal(button.hidden, false);
  // Older payloads without the field are flat.
  syncLookAround({ url: '/d.mp4' }, { post_id: 'd' });
  assert.equal(button.hidden, true);
  context.WebXRVR.presenting = true;
  syncLookAround({ url: pano360.url }, pano360);
  assert.equal(button.hidden, true);
});

test('a 180° stereo frame wraps half a sphere from its left eye', () => {
  const { syncLookAround, look, button } = loadLook([pano180]);
  syncLookAround({ url: pano180.url, crop: 'sbs' }, pano180);
  button.fire('click');
  assert.equal(look.on, true);
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(look.mesh.children[0].geometry.phiLength, Math.PI);
  assert.deepEqual(look.mesh.children[0].geometry.scaled, [-1, 1, 1]);
  assert.deepEqual([look.texture.repeat.x, look.texture.repeat.y], [0.5, 1]);
  assert.equal(look.texture.source.url, '/media/uploads/pano.jpg');
});

test('a 360° top-bottom frame samples its top half on a full sphere', () => {
  const { syncLookAround, look, button } = loadLook([{ ...pano360, stereo_layout: 'tb' }]);
  syncLookAround({ url: pano360.url, crop: 'tb' }, pano360);
  button.fire('click');
  assert.equal(look.mesh.children[0].geometry.phiLength, Math.PI * 2);
  assert.deepEqual([look.texture.repeat.y, look.texture.offset.y], [0.5, 0.5]);
});

test('the view cannot turn past the edge of a 180° frame', () => {
  const { syncLookAround, look, button, clampLook } = loadLook([pano180]);
  syncLookAround({ url: pano180.url }, pano180);
  button.fire('click');
  look.camera.aspect = 1;
  look.fov = 60;
  look.lon = 170;
  look.lat = 120;
  clampLook();
  // Half of a 60° view is 30°, so the middle may turn 60° each way.
  assert.ok(Math.abs(look.lon - 60) < 1e-9);
  assert.equal(look.lat, 85);
});

test('look mode ends with its post and frees the canvas', () => {
  const { syncLookAround, look, button, canvases } = loadLook([pano360]);
  syncLookAround({ url: pano360.url }, pano360);
  button.fire('click');
  assert.equal(canvases.at(-1).removed, false);
  syncLookAround({ url: pano360.url }, pano360);
  assert.equal(look.on, true, 'the same entry again keeps it on');
  syncLookAround({ url: flat.url }, flat);
  assert.equal(look.on, false);
  assert.equal(canvases.at(-1).removed, true);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
});

test('a photo holds its dwell while looking around and resumes after', () => {
  const { syncLookAround, look, button, calls, context } = loadLook([pano180]);
  context.imageTimer = 5;
  syncLookAround({ url: pano180.url }, pano180);
  button.fire('click');
  assert.equal(calls.cleared, 1);
  assert.equal(look.held, 'b');
  button.fire('click');
  assert.equal(look.on, false);
  assert.equal(calls.armed, 1);
});

test('a held photo resumes when look mode ends another way on the same post', () => {
  const { syncLookAround, button, calls, context } = loadLook([pano180]);
  context.imageTimer = 5;
  syncLookAround({ url: pano180.url }, pano180);
  button.fire('click');
  // The same post with another file (e.g. its 2D rendition arrived).
  syncLookAround({ url: '/b-2d.webp' }, pano180);
  assert.equal(calls.armed, 1);
});

test('a held photo does not arm the dwell of the next post', () => {
  const { syncLookAround, button, calls, context } = loadLook([pano180, flat]);
  context.imageTimer = 5;
  syncLookAround({ url: pano180.url }, pano180);
  button.fire('click');
  context.idx = 1;
  syncLookAround({ url: flat.url }, flat);
  assert.equal(calls.armed, 0);
});

test('no touch on the look canvas reaches the feed swipe', () => {
  const { syncLookAround, button, canvases } = loadLook([pano360]);
  syncLookAround({ url: pano360.url }, pano360);
  button.fire('click');
  const canvas = canvases.at(-1);
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'wheel', 'pointerdown']) {
    assert.equal(canvas.fire(type, { clientX: 0, clientY: 0, pointerId: 1, deltaY: 0 }).stopped, true, type);
  }
});

test('a paused photo stays paused after looking around', () => {
  const { syncLookAround, button, calls } = loadLook([pano180]);
  syncLookAround({ url: pano180.url }, pano180);
  button.fire('click');
  button.fire('click');
  assert.deepEqual(calls, { cleared: 0, armed: 0 });
});

test('LOOK AROUND builds the sphere from the post labels', () => {
  const eac = { ...pano360, width: 3072, height: 2048, geometry: { lens: { kind: 'eac' } } };
  const { syncLookAround, look, button, context, lens } = loadLook([eac]);
  Object.assign(context.video, { videoWidth: 3072, videoHeight: 2048 });
  syncLookAround({ url: eac.url }, eac);
  button.fire('click');
  const sphere = lens.calls.spheres.at(-1);
  assert.equal(sphere.labels.lens.kind, 'eac');
  assert.equal(sphere.labels.projection, 'equirect360');
  assert.equal(sphere.windowAspect, 1.5);
  assert.equal(sphere.radius, 10);
  // The group turns by the same labels.
  assert.equal(lens.calls.turns.at(-1), sphere.labels);
  assert.equal(look.mesh.quaternion.value.labels, sphere.labels);
});

test('a side-by-side frame passes the shape of one eye', () => {
  const post = { ...pano360, width: 2048, height: 1024, stereo_layout: 'sbs', geometry: { eye_order: 'rl' } };
  const { syncLookAround, button, context, lens } = loadLook([post]);
  Object.assign(context.video, { videoWidth: 2048, videoHeight: 1024 });
  syncLookAround({ url: post.url, crop: 'sbs' }, post);
  button.fire('click');
  assert.equal(lens.calls.spheres.at(-1).windowAspect, 1);
  assert.equal(lens.calls.spheres.at(-1).labels.eyeOrder, 'rl');
});

test('a post without labels, or of unknown size, gets the neutral sphere', () => {
  const { syncLookAround, button, context, lens } = loadLook([pano360]);
  Object.assign(context.video, { videoWidth: 2048, videoHeight: 1024 });
  syncLookAround({ url: pano360.url }, pano360);
  button.fire('click');
  assert.equal(lens.isNeutral(lens.calls.spheres.at(-1).labels), true);
  button.fire('click');

  const tilted = { ...pano360, post_id: 'e', geometry: { tilt: { pitch: 5 } } };
  const other = loadLook([tilted]);
  other.syncLookAround({ url: tilted.url }, tilted);
  other.button.fire('click');
  assert.equal(other.lens.calls.spheres.at(-1).windowAspect, 0);
  assert.equal(other.lens.isNeutral(other.lens.calls.spheres.at(-1).labels), true);
});

test('a back-to-back pair draws its lens behind first and frees both', () => {
  const pair = { ...pano360, width: 3840, height: 1920, geometry: { lens: { kind: 'fisheye', arrangement: '360', fov: 190, circle: 1 } } };
  const { syncLookAround, look, button, context, stopLookAround } = loadLook([pair]);
  Object.assign(context.video, { videoWidth: 3840, videoHeight: 1920 });
  syncLookAround({ url: pair.url }, pair);
  button.fire('click');
  const [behind, ahead] = look.mesh.children;
  assert.ok(behind.renderOrder < ahead.renderOrder);
  assert.equal(behind.material.depthWrite, false);
  assert.equal(behind.material.transparent, undefined);
  assert.deepEqual([ahead.material.transparent, ahead.material.vertexColors, ahead.material.depthWrite], [true, true, false]);
  assert.equal(behind.material.map, look.texture);
  assert.equal(ahead.material.map, look.texture);
  stopLookAround();
  for (const mesh of [behind, ahead]) {
    assert.equal(mesh.geometry.disposed, true);
    assert.equal(mesh.material.disposed, true);
  }
});

test('LOOK AROUND measures the post\'s own frame, not the stretched copy playing', () => {
  // A Canon 8192x4320 side-by-side post: its 2D left eye plays stretched to 1:1.
  const canon = { ...pano180, media_type: 'video', width: 8192, height: 4320, stereo_layout: 'sbs',
    geometry: { lens: { kind: 'fisheye', arrangement: 'sbs', fov: 190, circle: 0.979 } } };
  const { syncLookAround, button, context, lens } = loadLook([canon]);
  Object.assign(context.video, { videoWidth: 2048, videoHeight: 2048 });
  syncLookAround({ url: '/b-left.mp4', crop: '' }, canon);
  button.fire('click');
  const sphere = lens.calls.spheres.at(-1);
  assert.equal(sphere.windowAspect, 4096 / 4320);
  assert.equal(sphere.labels.lens.kind, 'fisheye');
});

test('LOOK AROUND under a screen override drops the post labels', () => {
  const eac = { ...pano360, width: 3072, height: 2048, geometry: { lens: { kind: 'eac' } } };
  const { syncLookAround, button, context, lens } = loadLook([eac]);
  Object.assign(context.video, { videoWidth: 3072, videoHeight: 2048 });
  syncLookAround({ url: eac.url, crop: '', projection: 'equirect360' }, eac);
  button.fire('click');
  assert.equal(lens.isNeutral(lens.calls.spheres.at(-1).labels), true);
});

test('LOOK AROUND on a video asks for its sharper source first, and gives it back when it ends', () => {
  const { syncLookAround, look, button, sourceSwaps, lookSource } = loadLook([pano360]);
  syncLookAround({ url: pano360.url }, pano360);
  button.fire('click');
  assert.deepEqual(Array.from(sourceSwaps, String), ['a,false'], 'the source swaps before the sphere is built');
  assert.equal(look.on, true);
  button.fire('click');
  assert.equal(look.on, false);
  assert.equal(lookSource(), '');
  assert.equal(String(sourceSwaps[1]), ',false', 'back to the 2D copy after look mode ends');
});

test('a photo looks around without changing its source', () => {
  const { syncLookAround, look, button, sourceSwaps, lookSource } = loadLook([pano180]);
  syncLookAround({ url: pano180.url }, pano180);
  button.fire('click');
  assert.equal(look.on, true);
  assert.equal(sourceSwaps.length, 0);
  assert.equal(lookSource(), '');
});

test('look mode stays on when its own video moves to another source', () => {
  const { syncLookAround, look, button, canvases } = loadLook([pano360]);
  syncLookAround({ url: pano360.url }, pano360);
  button.fire('click');
  const before = canvases.length;
  // The headset copy arrives (or the master failed over to it).
  syncLookAround({ url: '/a-2k.mp4', crop: '' }, pano360);
  assert.equal(look.on, true);
  assert.equal(canvases.length, before + 1, 'look mode is rebuilt on the new frame');
  assert.equal(canvases.at(-2).removed, true);
  assert.equal(canvases.at(-1).removed, false);
});

test('a new post or VR ends the sharper source', () => {
  const { syncLookAround, look, button, lookSource, context } = loadLook([pano360, flat]);
  syncLookAround({ url: pano360.url }, pano360);
  button.fire('click');
  syncLookAround({ url: flat.url }, flat);
  assert.equal(look.on, false);
  assert.equal(lookSource(), '');

  syncLookAround({ url: pano360.url }, pano360);
  button.fire('click');
  context.WebXRVR.presenting = true;
  syncLookAround({ url: pano360.url }, pano360);
  assert.equal(look.on, false);
  assert.equal(lookSource(), '');
});

// Hold to look around: the right mouse button on a laptop, a long touch on
// a phone, the trigger on a Quest (a primary press) all enter look mode.
const media = { tagName: 'VIDEO', id: '' };
const control = { tagName: 'BUTTON', id: 'lookAroundBtn' };
const press = (extra = {}) => ({ pointerId: 1, button: 0, pointerType: 'mouse', clientX: 100, clientY: 100, target: media, ...extra });

test('holding on a 180° or 360° post enters LOOK AROUND, like its button', () => {
  for (const extra of [{ button: 2 }, { pointerType: 'touch' }, { button: 0 }]) {
    const { syncLookAround, look, wrap, advance, sourceSwaps } = loadLook([pano360]);
    syncLookAround({ url: pano360.url }, pano360);
    wrap.fire('pointerdown', press(extra));
    advance(300);
    assert.equal(look.on, false, 'not before the hold time');
    advance(200);
    assert.equal(look.on, true, JSON.stringify(extra));
    assert.deepEqual(Array.from(sourceSwaps, String), ['a,false'], 'asks for the sharper source, as the button does');
  }
});

test('a short press, a drag or a flat post does not look around', () => {
  const short = loadLook([pano360]);
  short.syncLookAround({ url: pano360.url }, pano360);
  short.wrap.fire('pointerdown', press());
  short.advance(200);
  short.wrap.fire('pointerup', press());
  short.advance(1000);
  assert.equal(short.look.on, false, 'a tap still only toggles playback');

  const drag = loadLook([pano360]);
  drag.syncLookAround({ url: pano360.url }, pano360);
  drag.wrap.fire('pointerdown', press({ pointerType: 'touch' }));
  drag.wrap.fire('pointermove', press({ pointerType: 'touch', clientY: 160 }));
  drag.advance(1000);
  assert.equal(drag.look.on, false, 'a swipe to the next reel is not a hold');

  const plain = loadLook([flat]);
  plain.syncLookAround({ url: flat.url }, flat);
  plain.wrap.fire('pointerdown', press({ button: 2 }));
  plain.advance(1000);
  assert.equal(plain.look.on, false);
  assert.equal(plain.wrap.fire('contextmenu').prevented, false, 'a flat post keeps the browser menu');
});

test('the hold opens neither the browser menu nor a play toggle', () => {
  const { syncLookAround, wrap, advance } = loadLook([pano360]);
  syncLookAround({ url: pano360.url }, pano360);
  assert.equal(wrap.fire('contextmenu').prevented, true, 'no menu over a 180° or 360° post');
  wrap.fire('pointerdown', press());
  advance(500);
  wrap.fire('pointerup', press());
  assert.equal(wrap.fire('click', { target: media }).stoppedNow, true, 'the release after a hold is not a tap');
  wrap.fire('pointerdown', press());
  wrap.fire('pointerup', press());
  assert.equal(wrap.fire('click', { target: media }).stoppedNow, false, 'the next tap toggles playback again');
});

test('the press that held keeps turning the view until it is let go', () => {
  for (const extra of [{ button: 2 }, { pointerType: 'touch' }, { button: 0 }]) {
    const { syncLookAround, look, wrap, advance, canvases } = loadLook([pano360]);
    syncLookAround({ url: pano360.url }, pano360);
    wrap.fire('pointerdown', press(extra));
    advance(500);
    const canvas = canvases.at(-1);
    canvas.fire('pointermove', press({ ...extra, clientX: 160 }));
    assert.notEqual(look.lon, 0, `the same press turns the view: ${JSON.stringify(extra)}`);
    canvas.fire('pointerup', press(extra));
    assert.equal(look.drag, null, 'letting go ends the drag');
    assert.equal(look.on, true, 'and look mode stays on, as after its button');
  }
});

test('a mouse press that drags on the post turns the view at once', () => {
  for (const extra of [{ button: 0 }, { button: 2 }, { pointerType: 'pen' }]) {
    const { syncLookAround, look, wrap, canvases, advance } = loadLook([pano360]);
    syncLookAround({ url: pano360.url }, pano360);
    wrap.fire('pointerdown', press(extra));
    advance(150);
    wrap.fire('pointermove', press({ ...extra, clientX: 104 }));
    assert.equal(look.on, false, 'a shake of the hand is still a press');
    wrap.fire('pointermove', press({ ...extra, clientX: 120 }));
    assert.equal(look.on, true, `dragging enters LOOK AROUND: ${JSON.stringify(extra)}`);
    canvases.at(-1).fire('pointermove', press({ ...extra, clientX: 200 }));
    assert.notEqual(look.lon, 0, 'the same press goes on turning the view');
    canvases.at(-1).fire('pointerup', press(extra));
    assert.equal(look.on, true);
    assert.equal(wrap.fire('click', { target: media }).stoppedNow, true, 'the release is not a play toggle');
  }
});

test('a held touch turns the view and never swipes to another reel', () => {
  const { syncLookAround, wrap, advance } = loadLook([pano360]);
  syncLookAround({ url: pano360.url }, pano360);
  wrap.fire('pointerdown', press({ pointerType: 'touch' }));
  assert.equal(wrap.fire('touchmove').stopped, false, 'before the hold the feed still swipes');
  advance(500);
  const move = wrap.fire('touchmove');
  assert.equal(move.stopped && move.prevented, true, 'after the hold the page neither swipes nor scrolls');
  assert.equal(wrap.fire('touchend').stopped, true, 'the release is not a swipe');
  assert.equal(wrap.fire('touchmove').stopped, false, 'the next touch swipes again');
});

test('a photo on a 180° or 360° post cannot be dragged away by the browser', () => {
  const pano = loadLook([pano180]);
  pano.syncLookAround({ url: pano180.url }, pano180);
  assert.equal(pano.wrap.fire('dragstart').prevented, true, 'an image drag would cancel the hold');
  const plain = loadLook([flat]);
  plain.syncLookAround({ url: flat.url }, flat);
  assert.equal(plain.wrap.fire('dragstart').prevented, false);
});

test('a hold leaves the controls over the video alone', () => {
  const { syncLookAround, look, wrap, advance } = loadLook([pano360]);
  syncLookAround({ url: pano360.url }, pano360);
  wrap.fire('pointerdown', press({ button: 2 }));
  advance(500);
  assert.equal(look.on, true);
  assert.equal(wrap.fire('click', { target: control }).stoppedNow, false, 'LOOK AROUND can still be turned off');

  const onButton = loadLook([pano360]);
  onButton.syncLookAround({ url: pano360.url }, pano360);
  onButton.wrap.fire('pointerdown', press({ target: control }));
  onButton.advance(1000);
  assert.equal(onButton.look.on, false, 'holding a button is not a hold on the video');
});
