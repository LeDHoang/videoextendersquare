/**
 * ECHO VR Lens — geometry labels to texture coordinates.
 *
 * Pure maths, no DOM and no engine state. A post's geometry labels
 * (server/social/geometry.py) say how its frame was shot: fisheye circles,
 * a back-to-back 360 pair, a YouTube EAC cubemap, a tilt. The server bake
 * (server/fisheye.py, server/stage_convert.py) remaps such frames with
 * ffmpeg's v360; this module finds, for a direction on the player's sphere,
 * the point of the source frame that bake would put there.
 *
 * Sphere frame: -Z ahead, +X right, +Y up. Texture coordinates are in one
 * eye's window of the frame, 0..1, v = 1 the top row (CanvasTexture flipY).
 * Checked against the bake in tests/fixtures/lens_uv_vectors.json.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VRLens = factory();
  }
})(typeof window !== 'undefined' ? window : this, function () {
  'use strict';

  // Degrees either side of a back-to-back pair's seam over which its lenses blend.
  const SEAM_BLEND = 4;
  // v360 roll that sets upright a back-to-back pair whose circles sit at the top of their halves.
  const ROLL_TOP = -90;
  // arrangement -> [fov, circle] the bake takes when a label leaves them out.
  const FISHEYE_DEFAULTS = { sbs: [190, 0.979], tb: [190, 1.021], mono: [180, 1], 360: [190, 1] };
  const DEG = Math.PI / 180;

  // EAC cells, 3 x 2 as ffmpeg's default eac layout: [column, row, face
  // centre, face right, face up]. The bottom row lies turned a quarter.
  const EAC_FACES = [
    [0, 0, [-1, 0, 0], [0, 0, -1], [0, 1, 0]], // left
    [1, 0, [0, 0, -1], [1, 0, 0], [0, 1, 0]], // front
    [2, 0, [1, 0, 0], [0, 0, 1], [0, 1, 0]], // right
    [0, 1, [0, -1, 0], [0, 0, 1], [1, 0, 0]], // down
    [1, 1, [0, 0, 1], [0, 1, 0], [1, 0, 0]], // back
    [2, 1, [0, 1, 0], [0, 0, -1], [1, 0, 0]], // up
  ];

  function dot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  }

  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  function labels(geometry, projection, layout) {
    const g = geometry || {};
    const tilt = g.tilt || {};
    let lens = null;
    if (g.lens && g.lens.kind === 'eac') {
      lens = { kind: 'eac' };
    } else if (g.lens && g.lens.kind === 'fisheye') {
      const defaults = FISHEYE_DEFAULTS[g.lens.arrangement];
      lens = {
        kind: 'fisheye',
        fov: g.lens.fov != null ? g.lens.fov : defaults[0],
        circle: g.lens.circle != null ? g.lens.circle : defaults[1],
        arrangement: g.lens.arrangement,
        top: !!g.lens.top,
      };
    }
    let eyeOrder = g.eye_order === 'rl' ? 'rl' : 'lr';
    // The optics swap side-by-side fisheye eyes: the right circle is the left eye.
    if (lens && lens.kind === 'fisheye' && lens.arrangement === 'sbs') {
      eyeOrder = eyeOrder === 'lr' ? 'rl' : 'lr';
    }
    return {
      projection,
      layout,
      eyeOrder,
      pixelAspect: g.pixel_aspect || 1,
      tilt: { pitch: tilt.pitch || 0, roll: tilt.roll || 0 },
      lens,
    };
  }

  function isNeutral(L) {
    return !L.lens && L.eyeOrder === 'lr' && L.pixelAspect === 1 && !L.tilt.pitch && !L.tilt.roll;
  }

  // The circle in the eye window, in units of the window height (width A,
  // y down): centre and the radius at fov / 2, per fisheye._geometry and
  // fisheye._pair_crops.
  function circleOf(lens, A, behind) {
    const c = lens.circle;
    if (lens.arrangement === 'sbs') return { x: A / 2, y: 0.5, r: (c * A) / 2 };
    if (lens.arrangement === 'tb') return { x: A / 2, y: 0.5, r: c / 2 };
    if (lens.arrangement === 'mono') return { x: A / 2, y: 0.5, r: (c * Math.min(A, 1)) / 2 };
    // A back-to-back pair: side by side in a wide frame, else stacked. Its
    // fov spans the square crop round each circle, which the frame may clip.
    if (A > 1) {
      const half = A / 2;
      return { x: half / 2 + (behind ? half : 0), y: lens.top ? half / 2 : 0.5, r: Math.min(c * half, 1) / 2 };
    }
    return { x: A / 2, y: behind ? 0.75 : 0.25, r: Math.min(c / 2, A) / 2 };
  }

  // Equidistant fisheye, as v360's fisheye input: distance from the circle's
  // centre grows with the angle from the lens axis.
  function fisheyeUv(x, y, z, lens, A, behind) {
    if (behind) {
      // The bake turns the second lens to face behind (v360 yaw=180).
      x = -x;
      z = -z;
    }
    const k = Math.acos(clamp(-z, -1, 1)) / ((lens.fov / 2) * DEG);
    const h = Math.hypot(x, y);
    const c = circleOf(lens, A, behind);
    const dx = h > 0 ? (k * c.r * x) / h : 0;
    const dy = h > 0 ? (k * c.r * y) / h : 0;
    return { u: (c.x + dx) / A, v: 1 - c.y + dy };
  }

  // ffmpeg's xyz_to_eac without its 2 px pad: the face the direction meets,
  // then the equi-angular warp across it.
  function eacUv(d) {
    let face = EAC_FACES[0];
    let along = -Infinity;
    for (const f of EAC_FACES) {
      const k = dot(d, f[2]);
      if (k > along) {
        along = k;
        face = f;
      }
    }
    const fu = 0.5 + (2 / Math.PI) * Math.atan(dot(d, face[3]) / along);
    const fv = 0.5 + (2 / Math.PI) * Math.atan(dot(d, face[4]) / along);
    return { u: (face[0] + fu) / 3, v: (1 - face[1] + fv) / 2 };
  }

  function directionToUv(dir, L, windowAspect, lens) {
    const n = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const x = dir[0] / n;
    const y = dir[1] / n;
    const z = dir[2] / n;
    if (L.lens && L.lens.kind === 'eac') return eacUv([x, y, z]);
    if (L.lens) return fisheyeUv(x, y, z, L.lens, windowAspect, lens === 'behind');
    const span = L.projection === 'equirect180' ? Math.PI : 2 * Math.PI;
    return { u: 0.5 + Math.atan2(x, -z) / span, v: 0.5 + Math.asin(clamp(y, -1, 1)) / Math.PI };
  }

  // The turn from the source picture to the sphere, as the bake's v360
  // passes apply it: ROLL_TOP first, then the level pitch / roll (rorder rpy).
  function orientation(THREE, L) {
    const axis = (x, y, z, degrees) => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(x, y, z), degrees * DEG);
    const top = L.lens && L.lens.kind === 'fisheye' && L.lens.arrangement === '360' && L.lens.top;
    return axis(1, 0, 0, -L.tilt.pitch)
      .multiply(axis(0, 0, 1, L.tilt.roll))
      .multiply(axis(0, 0, 1, top ? ROLL_TOP : 0));
  }

  // Weight of the lens ahead in a back-to-back pair's blend, as fisheye._seam_mask.
  function seamWeight(dir, L) {
    const theta = Math.acos(clamp(-dir[2] / (Math.hypot(dir[0], dir[1], dir[2]) || 1), -1, 1)) / DEG;
    const blend = Math.min(SEAM_BLEND, L.lens.fov / 2 - 90);
    if (blend <= 0) return theta < 90 ? 1 : 0;
    return clamp(0.5 + (90 - theta) / (2 * blend), 0, 1);
  }

  return { SEAM_BLEND, ROLL_TOP, labels, isNeutral, directionToUv, orientation, seamWeight };
});
