import { useEventListener } from 'expo';
import { useVideoPlayer, VideoView, type VideoPlayer } from 'expo-video';
import { useEffect, useImperativeHandle, useMemo, useRef, type Ref } from 'react';
import { mediaHeaders } from '@/session/jar';
import type { Clock } from './clock';

export type MediaHandle = { seek: (seconds: number) => void };

export type MediaProps = {
  ref: Ref<MediaHandle>;
  clock: Clock;
  /** On screen. Off screen it stands at its start with the first seconds loaded. */
  active: boolean;
  play: boolean;
  muted: boolean;
  /** Seconds to start at. */
  start: number;
  /** The first picture is there; after a stall, the picture runs again. */
  onShown: () => void;
  onWaiting: () => void;
  onFailed: () => void;
  /** Answers whether the player goes on to the next reel. If not, this one starts over. */
  onEnd: () => boolean;
  /** A call, another app's sound or the system paused it. */
  onInterrupted: () => void;
};

const TICK_S = 0.25;
const NEAR = { preferredForwardBufferDuration: 4, minBufferForPlayback: 1, maxBufferBytes: 6_000_000 };
const ON_SCREEN = { preferredForwardBufferDuration: 20, minBufferForPlayback: 1, maxBufferBytes: 0 };

/** One video file in a player of its own. The player is released with the component. */
export function ReelVideo({ ref, source, clock, active, play, muted, start, onMoving, ...on }: MediaProps & { source: string; onMoving: () => void }) {
  // Another cookie must not start the video over.
  const headers = useMemo(() => mediaHeaders(source), [source]);
  const player = useVideoPlayer(
    { uri: source, headers, useCaching: true },
    (fresh) => {
      fresh.muted = muted;
      fresh.timeUpdateEventInterval = TICK_S;
      fresh.bufferOptions = NEAR;
    },
    // No `videoChangeFrameRateStrategy` here: expo-video 58.0.14 sets it off the main thread, and Android then
    // refuses to make the player ("Player is accessed on the wrong thread").
  );
  const started = useRef(start === 0);

  useImperativeHandle(ref, () => ({ seek: (seconds) => seek(player, clock, seconds) }), [player, clock]);
  useEffect(() => setSound(player, muted), [player, muted]);
  useEffect(() => {
    setBuffer(player, active);
    if (!active) return;
    // Back to the start for when the viewer returns.
    return () => {
      if (started.current) seek(player, clock, 0);
    };
  }, [player, clock, active]);
  const check = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    if (play) player.play();
    else player.pause();
    return () => clearTimeout(check.current);
  }, [player, play]);
  const checkInterrupted = () => {
    const atEnd = player.duration > 0 && player.currentTime > player.duration - 0.3;
    if (!player.playing && player.status === 'readyToPlay' && !atEnd) on.onInterrupted();
  };

  useEventListener(player, 'playingChange', ({ isPlaying }) => {
    clock.run(isPlaying);
    clearTimeout(check.current);
    if (isPlaying) on.onShown();
    // A stall says so in `status` a moment later; a pause that nobody asked for does not.
    else if (play) check.current = setTimeout(checkInterrupted, 400);
  });
  useEventListener(player, 'statusChange', ({ status }) => {
    if (status === 'error') on.onFailed();
    if (status === 'loading' && play) on.onWaiting();
    if (status !== 'readyToPlay') return;
    if (!started.current) seek(player, clock, start);
    started.current = true;
    on.onShown();
  });
  useEventListener(player, 'timeUpdate', ({ currentTime }) => {
    clock.set(currentTime, player.duration);
    if (player.playing && currentTime > 0) onMoving();
  });
  useEventListener(player, 'playToEnd', () => {
    clock.set(player.duration, player.duration);
    if (!on.onEnd()) player.replay();
  });

  return (
    <VideoView
      player={player}
      nativeControls={false}
      allowsPictureInPicture={false}
      contentFit="fill"
      // Only this one is cut and moved with the page around it.
      surfaceType="textureView"
      playsInline
      style={{ width: '100%', height: '100%', position: 'absolute' }}
    />
  );
}

function seek(player: VideoPlayer, clock: Clock, seconds: number) {
  player.currentTime = seconds;
  clock.set(seconds, player.duration);
}

function setSound(player: VideoPlayer, muted: boolean) {
  player.muted = muted;
}

function setBuffer(player: VideoPlayer, active: boolean) {
  player.bufferOptions = active ? ON_SCREEN : NEAR;
}
