import { useState } from 'react';
import { View } from 'react-native';
import { GestureDetector, useExclusiveGestures, usePanGesture, useTapGesture } from 'react-native-gesture-handler';
import { formatClock } from '@/lib/format';
import { useTheme } from '@/theme';
import { Text } from '@/ui';
import { useClock, type Clock } from './clock';

const SIDE = 12;
const STEP_S = 5;
/** While the finger moves, the picture follows at most this often: every step is a new request to the decoder. */
const SEEK_EVERY_MS = 120;

type ScrubBarProps = {
  clock: Clock;
  /** Photos: a piece of the bar for each. */
  parts?: number;
  onSeek: (seconds: number) => void;
  /** The finger is on the bar: the reel waits. */
  onHold: (held: boolean) => void;
};

/** Where the reel is. Drag along it, or tap, to go somewhere else. */
export function ScrubBar({ clock, parts = 1, onSeek, onHold }: ScrubBarProps) {
  const { color } = useTheme();
  const [width, setWidth] = useState(1);
  const [finger, setFinger] = useState<number | null>(null);
  const [sought, setSought] = useState(0);
  const duration = useClock(clock, (now) => now.duration);
  const time = useClock(clock, (now) => now.time);
  const at = finger ?? (duration ? Math.min(1, time / duration) : 0);

  const share = (x: number) => Math.max(0, Math.min(1, (x - SIDE) / (width - 2 * SIDE)));
  const pan = usePanGesture({
    runOnJS: true,
    enabled: duration > 0,
    activeOffsetX: [-4, 4],
    failOffsetY: [-14, 14],
    onActivate: () => onHold(true),
    onUpdate: ({ x }) => {
      setFinger(share(x));
      if (Date.now() - sought < SEEK_EVERY_MS) return;
      setSought(Date.now());
      onSeek(share(x) * duration);
    },
    onDeactivate: ({ x }) => onSeek(share(x) * duration),
    onFinalize: () => {
      setFinger(null);
      onHold(false);
    },
  });
  const tap = useTapGesture({ runOnJS: true, enabled: duration > 0, onActivate: ({ x }) => onSeek(share(x) * duration) });
  const both = useExclusiveGestures(pan, tap);

  return (
    <GestureDetector gesture={both}>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Position"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(time)}
        aria-valuetext={`${formatClock(time)} of ${formatClock(duration)}`}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={({ nativeEvent }) => onSeek(Math.max(0, Math.min(duration, time + (nativeEvent.actionName === 'increment' ? STEP_S : -STEP_S))))}
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
        style={{ height: 32, paddingHorizontal: SIDE, justifyContent: 'center' }}>
        {finger === null ? null : (
          <View pointerEvents="none" style={{ position: 'absolute', bottom: 34, left: 0, right: 0, alignItems: 'center' }}>
            <Text variant="numeral" color="onMedia" style={{ backgroundColor: color.mediaScrim, paddingHorizontal: 10, paddingVertical: 4 }}>
              {formatClock(finger * duration)} / {formatClock(duration)}
            </Text>
          </View>
        )}
        <View style={{ flexDirection: 'row', gap: 3, height: finger === null ? 3 : 7 }}>
          {Array.from({ length: parts }, (_, part) => (
            <View key={part} style={{ flex: 1, backgroundColor: 'rgba(255, 255, 255, 0.32)' }}>
              <View style={{ height: '100%', width: `${Math.max(0, Math.min(1, at * parts - part)) * 100}%`, backgroundColor: color.accent }} />
            </View>
          ))}
        </View>
      </View>
    </GestureDetector>
  );
}
