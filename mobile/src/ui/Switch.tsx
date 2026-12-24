import type { ReactNode } from 'react';
import { Pressable, View, type StyleProp, type ViewStyle } from 'react-native';
import Animated, { ReduceMotion, useAnimatedStyle, useDerivedValue, withTiming } from 'react-native-reanimated';
import { Icon } from '@/icons';
import { useTheme } from '@/theme';
import { haptic } from './haptic';
import { Text } from './Text';

type SwitchProps = {
  /** The whole row is the target, so the words are part of the switch. */
  label: string;
  hint?: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
};

/** A setting that takes effect at once: words on the left, a square knob on the right. */
export function Switch({ label, hint, value, onChange, disabled = false, style }: SwitchProps) {
  const { color, motion, radius } = useTheme();
  const on = useDerivedValue(() => withTiming(value ? 1 : 0, { duration: motion.fast, easing: motion.easeOut, reduceMotion: ReduceMotion.System }));
  const knob = useAnimatedStyle(() => ({ transform: [{ translateX: on.get() * 20 }] }));
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => {
        haptic('tick');
        onChange(!value);
      }}
      style={({ pressed }) => [
        {
          flexDirection: 'row',
          alignItems: 'center',
          gap: 14,
          minHeight: 56,
          paddingVertical: 9,
          paddingHorizontal: 16,
          borderBottomWidth: 1,
          borderColor: color.rule,
          backgroundColor: pressed ? color.pressed : 'transparent',
          opacity: disabled ? 0.4 : 1,
        },
        style,
      ]}>
      <View style={{ flex: 1, gap: 1 }}>
        <Text variant="bodyStrong">{label}</Text>
        {hint ? (
          <Text variant="small" color="ink3">
            {hint}
          </Text>
        ) : null}
      </View>
      <View style={{ width: 48, height: 28, padding: 3, borderWidth: 1, borderRadius: radius.sm, borderColor: value ? color.accent : color.ruleStrong, backgroundColor: value ? color.accentDim : color.surface }}>
        <Animated.View style={[{ width: 20, height: 20, borderRadius: 2, backgroundColor: value ? color.accent : color.ink3 }, knob]} />
      </View>
    </Pressable>
  );
}

type CheckboxProps = {
  /** The whole sentence, for a screen reader. */
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  error?: string | null;
  /** The sentence on screen, when it holds links. */
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
};

/** A box to tick before sending a form: agreeing to the terms. */
export function Checkbox({ label, value, onChange, error, children, style }: CheckboxProps) {
  const { color, radius } = useTheme();
  return (
    <View style={[{ gap: 4 }, style]}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 4 }}>
        <Pressable
          accessibilityRole="checkbox"
          accessibilityLabel={label}
          accessibilityHint={error ?? undefined}
          accessibilityState={{ checked: value }}
          onPress={() => onChange(!value)}
          style={{ width: 44, height: 44, marginLeft: -10, alignItems: 'center', justifyContent: 'center' }}>
          <View
            style={{
              width: 24,
              height: 24,
              alignItems: 'center',
              justifyContent: 'center',
              borderWidth: error ? 2 : 1,
              borderRadius: radius.sm,
              borderColor: error ? color.danger : value ? color.accent : color.ruleStrong,
              backgroundColor: value ? color.accent : color.surface,
            }}>
            {value ? <Icon name="tick" size={18} color="onAccent" /> : null}
          </View>
        </Pressable>
        <View style={{ flex: 1, minHeight: 44, justifyContent: 'center' }}>
          {children ?? (
            <Text variant="small" color="ink2" aria-hidden onPress={() => onChange(!value)}>
              {label}
            </Text>
          )}
        </View>
      </View>
      {error ? (
        <Text variant="small" color="danger" accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
