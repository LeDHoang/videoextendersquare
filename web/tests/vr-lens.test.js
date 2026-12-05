import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const threeSource = readFileSync(new URL('../../ui/assets/three.min.js', import.meta.url), 'utf8');
const lensSource = readFileSync(new URL('../../ui/assets/vr_lens.js', import.meta.url), 'utf8');
const { cases } = JSON.parse(readFileSync(new URL('../../tests/fixtures/lens_uv_vectors.json', import.meta.url), 'utf8'));

// three.js and VRLens as the page loads them: plain scripts on a window.
function load() {
  const window = {};
  const context = vm.createContext({ window, self: window, console, Math, Float32Array, Uint16Array, Uint32Array });
  vm.runInContext(threeSource, context, { filename: 'three.min.js' });
  vm.runInContext(lensSource, context, { filename: 'vr_lens.js' });
  return { THREE: window.THREE, VRLens: window.VRLens };
}

const { THREE, VRLens } = load();
const RAD = Math.PI / 180;
const TOLERANCE = 0.004;

// Direction of an output lon/lat, degrees, in the sphere frame: -Z ahead, +X right, +Y up.
function direction(lon, lat) {
  return [Math.cos(lat * RAD) * Math.sin(lon * RAD), Math.sin(lat * RAD), -Math.cos(lat * RAD) * Math.cos(lon * RAD)];
}

test('fixture: every case', () => {
  for (const c of cases) {
    const L = VRLens.labels(c.geometry, c.projection, c.layout);
    const inverse = VRLens.orientation(THREE, L).clone().invert();
    for (const p of c.points) {
      const d = new THREE.Vector3(...direction(p.lon, p.lat)).applyQuaternion(inverse);
      const { u, v } = VRLens.directionToUv([d.x, d.y, d.z], L, c.window_aspect, p.lens);
      const where = `${c.name} lon ${p.lon} lat ${p.lat} (${p.lens}): want ${p.u}, ${p.v}; got ${u.toFixed(4)}, ${v.toFixed(4)}`;
      assert.ok(Math.abs(u - p.u) <= TOLERANCE && Math.abs(v - p.v) <= TOLERANCE, where);
    }
  }
});

test('neutral equirect', () => {
  const uv = (projection, lon) => VRLens.directionToUv(direction(lon, 0), VRLens.labels(null, projection, 'mono'), 1);
  for (const projection of ['equirect180', 'equirect360']) {
    const { u, v } = uv(projection, 0);
    assert.ok(Math.abs(u - 0.5) < 1e-9 && Math.abs(v - 0.5) < 1e-9, projection);
  }
  assert.ok(Math.abs(uv('equirect360', 90).u - 0.75) < 1e-9);
  assert.ok(Math.abs(uv('equirect180', 45).u - 0.75) < 1e-9);
});

test('labels fill defaults', () => {
  const L = VRLens.labels(null, 'equirect360', 'mono');
  assert.equal(VRLens.isNeutral(L), true);
  assert.equal(L.eyeOrder, 'lr');
  assert.equal(L.pixelAspect, 1);
  assert.equal(L.tilt.pitch, 0);
  assert.equal(L.tilt.roll, 0);
  assert.equal(L.lens, null);
  assert.equal(VRLens.isNeutral(VRLens.labels({ tilt: { pitch: 10, roll: 0 } }, 'equirect360', 'mono')), false);
  const fisheye = VRLens.labels({ lens: { kind: 'fisheye', arrangement: 'tb' } }, 'equirect180', 'tb').lens;
  assert.equal(fisheye.fov, 190);
  assert.equal(fisheye.circle, 1.021);
  assert.equal(fisheye.top, false);
});

test('fisheye eye order', () => {
  const stereo = cases.filter((c) => c.eye_out);
  assert.equal(stereo.length, 2);
  for (const c of stereo) {
    const want = c.eye_out === 'R' ? 'rl' : 'lr';
    assert.equal(VRLens.labels(c.geometry, c.projection, c.layout).eyeOrder, want, c.name);
    const flipped = VRLens.labels({ ...c.geometry, eye_order: 'rl' }, c.projection, c.layout).eyeOrder;
    assert.equal(flipped, want === 'rl' ? 'lr' : 'rl', c.name);
  }
});

test('seam', () => {
  const L = VRLens.labels({ lens: { kind: 'fisheye', arrangement: '360', fov: 190 } }, 'equirect360', 'mono');
  const at = (theta) => VRLens.seamWeight([Math.sin(theta * RAD), 0, -Math.cos(theta * RAD)], L);
  assert.ok(Math.abs(at(86) - 1) < 1e-9);
  assert.ok(Math.abs(at(90) - 0.5) < 1e-9);
  assert.ok(Math.abs(at(94)) < 1e-9);
  const hard = VRLens.labels({ lens: { kind: 'fisheye', arrangement: '360', fov: 180 } }, 'equirect360', 'mono');
  assert.equal(VRLens.seamWeight([Math.sin(89 * RAD), 0, -Math.cos(89 * RAD)], hard), 1);
  assert.equal(VRLens.seamWeight([Math.sin(91 * RAD), 0, -Math.cos(91 * RAD)], hard), 0);
});
