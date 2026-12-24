import { View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme, type ColorName } from '@/theme';
import { Text } from './Text';

const tones: Record<'accent' | 'ink' | 'spot' | 'media' | 'plain', { fill: ColorName; text: ColorName }> = {
  accent: { fill: 'accent', text: 'onAccent' },
  ink: { fill: 'ink', text: 'bg' },
  spot: { fill: 'spot', text: 'onSpot' },
  media: { fill: 'mediaScrim', text: 'onMedia' },
  plain: { fill: 'surface2', text: 'ink2' },
};

type BadgeProps = {
  /** A number of new things. Nothing is drawn for 0; above 99 it reads "99+". */
  count?: number;
  /** Or a short word: "360", "New", "Draft". */
  label?: string;
  /** media: on a photograph or video, in both themes. spot: something new. */
  tone?: keyof typeof tones;
  style?: StyleProp<ViewStyle>;
};

export function Badge({ count, label, tone = 'accent', style }: BadgeProps) {
  const { color, font, radius } = useTheme();
  const text = label ?? (count ? (count > 99 ? '99+' : String(count)) : '');
  if (!text) return null;
  const isCount = label === undefined;
  return (
    <View
      style={[
        {
          minWidth: 20,
          minHeight: 20,
          paddingHorizontal: isCount ? 5 : 7,
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: radius.sm,
          backgroundColor: color[tones[tone].fill],
        },
        style,
      ]}>
      <Text
        variant="caption"
        color={tones[tone].text}
        maxFontSizeMultiplier={1.3}
        style={{ fontFamily: font.monoStrong, fontSize: 12, lineHeight: 16 }}>
        {text}
      </Text>
    </View>
  );
}
