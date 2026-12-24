import { useState, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Animated, { useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '@/theme';
import { Button } from './Button';
import { Overlay } from './Overlay';
import { Notice, errorText } from './states';
import { Text } from './Text';
import { useReduceMotion } from './useReduceMotion';

type ConfirmDialogProps = {
  open: boolean;
  onClose: () => void;
  /** The question: "Delete this reel?" */
  title: string;
  /** What will happen, and whether it can be undone. */
  body?: string;
  /** The verb, not "OK": "Delete". */
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  /** The dialog waits for a promise, closes when it resolves, and shows the error and stays when it rejects. */
  onConfirm: () => void | Promise<unknown>;
  children?: ReactNode;
};

export function ConfirmDialog({ open, onClose, title, body, confirmLabel, cancelLabel = 'Cancel', destructive = false, onConfirm, children }: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
    } catch (reason) {
      setError(errorText(reason));
      setBusy(false);
      return;
    }
    onClose();
  };
  const close = () => {
    if (!busy) onClose();
  };

  return (
    <Overlay open={open} onClose={close} onClosed={() => setBusy(false)}>
      {(shown) => (
        <Card shown={shown} title={title} destructive={destructive}>
          <Text variant="title">{title}</Text>
          {body ? <Text color="ink2">{body}</Text> : null}
          {children}
          {error ? <Notice tone="danger">{error}</Notice> : null}
          <View style={{ flexDirection: 'row', flexWrap: 'wrap-reverse', gap: 10, marginTop: 6 }}>
            <Button label={cancelLabel} disabled={busy} onPress={close} style={{ flexGrow: 1 }} />
            <Button label={confirmLabel} variant={destructive ? 'danger' : 'primary'} loading={busy} onPress={() => void confirm()} style={{ flexGrow: 1 }} />
          </View>
        </Card>
      )}
    </Overlay>
  );
}

function Card({ shown, title, destructive, children }: { shown: SharedValue<number>; title: string; destructive: boolean; children: ReactNode }) {
  const { color, shadow, space, radius } = useTheme();
  const { top, bottom } = useSafeAreaInsets();
  const reduceMotion = useReduceMotion();
  const keyboard = useReanimatedKeyboardAnimation();
  const rise = useAnimatedStyle(() => ({ opacity: shown.get(), transform: [{ translateY: reduceMotion ? 0 : (1 - shown.get()) * 16 }] }));
  const aboveKeyboard = useAnimatedStyle(() => ({ paddingBottom: Math.max(bottom, -keyboard.height.get()) + 16 }));
  return (
    <Animated.View pointerEvents="box-none" style={[{ flex: 1, justifyContent: 'center', paddingHorizontal: space[5], paddingTop: top + 16 }, aboveKeyboard]}>
      <Animated.View
        role="alertdialog"
        aria-label={title}
        style={[
          {
            flexShrink: 1,
            width: '100%',
            maxWidth: 420,
            alignSelf: 'center',
            backgroundColor: color.surface,
            borderWidth: 1,
            borderTopWidth: 4,
            borderColor: color.ruleStrong,
            borderTopColor: destructive ? color.danger : color.accent,
            borderRadius: radius.sm,
            boxShadow: shadow.popover,
          },
          rise,
        ]}>
        <ScrollView keyboardShouldPersistTaps="handled" alwaysBounceVertical={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: space[3], padding: space[5] }}>
          {children}
        </ScrollView>
      </Animated.View>
    </Animated.View>
  );
}
