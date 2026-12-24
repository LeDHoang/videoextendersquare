import { webAsset } from './build';
import LookGeometry from './geometry';

// As a page loads them: scripts that each set a global.
for (const name of ['vr_lens.js', 'three.min.js']) new Function('module', webAsset(name)).call(globalThis);
const { VRLens, THREE } = globalThis as unknown as Record<'VRLens' | 'THREE', any>;

const posts: [string, object | null, string, number][] = [
  ['a 180° post', null, 'equirect180', 1],
  ['a 360° post', null, 'equirect360', 2],
  ['a tilted post', { tilt: { pitch: 12, roll: -7 } }, 'equirect360', 2],
  ['a cube map', { lens: { kind: 'eac' } }, 'equirect360', 1.5],
  ['one fisheye lens', { lens: { kind: 'fisheye', arrangement: 'mono', fov: 190, circle: 0.98 } }, 'equirect180', 1],
  ['two fisheye eyes', { lens: { kind: 'fisheye', arrangement: 'sbs', fov: 190, circle: 1 } }, 'equirect180', 1],
  ['two lenses back to back', { lens: { kind: 'fisheye', arrangement: '360', fov: 200, circle: 1, top: true } }, 'equirect360', 2],
];

const numbers = (values: ArrayLike<number>) => Array.from(values, (value) => Math.round(value * 1e5) / 1e5 + 0);

test.each(posts)('%s gets the same sphere as with three.js', (_name, geometry, projection, windowAspect) => {
  const labels = VRLens.labels(geometry, projection, 'mono');
  const ours = VRLens.buildSphere(LookGeometry, { labels, windowAspect, radius: 1 });
  const theirs = VRLens.buildSphere(THREE, { labels, windowAspect, radius: 1 });
  expect(!!ours.behind).toBe(!!theirs.behind);
  for (const part of ['ahead', 'behind']) {
    if (!theirs[part]) continue;
    for (const name of ['position', 'uv', 'color']) {
      const attribute = theirs[part].attributes[name];
      if (attribute) expect(numbers(ours[part].attributes[name].array)).toEqual(numbers(attribute.array));
      else expect(ours[part].attributes[name]).toBeUndefined();
    }
    expect(Array.from(ours[part].index)).toEqual(Array.from(theirs[part].index.array));
  }
  const { x, y, z, w } = VRLens.orientation(LookGeometry, labels);
  const turn = VRLens.orientation(THREE, labels);
  expect(numbers([x, y, z, w])).toEqual(numbers([turn.x, turn.y, turn.z, turn.w]));
});
