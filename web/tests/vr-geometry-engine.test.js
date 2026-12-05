import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const threeSource = readFileSync(new URL('../../ui/assets/three.min.js', import.meta.url), 'utf8');
const uiCanvasSource = readFileSync(new URL('../../ui/assets/vr_ui_canvas.js', import.meta.url), 'utf8');
const lensSource = readFileSync(new URL('../../ui/assets/vr_lens.js', import.meta.url), 'utf8');
const rendererSource = readFileSync(new URL('../../ui/assets/webxr_vr.js', import.meta.url), 'utf8');

// Loads the real engine with no network and no GL (vr-screen-aspect.test.js).
function loadEngine() {
  const window = {
    QUEST_CONTROLLER_B64: '',
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    matchMedia() { return { matches: false }; },
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    devicePixelRatio: 1,
  };
  window.top = window;
  window.parent = window;
  window.self = window;
  const classList = { add() {}, remove() {} };
  const context = vm.createContext({
    window,
    self: window,
    location: { search: '', hostname: 'example.test', pathname: '/reels' },
    document: {
      documentElement: { classList },
      body: { classList },
      getElementById() { return null; },
      addEventListener() {},
      removeEventListener() {},
      createElement() { return {}; },
    },
    navigator: { userAgent: 'NodeTest' },
    console: { log() {}, warn() {}, error() {}, info() {} },
    performance: { now: () => 0 },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    AbortController,
    setTimeout,
    clearTimeout,
    Uint8Array,
    Float32Array,
    Uint16Array,
    Uint32Array,
    Math,
  });
  vm.runInContext(threeSource, context, { filename: 'three.min.js' });
  vm.runInContext(uiCanvasSource, context, { filename: 'vr_ui_canvas.js' });
  vm.runInContext(lensSource, context, { filename: 'vr_lens.js' });
  vm.runInContext(rendererSource, context, { filename: 'webxr_vr.js' });
  const engine = window.WebXRVR;
  engine.init({}, {});
  return { engine, api: engine.__test, THREE: engine.THREE, VRLens: window.VRLens };
}

function closeTo(actual, expected, eps, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, `${msg}: ${actual} vs ${expected}`);
}

function sameQuaternion(got, want, msg) {
  for (const k of ['x', 'y', 'z', 'w']) closeTo(got[k], want[k], 1e-12, `${msg} ${k}`);
}

const FISHEYE_360 = { lens: { kind: 'fisheye', arrangement: '360', fov: 190, circle: 1 } };
const FISHEYE_SBS = { lens: { kind: 'fisheye', arrangement: 'sbs', fov: 190, circle: 0.979 } };

test('neutral is unchanged', () => {
  const { engine, api, THREE, VRLens } = loadEngine();
  engine.setSourceProjection('equirect360');
  const plan = api.spherePlan({ videoWidth: 4096, videoHeight: 2048 });
  assert.ok(VRLens.isNeutral(plan.labels));
  const { ahead, behind } = VRLens.buildSphere(THREE, { labels: plan.labels, windowAspect: plan.windowAspect, radius: 25 });
  const today = new THREE.SphereGeometry(25, 128, 64, Math.PI / 2, Math.PI * 2);
  today.scale(-1, 1, 1);
  for (const geo of [ahead, api.sphereGeometry('equirect360')]) {
    for (const name of ['position', 'uv']) {
      assert.deepEqual(Array.from(geo.attributes[name].array), Array.from(today.attributes[name].array), name);
    }
  }
  assert.equal(behind, null);
  sameQuaternion(api.sphereQuaternion(0, plan.labels), new THREE.Quaternion(), 'identity');
});

