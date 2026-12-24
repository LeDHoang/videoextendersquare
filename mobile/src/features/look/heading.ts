const DEG = 180 / Math.PI;

/** A phone's attitude in radians, as expo-sensors and the web give it: turns round z, then x, then y (z points up). */
export type Rotation = { alpha: number; beta: number; gamma: number };

/**
 * Where the back of the phone points, in degrees: `yaw` grows as the phone turns right, `pitch` is 0 at the
 * horizon and 90 straight up. The phone is held upright (the app is portrait); its roll does not matter.
 */
export function heading({ alpha, beta, gamma }: Rotation): { yaw: number; pitch: number } {
  const [sa, ca, sb, cb, sg, cg] = [alpha, beta, gamma].flatMap((angle) => [Math.sin(angle), Math.cos(angle)]);
  // The world directions the phone's back and its top edge point to: columns of Rz(alpha) Rx(beta) Ry(gamma).
  const back = [-(ca * sg + sa * sb * cg), -(sa * sg - ca * sb * cg), -(cb * cg)];
  const top = [-sa * cb, ca * cb, sb];
  const sinPitch = Math.min(1, Math.max(-1, back[2]));
  const cosPitch = Math.sqrt(1 - sinPitch * sinPitch);
  // Looking straight down or up, the back has no direction on the horizon; the top edge has.
  const east = back[0] * cosPitch - top[0] * sinPitch;
  const north = back[1] * cosPitch - top[1] * sinPitch;
  return { yaw: Math.atan2(east, north) * DEG, pitch: Math.asin(sinPitch) * DEG };
}
