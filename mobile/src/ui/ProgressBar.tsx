import { View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/theme';

type ProgressBarProps = {
  /** From 0 to 1. */
  value: number;
  /** What is moving, for a screen reader: "Upload". */
  label: string;
  style?: StyleProp<ViewStyle>;
};

export function ProgressBar({ value, label, style }: ProgressBarProps) {
  const { color } = useTheme();
  const percent = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: percent }}
      style={[{ height: 8, borderWidth: 1, borderColor: color.rule, backgroundColor: color.surface2 }, style]}>
      <View style={{ height: '100%', width: `${percent}%`, backgroundColor: color.accent }} />
    </View>
  );
}
