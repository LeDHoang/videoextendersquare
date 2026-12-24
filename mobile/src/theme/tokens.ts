import { Fraunces_600SemiBold } from '@expo-google-fonts/fraunces/600SemiBold';
import { Fraunces_700Bold_Italic } from '@expo-google-fonts/fraunces/700Bold_Italic';
import { Fraunces_900Black } from '@expo-google-fonts/fraunces/900Black';
import { IBMPlexMono_500Medium } from '@expo-google-fonts/ibm-plex-mono/500Medium';
import { IBMPlexMono_600SemiBold } from '@expo-google-fonts/ibm-plex-mono/600SemiBold';
import { InstrumentSans_400Regular } from '@expo-google-fonts/instrument-sans/400Regular';
import { InstrumentSans_600SemiBold } from '@expo-google-fonts/instrument-sans/600SemiBold';
import { InstrumentSans_700Bold } from '@expo-google-fonts/instrument-sans/700Bold';
import { Easing } from 'react-native-reanimated';
import type { TextStyle } from 'react-native';

export type Scheme = 'light' | 'dark';

// Colours are the web's current theme (web/src/styles/tokens.css): `light` is the `:root:root`
// block, `dark` the `[data-theme='dark']` block. tokens.test.ts compares them.
const light = {
  bg: '#f2ede3',
  surface: '#faf7f0',
  surface2: '#ebe5d8',
  surface3: '#e0d8c7',
  /** Fill of a pressed row or plain key. */
  pressed: '#e6dfd0',
  /** Dims the page behind a sheet or dialog. */
  overlay: 'rgba(23, 20, 15, 0.55)',

  rule: '#d3cab8',
  /** The ink line around keys and fields, and the masthead's double rule. */
  ruleStrong: '#17140f',
  ruleSubtle: 'rgba(23, 20, 15, 0.08)',

  ink: '#17140f',
  ink2: '#45403a',
  ink3: '#5c554c',

  /** Vermilion, the one spot colour: actions, active states, the second tone of the icons. */
  accent: '#c2250e',
  accentPressed: '#a81f0b',
  accentDim: 'rgba(200, 39, 15, 0.09)',
  accentBorder: 'rgba(200, 39, 15, 0.4)',
  onAccent: '#faf7f0',

  /** Proof-yellow highlighter for "new" moments, always with `onSpot` on top. */
  spot: '#f3d34a',
  spotSoft: '#f8e7a0',
  onSpot: '#17140f',

  /** Type and chips that sit on photographs and video. */
  onMedia: '#ffffff',
  mediaScrim: 'rgba(12, 10, 8, 0.72)',
  /** Black that stays black in both themes, behind media. */
  carbon: '#0c0b09',
  onCarbon: '#f5f1e8',

  success: '#146638',
  successDim: 'rgba(23, 112, 63, 0.1)',
  warn: '#7a5200',
  warnDim: 'rgba(243, 211, 74, 0.32)',
  danger: '#be123c',
  dangerPressed: '#9f1239',
  dangerDim: 'rgba(190, 18, 60, 0.08)',
  dangerBorder: 'rgba(190, 18, 60, 0.4)',
  onDanger: '#ffffff',
};

export type Palette = typeof light;
export type ColorName = keyof Palette;

const dark: Palette = {
  bg: '#0c0b09',
  surface: '#14130f',
  surface2: '#1c1a16',
  surface3: '#25221d',
  pressed: '#221f1a',
  overlay: 'rgba(6, 5, 4, 0.72)',

  rule: '#2e2a24',
  ruleStrong: '#f5f1e8',
  ruleSubtle: 'rgba(250, 247, 240, 0.06)',

  ink: '#f5f1e8',
  ink2: '#c4bdb0',
  ink3: '#a39b8e',

  accent: '#ff3b1f',
  accentPressed: '#ff5c42',
  accentDim: 'rgba(255, 59, 31, 0.12)',
  accentBorder: 'rgba(255, 59, 31, 0.45)',
  onAccent: '#17140f',

  spot: light.spot,
  spotSoft: light.spotSoft,
  onSpot: light.onSpot,
  onMedia: light.onMedia,
  mediaScrim: light.mediaScrim,
  carbon: light.carbon,
  onCarbon: light.onCarbon,

  success: '#22c55e',
  successDim: 'rgba(34, 197, 94, 0.12)',
  warn: '#f2c744',
  warnDim: 'rgba(242, 199, 68, 0.12)',
  danger: '#f43f5e',
  dangerPressed: '#fb7185',
  dangerDim: 'rgba(244, 63, 94, 0.12)',
  dangerBorder: 'rgba(244, 63, 94, 0.35)',
  onDanger: light.onSpot,
};

