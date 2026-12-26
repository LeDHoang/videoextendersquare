import { View } from 'react-native';

import { Kicker, Text } from '@/ui';

import { ViewPicker } from './ViewPicker';
import { queue } from './queue';
import type { UploadPost } from './types';
import { finding, pickedView, suggestedStereo, viewOf, viewProblem, viewQuestion } from './view';

/** How the post plays: what the server found, and the person's own choice when it is wrong or not sure. */
export function ViewChoice({ post }: { post: UploadPost }) {
  const view = viewOf(post);
  const known = post.files.flatMap((file) => file.result ?? []);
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
  const [cover] = known;
  return (
    <ViewPicker
      view={view}
      onChange={(next) => queue.setView(post.key, cover ? pickedView(cover, view, next) : next)}
      problem={(stereo) => known.map((result) => viewProblem(result, { ...view, stereo })).find(Boolean) ?? null}
      suggested={cover && suggestedStereo(cover, view.projection)}
      question={viewQuestion(post)}
      chosen={post.view !== null}
      note={known.map(finding).find(Boolean)}
    />
  );
}
