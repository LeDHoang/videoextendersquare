import { Pressable, View } from 'react-native';
import type { Comment } from '@/api/types';
import { useTheme } from '@/theme';
import { Avatar, Text } from '@/ui';
import { useCaptions } from './captions';
import { useClock, type Clock } from './clock';

/** What is said in the video, over the words about it. */
export function Captions({ url, clock }: { url: string | null; clock: Clock }) {
  const { color } = useTheme();
  const cues = useCaptions(url);
  const text = useClock(clock, ({ time }) => cues.filter((cue) => time >= cue.start && time < cue.end).map((cue) => cue.text).join('\n'));
  if (!text) return null;
  return (
    <View style={{ alignSelf: 'center', maxWidth: '96%', paddingHorizontal: 10, paddingVertical: 5, backgroundColor: color.mediaScrim, pointerEvents: 'none' }}>
      <Text variant="bodyStrong" color="onMedia" style={{ textAlign: 'center' }}>{text}</Text>
    </View>
  );
}

/** How long a comment that belongs to a moment stays, as on the web. */
const COMMENT_S = 3.2;

/** A comment at the moment it was written for. A tap opens the comments. */
export function MomentComment({ comments, clock, onPress }: { comments: Comment[]; clock: Clock; onPress: () => void }) {
  const { color, radius } = useTheme();
  const id = useClock(clock, ({ time, running }) =>
    (running ? comments.findLast((comment) => comment.timestamp !== null && time >= comment.timestamp && time <= comment.timestamp + COMMENT_S)?.id : null) ?? null);
  const comment = comments.find((one) => one.id === id);
  if (!comment) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Comment by ${comment.author_name}: ${comment.text}`}
      accessibilityHint="Opens the comments"
      onPress={onPress}
      style={{ alignSelf: 'flex-start', maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 36, paddingRight: 10, borderRadius: radius.sm, backgroundColor: color.mediaScrim }}>
      <Avatar user={{ username: comment.author_name, avatar_url: comment.author_avatar_url, avatar_color: comment.avatar_color }} size={28} style={{ marginLeft: 4 }} />
      <Text variant="small" color="onMedia" numberOfLines={2} style={{ flexShrink: 1 }}>{comment.text}</Text>
    </Pressable>
  );
}
