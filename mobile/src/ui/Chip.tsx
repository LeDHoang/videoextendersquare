import { Pressable, View, type StyleProp, type ViewStyle } from 'react-native';
import { Icon, type IconName } from '@/icons';
import { useTheme } from '@/theme';
import { Text } from './Text';

type ChipProps = {
  label: string;
  onPress: () => void;
  icon?: IconName;
  count?: number;
  /** For a filter: whether it is on. */
  selected?: boolean;
  /** Shows a cross; a tap takes the chip away. */
  removable?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
};

/** A tag, a filter, a quick reply. Put a row of them in a horizontal ScrollView: never cut the last one. */
export function Chip({ label, onPress, icon, count, selected, removable = false, disabled = false, style }: ChipProps) {
  const { color, radius } = useTheme();
  const name = count === undefined ? label : `${label}, ${count}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={removable ? `Remove ${name}` : name}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={{ top: 4, bottom: 4 }}
      style={({ pressed }) => [
        {
          flexDirection: 'row',
          alignItems: 'center',
          gap: 7,
          minHeight: 36,
          maxWidth: '100%',
          paddingHorizontal: 11,
          paddingVertical: 5,
          borderWidth: 1,
          borderColor: color.ruleStrong,
          borderRadius: radius.sm,
          backgroundColor: selected ? color.ink : pressed ? color.pressed : 'transparent',
          opacity: disabled ? 0.4 : 1,
        },
        style,
      ]}>
      {icon ? <Icon name={icon} size={16} color={selected ? 'bg' : 'ink'} accent={selected ? 'bg' : 'accent'} /> : null}
      <Text variant="smallStrong" color={selected ? 'bg' : 'ink'} maxFontSizeMultiplier={1.6} numberOfLines={1} style={{ flexShrink: 1 }}>
        {label}
      </Text>
      {count === undefined ? null : (
        <Text variant="caption" color={selected ? 'bg' : 'ink3'} maxFontSizeMultiplier={1.6}>
          {count}
        </Text>
      )}
      {removable ? (
        <View style={{ marginRight: -2 }}>
          <Icon name="close" size={12} color={selected ? 'bg' : 'ink'} accent={selected ? 'bg' : 'ink'} />
        </View>
      ) : null}
    </Pressable>
  );
}
