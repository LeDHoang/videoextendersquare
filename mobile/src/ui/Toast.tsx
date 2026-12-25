import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AccessibilityInfo, Platform, Pressable, View } from 'react-native';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Animated, { FadeInDown, FadeOutDown, useAnimatedStyle } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '@/theme';
import { Text } from './Text';

type Action = { label: string; onPress: () => void };
type Message = { id: number; text: string; action?: Action };

let current: Message | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let lastId = 0;
/** One per window. A sheet is a window above the app's, so the toast shows in the one that opened last. */
const hosts: symbol[] = [];
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function hide() {
  clearTimeout(timer);
  current = null;
  changed();
}

function show(text: string, action?: Action) {
  clearTimeout(timer);
  current = { id: ++lastId, text, action };
  timer = setTimeout(hide, action ? 7000 : 4000);
  // Android reads the live region below.
  if (Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(text);
  changed();
}

/**
 * `const toast = useToast(); toast('Link copied.')`, or `toast('Hidden.', { label: 'Undo', onPress })`.
 * Only for good news that needs no answer: an error stays where it happened (Notice, ErrorState, a field's `error`).
 * A like, a save and a follow have no such place: theirs is a toast.
 */
export function useToast() {
  return show;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  return (
    <View style={{ flex: 1 }}>
      {children}
      <ToastHost offset={72} />
    </View>
  );
}

/** `offset` clears the tab bar or a composer. */
export function ToastHost({ offset }: { offset: number }) {
  const { color, radius, shadow } = useTheme();
  const { bottom } = useSafeAreaInsets();
  const keyboard = useReanimatedKeyboardAnimation();
  const [id] = useState(() => Symbol('toast host'));
  const message = useSyncExternalStore(subscribe, () => (hosts.at(-1) === id ? current : null), () => null);

  useEffect(() => {
    hosts.push(id);
    changed();
    return () => {
      hosts.splice(hosts.indexOf(id), 1);
      changed();
    };
  }, [id]);

  const place = useAnimatedStyle(() => ({ bottom: Math.max(bottom, -keyboard.height.get()) + offset }));

  return (
    <Animated.View pointerEvents="box-none" accessibilityLiveRegion="polite" style={[{ position: 'absolute', left: 16, right: 16, alignItems: 'center' }, place]}>
      {message ? (
        <Animated.View
          key={message.id}
          entering={FadeInDown.duration(220)}
          exiting={FadeOutDown.duration(160)}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            maxWidth: 480,
            minHeight: 46,
            borderWidth: 1,
            borderLeftWidth: 4,
            borderColor: color.ruleStrong,
            borderLeftColor: color.accent,
            borderRadius: radius.sm,
            backgroundColor: color.surface,
            boxShadow: shadow.popover,
          }}>
          <Pressable accessibilityHint="Closes this message" onPress={hide} style={{ flexShrink: 1, paddingVertical: 11, paddingHorizontal: 14 }}>
            <Text variant="small">{message.text}</Text>
          </Pressable>
          {message.action ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                message.action?.onPress();
                hide();
              }}
              style={({ pressed }) => ({ minHeight: 44, justifyContent: 'center', paddingHorizontal: 14, borderLeftWidth: 1, borderColor: color.rule, opacity: pressed ? 0.6 : 1 })}>
              <Text variant="smallStrong" color="accent">
                {message.action.label}
              </Text>
            </Pressable>
          ) : null}
        </Animated.View>
      ) : null}
    </Animated.View>
  );
}
