import { useVideoPlayer, VideoView } from 'expo-video';
import { useEffect, useState } from 'react';

import { mediaUrl } from '@/api/client';

// Clips are as long as their video and have no bitrate limit: the first seconds, again and again, cap the data.
const LOOP_S = 10;

/** The moving picture of a tile, silent. It covers the poster from its first frame on. */
export function PreviewClip({ clip }: { clip: string }) {
  const [started, setStarted] = useState(false);
  const player = useVideoPlayer(
    { uri: mediaUrl(clip)!, useCaching: true },
    (created) => {
      created.muted = true;
      created.loop = true;
      created.audioMixingMode = 'mixWithOthers';
      created.keepScreenOnWhilePlaying = false;
      created.allowsExternalPlayback = false;
      created.bufferOptions = { preferredForwardBufferDuration: 4, maxBufferBytes: 4_000_000, minBufferForPlayback: 1 };
      created.timeUpdateEventInterval = 1;
      created.play();
    },
  );
  useEffect(() => {
    const updates = player.addListener('timeUpdate', ({ currentTime }) => {
      if (currentTime >= LOOP_S) player.currentTime = 0;
    });
    return () => updates.remove();
  }, [player]);
  return (
    <VideoView
      player={player}
      nativeControls={false}
      contentFit="cover"
      playsInline
      pointerEvents="none"
      onFirstFrameRender={() => setStarted(true)}
      style={{ position: 'absolute', width: '100%', height: '100%', opacity: started ? 1 : 0 }}
    />
  );
}