test('eye swap', () => {
  const { engine, api } = loadEngine();
  engine.setSourceGeometry({ eye_order: 'rl' });
  const uv = (layout, order) => { const r = api.stereoEyeUv(layout, order); return { L: [...r.L], R: [...r.R] }; };
  assert.deepEqual(uv('sbs', 'rl'), { L: [0.5, 0], R: [0, 0] });
  assert.deepEqual(uv('tb', 'rl'), { L: [0, 0], R: [0, 0.5] });
  assert.deepEqual(uv('sbs', 'lr'), { L: [0, 0], R: [0.5, 0] });
  assert.deepEqual(uv('tb', 'lr'), { L: [0, 0.5], R: [0, 0] });
  assert.deepEqual(uv('sbs'), { L: [0, 0], R: [0.5, 0] }, 'no order is today\'s');
});

test('tilt', () => {
  const { engine, api, THREE, VRLens } = loadEngine();
  engine.setSourceProjection('equirect360');
  engine.setSourceGeometry({ tilt: { pitch: 10, roll: -5 } }, 2);
  const plan = api.spherePlan({ videoWidth: 4096, videoHeight: 2048 });
  const orientation = VRLens.orientation(THREE, plan.labels);
  assert.ok(Math.abs(orientation.w) < 1 - 1e-6, 'the tilt turns the sphere');
  sameQuaternion(api.sphereQuaternion(0, plan.labels), orientation, 'yaw 0');
  const yaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.7);
  sameQuaternion(api.sphereQuaternion(0.7, plan.labels), yaw.multiply(orientation), 'yaw 0.7');
});

test('neutral after labelled', () => {
  const { engine, api, VRLens } = loadEngine();
  const el = { videoWidth: 4096, videoHeight: 2048 };
  engine.setSourceProjection('equirect360');
  engine.setSourceGeometry(FISHEYE_360, 2);
  const labelled = api.spherePlan(el);
  assert.equal(labelled.labels.lens.kind, 'fisheye');
  engine.setSourceGeometry(null);
  const plain = api.spherePlan(el);
  assert.ok(VRLens.isNeutral(plain.labels));
  assert.notEqual(plain.key, labelled.key);
});

test('size unknown', () => {
  const { engine, api, VRLens } = loadEngine();
  engine.setSourceProjection('equirect180');
  engine.setSourceStereo('sbs');
  engine.setSourceGeometry(FISHEYE_SBS, 1);
  const unknown = api.spherePlan({ videoWidth: 0, videoHeight: 0 });
  assert.equal(unknown.windowAspect, 0);
  assert.ok(VRLens.isNeutral(unknown.labels));
  const sized = api.spherePlan({ videoWidth: 2048, videoHeight: 1024 });
  assert.equal(sized.windowAspect, 1);
  assert.equal(sized.labels.lens.kind, 'fisheye');
  assert.notEqual(sized.key, unknown.key);
  // Without the post's eye window the labels stay neutral.
  engine.setSourceGeometry(FISHEYE_SBS);
  assert.ok(VRLens.isNeutral(api.spherePlan({ videoWidth: 2048, videoHeight: 1024 }).labels));
});

test('the eye window is the post\'s own frame, not the element playing', () => {
  const { engine, api } = loadEngine();
  engine.setSourceProjection('equirect180');
  // A Canon 8192x4320 side-by-side post: its 2D copy plays stretched to 1:1.
  engine.setSourceGeometry(FISHEYE_SBS, 4096 / 4320);
  const copy = { videoWidth: 2048, videoHeight: 2048 };
  for (const layout of ['mono', 'sbs']) {
    const plan = api.spherePlan(copy, layout);
    closeTo(plan.windowAspect, 4096 / 4320, 1e-12, layout);
    assert.equal(plan.labels.lens.kind, 'fisheye', layout);
  }
  closeTo(api.spherePlan({ videoWidth: 8192, videoHeight: 4320 }, 'sbs').windowAspect, 4096 / 4320, 1e-12, 'stereo file');
});

