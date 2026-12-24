import { Pressable, ScrollView, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/theme';
import { Text } from './Text';

type TabsProps<Key extends string> = {
  items: { key: Key; label: string; count?: number }[];
  value: Key;
  onChange: (key: Key) => void;
  /** underline: the sections of a page. segment: a choice of two or three, side by side. */
  variant?: 'underline' | 'segment';
  /** What the choice is about, for a screen reader. */
  label: string;
  style?: StyleProp<ViewStyle>;
};

export function Tabs<Key extends string>({ items, value, onChange, variant = 'underline', label, style }: TabsProps<Key>) {
  const { color, radius } = useTheme();

  if (variant === 'segment') {
    return (
      <View accessibilityRole="tablist" accessibilityLabel={label} style={[{ flexDirection: 'row', borderWidth: 1, borderColor: color.ruleStrong, borderRadius: radius.sm, overflow: 'hidden' }, style]}>
        {items.map((item, index) => {
          const on = item.key === value;
          return (
            <Pressable
              key={item.key}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              onPress={() => onChange(item.key)}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 44,
                alignItems: 'center',
                justifyContent: 'center',
                paddingHorizontal: 6,
                paddingVertical: 6,
                borderLeftWidth: index ? 1 : 0,
                borderColor: color.ruleStrong,
                backgroundColor: on ? color.ink : pressed ? color.pressed : 'transparent',
              })}>
              <Text variant="label" color={on ? 'bg' : 'ink'} style={{ textAlign: 'center' }}>
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    );
  }

  return (
    <View style={[{ borderBottomWidth: 1, borderColor: color.rule }, style]}>
      <ScrollView
        horizontal
        accessibilityRole="tablist"
        accessibilityLabel={label}
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ flexGrow: 1, paddingHorizontal: 16, gap: 22 }}>
        {items.map((item) => {
          const on = item.key === value;
          return (
            <Pressable
              key={item.key}
              accessibilityRole="tab"
              accessibilityLabel={item.count === undefined ? item.label : `${item.label}, ${item.count}`}
              accessibilityState={{ selected: on }}
              onPress={() => onChange(item.key)}
              style={({ pressed }) => ({
                minHeight: 46,
                minWidth: 44,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                borderBottomWidth: 3,
                borderColor: on ? color.accent : 'transparent',
                paddingTop: 3,
                opacity: pressed ? 0.6 : 1,
              })}>
              <Text variant="label" color={on ? 'ink' : 'ink3'}>
                {item.label}
              </Text>
              {item.count === undefined ? null : (
                <Text variant="caption" color="ink3">
                  {item.count}
                </Text>
              )}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}
