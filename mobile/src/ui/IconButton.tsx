import { Pressable, View, type StyleProp, type ViewStyle } from 'react-native';
import { Icon, type IconName } from '@/icons';
import { useTheme } from '@/theme';
import { Badge } from './Badge';

type IconButtonProps = {
  icon: IconName;
  /** What it does, for a screen reader: "Share", "Close". Changes with the state ("Unlike") only if `active` is not given. */
  label: string;
  onPress: () => void;
  /** plain: in a header or a row. key: a bordered key on paper or beside the player. media: on top of a picture. */
  variant?: 'plain' | 'key' | 'media';
  /** For a toggle: whether it is on. A liked heart fills; a screen reader says "selected". */
  active?: boolean;
  /** A number of new things, on the key's corner. Say it in `label` too: "Requests, 3 new". */
  badge?: number;
  disabled?: boolean;
  iconSize?: number;
  style?: StyleProp<ViewStyle>;
};

/** A 44 pt square key. */
export function IconButton({ icon, label, onPress, variant = 'plain', active, badge, disabled = false, iconSize = 22, style }: IconButtonProps) {
  const { color, radius } = useTheme();
  const look = {
    plain: { rest: 'transparent', pressed: color.pressed, edge: 'transparent' },
    key: { rest: active ? color.accentDim : color.surface2, pressed: color.surface3, edge: active ? color.accent : color.rule },
    media: { rest: color.mediaScrim, pressed: color.carbon, edge: 'transparent' },
  }[variant];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected: active }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        {
          width: 44,
          height: 44,
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: radius.sm,
          borderWidth: 1,
          borderColor: look.edge,
          backgroundColor: pressed ? look.pressed : look.rest,
          opacity: disabled ? 0.4 : 1,
        },
        style,
      ]}>
      <Icon name={icon} size={iconSize} active={active} color={variant === 'media' ? 'onMedia' : 'ink'} />
      {badge ? (
        <View style={{ position: 'absolute', top: 0, right: 0 }}>
          <Badge count={badge} />
        </View>
      ) : null}
    </Pressable>
  );
}
