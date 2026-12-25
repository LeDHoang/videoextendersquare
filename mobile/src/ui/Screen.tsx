import { useIsFocused } from 'expo-router';
import { BottomTabBarHeightContext } from 'expo-router/js-tabs';
import { StatusBar } from 'expo-status-bar';
import { use, useState, type ReactNode, type Ref } from 'react';
import { RefreshControl, View, type RefreshControlProps, type StyleProp, type ViewStyle } from 'react-native';
import { KeyboardAwareScrollView, KeyboardStickyView, type KeyboardAwareScrollViewRef } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '@/theme';

/** Space to leave under the last item: the home indicator, or nothing on a tab, where the tab bar covers it. */
export function useBottomInset() {
  const { bottom } = useSafeAreaInsets();
  return use(BottomTabBarHeightContext) === undefined ? bottom : 0;
}

/** Pull to refresh in the app's colours, for `refreshControl` on a list. */
export function Refresh(props: RefreshControlProps) {
  const { color } = useTheme();
  return <RefreshControl tintColor={color.accent} colors={[color.accent]} progressBackgroundColor={color.surface} {...props} />;
}

type ScreenProps = {
  header?: ReactNode;
  /** The page scrolls and keeps the focused field above the keyboard. Leave it off around a list. */
  scroll?: boolean;
  /** To scroll from code, with `scroll`. */
  scrollRef?: Ref<KeyboardAwareScrollViewRef>;
  /** Side margins of 16. */
  padded?: boolean;
  /** Stays at the bottom, above the keyboard: a save button, a message composer. */
  footer?: ReactNode;
  refreshing?: boolean;
  onRefresh?: () => void;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
};

/** Every screen's outer frame: paper, status bar, safe areas, keyboard. */
export function Screen({ header, scroll = false, scrollRef, padded = false, footer, refreshing = false, onRefresh, children, style }: ScreenProps) {
  const { scheme, color, space } = useTheme();
  const isFocused = useIsFocused();
  const bottom = useBottomInset();
  const [footerHeight, setFooterHeight] = useState(0);
  // On a tablet or an unfolded phone the column stays readable.
  const column: ViewStyle = { width: '100%', maxWidth: 640, alignSelf: 'center' };
  const padding: ViewStyle = { paddingHorizontal: padded ? space[4] : 0 };

  return (
    <View style={{ flex: 1, backgroundColor: color.bg }}>
      {isFocused ? <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} animated /> : null}
      {header}
      {scroll ? (
        <KeyboardAwareScrollView
          ref={scrollRef}
          // The footer stands on the keyboard: the field goes above both.
          bottomOffset={24 + Math.max(0, footerHeight - bottom)}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          refreshControl={onRefresh ? <Refresh refreshing={refreshing} onRefresh={onRefresh} /> : undefined}
          contentContainerStyle={[{ flexGrow: 1, paddingTop: space[4], paddingBottom: (footer ? 0 : bottom) + space[5] }, column, padding, style]}>
          {children}
        </KeyboardAwareScrollView>
      ) : (
        <View style={[{ flex: 1 }, column, padding, style]}>{children}</View>
      )}
      {footer ? (
        <KeyboardStickyView onLayout={({ nativeEvent }) => setFooterHeight(nativeEvent.layout.height)} offset={{ closed: 0, opened: bottom }} style={{ backgroundColor: color.bg }}>
          <View style={{ height: 1, backgroundColor: color.rule }} />
          <View style={[column, { paddingHorizontal: space[4], paddingTop: space[3], paddingBottom: bottom + space[3] }]}>{footer}</View>
        </KeyboardStickyView>
      ) : null}
    </View>
  );
}
