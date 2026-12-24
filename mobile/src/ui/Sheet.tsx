import { createContext, use, useImperativeHandle, type ComponentRef, type ReactNode, type Ref } from 'react';
import { View, useWindowDimensions, type ScrollView, type ScrollViewProps } from 'react-native';
import { GestureDetector, useNativeGesture, usePanGesture, type PanGesture } from 'react-native-gesture-handler';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Animated, { useAnimatedRef, useAnimatedStyle, useScrollOffset, useSharedValue, withSpring, type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';
import { useTheme } from '@/theme';
import { IconButton } from './IconButton';
import { Overlay, type OverlayProps } from './Overlay';
import { Rule } from './Rule';
import { Text } from './Text';
import { useReduceMotion } from './useReduceMotion';

type SheetProps = OverlayProps & {
  title: string;
  /** Beside the Close key: an IconButton or a small Button. */
  right?: ReactNode;
  /** Pinned under the content and above the keyboard: a composer, a Send button. */
  footer?: ReactNode;
  /** Fills the height, for a long list such as comments. Otherwise the sheet is as high as its content. */
  tall?: boolean;
  /** Off for content that scrolls by itself: a FlashList with `renderScrollComponent={SheetScrollView}`. */
  scroll?: boolean;
  children: ReactNode;
};

type Drag = { pan: PanGesture; scrollY: SharedValue<number> };
const DragContext = createContext<Drag | null>(null);

/** A page that slides up from below. Drag it down, tap beside it, or go back to close it. */
export function Sheet({ open, onClose, onClosed, ...page }: SheetProps) {
  return (
    <Overlay open={open} onClose={onClose} onClosed={onClosed}>
      {(shown) => <Page shown={shown} onClose={onClose} {...page} />}
    </Overlay>
  );
}

function Page({ shown, onClose, title, right, footer, tall = false, scroll = true, children }: Omit<SheetProps, 'open' | 'onClosed'> & { shown: SharedValue<number> }) {
  const { color, space, radius } = useTheme();
  const { top, bottom } = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const reduceMotion = useReduceMotion();
  const keyboard = useReanimatedKeyboardAnimation();

  const height = useSharedValue(windowHeight);
  const drag = useSharedValue(0);
  const scrollY = useSharedValue(0);
  /** How far the finger had moved when the content reached its top: from there on it moves the sheet. */
  const origin = useSharedValue(0);
  const headHeight = useSharedValue(0);
  const byHead = useSharedValue(false);

  const pan = usePanGesture({
    activeOffsetY: 10,
    failOffsetX: [-30, 30],
    onBegin: (event) => {
      byHead.set(event.y < headHeight.get());
    },
    onActivate: (event) => {
      origin.set(event.translationY);
    },
    onUpdate: (event) => {
      if (scrollY.get() > 0 && !byHead.get()) origin.set(event.translationY);
      drag.set(Math.max(0, event.translationY - origin.get()));
    },
    onDeactivate: (event) => {
      const pulled = drag.get();
      if (pulled > height.get() * 0.35 || (pulled > 20 && event.velocityY > 700)) scheduleOnRN(onClose);
      else drag.set(withSpring(0, { duration: 260, dampingRatio: 1 }));
    },
  });

  const slide = useAnimatedStyle(() => ({
    opacity: reduceMotion ? shown.get() : 1,
    transform: [{ translateY: drag.get() + (reduceMotion ? 0 : (1 - shown.get()) * height.get()) }],
  }));
  // The keyboard covers the home indicator, which the sheet already leaves room for.
  const aboveKeyboard = useAnimatedStyle(() => ({ height: Math.max(0, -keyboard.height.get() - bottom) }));

  return (
    <View pointerEvents="box-none" style={{ flex: 1, justifyContent: 'flex-end', paddingTop: top + 12 }}>
      <GestureDetector gesture={pan}>
        <Animated.View
          role="dialog"
          aria-label={title}
          onLayout={(event) => height.set(event.nativeEvent.layout.height)}
          style={[
            {
              flexShrink: 1,
              flexGrow: tall ? 1 : 0,
              width: '100%',
              maxWidth: 640,
              alignSelf: 'center',
              overflow: 'hidden',
              backgroundColor: color.surface,
              borderTopLeftRadius: radius.sm,
              borderTopRightRadius: radius.sm,
              borderTopWidth: 4,
              borderColor: color.accent,
            },
            slide,
          ]}>
          <View onLayout={(event) => headHeight.set(event.nativeEvent.layout.height)}>
            <View style={{ alignSelf: 'center', width: 40, height: 3, marginTop: 8, backgroundColor: color.ink3, opacity: 0.5 }} />
            <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: 48, paddingLeft: space[4], paddingRight: 6, paddingBottom: 4 }}>
              <Text variant="title" numberOfLines={1} maxFontSizeMultiplier={1.3} style={{ flex: 1 }}>
                {title}
              </Text>
              {right}
              <IconButton icon="close" label="Close" iconSize={18} onPress={onClose} />
            </View>
            <Rule />
          </View>
          <DragContext value={{ pan, scrollY }}>
            {scroll ? (
              <SheetScrollView style={{ flexGrow: tall ? 1 : 0 }} contentContainerStyle={{ paddingBottom: footer ? space[4] : bottom + space[4] }}>
                {children}
              </SheetScrollView>
            ) : (
              <View style={{ flexShrink: 1, flexGrow: tall ? 1 : 0 }}>{children}</View>
            )}
          </DragContext>
          {footer ? (
            <View style={{ borderTopWidth: 1, borderColor: color.rule, paddingHorizontal: space[4], paddingTop: space[3], paddingBottom: bottom + space[3] }}>{footer}</View>
          ) : null}
          <Animated.View style={aboveKeyboard} />
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

/** Scrolls inside a Sheet and hands the finger over to it at the top, so pulling down on a list closes the sheet. */
export function SheetScrollView({ ref, style, ...props }: ScrollViewProps & { ref?: Ref<ComponentRef<typeof ScrollView>> }) {
  const sheet = use(DragContext);
  if (!sheet) throw new Error('SheetScrollView belongs inside a Sheet');
  const scroller = useAnimatedRef<Animated.ScrollView>();
  useScrollOffset(scroller, sheet.scrollY);
  useImperativeHandle(ref, () => scroller.current as unknown as ComponentRef<typeof ScrollView>);
  const native = useNativeGesture({ simultaneousWith: sheet.pan });
  return (
    <GestureDetector gesture={native}>
      <Animated.ScrollView
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={16}
        {...props}
        ref={scroller}
        // The sheet takes over at the top; a bounce there would move both.
        bounces={false}
        overScrollMode="never"
        style={[{ flexShrink: 1 }, style]}
      />
    </GestureDetector>
  );
}
