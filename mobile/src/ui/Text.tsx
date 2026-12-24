import { Text as NativeText, type TextProps as NativeTextProps } from 'react-native';
import { useTheme, type ColorName, type TypeVariant } from '@/theme';

type TextProps = NativeTextProps & { variant?: TypeVariant; color?: ColorName };

/** All type in the app. Page and section titles (hero, title, heading, voice) are headings to a screen reader. */
export function Text({ variant = 'body', color = 'ink', style, ...props }: TextProps) {
  const { type, color: palette } = useTheme();
  const { maxScale, ...look } = type[variant];
  const isHeading = variant === 'hero' || variant === 'title' || variant === 'heading' || variant === 'voice';
  return (
    <NativeText
      accessibilityRole={isHeading ? 'header' : undefined}
      maxFontSizeMultiplier={maxScale}
      {...props}
      style={[look, { color: palette[color] }, style]}
    />
  );
}
