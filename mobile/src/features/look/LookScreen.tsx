import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { setPlayerSettings, usePlayerSettings } from '@/features/reels/settings';
import { useReel } from '@/features/reels/useReel';
import { LookView } from './LookView';
import { lookMedia } from './media';
import { watchMotion } from './motion';
import type { LookCommand, LookMedia, LookMessage, LookPage } from './types';

/** How long the sensor may stay silent before the screen says there is none. */
const MOTION_WAIT_MS = 1500;

/** A 180° or 360° post, looked at by dragging or by turning the phone. */
export function LookScreen() {
  const params = useLocalSearchParams<{ postId: string; slide?: string; t?: string }>();
  const router = useRouter();
  const reel = useReel(params.postId);
  const media = reel.data ? lookMedia(reel.data, Number(params.slide ?? 0)) : null;
  const close = useCallback(() => (router.canGoBack() ? router.back() : router.replace('/reels')), [router]);

  if (media) return <Look title={reel.data!.title} media={media} from={Number(params.t ?? 0)} onClose={close} />;
  if (reel.isPending) return <Notice onClose={close} busy />;
  if (reel.isError && reel.error.status !== 404) {
    return <Notice onClose={close} text="This reel could not be loaded." action="Try again" onAction={() => reel.refetch()} />;
  }
  return <Notice onClose={close} text={reel.data ? 'This reel has nothing to look around in.' : 'This reel is not available.'} />;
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
  const still = useReducedMotion();
  const { muted } = usePlayerSettings();
  const [paused, setPaused] = useState(false);
  const [phase, setPhase] = useState<Phase>('loading');
  const [touched, setTouched] = useState(false);
  // A new view takes over when the old one's web process died, or after an error.
  const [view, setView] = useState({ id: 0, start: from });
  const seconds = useRef(from);
  const motion = useMotion(send, still === false, phase === 'shown' || phase === 'waiting');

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

  if (still === null) return <View style={styles.screen} />;
  return (
    <View style={styles.screen}>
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
        <View style={styles.bar}>
          <Key label="Close" onPress={onClose} />
          <Text style={styles.title} numberOfLines={1}>{title}</Text>
        </View>
        <View style={styles.middle}>
          {phase === 'loading' || phase === 'waiting' ? <Spinner key={phase} /> : null}
          {phase === 'blocked' ? <Text style={styles.note}>Tap to start</Text> : null}
          {phase === 'failed' ? (
            <>
              <Text style={styles.note} accessibilityRole="alert">This reel could not be shown here.</Text>
              <Key label="Try again" onPress={restart} />
            </>
          ) : null}
        </View>
        {motion.missing ? (
          <Text style={styles.note} accessibilityRole="alert">This phone does not share its motion. Drag to look around.</Text>
        ) : phase === 'shown' && !touched ? (
          <Text style={styles.note}>{motion.on ? 'Turn your phone, or drag to look around' : 'Drag to look around'}</Text>
        ) : null}
        {phase === 'failed' ? null : (
          <View style={styles.bar}>
            {media.kind === 'video' ? <Key label={paused ? 'Play' : 'Pause'} onPress={() => setPaused(!paused)} /> : null}
            {media.kind === 'video' ? (
              <Key label={muted ? 'Sound on' : 'Sound off'} onPress={() => setPlayerSettings({ muted: !muted })} />
            ) : null}
            <Key label={motion.on ? 'Motion off' : 'Motion on'} onPress={motion.toggle} />
            <Key label="Recentre" onPress={() => send({ type: 'recentre' })} />
          </View>
        )}
      </View>
    </View>
  );
}

/** The phone's own turns, sent to the page once it shows a picture. */
function useMotion(send: (command: LookCommand) => void, wanted: boolean, ready: boolean) {
  // null: the viewer has not chosen, so it is on unless the system asks for less motion.
  const [chosen, setChosen] = useState<boolean | null>(null);
  // No sensor, or motion is switched off for the whole phone: the events never come.
  const [silent, setSilent] = useState(false);
  const on = (chosen ?? wanted) && !silent;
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
    /** The viewer asked for motion and none came. */
    missing: silent && chosen === true,
    toggle: () => {
      setChosen(!on);
      setSilent(false);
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

/** The system's Reduce Motion; null until it has answered. */
function useReducedMotion(): boolean | null {
  const [reduced, setReduced] = useState<boolean | null>(null);
  useEffect(() => {
    AccessibilityInfo.isReduceMotionEnabled().then(setReduced, () => setReduced(false));
  }, []);
  return reduced;
}

type NoticeProps = { onClose: () => void; text?: string; busy?: boolean; action?: string; onAction?: () => void };

function Notice({ onClose, text, busy, action, onAction }: NoticeProps) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.screen, styles.chrome, { paddingTop: insets.top + 8 }]}>
      <View style={styles.bar}><Key label="Close" onPress={onClose} /></View>
      <View style={styles.middle}>
        {busy ? <ActivityIndicator size="large" color="#fff" accessibilityLabel="Loading" /> : <Text style={styles.note}>{text}</Text>}
        {action ? <Key label={action} onPress={onAction!} /> : null}
      </View>
    </View>
  );
}

// Plain keys until the design system's IconButton is in.
function Key({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={styles.key}>
      <Text style={styles.keyText}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000' },
  chrome: { ...StyleSheet.absoluteFill, pointerEvents: 'box-none', paddingHorizontal: 12, gap: 12 },
  bar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, pointerEvents: 'box-none' },
  middle: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, pointerEvents: 'box-none' },
  title: { flex: 1, color: '#fff', fontSize: 16, fontWeight: '600' },
  note: { color: '#fff', fontSize: 15, textAlign: 'center', pointerEvents: 'none' },
  key: { minHeight: 44, minWidth: 44, paddingHorizontal: 14, justifyContent: 'center', borderRadius: 22, backgroundColor: 'rgba(0,0,0,0.6)' },
  keyText: { color: '#fff', fontSize: 14 },
});
