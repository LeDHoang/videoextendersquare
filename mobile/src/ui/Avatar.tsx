import { Image } from 'expo-image';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { mediaUrl } from '@/api/client';
import { Icon } from '@/icons';
import { useTheme } from '@/theme';
import { Text } from './Text';

/** The part of a user the server sends everywhere a person appears. */
export type AvatarUser = {
  username?: string | null;
  display_name?: string | null;
  avatar_url?: string | null;
  avatar_color?: string | null;
};

type AvatarProps = {
  /** Without one: the outline of a guest. */
  user?: AvatarUser | null;
  size?: number;
  style?: StyleProp<ViewStyle>;
};

/** A square portrait, or two capitals on the person's colour. Decoration: the name beside it, or the button around it, speaks. */
export function Avatar({ user, size = 40, style }: AvatarProps) {
  const { color, font, radius } = useTheme();
  const uri = mediaUrl(user?.avatar_url);
  const initials = (user?.display_name || user?.username || '').trim().slice(0, 2).toUpperCase();
  return (
    <View
      aria-hidden
      style={[
        {
          width: size,
          height: size,
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
          borderRadius: size >= 64 ? radius.md : radius.sm,
          borderWidth: 1,
          borderColor: color.ruleStrong,
          backgroundColor: user ? user.avatar_color || color.accent : color.surface2,
        },
        style,
      ]}>
      {!user ? (
        <Icon name="profile" size={size * 0.6} />
      ) : uri ? (
        <Image source={uri} recyclingKey={uri} contentFit="cover" transition={120} style={{ position: 'absolute', inset: 0 }} />
      ) : (
        <Text allowFontScaling={false} color="onSpot" style={{ fontFamily: font.sansBold, fontSize: size * 0.38, lineHeight: size * 0.5 }}>
          {initials}
        </Text>
      )}
    </View>
  );
}
