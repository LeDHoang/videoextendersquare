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
  const fisheye = VRLens.labels({ lens: { kind: 'fisheye', arrangement: 'tb', fov: 190, circle: 1.021 } }, 'equirect180', 'tb').lens;
  assert.equal(fisheye.fov, 190);
  assert.equal(fisheye.circle, 1.021);
  assert.equal(fisheye.top, false);
  // The server fills fov and circle; a lens without them draws neutral.
  for (const lens of [{ kind: 'fisheye', arrangement: 'tb' }, { kind: 'fisheye', arrangement: 'sbs', fov: 190 },
    { kind: 'fisheye', arrangement: '360', circle: 1 }]) {
    const L = VRLens.labels({ lens }, 'equirect180', lens.arrangement);
    assert.equal(L.lens, null, JSON.stringify(lens));
    assert.equal(L.eyeOrder, 'lr', JSON.stringify(lens));
    assert.equal(VRLens.isNeutral(L), true, JSON.stringify(lens));
  }
});

test('fisheye eye order', () => {
  const stereo = cases.filter((c) => c.eye_out);
  assert.equal(stereo.length, 3);
  for (const c of stereo) {
    const want = c.eye_out === 'R' ? 'rl' : 'lr';
    assert.equal(VRLens.labels(c.geometry, c.projection, c.layout).eyeOrder, want, c.name);
    const flipped = VRLens.labels({ ...c.geometry, eye_order: 'rl' }, c.projection, c.layout).eyeOrder;
    assert.equal(flipped, want === 'rl' ? 'lr' : 'rl', c.name);
  }
});

test('seam', () => {
  const L = VRLens.labels({ lens: { kind: 'fisheye', arrangement: '360', fov: 190, circle: 1 } }, 'equirect360', 'mono');
  const at = (theta) => VRLens.seamWeight([Math.sin(theta * RAD), 0, -Math.cos(theta * RAD)], L);
  assert.ok(Math.abs(at(86) - 1) < 1e-9);
  assert.ok(Math.abs(at(90) - 0.5) < 1e-9);
  assert.ok(Math.abs(at(94)) < 1e-9);
  const hard = VRLens.labels({ lens: { kind: 'fisheye', arrangement: '360', fov: 180, circle: 1 } }, 'equirect360', 'mono');
  assert.equal(VRLens.seamWeight([Math.sin(89 * RAD), 0, -Math.cos(89 * RAD)], hard), 1);
  assert.equal(VRLens.seamWeight([Math.sin(91 * RAD), 0, -Math.cos(91 * RAD)], hard), 0);
});

const RADIUS = 25;

// The player's sphere before VRLens: webxr_vr.js sphereGeometry(projection).
function todaySphere(projection) {
  const half = projection === 'equirect180';
  const geo = new THREE.SphereGeometry(RADIUS, half ? 64 : 128, 64, half ? Math.PI : Math.PI / 2, half ? Math.PI : Math.PI * 2);
  geo.scale(-1, 1, 1);
  return geo;
}

function build(geometry, projection, layout, windowAspect) {
  const labels = VRLens.labels(geometry, projection, layout);
  return VRLens.buildSphere(THREE, { labels, windowAspect, radius: RADIUS });
}

function assertSameGeometry(got, want, what) {
  for (const name of ['position', 'uv']) {
    assert.deepEqual(Array.from(got.attributes[name].array), Array.from(want.attributes[name].array), `${what}: ${name}`);
  }
}

// Each vertex as [x, y, z] and its [u, v].
function vertices(geo) {
  const p = geo.attributes.position;
  const t = geo.attributes.uv;
  const out = [];
  for (let i = 0; i < p.count; i += 1) out.push({ p: [p.getX(i), p.getY(i), p.getZ(i)], uv: [t.getX(i), t.getY(i)] });
  return out;
}

