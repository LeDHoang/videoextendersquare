import { useEffect, useEffectEvent, useState, type ReactNode } from 'react';
import { Modal, Platform, Pressable, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, { ReduceMotion, useAnimatedStyle, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { AppTheme, useTheme } from '@/theme';
import { ToastHost } from './Toast';

export type OverlayProps = {
  open: boolean;
  /** A tap beside it, the Android back button, or the screen reader's escape gesture. */
  onClose: () => void;
  /** Runs when the window is gone. Open the next window here: iOS drops one that opens while another is closing. */
  onClosed?: () => void;
};

/**
 * The window under Sheet, Menu and ConfirmDialog. It is a React Native Modal because only a window of its own sits above
 * the tab bar and native screens, gets the Android back button and keeps a screen reader inside.
 */
export function Overlay({ children, ...props }: OverlayProps & { children: (shown: SharedValue<number>) => ReactNode }) {
  return (
    <AppTheme>
      <Window {...props}>{children}</Window>
    </AppTheme>
  );
}

function Window({ open, onClose, onClosed, children }: OverlayProps & { children: (shown: SharedValue<number>) => ReactNode }) {
  const { color, motion } = useTheme();
  const shown = useSharedValue(0);
  // Stays mounted until the way out has been drawn.
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);

  useEffect(() => {
    if (!mounted) return;
    shown.set(
      withTiming(
        open ? 1 : 0,
        { duration: open ? motion.slow : motion.normal, easing: motion.easeOut, reduceMotion: ReduceMotion.Never },
        (finished) => {
          if (finished && !open) scheduleOnRN(setMounted, false);
        },
      ),
    );
  }, [open, mounted, shown, motion]);

  const closed = useEffectEvent(() => onClosed?.());
  useEffect(() => {
    // iOS says so itself, through onDismiss.
    if (!mounted || Platform.OS === 'ios') return;
    return () => closed();
  }, [mounted]);

  const dim = useAnimatedStyle(() => ({ opacity: shown.get() }));

  return (
    <Modal visible={mounted} transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose} onDismiss={onClosed}>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: color.overlay }, dim]}>
          {/* A screen reader closes with its own gesture or the Close key, so it does not stop here. */}
          <Pressable aria-hidden accessible={false} importantForAccessibility="no" tabIndex={-1} onPress={onClose} style={{ flex: 1 }} />
        </Animated.View>
        <View accessibilityViewIsModal onAccessibilityEscape={onClose} pointerEvents="box-none" style={{ flex: 1 }}>
          {children(shown)}
        </View>
        <ToastHost offset={72} />
      </GestureHandlerRootView>
    </Modal>
  );
}
