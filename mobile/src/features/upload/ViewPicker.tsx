import { useState } from 'react';
import { View } from 'react-native';

import type { StereoLayout } from '@/api/types';
import { Button, Kicker, ListRow, Notice, Rule, Tabs, Text } from '@/ui';

import type { View as PlayView } from './types';
import { viewLabel } from './view';

const DEPTHS: { stereo: StereoLayout; title: string; subtitle: string }[] = [
  { stereo: 'mono', title: 'One picture', subtitle: 'It plays in 2D' },
  { stereo: 'sbs', title: '3D, side by side', subtitle: 'The left half is for the left eye' },
  { stereo: 'tb', title: '3D, top and bottom', subtitle: 'One eye above the other' },
];
const SHAPES: { key: PlayView['projection']; label: string }[] = [
  { key: 'flat', label: 'Flat' },
  { key: 'equirect180', label: '180°' },
  { key: 'equirect360', label: '360°' },
];

type ViewPickerProps = {
  view: PlayView;
  onChange: (view: PlayView) => void;
  /** Whether the files can play in this layout. The others are left out. */
  allows: (stereo: StereoLayout) => boolean;
  /** What the person must settle. It keeps the choices open. */
  question?: string | null;
  /** Off while `view` is only a guess that the question is about. */
  chosen?: boolean;
  /** Why it plays this way. */
  note?: string | null;
};

/** How a post plays: on a flat screen or around the viewer, in 2D or 3D. */
export function ViewPicker({ view, onChange, allows, question = null, chosen = true, note }: ViewPickerProps) {
  const [opened, setOpened] = useState(false);
  const isOpen = opened || question !== null;
  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <View style={{ flex: 1, gap: 4 }}>
          <Kicker>How it plays</Kicker>
          {question ? null : <Text variant="bodyStrong">{viewLabel(view)}</Text>}
        </View>
        {isOpen ? null : <Button label="Change" size="sm" hint="Choose how this post plays" onPress={() => setOpened(true)} />}
      </View>
      {question ? (
        <Notice tone="warn">{question}</Notice>
      ) : note ? (
        <Text variant="small" color="ink2">
          {note}
        </Text>
      ) : null}
      {isOpen ? (
        <>
          <Tabs variant="segment" label="Shape" items={SHAPES} value={view.projection} onChange={(projection) => onChange({ ...view, projection })} />
          <View style={{ marginHorizontal: -16 }}>
            <Rule />
            {DEPTHS.filter(({ stereo }) => allows(stereo)).map(({ stereo, ...row }) => (
              <ListRow key={stereo} {...row} checked={(chosen || !question) && view.stereo === stereo} onPress={() => onChange({ ...view, stereo })} />
            ))}
          </View>
        </>
      ) : null}
    </View>
  );
}