// Degrees from straight ahead (-Z).
function offAxis(p) {
  return Math.acos(Math.max(-1, Math.min(1, -p[2] / Math.hypot(...p)))) / RAD;
}

// Sum over triangles of normal . centroid: < 0 when the triangles face the centre.
function facing(geo) {
  const p = geo.attributes.position;
  const index = geo.index ? Array.from(geo.index.array) : [...Array(p.count).keys()];
  let sum = 0;
  for (let i = 0; i < index.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => new THREE.Vector3().fromBufferAttribute(p, index[i + k]));
    const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
    sum += n.dot(a.add(b).add(c));
  }
  return sum;
}

test('neutral sphere is today\'s', () => {
  for (const projection of ['equirect180', 'equirect360']) {
    const { ahead, behind } = build(null, projection, 'mono', 1);
    assertSameGeometry(ahead, todaySphere(projection), projection);
    assert.equal(behind, null);
  }
});

test('sphere uvs come from the mesh-local direction', () => {
  // On the neutral sphere three.js's own uv must agree with directionToUv of
  // the flipped position, away from the poles and the 360 seam.
  for (const projection of ['equirect180', 'equirect360']) {
    const L = VRLens.labels(null, projection, 'mono');
    for (const { p, uv } of vertices(todaySphere(projection))) {
      if (Math.abs(p[1]) > 0.99 * RADIUS || uv[0] < 0.01 || uv[0] > 0.99) continue;
      const { u, v } = VRLens.directionToUv(p, L, 1);
      assert.ok(Math.abs(u - uv[0]) < 1e-5 && Math.abs(v - uv[1]) < 1e-5, `${projection} ${p}: ${uv} vs ${u}, ${v}`);
    }
  }
});

test('fisheye uvs stay in the circle', () => {
  const c = cases.find((k) => k.name === 'fisheye-sbs');
  const A = c.window_aspect;
  const { ahead, behind } = build(c.geometry, c.projection, c.layout, A);
  assert.equal(behind, null);
  assert.deepEqual(Array.from(ahead.attributes.position.array), Array.from(todaySphere(c.projection).attributes.position.array));
  const r = (c.geometry.lens.circle * A) / 2;
  for (const { p, uv } of vertices(ahead)) {
    assert.ok(Number.isFinite(uv[0]) && Number.isFinite(uv[1]), `${p}`);
    if (offAxis(p) > 90) continue;
    assert.ok(Math.hypot((uv[0] - 0.5) * A, uv[1] - 0.5) <= r + 0.001, `${p}: ${uv}`);
  }
  // Mirror check: a point to the right of ahead lands right of the centre.
  const right = vertices(ahead).find(({ p }) => p[0] > 0.5 * RADIUS && Math.abs(p[1]) < 0.1 * RADIUS);
  assert.ok(right.uv[0] > 0.5, `${right.p}: ${right.uv}`);
});

test('b2b alpha', () => {
  const c = cases.find((k) => k.name === 'b2b-sbs');
  const { ahead, behind } = build(c.geometry, c.projection, c.layout, c.window_aspect);
  assert.ok(behind);
  assert.equal(behind.attributes.color, undefined);
  const color = ahead.attributes.color;
  assert.equal(color.itemSize, 4);
  const all = vertices(ahead).map((v, i) => ({ ...v, theta: offAxis(v.p), alpha: color.getW(i) }));
  const nearest = (theta) => all.reduce((best, v) => (Math.abs(v.theta - theta) < Math.abs(best.theta - theta) ? v : best));
  assert.equal(nearest(0).alpha, 1);
  assert.equal(nearest(180).alpha, 0);
  // Both lenses sample their own side: the behind lens's straight-behind
  // vertex lands on its circle's centre.
  const back = vertices(behind).reduce((best, v) => (offAxis(v.p) > offAxis(best.p) ? v : best));
  const want = VRLens.directionToUv([0, 0, 1], VRLens.labels(c.geometry, c.projection, c.layout), c.window_aspect, 'behind');
  assert.ok(Math.abs(back.uv[0] - want.u) < 1e-3 && Math.abs(back.uv[1] - want.v) < 1e-3, `${back.uv}`);
  for (const geo of [ahead, behind]) assert.ok(facing(geo) < 0 === facing(todaySphere('equirect360')) < 0);
});

