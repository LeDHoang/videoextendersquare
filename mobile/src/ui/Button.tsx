import { ActivityIndicator, Pressable, View, type StyleProp, type ViewStyle } from 'react-native';
import { Icon, type IconName } from '@/icons';
import { useTheme, type ColorName } from '@/theme';
import { Text } from './Text';

type Look = { fill?: ColorName; pressed: ColorName; edge?: ColorName; text: ColorName; accent: ColorName };

const looks: Record<'primary' | 'outline' | 'quiet' | 'danger', Look> = {
  primary: { fill: 'accent', pressed: 'accentPressed', edge: 'accent', text: 'onAccent', accent: 'onAccent' },
  outline: { pressed: 'pressed', edge: 'ruleStrong', text: 'ink', accent: 'accent' },
  quiet: { pressed: 'pressed', text: 'ink', accent: 'accent' },
  danger: { fill: 'danger', pressed: 'dangerPressed', edge: 'danger', text: 'onDanger', accent: 'onDanger' },
};

const sizes = {
  sm: { minHeight: 36, paddingHorizontal: 12 },
  md: { minHeight: 44, paddingHorizontal: 18 },
  lg: { minHeight: 50, paddingHorizontal: 22 },
};

type ButtonProps = {
  label: string;
  onPress: () => void;
  /** One primary per view. outline is the everyday button. danger is for the last step of something that cannot be undone. */
  variant?: keyof typeof looks;
  size?: keyof typeof sizes;
  icon?: IconName;
  /** Keeps the button's width, shows a spinner and ignores taps. */
  loading?: boolean;
  disabled?: boolean;
  /** What a screen reader says after the label, when the label alone does not tell. */
  hint?: string;
  style?: StyleProp<ViewStyle>;
};

export function Button({ label, onPress, variant = 'outline', size = 'md', icon, loading = false, disabled = false, hint, style }: ButtonProps) {
  const { color, radius } = useTheme();
  const look = looks[variant];
  const off = disabled || loading;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled: off, busy: loading }}
      disabled={off}
      onPress={onPress}
      hitSlop={size === 'sm' ? 4 : undefined}
      style={({ pressed }) => [
        {
          alignItems: 'center',
          justifyContent: 'center',
          paddingVertical: 6,
          borderRadius: radius.sm,
          borderWidth: 1,
          borderColor: look.edge ? color[pressed && look.fill ? look.pressed : look.edge] : 'transparent',
          backgroundColor: pressed ? color[look.pressed] : look.fill ? color[look.fill] : 'transparent',
          opacity: disabled ? 0.4 : 1,
        },
        sizes[size],
        style,
      ]}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, opacity: loading ? 0 : 1 }}>
        {icon ? <Icon name={icon} size={size === 'sm' ? 18 : 20} color={look.text} accent={look.accent} /> : null}
        <Text variant="label" color={look.text} style={{ textAlign: 'center', flexShrink: 1 }}>
          {label}
        </Text>
      </View>
      {loading ? (
        <View style={{ position: 'absolute' }}>
          <ActivityIndicator size="small" color={color[look.text]} />
        </View>
      ) : null}
    </Pressable>
  );
}
