import { LinearGradient } from 'expo-linear-gradient';
import { useSyncExternalStore, type ReactNode } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import type { Pack } from '@/api/types';
import type { TilePost } from '@/features/explore/feedItems';
import { kindLabels, packLabel, packState, postLabel } from '@/features/explore/labels';
import { Poster } from '@/features/explore/Poster';
import { PreviewClip } from '@/features/explore/PreviewClip';
import { clipOf, type PlayingStore } from '@/features/explore/previews';
import { Icon, type IconName } from '@/icons';
import { formatCount } from '@/lib/format';
import { useTheme } from '@/theme';
import { Badge, Text, haptic } from '@/ui';

type TileProps = {
  width: number;
  height: number;
  onOpen: () => void;
  /** The actions for this tile, after a long press. */
  onMenu: () => void;
  /** On the page of their creator. */
  hideCreator?: boolean;
};

/** The whole tile is one button: small keys on half a phone's width would be too small to hit. */
function Frame({ width, height, label, onOpen, onMenu, children }: Omit<TileProps, 'hideCreator'> & { label: string; children: ReactNode }) {
  const { color, radius } = useTheme();
  const menu = () => {
    haptic('thud');
    onMenu();
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityActions={[{ name: 'menu', label: 'More actions' }]}
      onAccessibilityAction={menu}
      onPress={onOpen}
      onLongPress={menu}
      style={({ pressed }) => ({
        width,
        height,
        overflow: 'hidden',
        borderRadius: radius.sm,
        borderWidth: 1,
        borderColor: color.ruleStrong,
        backgroundColor: color.surface2,
        transform: [{ scale: pressed ? 0.98 : 1 }],
      })}>
      {children}
    </Pressable>
  );
}

export function ReelTile({ post, playing, hideCreator = false, ...frame }: TileProps & { post: TilePost; playing: PlayingStore }) {
  const isPlaying = useSyncExternalStore(playing.subscribe, () => playing.get().has(post.post_id), () => false);
  const clip = clipOf(post);
  return (
    <Frame {...frame} label={postLabel(post, hideCreator)}>
      <Poster post={post} style={StyleSheet.absoluteFill} />
      {isPlaying && clip ? <PreviewClip clip={clip} /> : null}
      <View style={{ position: 'absolute', top: 6, left: 6, right: 6, flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}>
        {post.visibility === 'private' ? <Badge tone="spot" label="Private" /> : null}
        {kindLabels(post).map((label) => (
          <Badge key={label} tone="media" label={label} />
        ))}
      </View>
      <LinearGradient colors={['rgba(12, 10, 8, 0)', 'rgba(12, 10, 8, 0.82)']} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, paddingTop: 28, paddingHorizontal: 8, paddingBottom: 7, gap: 2 }}>
        {post.title ? (
          <Text variant="smallStrong" color="onMedia" numberOfLines={frame.height > 170 ? 2 : 1} maxFontSizeMultiplier={1.3} style={{ lineHeight: 18 }}>
            {post.title}
          </Text>
        ) : null}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          {hideCreator ? null : (
            <Text variant="caption" color="onMedia" numberOfLines={1} maxFontSizeMultiplier={1.2} style={{ flex: 1, fontSize: 12 }}>
              @{post.creator.username}
            </Text>
          )}
          <Count icon="like" value={post.likes} active={post.viewer_state.liked} />
          {hideCreator ? <Count icon="view" value={post.views} /> : null}
        </View>
      </LinearGradient>
    </Frame>
  );
}

function Count({ icon, value, active = false }: { icon: IconName; value: number; active?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
      <Icon name={icon} size={14} color="onMedia" accent="onMedia" active={active} />
      <Text variant="caption" color="onMedia" maxFontSizeMultiplier={1.2} style={{ fontSize: 12 }}>
        {formatCount(value)}
      </Text>
    </View>
  );
}

/** Looks like a small magazine: its cover pictures over a printed title. */
export function PackTile({ pack, hideCreator = false, ...frame }: TileProps & { pack: Pack }) {
  const state = packState(pack);
  return (
    <Frame {...frame} label={packLabel(pack, hideCreator)}>
      <PackCover pack={pack} style={{ flex: 1 }} />
      <View style={{ position: 'absolute', top: 6, left: 6, flexDirection: 'row', gap: 4 }}>
        <Badge tone="accent" label={`Pack · ${pack.reel_count}`} />
        {state ? <Badge tone="spot" label={state} /> : null}
      </View>
      <PackTitle pack={pack} detail={hideCreator ? `${formatCount(pack.likes)} ${pack.likes === 1 ? 'like' : 'likes'}` : `@${pack.creator.username}`} />
    </Frame>
  );
}

function PackTitle({ pack, detail }: { pack: Pack; detail: string }) {
  const { color } = useTheme();
  return (
    <View style={{ paddingHorizontal: 8, paddingTop: 6, paddingBottom: 7, borderTopWidth: 3, borderColor: color.accent, backgroundColor: color.surface }}>
      <Text variant="heading" accessibilityRole="none" numberOfLines={1} maxFontSizeMultiplier={1.2} style={{ fontSize: 16, lineHeight: 20 }}>
        {pack.title}
      </Text>
      <Text variant="caption" color="ink3" numberOfLines={1} maxFontSizeMultiplier={1.2} style={{ fontSize: 12, lineHeight: 16 }}>
        {detail}
      </Text>
    </View>
  );
}

/** The cover reel, with the next two beside it when there are enough. */
export function PackCover({ pack, style }: { pack: Pick<Pack, 'cover_items' | 'title'>; style?: object }) {
  const { color } = useTheme();
  const [cover, ...rest] = pack.cover_items;
  return (
    <View aria-hidden style={[{ flexDirection: 'row', gap: 1, backgroundColor: color.ruleStrong }, style]}>
      {cover ? <Poster post={cover} style={{ flex: 2 }} /> : <View style={{ flex: 1, backgroundColor: color.surface3 }} />}
      {rest.length >= 2 ? (
        <View style={{ flex: 1, gap: 1 }}>
          <Poster post={rest[0]} style={{ flex: 1 }} />
          <Poster post={rest[1]} style={{ flex: 1 }} />
        </View>
      ) : null}
    </View>
  );
}
