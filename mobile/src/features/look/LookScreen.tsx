import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { setPlayerSettings, usePlayerSettings } from '@/features/reels/settings';
import { useReel } from '@/features/reels/useReel';
import { EchoMark } from '@/icons';
import { DarkIsland, useTheme } from '@/theme';
import { Button, EmptyState, ErrorState, IconButton, Loading, Text, useReduceMotion } from '@/ui';
import { LookView } from './LookView';
import { lookMedia } from './media';
import { watchMotion } from './motion';
import type { LookCommand, LookMedia, LookMessage, LookPage } from './types';

/** How long the sensor may stay silent before the screen says so. */
const MOTION_WAIT_MS = 1500;

/** A 180° or 360° post, looked at by dragging or by turning the phone. `t` is the second its video starts at. */
export function LookScreen() {
  const params = useLocalSearchParams<{ postId: string; slide?: string; t?: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const reel = useReel(params.postId);
  const media = reel.data ? lookMedia(reel.data, Number(params.slide ?? 0)) : null;
  const close = () => (router.canGoBack() ? router.back() : router.replace('/reels'));

  return (
    <DarkIsland>
      <View style={styles.screen}>
        {media ? (
          <Look title={reel.data!.title} media={media} from={Number(params.t ?? 0)} onClose={close} />
        ) : (
          <View style={{ flex: 1, paddingTop: insets.top + 8 }}>
            <IconButton icon="close" label="Close" variant="media" onPress={close} style={{ marginLeft: 12 }} />
            {reel.isPending ? (
              <Loading />
            ) : reel.isError && reel.error.status !== 404 ? (
              <ErrorState error={reel.error} title="This reel did not load." onRetry={() => reel.refetch()} retrying={reel.isFetching} />
            ) : (
              <EmptyState
                title={reel.data ? 'Nothing to look around in.' : 'This reel is not here.'}
                body={reel.data ? 'Look around works with 180° and 360° posts.' : 'It may have been removed.'}
              />
            )}
          </View>
        )}
      </View>
    </DarkIsland>
  );
}

type Phase = 'loading' | 'shown' | 'waiting' | 'blocked' | 'failed';

export function nextPhase(phase: Phase, { type }: LookMessage): Phase {
  if (type === 'shown' || type === 'blocked' || type === 'failed') return type;
  // The sound can start before the first picture is there.
  if (type === 'playing') return phase === 'loading' ? phase : 'shown';
  if (type === 'waiting') return phase === 'shown' ? type : phase;
  return phase;
}

type LookProps = { title: string; media: LookMedia; from: number; onClose: () => void };

function Look({ title, media, from, onClose }: LookProps) {
  const insets = useSafeAreaInsets();
  const page = useRef<LookPage>(null);
  const send = useCallback((command: LookCommand) => page.current?.send(command), []);
  const still = useReduceMotion();
  const { muted } = usePlayerSettings();
  const [paused, setPaused] = useState(false);
  const [phase, setPhase] = useState<Phase>('loading');
  const [touched, setTouched] = useState(false);
  // A new view takes over when the old one's web process died, or after an error.
  const [view, setView] = useState({ id: 0, start: from });
  const seconds = useRef(from);
  const motion = useMotion(send, phase === 'shown' || phase === 'waiting');

  const restart = useCallback(() => {
    setPhase('loading');
    setView(({ id }) => ({ id: id + 1, start: seconds.current }));
  }, []);
  const tellState = useCallback(() => send({ type: 'state', muted, paused }), [send, muted, paused]);
  useEffect(tellState, [tellState]);
  const onMessage = useCallback((message: LookMessage) => {
    setPhase((now) => nextPhase(now, message));
    if (message.type === 'hello') tellState(); // what changed while the page was loading
    if (message.type === 'time') seconds.current = message.seconds;
    if (message.type === 'paused') setPaused(true);
    if (message.type === 'touched') setTouched(true);
  }, [tellState]);

  const hint = motion.missing
    ? 'This phone does not share its motion. Drag to look around.'
    : phase === 'shown' && !touched
      ? motion.on ? 'Turn your phone, or drag to look around' : 'Drag to look around'
      : null;

  return (
    <>
      {phase === 'failed' ? null : (
        <LookView
          key={view.id}
          ref={page}
          media={media}
          start={view.start}
          muted={muted}
          paused={paused}
          still={still}
          onMessage={onMessage}
          onGone={restart}
        />
      )}
      <View style={[styles.chrome, { paddingTop: insets.top + 8, paddingBottom: insets.bottom + 16 }]}>
        <View style={[styles.bar, styles.top]}>
          <IconButton icon="close" label="Close" variant="media" onPress={onClose} />
          <EchoMark size={28} />
          <Hint text={title} beside />
        </View>
        <View style={styles.middle}>
          {phase === 'loading' || phase === 'waiting' ? <Spinner key={phase} /> : null}
          {phase === 'blocked' ? <Hint text="Tap to start" /> : null}
          {phase === 'failed' ? (
            <>
              <Text color="onMedia" accessibilityRole="alert">This reel cannot be shown here.</Text>
              <Button label="Try again" icon="redo" onPress={restart} />
            </>
          ) : null}
        </View>
        {hint ? <Hint text={hint} /> : null}
        {phase === 'failed' ? null : (
          <View style={styles.bar}>
            {media.kind === 'video' ? (
              <>
                <IconButton icon={paused ? 'play' : 'pause'} label={paused ? 'Play' : 'Pause'} variant="media" onPress={() => setPaused(!paused)} />
                <IconButton icon={muted ? 'sound-mute' : 'sound-audio'} label={muted ? 'Turn sound on' : 'Turn sound off'} variant="media" onPress={() => setPlayerSettings({ muted: !muted })} />
              </>
            ) : null}
            <IconButton icon="device" label="Turn the view with the phone" active={motion.on} variant="media" onPress={motion.toggle} />
            <IconButton icon="compass" label="Back to the front" variant="media" onPress={() => send({ type: 'recentre' })} />
          </View>
        )}
      </View>
    </>
  );
}

/** The phone's own turns, sent to the page once it shows a picture, until the viewer turns that off. */
function useMotion(send: (command: LookCommand) => void, ready: boolean) {
  const { motion } = usePlayerSettings();
  // No sensor, or the phone keeps motion from apps: the events never come.
  const [silent, setSilent] = useState(false);
  const [asked, setAsked] = useState(false);
  const on = motion && !silent;
  const watching = ready && on;
  useEffect(() => {
    if (!watching) return;
    const silence = setTimeout(() => setSilent(true), MOTION_WAIT_MS);
    const stop = watchMotion((direction) => {
      clearTimeout(silence);
      send({ type: 'phone', ...direction });
    });
    return () => {
      clearTimeout(silence);
      stop();
      send({ type: 'phoneOff' });
    };
  }, [watching, send]);
  return {
    on,
    // Said only to someone who asked for it: anyone else simply drags.
    missing: silent && asked,
    toggle: () => {
      setPlayerSettings({ motion: !on });
      setSilent(false);
      setAsked(!on);
    },
  };
}

/** Waits a moment: a clip that starts over is ready again before a spinner helps. */
function Spinner() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 400);
    return () => clearTimeout(timer);
  }, []);
  return late ? <ActivityIndicator size="large" color="#fff" accessibilityLabel="Loading" /> : null;
}

/** Words on the picture: they let every touch through to it. */
function Hint({ text, beside = false }: { text: string; /** Next to a key, and as tall. */ beside?: boolean }) {
  const { color, radius } = useTheme();
  return (
    <View style={[styles.hint, beside && styles.beside, { backgroundColor: color.mediaScrim, borderRadius: radius.sm }]}>
      <Text variant="small" color="onMedia" numberOfLines={beside ? 1 : 2}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000' },
  chrome: { ...StyleSheet.absoluteFill, pointerEvents: 'box-none', paddingHorizontal: 12, gap: 12 },
  bar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, pointerEvents: 'box-none' },
  top: { justifyContent: 'flex-start' },
  middle: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, pointerEvents: 'box-none' },
  beside: { minHeight: 44, justifyContent: 'center' },
  hint: { flexShrink: 1, alignSelf: 'center', paddingHorizontal: 12, paddingVertical: 8, pointerEvents: 'none' },
});
