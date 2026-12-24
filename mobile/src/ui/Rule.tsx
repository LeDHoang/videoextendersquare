import { View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/theme';
import { Text } from './Text';

type RuleProps = {
  /** hair: between rows. ink: around a section. double: under a masthead. accent: a short vermilion stroke. */
  variant?: 'hair' | 'ink' | 'double' | 'accent';
  style?: StyleProp<ViewStyle>;
};

export function Rule({ variant = 'hair', style }: RuleProps) {
  const { color } = useTheme();
  const look: Record<NonNullable<RuleProps['variant']>, ViewStyle> = {
    hair: { height: 1, backgroundColor: color.rule },
    ink: { height: 2, backgroundColor: color.ruleStrong },
    double: { height: 6, borderTopWidth: 2, borderBottomWidth: 1, borderColor: color.ruleStrong },
    accent: { height: 3, width: 28, backgroundColor: color.accent },
  };
  return <View style={[look[variant], style]} />;
}

/** The magazine's section mark: a vermilion stroke, then small mono capitals. */
export function Kicker({ children, style }: { children: string; style?: StyleProp<ViewStyle> }) {
  return (
    <View style={[{ flexDirection: 'row', alignItems: 'center', gap: 10 }, style]}>
      <Rule variant="accent" />
      <Text variant="kicker" color="ink3" accessibilityRole="header" style={{ flexShrink: 1 }}>
        {children}
      </Text>
    </View>
  );
}
