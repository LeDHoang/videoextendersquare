import { useEvent } from 'expo';
import { Image } from 'expo-image';
import { VideoView, useVideoPlayer } from 'expo-video';
import { useEffect, useState } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';

import { mediaUrl } from '@/api/client';
import { Icon } from '@/icons';
import { mediaHeaders } from '@/session/jar';
import { useTheme } from '@/theme';

import type { UploadFile } from './types';

const fill = { position: 'absolute', inset: 0 } as const;
type Source = { uri: string; headers?: Record<string, string> };
type Fit = 'cover' | 'contain';

function Clip({ source, label, onError }: { source: Source; label: string; onError: () => void }) {
  const player = useVideoPlayer(source);
  const { status } = useEvent(player, 'statusChange', { status: player.status });
  useEffect(() => {
    if (status === 'error') onError();
  }, [status, onError]);
  return <VideoView player={player} contentFit="contain" accessibilityLabel={label} style={fill} />;
}

/** The picked file as the phone shows it, or as the server converted it when the phone cannot. */
export function Preview({ file, label, fit = 'contain', style }: { file: UploadFile; label: string; fit?: Fit; style?: StyleProp<ViewStyle> }) {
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
        <Clip key={source.uri} source={source} label={label} onError={() => setFailed(source.uri)} />
      ) : (
        <Image source={source} contentFit={fit} accessible accessibilityLabel={label} onError={() => setFailed(source.uri)} style={fill} />
      )}
    </View>
  );
}
