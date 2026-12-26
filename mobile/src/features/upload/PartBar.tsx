import { useState } from 'react';
import { View } from 'react-native';
import { GestureDetector, useExclusiveGestures, usePanGesture, useTapGesture } from 'react-native-gesture-handler';

import { formatClock } from '@/lib/format';
import { useTheme } from '@/theme';
import { Text } from '@/ui';

/** While the finger moves, the picture above follows at most this often. */
const MOVE_EVERY_MS = 120;
const STEP_S = 1;

type PartBarProps = {
  duration: number;
  start: number;
  seconds: number;
  /** While the finger is on the bar. */
  onMove: (start: number) => void;
  onChange: (start: number) => void;
};

/** Which part of a long video is taken: a window to drag along it. */
export function PartBar({ duration, start, seconds, onMove, onChange }: PartBarProps) {
  const { color, radius } = useTheme();
  const [width, setWidth] = useState(1);
  const [finger, setFinger] = useState<number | null>(null);
  const [moved, setMoved] = useState(0);
  const at = finger ?? start;

  const fit = (value: number) => Math.round(Math.max(0, Math.min(duration - seconds, value)) * 10) / 10;
  // The finger holds the middle of the window.
  const under = (x: number) => fit((x / width) * duration - seconds / 2);
  const settle = (value: number) => {
    onMove(value);
    onChange(value);
  };
  const pan = usePanGesture({
    runOnJS: true,
    activeOffsetX: [-4, 4],
    failOffsetY: [-14, 14],
    onUpdate: ({ x }) => {
      setFinger(under(x));
      if (Date.now() - moved < MOVE_EVERY_MS) return;
      setMoved(Date.now());
      onMove(under(x));
    },
    onDeactivate: ({ x }) => settle(under(x)),
    onFinalize: () => setFinger(null),
  });
  const tap = useTapGesture({ runOnJS: true, onActivate: ({ x }) => settle(under(x)) });
  const both = useExclusiveGestures(pan, tap);
  const words = `${formatClock(at)} to ${formatClock(at + seconds)}`;

  return (
    <View style={{ gap: 6 }}>
      <GestureDetector gesture={both}>
        <View
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel="Which part"
          aria-valuetext={words}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={({ nativeEvent }) => settle(fit(start + (nativeEvent.actionName === 'increment' ? STEP_S : -STEP_S)))}
          onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
          style={{ height: 44, justifyContent: 'center' }}>
          <View style={{ height: 28, backgroundColor: color.surface3, borderRadius: radius.sm }}>
            <View style={{ position: 'absolute', top: 0, bottom: 0, left: `${(at / duration) * 100}%`, width: `${(seconds / duration) * 100}%`, borderWidth: 2, borderColor: color.accent, borderRadius: radius.sm, backgroundColor: color.pressed }} />
          </View>
        </View>
      </GestureDetector>
      <Text variant="small" color="ink2">
        {words} of {formatClock(duration)}. Drag to choose the part.
      </Text>
    </View>
  );
}
