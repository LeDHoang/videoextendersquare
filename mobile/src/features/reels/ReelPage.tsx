import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { useRouter } from 'expo-router';
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { ActivityIndicator, AppState, Platform, StyleSheet, View } from 'react-native';
import { GestureDetector, useExclusiveGestures, useLongPressGesture, useTapGesture } from 'react-native-gesture-handler';
import Animated, { ZoomIn, FadeOut } from 'react-native-reanimated';
import { useLike, useSave } from '@/api/engagement';
import { mediaUrl } from '@/api/client';
import { mediaHeaders } from '@/session/jar';
import { Icon } from '@/icons';
import { useTheme } from '@/theme';
import { Button, Text, errorText, haptic, useReduceMotion, useToast } from '@/ui';
import { Clock } from './clock';
import { flush } from './events';
import { Eye, type Room } from './Eye';
import type { PostedReel } from './feed';
import { cropOf, isSphere, photos, videoSources } from './media';
import { Meta } from './Meta';
import { Rail } from './Rail';
import { ReelPhotos } from './ReelPhotos';
import { ReelVideo, type MediaHandle } from './ReelVideo';
import { ScrubBar } from './ScrubBar';
import { usePlayerSettings } from './settings';
import { Captions, MomentComment } from './Spoken';
import { useAsk } from './useAsk';
import { Watch } from './watch';

/** The reel on screen, for what sits above the pager. */
export type Stage = { time: () => number; seek: (seconds: number) => void };
export type WindowName = 'comments' | 'menu' | 'share';

type ReelPageProps = {
  reel: PostedReel;
  index: number;
  room: Room;
  /** The reel on screen. */
  current: boolean;
  /** Holds its player and its pictures. */
  loaded: boolean;
  /** The screen is in front, the app is open, and no window covers the reel. */
  live: boolean;
  /** Seconds to start at. */
  start: number;
  bottomInset: number;
  packId?: string;
  stage: Ref<Stage>;
  /** Why the reel is being left, for the recommendations. */
  leaveReason: () => string;
  onSettled: () => void;
  /** Answers whether the pager goes on to the next reel. */
  onEnd: () => boolean;
  onStep: (step: 1 | -1) => void;
  onWindow: (name: WindowName) => void;
};

type Phase = 'loading' | 'shown' | 'waiting' | 'failed';

