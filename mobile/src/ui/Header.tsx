import { useRouter } from 'expo-router';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { EchoMark } from '@/icons';
import { useTheme } from '@/theme';
import { IconButton } from './IconButton';
import { Rule } from './Rule';
import { Text } from './Text';

type HeaderProps = {
  title?: string;
  /** A mono line under the title: a handle, a count, a step. */
  subtitle?: string;
  /** The front page of a tab: a big title over the double rule, and no back key. */
  masthead?: boolean;
  /** Instead of the title: a search field, or a person in a conversation. */
  children?: ReactNode;
  /** One or two IconButtons, or a small Button. */
  right?: ReactNode;
  /** Instead of going back: to ask about unsaved changes first, or to close a modal screen. */
  onBack?: () => void;
  /** The key's icon: an arrow, or a cross for a screen that slid up from below. */
  backIcon?: 'back' | 'close';
};

/** The top of a page: the way back, the ECHO mark, and what the page is. */
export function Header({ title, subtitle, masthead = false, children, right, onBack, backIcon = 'back' }: HeaderProps) {
  const router = useRouter();
  const { top } = useSafeAreaInsets();
  const { color } = useTheme();
  // A screen opened from a link has nothing behind it.
  const goBack = onBack ?? (() => (router.canGoBack() ? router.back() : router.replace('/')));

  return (
    <View style={{ paddingTop: top, backgroundColor: color.bg }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: masthead ? 58 : 52, paddingLeft: masthead ? 16 : 4, paddingRight: right ? 6 : 16 }}>
        {masthead ? null : <IconButton icon={backIcon} label={backIcon === 'back' ? 'Back' : 'Close'} onPress={goBack} />}
        <EchoMark size={masthead ? 32 : 24} />
        <View style={{ flex: 1, paddingLeft: 10, paddingRight: masthead ? 0 : 6 }}>
          {children ?? (
            <>
              <Text variant={masthead ? 'hero' : 'heading'} numberOfLines={1} maxFontSizeMultiplier={1.3}>
                {title}
              </Text>
              {subtitle ? (
                <Text variant="caption" color="ink3" numberOfLines={1} maxFontSizeMultiplier={1.3}>
                  {subtitle}
                </Text>
              ) : null}
            </>
          )}
        </View>
        {right ? <View style={{ flexDirection: 'row', alignItems: 'center' }}>{right}</View> : null}
      </View>
      {masthead ? <Rule variant="double" style={{ marginHorizontal: 16 }} /> : <Rule />}
    </View>
  );
}
