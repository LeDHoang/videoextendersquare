import { Image } from 'expo-image';
import { View, type StyleProp, type ViewStyle } from 'react-native';

import { mediaUrl } from '@/api/client';
import type { TilePost } from '@/features/explore/feedItems';
import { useTheme } from '@/theme';
import { Text } from '@/ui';

export type PosterPost = Pick<TilePost, 'title' | 'media_type' | 'poster_url' | 'preview_url' | 'stereo_layout' | 'stereo_crop'>;

/** The still picture of a post. It fills its frame, which gives the shape. Decoration: the button around it has the name. */
export function Poster({ post, style }: { post: PosterPost; style?: StyleProp<ViewStyle> }) {
  const { color } = useTheme();
  // For a video, `preview_url` is a film.
  const uri = mediaUrl(post.poster_url ?? (post.media_type === 'image' ? post.preview_url : null));
  // Until the left-eye copy exists the picture holds both eyes: show the first half.
  const half = post.stereo_crop ? post.stereo_layout : 'mono';
  return (
    <View aria-hidden style={[{ overflow: 'hidden', backgroundColor: color.surface3 }, style]}>
      {uri ? (
        <Image
          source={uri}
          recyclingKey={uri}
          contentFit="cover"
          contentPosition={half === 'sbs' ? 'left' : half === 'tb' ? 'top' : 'center'}
          transition={120}
          style={{ width: half === 'sbs' ? '200%' : '100%', height: half === 'tb' ? '200%' : '100%' }}
        />
      ) : (
        <Text variant="heading" color="ink3" numberOfLines={3} maxFontSizeMultiplier={1.2} style={{ padding: 10 }}>
          {post.title}
        </Text>
      )}
    </View>
  );
}