/** One reel, filling the pager. */
export function ReelPage({ reel, index, room, current, loaded, live, start, bottomInset, packId, stage, leaveReason, onSettled, onEnd, onStep, onWindow }: ReelPageProps) {
  const router = useRouter();
  const ask = useAsk();
  const like = useLike();
  const save = useSave();
  const toast = useToast();
  const still = useReduceMotion();
  const settings = usePlayerSettings();
  const { color } = useTheme();
  const [clock] = useState(() => new Clock());
  const media = useRef<MediaHandle>(null);

  const sources = videoSources(reel);
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<Phase>('loading');
  // Null: as the phone wants it. With Reduce Motion nothing plays by itself.
  const [choice, setChoice] = useState<boolean | null>(null);
  const [held, setHeld] = useState(false);
  /** Held on the picture: nothing lies over it. (On the bar, the bar stays.) */
  const [clean, setClean] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [burst, setBurst] = useState<{ id: number; x: number; y: number } | null>(null);
  const paused = choice ?? still;
  // Android draws a video that has not run yet as a black field, even with its first picture ready. The poster stays
  // over it until then.
  const [covered, setCovered] = useState(Platform.OS === 'android');

  // A reel that is left or unloaded begins anew.
  const state = `${current} ${loaded}`;
  const [lastState, setLastState] = useState(state);
  if (state !== lastState) {
    setLastState(state);
    if (!current) {
      setChoice(null);
      setExpanded(false);
      setHeld(false);
      setClean(false);
    }
    if (!loaded) {
      setPhase('loading');
      setAttempt(0);
      setCovered(Platform.OS === 'android');
    }
  }

  const seek = (seconds: number) => {
    setCovered(false);
    media.current?.seek(seconds);
  };
  useImperativeHandle(stage, () => ({
    time: () => clock.time,
    seek: (seconds) => {
      seek(seconds);
      setChoice(false);
    },
  }));

  const watch = useRef<Watch>(null);
  const begin = useEffectEvent(() => new Watch(reel, { index, packId }, clock));
  const why = useEffectEvent(() => (phase === 'failed' ? 'playback_error' : leaveReason()));
  useEffect(() => {
    if (!current) return;
    const mine = begin();
    watch.current = mine;
    const timer = setInterval(() => mine.tick(clock.running), 250);
    const app = AppState.addEventListener('change', (next) => {
      if (next === 'active') mine.resume();
      if (next !== 'background') return;
      mine.park();
      void flush();
    });
    return () => {
      clearInterval(timer);
      app.remove();
      mine.leave(why());
      watch.current = null;
    };
  }, [clock, current]);

  const settled = useEffectEvent(() => onSettled());
  useEffect(() => {
    if (current && (phase === 'shown' || phase === 'failed')) settled();
  }, [current, phase]);

  const tell = (error: Error) => toast(errorText(error));
  const setLiked = (on: boolean) => {
    if (!ask(reel.post_id)) return false;
    haptic('tap');
    if (on !== reel.liked_by_me) like.mutate({ id: reel.post_id, on, impressionId: reel.recommendation?.impression_id }, { onError: tell });
    return true;
  };
  const onSave = () => {
    if (!ask(reel.post_id)) return;
    haptic('tap');
    save.mutate({ id: reel.post_id, on: !reel.saved_by_me, impressionId: reel.recommendation?.impression_id }, { onError: tell });
  };
  const toggle = () => setChoice(!paused);

  const shared = {
    ref: media,
    clock,
    active: current,
    play: current && live && !paused && !held && phase !== 'failed',
    start: current ? start : 0,
    onShown: () => setPhase('shown'),
    onFailed: () => (attempt + 1 < sources.length ? setAttempt(attempt + 1) : setPhase('failed')),
    onEnd: () => {
      watch.current?.complete();
      return !expanded && onEnd();
    },
  };
  const isPhoto = reel.media_type === 'image';
  const slides = isPhoto ? photos(reel) : [];
  const poster = mediaUrl(reel.poster_url);
  const pictured = poster ? { uri: poster, headers: mediaHeaders(poster) } : null;
  const picture = pictured ? <Image source={pictured} contentFit="fill" priority={current ? 'high' : 'normal'} style={StyleSheet.absoluteFill} /> : null;

  // A finger that moves scrolls: to the next reel, or to the next photo. Browsers need `touchAction` for it, which works
  // but is not in the types; on the detector it gets lost with the next update. (The worklets plugin takes no spread.)
  const once = useTapGesture({
    runOnJS: true,
    maxDistance: 12,
    // @ts-expect-error See above.
    touchAction: 'manipulation',
    maxDuration: 260,
    onActivate: toggle,
  });
  const twice = useTapGesture({
    runOnJS: true,
    maxDistance: 12,
    // @ts-expect-error See above.
    touchAction: 'manipulation',
    numberOfTaps: 2,
    maxDelay: 260,
    onActivate: ({ x, y }) => {
      if (setLiked(true)) setBurst({ id: Date.now(), x, y });
    },
  });
  const hold = (on: boolean) => {
    setHeld(on);
    setClean(on);
  };
  const press = useLongPressGesture({
    runOnJS: true,
    maxDistance: 12,
    // @ts-expect-error See above.
    touchAction: 'manipulation',
    minDuration: 320,
    onActivate: () => {
      haptic('thud');
      hold(true);
    },
    onFinalize: () => hold(false),
  });
  const touches = useExclusiveGestures(press, twice, once);

  const name = reel.title || 'Untitled reel';
  const actions = [
    { name: 'activate' },
    { name: 'next', label: 'Next reel' },
    { name: 'previous', label: 'Previous reel' },
    { name: 'like', label: reel.liked_by_me ? 'Unlike' : 'Like' },
    { name: 'comments', label: 'Comments' },
  ];
  const act: Record<string, () => void> = {
    activate: toggle,
    next: () => onStep(1),
    previous: () => onStep(-1),
    like: () => setLiked(!reel.liked_by_me),
    comments: () => onWindow('comments'),
  };

  return (
    <View
      aria-hidden={!current}
      accessibilityElementsHidden={!current}
      importantForAccessibility={current ? 'auto' : 'no-hide-descendants'}
      style={{ ...room, overflow: 'hidden', backgroundColor: '#000' }}>
      {loaded && pictured ? <Image source={pictured} blurRadius={36} contentFit="cover" style={[StyleSheet.absoluteFill, { opacity: 0.38 }]} /> : null}
      <GestureDetector gesture={touches}>
        <View
          accessible
          accessibilityRole="button"
          accessibilityLabel={`${name}, ${isPhoto ? (slides.length > 1 ? `${slides.length} photos` : 'photo') : 'video'}${reel.creator ? ` by ${reel.creator.display_name}` : ''}`}
          accessibilityHint={paused ? 'Plays' : 'Pauses'}
          accessibilityActions={actions}
          onAccessibilityAction={({ nativeEvent }) => act[nativeEvent.actionName]?.()}
          onMagicTap={toggle}
          style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
          {!loaded || (isPhoto && phase === 'failed') ? null : isPhoto ? (
            slides.length ? <ReelPhotos {...shared} photos={slides} dwellMs={reel.dwell_ms || 15_000} room={room} /> : null
          ) : (
            <Eye aspect={reel.aspect} crop={cropOf(reel)} room={room}>
              {covered ? null : picture}
              {phase === 'failed' || !sources[attempt] ? null : (
                <ReelVideo key={attempt} {...shared} source={sources[attempt]} muted={settings.muted} onWaiting={() => setPhase('waiting')} onInterrupted={() => setChoice(true)} onMoving={() => setCovered(false)} />
              )}
              {covered ? picture : null}
            </Eye>
          )}
        </View>
      </GestureDetector>

      {burst ? <Burst key={burst.id} {...burst} onDone={() => setBurst(null)} /> : null}
      <View
        pointerEvents="box-none"
        style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24, backgroundColor: phase === 'failed' ? color.mediaScrim : undefined }]}>
        {phase === 'failed' ? (
          <>
            <Text variant="voice" color="onMedia" accessibilityRole="alert" style={{ textAlign: 'center' }}>This reel did not play.</Text>
            <Text color="onMedia" style={{ textAlign: 'center' }}>Check your connection, then try again.</Text>
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button
                label="Try again"
                icon="redo"
                onPress={() => {
                  setAttempt(0);
                  setPhase('loading');
                }}
              />
              <Button label="Next reel" onPress={() => onStep(1)} />
            </View>
          </>
        ) : paused && !held ? (
          <PlayMark />
        ) : current && live && !held && phase !== 'shown' ? (
          <Spinner key={phase} />
        ) : null}
      </View>

      {clean || !loaded ? null : (
        <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, { justifyContent: 'flex-end' }]}>
          <LinearGradient colors={['transparent', 'rgba(0, 0, 0, 0.42)', 'rgba(0, 0, 0, 0.78)']} pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: Math.min(380, room.height * 0.55) }} />
          <View pointerEvents="box-none" style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 12, paddingLeft: 14, paddingRight: 10, opacity: held ? 0 : 1 }}>
            <View pointerEvents="box-none" style={{ flex: 1, gap: 8 }}>
              {current && reel.comments ? <MomentComment comments={reel.comments} clock={clock} onPress={() => onWindow('comments')} /> : null}
              {current && settings.captions && reel.captions_url ? <Captions url={mediaUrl(reel.captions_url)} clock={clock} /> : null}
              <Meta
                reel={reel}
                packId={packId}
                expanded={expanded}
                onExpand={setExpanded}
                onLook={isSphere(reel) ? () => router.push({ pathname: '/look/[postId]', params: { postId: reel.post_id, t: isPhoto ? 0 : clock.time.toFixed(1), slide: isPhoto ? Math.min(slides.length - 1, Math.floor((clock.time / (clock.duration || 1)) * slides.length)) : 0 } }) : null}
              />
            </View>
            <Rail reel={reel} onLike={() => setLiked(!reel.liked_by_me)} onSave={onSave} onComments={() => onWindow('comments')} onShare={() => onWindow('share')} onMore={() => onWindow('menu')} />
          </View>
          <ScrubBar clock={clock} parts={slides.length || 1} onSeek={seek} onHold={setHeld} />
          <View style={{ height: bottomInset }} />
        </View>
      )}
    </View>
  );
}

function PlayMark() {
  const { color, radius } = useTheme();
  return (
    <View aria-hidden pointerEvents="none" style={{ padding: 14, borderRadius: radius.sm, backgroundColor: color.mediaScrim }}>
      <Icon name="play" size={34} color="onMedia" />
    </View>
  );
}

/** Waits a moment: most reels are there before a spinner helps. */
function Spinner() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 500);
    return () => clearTimeout(timer);
  }, []);
  return late ? <ActivityIndicator size="large" color="#fff" accessibilityLabel="Loading" /> : null;
}

const HEART = 96;

/** The heart of a double tap, where the finger was. */
function Burst({ x, y, onDone }: { x: number; y: number; onDone: () => void }) {
  const done = useEffectEvent(onDone);
  useEffect(() => {
    const timer = setTimeout(done, 650);
    return () => clearTimeout(timer);
  }, []);
  return (
    <Animated.View entering={ZoomIn.springify().duration(320)} exiting={FadeOut.duration(220)} pointerEvents="none" style={{ position: 'absolute', left: x - HEART / 2, top: y - HEART / 2 }}>
      <Icon name="like" size={HEART} active />
    </Animated.View>
  );
}