test('a neutral sphere keeps its key across frame sizes and slides', () => {
  const { engine, api } = loadEngine();
  engine.setSourceProjection('equirect360');
  engine.setSourceGeometry(null, 2);
  const key = api.spherePlan({ videoWidth: 4096, videoHeight: 2048 }).key;
  assert.equal(api.spherePlan({ videoWidth: 2048, videoHeight: 2048 }).key, key);
  engine.setSourceGeometry(null, 1);
  assert.equal(api.spherePlan({ videoWidth: 1024, videoHeight: 1024 }).key, key);
  engine.setSourceGeometry({ tilt: { pitch: 5, roll: 0 } }, 1.5);
  assert.equal(api.spherePlan({ videoWidth: 3000, videoHeight: 2000 }).key, key, 'a tilt only turns the sphere');
});

test('the per-frame sphere path reuses its plan and pose', () => {
  const { engine, api, THREE, VRLens } = loadEngine();
  const counts = { labels: 0, orientation: 0 };
  for (const name of ['labels', 'orientation']) {
    const real = VRLens[name];
    VRLens[name] = (...args) => { counts[name] += 1; return real(...args); };
  }
  const el = { videoWidth: 4096, videoHeight: 2048 };
  engine.setSourceProjection('equirect360');
  engine.setSourceGeometry(null, 2);
  counts.labels = 0;
  const neutral = api.spherePlan(el);
  assert.equal(api.spherePlan(el), neutral, 'the same plan object');
  assert.equal(counts.labels, 1);
  const q = api.sphereQuaternion(0.3, neutral.labels);
  assert.equal(api.sphereQuaternion(0.3, neutral.labels), q, 'the same pose');
  assert.equal(counts.orientation, 0, 'a neutral sphere skips the orientation');
  // New labels miss the cache: a tilt alone turns the pose.
  engine.setSourceGeometry({ tilt: { pitch: 10, roll: 0 } }, 2);
  counts.labels = 0;
  const tilted = api.spherePlan(el);
  assert.notEqual(tilted, neutral);
  assert.equal(api.spherePlan(el), tilted);
  assert.equal(counts.labels, 1);
  const turned = api.sphereQuaternion(0.3, tilted.labels);
  api.sphereQuaternion(0.3, tilted.labels);
  assert.equal(counts.orientation, 1);
  const want = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.3)
    .multiply(VRLens.orientation(THREE, tilted.labels));
  sameQuaternion(turned, want, 'tilted');
  // A new yaw recomputes the pose.
  assert.notEqual(api.sphereQuaternion(0.4, tilted.labels).y, turned.y);
});

test('pixel aspect', () => {
  const { engine, api } = loadEngine();
  const source = { kind: 'video', element: { videoWidth: 1440, videoHeight: 1080 } };
  assert.equal(api.resolveScreenAspect(source, 'mono'), 4 / 3, 'unlabelled');
  engine.setSourceGeometry({ pixel_aspect: 1.333 });
  closeTo(api.resolveScreenAspect(source, 'mono'), 16 / 9, 0.01, 'measured');
  engine.setSourceAspect(4 / 3);
  closeTo(api.resolveScreenAspect(source, 'mono'), 16 / 9, 0.01, 'host hint');
  engine.setSourceAspect(0);
  engine.setSourceProjection('equirect360');
  assert.equal(api.resolveScreenAspect(source, 'mono'), 4 / 3, 'a sphere keeps the frame');
});

test('pixel_aspect post on the square-pixel copy keeps the master\'s screen shape', () => {
  const { engine, api } = loadEngine();
  engine.setSourceGeometry({ pixel_aspect: 1.333 });
  // The post's stored size is the master's (1440x1080): the host hint.
  engine.setSourceAspect(4 / 3);
  const master = { kind: 'video', element: { videoWidth: 1440, videoHeight: 1080 } };
  const copy = { kind: 'video', element: { videoWidth: 1920, videoHeight: 1080 } };
  closeTo(api.resolveScreenAspect(master, 'mono'), 16 / 9, 0.01, 'master');
  closeTo(api.resolveScreenAspect(copy, 'mono'), 16 / 9, 0.01, 'copy, no double stretch');
});
