import { useState } from 'react';
import { View } from 'react-native';

import type { StereoLayout } from '@/api/types';
import { Button, Kicker, ListRow, Notice, Rule, Tabs, Text } from '@/ui';

import { queue } from './queue';
import type { UploadPost, View as PlayView } from './types';
import { finding, viewLabel, viewOf, viewProblem, viewQuestion } from './view';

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

/** How the post plays: what the server found, and the person's own choice when it is wrong or not sure. */
export function ViewChoice({ post }: { post: UploadPost }) {
  const [opened, setOpened] = useState(false);
  const view = viewOf(post);
  const question = viewQuestion(post);
  const known = post.files.flatMap((file) => file.result ?? []);
  const found = known.map(finding).find(Boolean);
  if (!view) {
    return (
      <View style={{ gap: 8 }}>
        <Kicker>How it plays</Kicker>
        <Text variant="small" color="ink2">
          ECHO looks at the file when it is there. It finds 3D, 180° and 360° by itself.
        </Text>
      </View>
    );
  }
  const depths = DEPTHS.filter(({ stereo }) => known.every((result) => !viewProblem(result, { ...view, stereo })));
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
      ) : found ? (
        <Text variant="small" color="ink2">
          {found}
        </Text>
      ) : null}
      {isOpen ? (
        <>
          <Tabs variant="segment" label="Shape" items={SHAPES} value={view.projection} onChange={(projection) => queue.setView(post.key, { ...view, projection })} />
          <View style={{ marginHorizontal: -16 }}>
            <Rule />
            {depths.map(({ stereo, ...row }) => (
              <ListRow key={stereo} {...row} checked={(post.view !== null || !question) && view.stereo === stereo} onPress={() => queue.setView(post.key, { ...view, stereo })} />
            ))}
          </View>
        </>
      ) : null}
    </View>
  );
}
