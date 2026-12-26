import { useEvent } from 'expo';
import { Image } from 'expo-image';
import { VideoView, useVideoPlayer, type VideoPlayer } from 'expo-video';
import { useEffect, useRef, useState } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';

import { mediaUrl } from '@/api/client';
import { Icon } from '@/icons';
import { mediaHeaders } from '@/session/jar';
import { useTheme } from '@/theme';

import type { UploadFile, UploadPost } from './types';

const fill = { position: 'absolute', inset: 0 } as const;
type Source = { uri: string; headers?: Record<string, string> };
type Fit = 'cover' | 'contain';
export type Shown = Pick<UploadFile, 'uri' | 'kind' | 'result'>;

/** What the post shows: its first file, or the AI version of it. */
export function shownOf({ files: [file], render }: UploadPost): Shown {
  const url = render?.phase === 'ready' ? mediaUrl(render.url) : null;
  return url ? { uri: url, kind: file.kind, result: null } : file;
}

/** Shows the picture at this second. */
function stand(player: VideoPlayer, at: number) {
  player.pause();
  player.currentTime = at;
}

function Clip({ source, label, at, onError }: { source: Source; label: string; at: number; onError: () => void }) {
  const player = useVideoPlayer(source);
  const { status } = useEvent(player, 'statusChange', { status: player.status });
  useEffect(() => {
    if (status === 'error') onError();
  }, [status, onError]);
  const isReady = status === 'readyToPlay';
  // Once per place: the clip is ready again after every wait, also while the person plays it.
  const stood = useRef(0);
  useEffect(() => {
    if (!isReady || stood.current === at) return;
    stood.current = at;
    stand(player, at);
  }, [at, player, isReady]);
  return <VideoView player={player} contentFit="contain" accessibilityLabel={label} style={fill} />;
}

/** The picked file as the phone shows it, or as the server converted it when the phone cannot. */
export function Preview({ file, label, at = 0, fit = 'contain', style }: { file: Shown; label: string; /** Seconds: where the video stands. */ at?: number; fit?: Fit; style?: StyleProp<ViewStyle> }) {
  const { color } = useTheme();
  const [failed, setFailed] = useState<string | null>(null);
  const converted = mediaUrl(file.result?.preview_url);
  const uri = failed === null ? file.uri : failed === file.uri ? converted : null;
  const source = uri ? { uri, headers: mediaHeaders(uri) } : null;
  return (
    <View style={[{ alignItems: 'center', justifyContent: 'center', overflow: 'hidden', backgroundColor: color.surface3 }, style]}>
      {!source ? (
        <View accessible accessibilityRole="image" accessibilityLabel={`${label}, no preview`}>
          <Icon name={file.kind === 'video' ? 'video' : 'image'} size={32} color="ink3" />
        </View>
      ) : file.kind === 'video' ? (
        <Clip key={source.uri} source={source} label={label} at={at} onError={() => setFailed(source.uri)} />
      ) : (
        <Image source={source} contentFit={fit} accessible accessibilityLabel={label} onError={() => setFailed(source.uri)} style={fill} />
      )}
    </View>
  );
}
