import { Pressable, View } from 'react-native';
import { Icon, type IconName } from '@/icons';
import { formatCount } from '@/lib/format';
import { useTheme } from '@/theme';
import { Text } from '@/ui';
import type { PostedReel } from './feed';

type RailProps = { reel: PostedReel; onLike: () => void; onSave: () => void; onComments: () => void; onShare: () => void; onMore: () => void };

/** The keys beside the picture, in one strip. */
export function Rail({ reel, onLike, onSave, onComments, onShare, onMore }: RailProps) {
  const { color, radius } = useTheme();
  return (
    <View style={{ width: 52, borderRadius: radius.sm, overflow: 'hidden', backgroundColor: color.mediaScrim }}>
      <Key icon="like" label="Like" count={reel.likes} active={reel.liked_by_me} onPress={onLike} />
      <Key icon="comment" label="Comments" count={reel.comments_count} onPress={onComments} />
      <Key icon={reel.saved_by_me ? 'saved' : 'save'} label="Save" count={reel.saves} active={reel.saved_by_me} onPress={onSave} />
      <Key icon="share" label="Share" onPress={onShare} />
      <Key icon="more" label="More" onPress={onMore} />
    </View>
  );
}

type KeyProps = { icon: IconName; label: string; count?: number; active?: boolean; onPress: () => void };

function Key({ icon, label, count, active, onPress }: KeyProps) {
  const { color } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={count ? `${label}, ${count}` : label}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={({ pressed }) => ({ minHeight: count ? 58 : 48, alignItems: 'center', justifyContent: 'center', gap: 2, backgroundColor: pressed ? color.carbon : 'transparent' })}>
      <Icon name={icon} size={25} active={active} color="onMedia" />
      {count ? (
        <Text variant="caption" color="onMedia" maxFontSizeMultiplier={1.15}>
          {formatCount(count)}
        </Text>
      ) : null}
    </Pressable>
  );
}
