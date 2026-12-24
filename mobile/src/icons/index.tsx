import Svg, { ClipPath, Defs, G, Mask, Path, Polygon, Rect } from 'react-native-svg';
import { useTheme, type ColorName } from '@/theme';
import { art, type IconName, type Layer, type Tone } from './art';

export type { IconName } from './art';

// Decoration for a screen reader: the control or the text beside an icon says what it means.
const hidden = { 'aria-hidden': true, focusable: false, pointerEvents: 'none' } as const;

type IconProps = {
  name: IconName;
  size?: number;
  /** The ink lines. */
  color?: ColorName;
  /** The second tone. Pass the same name as `color` for a one-tone icon, e.g. on a vermilion button. */
  accent?: ColorName;
  /** Switched on: a liked heart or a saved bookmark fills with vermilion; other icons turn vermilion. */
  active?: boolean;
};

export function Icon({ name, size = 24, color = 'ink', accent = 'accent', active = false }: IconProps) {
  const { color: palette } = useTheme();
  const { box, layers }: { box?: string; layers: Layer[] } = art[name];
  const fills = active && layers.some((layer) => layer.edge);

  const paint = (tone: Tone | undefined, use: 'fill' | 'stroke') => {
    if (!tone) return 'none';
    if (tone === 'cut') return palette.bg;
    if (fills) return palette[tone === 'line' && use === 'fill' ? 'accent' : 'onAccent'];
    if (active) return palette.accent;
    return palette[tone === 'spot' ? accent : color];
  };

  return (
    <Svg {...hidden} width={size} height={size} viewBox={box ?? '0 0 24 24'}>
      {layers.map((layer, index) => (
        <Path
          key={index}
          d={layer.d}
          fill={fills && layer.edge ? palette.accent : paint(layer.fill, 'fill')}
          stroke={fills && layer.edge ? palette.accent : paint(layer.stroke, 'stroke')}
          strokeWidth={layer.width}
          strokeLinejoin={layer.join ? 'bevel' : undefined}
          strokeLinecap={layer.square ? 'square' : undefined}
          strokeDasharray={layer.dash}
          opacity={layer.opacity}
        />
      ))}
    </Svg>
  );
}

const TOP = '9,4 39,4 43,8 24,25 5,8';
const BOTTOM = '9,44 39,44 43,40 24,23 5,40';
const EYE = '12,24 18,17.5 30,17.5 36,24 30,30.5 18,30.5';
const echo = (scale: number) => `translate(${24 * (1 - scale)} ${24 * (1 - scale)}) scale(${scale})`;

/** The "Echo Glass" mark, from web/public/logo-echo-glass.svg. Small sizes drop the inner echoes, as the site does. */
export function EchoMark({ size = 48 }: { size?: number }) {
  const { color } = useTheme();
  const small = size < 24;
  return (
    <Svg {...hidden} width={size} height={size} viewBox="0 0 48 48" fill="none">
      <Defs>
        <Mask id="cut" maskUnits="userSpaceOnUse" x="0" y="0" width="48" height="48">
          <Rect width="48" height="48" fill="#fff" />
          <Polygon points={EYE} fill="#000" stroke="#000" strokeWidth={3.2} strokeLinejoin="bevel" />
        </Mask>
        <ClipPath id="lens">
          <Polygon points={EYE} />
        </ClipPath>
      </Defs>
      <G mask="url(#cut)" stroke={color.ink} strokeLinejoin="bevel">
        <Polygon points={TOP} strokeWidth={small ? 4.6 : 3.4} />
        <Polygon points={BOTTOM} strokeWidth={small ? 4.6 : 3.4} />
        {small ? null : (
          <>
            <G opacity={0.5} transform={echo(0.68)} strokeWidth={2.647}>
              <Polygon points={TOP} />
              <Polygon points={BOTTOM} />
            </G>
            <G opacity={0.28} transform={echo(0.44)} strokeWidth={2.955}>
              <Polygon points={TOP} />
              <Polygon points={BOTTOM} />
            </G>
          </>
        )}
      </G>
      <Polygon points={EYE} fill={color.ink} />
      <G clipPath="url(#lens)">
        <Polygon points="24,17.5 30.5,24 24,30.5 17.5,24" fill={color.accent} />
        <Polygon points="24,21 27,24 24,27 21,24" fill={color.carbon} />
        {small ? null : <Rect x="25.4" y="20.4" width="1.6" height="1.6" fill={color.onCarbon} />}
      </G>
    </Svg>
  );
}
