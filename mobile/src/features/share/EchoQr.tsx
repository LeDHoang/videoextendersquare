import { create } from 'qrcode';
import { View } from 'react-native';
import Svg, { Path, Rect } from 'react-native-svg';

import { EchoMark } from '@/icons';
import { DarkIsland } from '@/theme';

// The ECHO QR code of the site (web/src/utils/echoQr.js): the same cut corners, eyes and mark. It has its own paper in
// both themes, because a scanner needs dark on light.
const INK = '#101214';
const RED = '#c2250e';
const PAPER = '#f4f1ea';
const QUIET = 4;
/** The window for the mark, in modules. Error correction M covers it. */
const HOLE = 7;

/** A square with its corners cut by `c`. */
function bevel(x: number, y: number, s: number, c: number): string {
  const r = (value: number) => Math.round(value * 1000) / 1000;
  return `M${r(x + c)} ${r(y)}H${r(x + s - c)}L${r(x + s)} ${r(y + c)}V${r(y + s - c)}L${r(x + s - c)} ${r(y + s)}H${r(x + c)}L${r(x)} ${r(y + s - c)}V${r(y + c)}Z`;
}

export function EchoQr({ link, size, label }: { link: string; size: number; label: string }) {
  const { modules } = create(link, { errorCorrectionLevel: 'M' });
  const n = modules.size;
  const side = n + QUIET * 2;
  const hole = (n - HOLE) / 2;
  const isEye = (x: number, y: number) => (x < 7 && y < 7) || (x >= n - 7 && y < 7) || (x < 7 && y >= n - 7);
  const isHole = (x: number, y: number) => x >= hole && x < hole + HOLE && y >= hole && y < hole + HOLE;
  let dots = '';
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if (modules.get(y, x) && !isEye(x, y) && !isHole(x, y)) dots += bevel(x + QUIET + 0.04, y + QUIET + 0.04, 0.92, 0.14);
    }
  }
  const eyes = [[QUIET, QUIET], [n - 7 + QUIET, QUIET], [QUIET, n - 7 + QUIET]] as const;
  const mark = hole + QUIET + 0.3;
  const unit = size / side;
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={label} style={{ width: size, height: size }}>
      <Svg width={size} height={size} viewBox={`0 0 ${side} ${side}`}>
        <Rect width={side} height={side} fill={PAPER} />
        <Path d={dots} fill={INK} />
        <Path d={eyes.map(([x, y]) => bevel(x, y, 7, 1.6) + bevel(x + 1, y + 1, 5, 1)).join('')} fill={INK} fillRule="evenodd" />
        <Path d={eyes.map(([x, y]) => bevel(x + 2, y + 2, 3, 0.8)).join('')} fill={RED} />
        <Path d={bevel(mark, mark, 6.4, 1.4)} fill={INK} />
      </Svg>
      <View style={{ position: 'absolute', left: mark * unit, top: mark * unit, width: 6.4 * unit, height: 6.4 * unit, alignItems: 'center', justifyContent: 'center' }}>
        <DarkIsland>
          <EchoMark size={5.2 * unit} />
        </DarkIsland>
      </View>
    </View>
  );
}
