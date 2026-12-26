import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { memo, useSyncExternalStore } from 'react';
import { Pressable, View, type StyleProp, type ViewStyle } from 'react-native';

import { mediaUrl } from '@/api/client';
import type { Pack, PostCard } from '@/api/types';
import { PreviewClip } from '@/features/explore/PreviewClip';
import { clipOf, type PlayingStore } from '@/features/explore/previews';
import { Icon, type IconName } from '@/icons';
import { openLink } from '@/lib/links';
import { useTheme } from '@/theme';
import { Button, Text, haptic } from '@/ui';

import { describe, linkParts, type ThreadItem } from './display';
import type { Message } from './types';

const CARD = 240;
const TAP = { reel: 'Opens the reel', pack: 'Opens the Reel Pack' } as Record<string, string>;

type BubbleProps = {
  item: ThreadItem;
  /** The other person, for a screen reader. */
  name: string;
  /** The keys of the reels that play now. */
  playing: PlayingStore;
  onMenu: (item: ThreadItem) => void;
  onRetry: (key: string) => void;
  onDiscard: (key: string) => void;
};

/** One message, with the day above it and the time and receipt below it where they belong. */
export const Bubble = memo(function Bubble({ item, name, playing, onMenu, onRetry, onDiscard }: BubbleProps) {
  const router = useRouter();
  const { color, radius } = useTheme();
  const { message, mine, status } = item;
  const isCard = (message.kind === 'reel' && message.post !== null) || (message.kind === 'pack' && message.pack !== null);
  const isBare = message.kind === 'emote' || message.kind === 'gif';
  const hasMenu = !message.deleted;
  const open = () => {
    if (message.post) router.push({ pathname: '/reels/[postId]', params: { postId: message.post.post_id } });
    else if (message.pack) router.push({ pathname: '/packs/[packId]', params: { packId: message.pack.id } });
  };
  const menu = () => {
    haptic('thud');
    onMenu(item);
  };
  const state = status === 'failed' ? 'Not sent' : item.receipt;
  const note = isCard ? message.content.text : '';
  const label = [mine ? 'You' : name, describe(message), note, item.time, state].filter(Boolean).join(', ');

  return (
    <View style={{ paddingHorizontal: 16, paddingTop: item.joined ? 3 : 12 }}>
      {item.day ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingTop: 8, paddingBottom: 14 }}>
          <View style={{ flex: 1, height: 1, backgroundColor: color.rule }} />
          <Text variant="kicker" color="ink3" accessibilityRole="header">{item.day}</Text>
          <View style={{ flex: 1, height: 1, backgroundColor: color.rule }} />
        </View>
      ) : null}
      <Pressable
        accessibilityRole={isCard ? 'button' : 'text'}
        accessibilityLabel={label}
        accessibilityHint={isCard ? TAP[message.kind] : undefined}
        accessibilityActions={hasMenu ? [{ name: 'menu', label: 'More' }] : undefined}
        onAccessibilityAction={() => onMenu(item)}
        onPress={isCard ? open : undefined}
        onLongPress={hasMenu ? menu : undefined}
        delayLongPress={350}
        style={({ pressed }) => [
          { alignSelf: mine ? 'flex-end' : 'flex-start', maxWidth: '82%', opacity: status === 'sending' || status === 'waiting' ? 0.6 : pressed && isCard ? 0.8 : 1 },
          isBare ? null : {
            borderWidth: 1, borderRadius: radius.sm, overflow: 'hidden',
            borderColor: status === 'failed' ? color.dangerBorder : mine ? color.accentBorder : color.rule,
            backgroundColor: mine ? color.accentDim : color.surface,
          },
          isCard ? { width: CARD } : null,
        ]}>
        <Content message={message} itemKey={item.key} playing={playing} />
      </Pressable>
      {status === 'failed' ? (
        <View style={{ alignItems: 'flex-end', gap: 6, paddingTop: 5 }}>
          <Text variant="small" color="danger" style={{ textAlign: 'right' }}>{item.error && item.error !== 'Not sent.' ? `Not sent. ${item.error}` : 'Not sent.'}</Text>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button label="Delete" size="sm" variant="quiet" onPress={() => onDiscard(item.key)} />
            <Button label="Try again" size="sm" icon="redo" onPress={() => onRetry(item.key)} />
          </View>
        </View>
      ) : item.time || state ? (
        // Read out with the message.
        <Text aria-hidden variant="caption" color="ink3" style={{ paddingTop: 4, alignSelf: mine ? 'flex-end' : 'flex-start' }}>
          {[item.time, state].filter(Boolean).join(' · ')}
        </Text>
      ) : null}
    </View>
  );
});

type ContentProps = { message: Message; itemKey: string; playing: PlayingStore };

