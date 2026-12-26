import { View } from 'react-native';

import type { StereoLayout } from '@/api/types';
import { Kicker, Notice, Text } from '@/ui';

import { ChoiceRow, type Option } from './ChoiceRow';
import type { View as PlayView } from './types';
import { viewLabel } from './view';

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
      <ChoiceRow title="View" options={SHAPES} value={view.projection} onPick={(projection) => onChange({ ...view, projection })} />
      <ChoiceRow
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
