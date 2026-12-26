import { Pressable, View } from 'react-native';

import { useTheme } from '@/theme';
import { Text } from '@/ui';

/** `label` is what is drawn, `name` what a screen reader says. */
export type Option<Key> = { key: Key; label: string; name: string };

type ChoiceRowProps<Key> = {
  title: string;
  /** The width of the title, the same for rows that stand together. */
  titleWidth?: number;
  options: Option<Key>[];
  /** Null while nothing is chosen. */
  value: Key | null;
  onPick: (key: Key) => void;
  isOff?: (key: Key) => boolean;
  suggested?: Key | null;
};

/** One choice of a few, side by side. */
export function ChoiceRow<Key extends string>({ title, titleWidth = 40, options, value, onPick, isOff, suggested }: ChoiceRowProps<Key>) {
  const { color, radius } = useTheme();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      <Text aria-hidden variant="kicker" color="ink3" maxFontSizeMultiplier={1.2} style={{ width: titleWidth }}>
        {title}
      </Text>
      <View accessibilityRole="radiogroup" accessibilityLabel={title} style={{ flex: 1, flexDirection: 'row', borderWidth: 1, borderColor: color.ruleStrong, borderRadius: radius.sm, overflow: 'hidden' }}>
        {options.map(({ key, label, name }, index) => {
          const on = key === value;
          const off = isOff?.(key) ?? false;
          return (
            <Pressable
              key={key}
              accessibilityRole="radio"
              accessibilityLabel={key === suggested ? `${name}, suggested` : name}
              accessibilityState={{ checked: on, disabled: off }}
              disabled={off}
              onPress={() => onPick(key)}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 52,
                alignItems: 'center',
                justifyContent: 'center',
                borderLeftWidth: index ? 1 : 0,
                borderColor: color.ruleStrong,
                backgroundColor: on ? color.ink : pressed ? color.pressed : 'transparent',
              })}>
              <Text variant="label" color={on ? 'bg' : 'ink'} maxFontSizeMultiplier={1.4} style={{ opacity: off ? 0.35 : 1 }}>
                {label}
              </Text>
              {key === suggested ? (
                <Text variant="caption" color={on ? 'bg' : 'accent'} maxFontSizeMultiplier={1.1} style={{ fontSize: 11, lineHeight: 14 }}>
                  Suggested
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