export const palette: Record<Scheme, Palette> = { light, dark };

/** The web's 4 px spacing steps: space[4] is 16. */
export const space = { 1: 4, 2: 8, 3: 12, 4: 16, 5: 24, 6: 32, 7: 48, 8: 64, 9: 96 } as const;

export const radius = { sm: 4, md: 8, sheet: 14 } as const;

/** Every weight listed here adds its file to the app. */
export const fontFiles = {
  Fraunces_600SemiBold,
  Fraunces_700Bold_Italic,
  Fraunces_900Black,
  IBMPlexMono_500Medium,
  IBMPlexMono_600SemiBold,
  InstrumentSans_400Regular,
  InstrumentSans_600SemiBold,
  InstrumentSans_700Bold,
};

// One family per weight, so a style never sets fontWeight: Android would smear a fake bold over the real one.
export const font = {
  display: 'Fraunces_900Black',
  serif: 'Fraunces_600SemiBold',
  serifItalic: 'Fraunces_700Bold_Italic',
  sans: 'InstrumentSans_400Regular',
  sansStrong: 'InstrumentSans_600SemiBold',
  sansBold: 'InstrumentSans_700Bold',
  mono: 'IBMPlexMono_500Medium',
  monoStrong: 'IBMPlexMono_600SemiBold',
} as const satisfies Record<string, keyof typeof fontFiles>;

type TypeStyle = TextStyle & {
  /** How far Dynamic Type may grow this style before a fixed layout around it would break. */
  maxScale: number;
};

export const type = {
  /** Page titles of the tab roots, and the name on a profile. */
  hero: { fontFamily: font.display, fontSize: 34, lineHeight: 38, letterSpacing: -1, maxScale: 1.35 },
  /** Titles inside a page, a sheet or a dialog. */
  title: { fontFamily: font.display, fontSize: 24, lineHeight: 28, letterSpacing: -0.6, maxScale: 1.5 },
  heading: { fontFamily: font.serif, fontSize: 19, lineHeight: 24, letterSpacing: -0.2, maxScale: 1.6 },
  /** The magazine's own voice: empty pages, end notes. */
  voice: { fontFamily: font.serifItalic, fontSize: 28, lineHeight: 34, letterSpacing: -0.5, maxScale: 1.4 },
  body: { fontFamily: font.sans, fontSize: 16, lineHeight: 24, maxScale: 2.4 },
  bodyStrong: { fontFamily: font.sansStrong, fontSize: 16, lineHeight: 24, maxScale: 2.4 },
  small: { fontFamily: font.sans, fontSize: 14, lineHeight: 20, maxScale: 2.4 },
  smallStrong: { fontFamily: font.sansStrong, fontSize: 14, lineHeight: 20, maxScale: 2.4 },
  /** Buttons, tabs and chips. */
  label: { fontFamily: font.sansStrong, fontSize: 15, lineHeight: 20, letterSpacing: 0.1, maxScale: 1.6 },
  /** Data in a line: handles, times, counts, file names. */
  caption: { fontFamily: font.mono, fontSize: 13, lineHeight: 18, maxScale: 1.8 },
  /** Small capitals over a group or a field. */
  kicker: { fontFamily: font.monoStrong, fontSize: 12, lineHeight: 16, letterSpacing: 1.3, textTransform: 'uppercase', maxScale: 1.6 },
  /** Counts that line up. */
  numeral: { fontFamily: font.sansBold, fontSize: 20, lineHeight: 24, letterSpacing: -0.2, fontVariant: ['lining-nums', 'tabular-nums'], maxScale: 1.6 },
} satisfies Record<string, TypeStyle>;

export type TypeVariant = keyof typeof type;

// Print has no glow: shadows are short and warm, like paper lifting off a desk.
export const shadow = {
  light: {
    card: '0 1px 0 rgba(23, 20, 15, 0.06), 0 8px 24px -12px rgba(23, 20, 15, 0.22)',
    popover: '0 18px 40px -8px rgba(23, 20, 15, 0.28)',
    /** Keys that float over media, in both themes. */
    float: '0 4px 14px rgba(0, 0, 0, 0.5)',
  },
  dark: {
    card: '0 1px 0 rgba(250, 247, 240, 0.04), 0 8px 24px -12px rgba(0, 0, 0, 0.6)',
    popover: '0 18px 40px -8px rgba(0, 0, 0, 0.7)',
    float: '0 4px 14px rgba(0, 0, 0, 0.5)',
  },
} as const;

export const motion = {
  fast: 150,
  normal: 240,
  slow: 380,
  easeOut: Easing.bezier(0.16, 1, 0.3, 1),
  easeInOut: Easing.bezier(0.65, 0, 0.35, 1),
};
