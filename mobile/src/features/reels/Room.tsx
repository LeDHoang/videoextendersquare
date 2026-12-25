import { useIsFocused } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ApiError } from '@/api/client';
import { useTheme } from '@/theme';
import { Button, EmptyState, ErrorState, IconButton, Loading, Text, haptic } from '@/ui';
import type { Room as RoomSize } from './Eye';
import type { useReelFeed } from './feed';
import { setPlayerSettings, usePlayerSettings } from './settings';

/** The dark room the reels play in, with the keys over its top edge. */
export function Room({ left, right, children }: { left: ReactNode; right: ReactNode; children: (room: RoomSize) => ReactNode }) {
  const { top } = useSafeAreaInsets();
  const focused = useIsFocused();
  const [room, setRoom] = useState<RoomSize | null>(null);
  return (
    <View
      style={{ flex: 1, backgroundColor: '#000' }}
      onLayout={({ nativeEvent: { layout } }) => {
        const [width, height] = [Math.round(layout.width), Math.round(layout.height)];
        // A tab that is not shown has no size.
        if (width && height && (width !== room?.width || height !== room.height)) setRoom({ width, height });
      }}>
      {focused ? <StatusBar style="light" animated /> : null}
      {room ? children(room) : null}
      <View style={{ position: 'absolute', top: 0, left: 0, right: 0, paddingTop: top + 6, paddingHorizontal: 12, minHeight: top + 56, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, pointerEvents: 'box-none' }}>
        <View style={{ flexShrink: 1 }}>{left}</View>
        {right}
      </View>
    </View>
  );
}

export function SoundKey() {
  const { muted } = usePlayerSettings();
  return (
    <IconButton
      icon={muted ? 'sound-mute' : 'sound-audio'}
      label={muted ? 'Turn sound on' : 'Turn sound off'}
      variant="media"
      onPress={() => {
        haptic('tick');
        setPlayerSettings({ muted: !muted });
      }}
    />
  );
}

/** For you or Following, over the picture. */
export function Choice({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  const { color } = useTheme();
  return (
    <Pressable accessibilityRole="tab" accessibilityState={{ selected: on }} onPress={onPress} hitSlop={{ left: 8, right: 8 }} style={{ minHeight: 44, justifyContent: 'center' }}>
      <Text variant="label" color="onMedia" maxFontSizeMultiplier={1.4} style={[styles.shade, { opacity: on ? 1 : 0.72 }]}>{label}</Text>
      <View style={{ height: 3, marginTop: 3, backgroundColor: on ? color.accent : 'transparent' }} />
    </Pressable>
  );
}

type PagerStatesProps = { feed: ReturnType<typeof useReelFeed>; empty: ReactNode; missing?: ReactNode; children: () => ReactNode };

/** What stands in the room before there is a reel. */
export function PagerStates({ feed: { query, reels }, empty, missing, children }: PagerStatesProps) {
  const { error } = query;
  if (reels.length) return children();
  return (
    <View style={styles.middle}>
      {query.isPending ? (
        <Loading label="Loading reels" />
      ) : missing && error instanceof ApiError && error.status === 404 ? (
        missing
      ) : error ? (
        <ErrorState error={error} title="The reels did not load." onRetry={() => void query.refetch()} retrying={query.isFetching} />
      ) : (
        empty
      )}
    </View>
  );
}

type EndProps = { title: string; body: string; action: { label: string; onPress: () => void; loading?: boolean }; error?: unknown; children?: ReactNode };

/** The page after the last reel. */
export function End({ title, body, action, error, children }: EndProps) {
  if (error) return <ErrorState error={error} title="The reels did not load." onRetry={action.onPress} retrying={action.loading} />;
  return (
    <View>
      <EmptyState title={title} body={body} style={{ paddingBottom: 14 }} />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10, paddingHorizontal: 24, paddingBottom: 40 }}>
        <Button label={action.label} icon="redo" variant="primary" loading={action.loading} onPress={action.onPress} />
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  middle: { flex: 1, justifyContent: 'center' },
  shade: { textShadowColor: 'rgba(0, 0, 0, 0.6)', textShadowRadius: 6, textShadowOffset: { width: 0, height: 1 } },
});
