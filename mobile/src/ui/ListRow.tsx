import type { ReactNode } from 'react';
import { Pressable, View, type StyleProp, type ViewStyle } from 'react-native';
import { Icon, type IconName } from '@/icons';
import { useTheme } from '@/theme';
import { Text } from './Text';

type ListRowProps = {
  title: string;
  subtitle?: string;
  icon?: IconName;
  /** Instead of an icon: an Avatar or a thumbnail. */
  leading?: ReactNode;
  /** The current setting, on the right: "Dark", "3". */
  value?: string;
  /** Instead of the arrow: a Button, a Badge, a time. A button here stays a separate target. `null` for no arrow: the row acts, it does not lead to a page. */
  trailing?: ReactNode;
  onPress?: () => void;
  destructive?: boolean;
  /** Turns the arrow into a check mark, for one choice out of a list. */
  checked?: boolean;
  style?: StyleProp<ViewStyle>;
};

/** A line in a list, with a hairline under it. */
export function ListRow({ title, subtitle, icon, leading, value, trailing, onPress, destructive = false, checked, style }: ListRowProps) {
  const { color } = useTheme();
  const body = (
    <>
      {leading ?? (icon ? <Icon name={icon} size={22} color={destructive ? 'danger' : 'ink'} accent={destructive ? 'danger' : 'accent'} /> : null)}
      <View style={{ flex: 1, gap: 1 }}>
        <Text variant="bodyStrong" color={destructive ? 'danger' : 'ink'} numberOfLines={2}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="small" color="ink3" numberOfLines={3}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {value ? (
        <Text variant="small" color="ink3" numberOfLines={1} style={{ flexShrink: 1 }}>
          {value}
        </Text>
      ) : null}
    </>
  );
  const row: ViewStyle = { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 56, paddingVertical: 9, paddingLeft: 16, paddingRight: trailing ? 8 : 16 };

  return (
    <View style={[{ flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1, borderColor: color.rule }, style]}>
      {onPress ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[title, subtitle, value].filter(Boolean).join(', ')}
          accessibilityState={{ selected: checked }}
          onPress={onPress}
          style={({ pressed }) => [row, { backgroundColor: pressed ? color.pressed : 'transparent' }]}>
          {body}
          {checked === undefined && trailing === undefined && !destructive ? <Icon name="chevron-right" size={16} color="ink3" /> : null}
          {checked ? <Icon name="check" size={20} active /> : null}
        </Pressable>
      ) : (
        <View style={row}>{body}</View>
      )}
      {trailing ? <View style={{ paddingRight: 16 }}>{trailing}</View> : null}
    </View>
  );
}