function Content({ message, itemKey, playing }: ContentProps) {
  const { kind, content, post, pack } = message;
  if (message.deleted || message.encryption_unavailable) return <Words muted>{message.deleted ? 'Message deleted' : 'This message cannot be read.'}</Words>;
  if (kind === 'emote') return <Text allowFontScaling={false} style={{ fontSize: 46, lineHeight: 58 }}>{message.text}</Text>;
  if (kind === 'gif') return <Gif url={content.url} still={content.preview_url} />;
  if (kind === 'reel') return post ? <ReelCard post={post} note={content.text} itemKey={itemKey} playing={playing} /> : <Gone what="This reel is no longer here." note={content.text} />;
  if (kind === 'pack') return pack ? <PackCard pack={pack} note={content.text} /> : <Gone what="This Reel Pack is no longer here." note={content.text} />;
  return <Words>{message.text}</Words>;
}

function Words({ children, muted = false }: { children: string; muted?: boolean }) {
  return (
    <Text color={muted ? 'ink3' : 'ink'} style={{ paddingHorizontal: 12, paddingVertical: 8 }}>
      {linkParts(children).map((part, index) => (index % 2 ? (
        <Text key={index} accessibilityRole="link" onPress={() => openLink(part)} style={{ textDecorationLine: 'underline' }}>{part}</Text>
      ) : part))}
    </Text>
  );
}

function Gone({ what, note }: { what: string; note?: string }) {
  return (
    <View>
      <Words muted>{what}</Words>
      {note ? <Words>{note}</Words> : null}
    </View>
  );
}

function Gif({ url, still }: { url?: string; still?: string }) {
  const { color, radius } = useTheme();
  return <Image source={url} placeholder={still} contentFit="contain" style={{ width: 220, height: 170, borderRadius: radius.sm, backgroundColor: color.surface2 }} />;
}

function ReelCard({ post, note, itemKey, playing }: { post: PostCard; note?: string } & Omit<ContentProps, 'message'>) {
  const isPlaying = useSyncExternalStore(playing.subscribe, () => playing.get().has(itemKey), () => false);
  const clip = clipOf(post);
  const isImage = post.media_type === 'image';
  const kind = post.projection === 'equirect360' ? '360°' : post.projection === 'equirect180' ? '180°' : post.stereo_layout !== 'mono' ? '3D' : null;
  return (
    <Card icon={isImage ? 'image' : 'play'} kicker={[isImage ? 'Photo' : 'Reel', kind].filter(Boolean).join(' · ')} title={post.title || 'Untitled'} by={post.creator.username} note={note}>
      <Picture uri={post.poster_url ?? (isImage ? post.preview_url ?? post.url : null)} eyes={post.stereo_crop ? post.stereo_layout : 'mono'} style={{ flex: 1 }} />
      {isPlaying && clip ? <PreviewClip clip={clip} /> : null}
    </Card>
  );
}

function PackCard({ pack, note }: { pack: Pack; note?: string }) {
  return (
    <Card icon="reel-pack" kicker={`Reel Pack · ${pack.reel_count}`} title={pack.title} by={pack.creator.username} note={note}>
      <Picture uri={pack.cover_url} style={{ flex: 2 }} />
      <View style={{ flex: 1, gap: 2, marginLeft: 2 }}>
        {pack.cover_items.slice(1, 3).map((post) => (
          <Picture key={post.post_id} uri={post.poster_url ?? post.preview_url} eyes={post.stereo_crop ? post.stereo_layout : 'mono'} style={{ flex: 1 }} />
        ))}
      </View>
    </Card>
  );
}

type CardProps = { icon: IconName; kicker: string; title: string; by: string; note?: string; children: React.ReactNode };

function Card({ icon, kicker, title, by, note, children }: CardProps) {
  const { color } = useTheme();
  return (
    <>
      <View style={{ flexDirection: 'row', height: 150, backgroundColor: color.carbon }}>{children}</View>
      <View style={{ gap: 2, paddingHorizontal: 12, paddingVertical: 9 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Icon name={icon} size={16} />
          <Text variant="kicker" color="ink3" numberOfLines={1} style={{ flex: 1 }}>{kicker}</Text>
        </View>
        <Text variant="bodyStrong" numberOfLines={2}>{title}</Text>
        <Text variant="caption" color="ink3" numberOfLines={1}>{`@${by}`}</Text>
      </View>
      {note ? (
        <View style={{ borderTopWidth: 1, borderColor: color.rule }}>
          <Words>{note}</Words>
        </View>
      ) : null}
    </>
  );
}

/** A still picture. A raw stereo picture shows its left or upper eye only. */
function Picture({ uri, eyes = 'mono', style }: { uri: string | null; eyes?: PostCard['stereo_layout']; style: StyleProp<ViewStyle> }) {
  return (
    <View style={[{ overflow: 'hidden' }, style]}>
      <Image
        source={mediaUrl(uri)}
        recyclingKey={uri}
        contentFit="cover"
        transition={120}
        style={{ width: eyes === 'sbs' ? '200%' : '100%', height: eyes === 'tb' ? '200%' : '100%' }}
      />
    </View>
  );
}