test('eac covers six faces', () => {
  const c = cases.find((k) => k.name === 'eac');
  const { ahead, behind } = build(c.geometry, c.projection, c.layout, c.window_aspect);
  assert.equal(behind, null);
  const all = vertices(ahead);
  for (const { p, uv } of all) {
    assert.ok(Number.isFinite(uv[0]) && uv[0] >= 0 && uv[0] <= 1 && uv[1] >= 0 && uv[1] <= 1, `${p}: ${uv}`);
    assert.ok(Math.abs(Math.hypot(...p) - RADIUS) < 1e-3, `${p} off the sphere`);
    // Clear of a face edge each vertex keeps the fixture-checked mapping.
    const [first, second] = p.map(Math.abs).sort((a, b) => b - a);
    if (first - second < 0.05 * RADIUS) continue;
    const { u, v } = VRLens.directionToUv(p, VRLens.labels(c.geometry, c.projection, c.layout), c.window_aspect);
    assert.ok(Math.abs(u - uv[0]) < 1e-5 && Math.abs(v - uv[1]) < 1e-5, `${p}: ${uv} vs ${u}, ${v}`);
  }
  // Face centres: the six axis directions.
  const centres = all
    .filter(({ p }) => p.filter((x) => Math.abs(x) > RADIUS - 1e-3).length === 1)
    .map(({ uv }) => `${uv[0].toFixed(4)},${uv[1].toFixed(4)}`);
  const cells = [];
  for (const u of [1 / 6, 1 / 2, 5 / 6]) for (const v of [0.25, 0.75]) cells.push(`${u.toFixed(4)},${v.toFixed(4)}`);
  assert.deepEqual([...new Set(centres)].sort(), cells.sort());
  assert.equal(centres.length, 6);
  // No triangle spans two cells: all three corners lie in the cell of its centroid.
  const index = Array.from(ahead.index.array);
  const t = ahead.attributes.uv;
  for (let i = 0; i < index.length; i += 3) {
    const uvs = [0, 1, 2].map((k) => [t.getX(index[i + k]), t.getY(index[i + k])]);
    const col = Math.floor(((uvs[0][0] + uvs[1][0] + uvs[2][0]) / 3) * 3);
    const row = Math.floor(((uvs[0][1] + uvs[1][1] + uvs[2][1]) / 3) * 2);
    for (const [u, v] of uvs) {
      const inside = u >= col / 3 - 1e-6 && u <= (col + 1) / 3 + 1e-6 && v >= row / 2 - 1e-6 && v <= (row + 1) / 2 + 1e-6;
      assert.ok(inside, `triangle ${i / 3}: ${JSON.stringify(uvs)}`);
    }
  }
  assert.ok(facing(ahead) < 0 === facing(todaySphere('equirect360')) < 0);
});

test('unknown size stays neutral', () => {
  for (const name of ['fisheye-sbs', 'b2b-sbs', 'eac']) {
    const c = cases.find((k) => k.name === name);
    const { ahead, behind } = build(c.geometry, c.projection, c.layout, 0);
    assertSameGeometry(ahead, todaySphere(c.projection), name);
    assert.equal(behind, null);
  }
});

test('uvs stay in the eye window', () => {
  const { ahead } = build({ lens: { kind: 'fisheye', arrangement: 'tb', fov: 190, circle: 1.2 } }, 'equirect180', 'tb', 1);
  for (const { p, uv } of vertices(ahead)) {
    assert.ok(uv[0] >= 0 && uv[0] <= 1 && uv[1] >= 0 && uv[1] <= 1, `${p}: ${uv}`);
  }
});
