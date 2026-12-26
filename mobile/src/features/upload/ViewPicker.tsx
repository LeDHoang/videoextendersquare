import { Pressable, View } from 'react-native';

import type { StereoLayout } from '@/api/types';
import { useTheme } from '@/theme';
import { Kicker, Notice, Text } from '@/ui';

import type { View as PlayView } from './types';
import { viewLabel } from './view';

type Option<Key> = { key: Key; label: string; name: string };
const SHAPES: Option<PlayView['projection']>[] = [
  { key: 'flat', label: 'Flat', name: 'Flat screen' },
  { key: 'equirect180', label: '180°', name: '180°' },
  { key: 'equirect360', label: '360°', name: '360°' },
];
const DEPTHS: Option<StereoLayout>[] = [
  { key: 'mono', label: '2D', name: '2D, one picture' },
  { key: 'sbs', label: 'SBS', name: '3D, side by side' },
  { key: 'tb', label: 'TB', name: '3D, top and bottom' },
];

type RowProps<Key> = {
  title: string;
  options: Option<Key>[];
  /** Null while nothing is chosen. */
  value: Key | null;
  onPick: (key: Key) => void;
  isOff?: (key: Key) => boolean;
  suggested?: Key | null;
};

function Row<Key extends string>({ title, options, value, onPick, isOff, suggested }: RowProps<Key>) {
  const { color, radius } = useTheme();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      <Text aria-hidden variant="kicker" color="ink3" maxFontSizeMultiplier={1.2} style={{ width: 40 }}>
        {title}
      </Text>
      <View accessibilityRole="radiogroup" accessibilityLabel={title} style={{ flex: 1, flexDirection: 'row', borderWidth: 1, borderColor: color.ruleStrong, borderRadius: radius.sm, overflow: 'hidden' }}>
        {options.map(({ key, label, name }, index) => {
          const on = key === value;
          const off = isOff?.(key) ?? false;
          return (
            <Pressable
              key={key}
              accessibilityRole="radio"
              accessibilityLabel={key === suggested ? `${name}, suggested` : name}
              accessibilityState={{ checked: on, disabled: off }}
              disabled={off}
              onPress={() => onPick(key)}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 52,
                alignItems: 'center',
                justifyContent: 'center',
                borderLeftWidth: index ? 1 : 0,
                borderColor: color.ruleStrong,
                backgroundColor: on ? color.ink : pressed ? color.pressed : 'transparent',
              })}>
              <Text variant="label" color={on ? 'bg' : 'ink'} maxFontSizeMultiplier={1.4} style={{ opacity: off ? 0.35 : 1 }}>
                {label}
              </Text>
              {key === suggested ? (
                <Text variant="caption" color={on ? 'bg' : 'accent'} maxFontSizeMultiplier={1.1} style={{ fontSize: 11, lineHeight: 14 }}>
                  Suggested
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

type ViewPickerProps = {
  view: PlayView;
  onChange: (view: PlayView) => void;
  /** Why the files cannot play in this layout, or null. */
  problem: (stereo: StereoLayout) => string | null;
  /** The 3D layout that the file suggests for this shape. */
  suggested?: StereoLayout | null;
  /** What the person must settle. */
  question?: string | null;
  /** Off while `view` is only a guess that the question is about. */
  chosen?: boolean;
  /** Why it plays this way. */
  note?: string | null;
};

/** How a post plays, in the website's two rows of three: on a flat screen or around the viewer, in 2D or 3D. */
export function ViewPicker({ view, onChange, problem, suggested = null, question = null, chosen = true, note }: ViewPickerProps) {
  const reasons = [...new Set(DEPTHS.flatMap(({ key }) => problem(key) ?? []))];
  return (
    <View style={{ gap: 10 }}>
      <View style={{ gap: 4 }}>
        <Kicker>How it plays</Kicker>
        {question ? null : <Text variant="bodyStrong">{viewLabel(view)}</Text>}
      </View>
      {question ? (
        <Notice tone="warn">{question}</Notice>
      ) : note ? (
        <Text variant="small" color="ink2">
          {note}
        </Text>
      ) : null}
      <Row title="View" options={SHAPES} value={view.projection} onPick={(projection) => onChange({ ...view, projection })} />
      <Row
        title="3D"
        options={DEPTHS}
        value={chosen || !question ? view.stereo : null}
        onPick={(stereo) => onChange({ ...view, stereo })}
        isOff={(stereo) => problem(stereo) !== null}
        suggested={suggested === 'mono' ? null : suggested}
      />
      {reasons.map((reason) => (
        <Text key={reason} variant="small" color="ink3">
          {reason}
        </Text>
      ))}
    </View>
  );
}
