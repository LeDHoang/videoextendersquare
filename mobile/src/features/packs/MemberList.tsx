import { useEffect, useState } from 'react';
import { Pressable, View, useWindowDimensions } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import type { TilePost } from '@/features/explore/feedItems';
import { Poster } from '@/features/explore/Poster';
import { Icon } from '@/icons';
import { useTheme } from '@/theme';
import { Badge, IconButton, Menu, Text, haptic, useReduceMotion, type MenuItem } from '@/ui';

type MemberListProps = {
  members: TilePost[];
  coverId: string | null;
  onMove: (from: number, to: number) => void;
  onCover: (postId: string) => void;
  onRemove: (post: TilePost) => void;
};

/** The reels of a pack in their order. Drag a row by its grip; its menu moves it without a drag. */
export function MemberList({ members, coverId, onMove, onCover, onRemove }: MemberListProps) {
  const { fontScale } = useWindowDimensions();
  const height = Math.round(76 * Math.min(1.6, Math.max(1, fontScale)));
  const ids = members.map((member) => member.post_id);
  // The rows stand where this list says, so a drop does not flicker while React catches up.
  const order = useSharedValue(ids);
  const key = ids.join();
  useEffect(() => {
    order.set(key ? key.split(',') : []);
  }, [key, order]);
  const [chosen, setChosen] = useState(0);
  const [open, setOpen] = useState(false);

  const last = members.length - 1;
  const post = members[Math.min(chosen, last)];
  const items: MenuItem[] = post
    ? [
        ...(post.post_id === coverId ? [] : [{ label: 'Use as cover', icon: 'image' as const, onPress: () => onCover(post.post_id) }]),
        ...(chosen > 0
          ? [
              { label: 'Move up', onPress: () => onMove(chosen, chosen - 1) },
              { label: 'Move to the top', onPress: () => onMove(chosen, 0) },
            ]
          : []),
        ...(chosen < last
          ? [
              { label: 'Move down', onPress: () => onMove(chosen, chosen + 1) },
              { label: 'Move to the end', onPress: () => onMove(chosen, last) },
            ]
          : []),
        { label: 'Take out of the pack', icon: 'trash', destructive: true, onPress: () => onRemove(post) },
      ]
    : [];

  return (
    <>
      <View style={{ height: height * members.length }}>
        {members.map((member, index) => (
          <MemberRow
            key={member.post_id}
            post={member}
            index={index}
            count={members.length}
            height={height}
            isCover={member.post_id === coverId}
            order={order}
            onMove={onMove}
            onMenu={() => {
              setChosen(index);
              setOpen(true);
            }}
          />
        ))}
      </View>
      <Menu open={open} onClose={() => setOpen(false)} title={post?.title || 'Untitled'} items={items} />
    </>
  );
}

type MemberRowProps = {
  post: TilePost;
  index: number;
  count: number;
  height: number;
  isCover: boolean;
  order: SharedValue<string[]>;
  onMove: (from: number, to: number) => void;
  onMenu: () => void;
};

function MemberRow({ post, index, count, height, isCover, order, onMove, onMenu }: MemberRowProps) {
  const { color, radius, motion } = useTheme();
  const duration = useReduceMotion() ? 0 : motion.fast;
  const id = post.post_id;
  const dragging = useSharedValue(false);
  const y = useSharedValue(0);

  const pan = usePanGesture({
    // Before the page around it starts to scroll.
    minDistance: 2,
    onActivate: () => {
      y.set(index * height);
      dragging.set(true);
      scheduleOnRN(haptic, 'tap');
    },
    onUpdate: (event) => {
      if (!dragging.get()) return;
      y.set(Math.min((count - 1) * height, Math.max(0, index * height + event.translationY)));
      const from = order.get().indexOf(id);
      const to = Math.round(y.get() / height);
      if (from < 0 || from === to) return;
      const next = [...order.get()];
      next.splice(to, 0, ...next.splice(from, 1));
      order.set(next);
    },
    onDeactivate: () => {
      dragging.set(false);
      const to = order.get().indexOf(id);
      if (to >= 0 && to !== index) scheduleOnRN(onMove, index, to);
    },
  });

  const place = useAnimatedStyle(() => {
    const slot = order.get().indexOf(id);
    const isUp = dragging.get();
    return {
      transform: [{ translateY: isUp ? y.get() : withTiming((slot < 0 ? index : slot) * height, { duration }) }],
      zIndex: isUp ? 1 : 0,
      backgroundColor: isUp ? color.pressed : color.bg,
    };
  });

  const title = post.title || 'Untitled';
  return (
    <Animated.View style={[{ position: 'absolute', left: 0, right: 0, height, flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1, borderColor: color.rule }, place]}>
      <GestureDetector gesture={pan}>
        {/* The menu does the same for a screen reader. */}
        <View aria-hidden style={{ width: 48, height, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="drag" size={22} color="ink2" />
        </View>
      </GestureDetector>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Reel ${index + 1} of ${count}, ${title}${isCover ? ', cover' : ''}`}
        accessibilityHint="Opens its actions"
        onPress={onMenu}
        style={{ flex: 1, height, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <Poster post={post} style={{ width: 44, height: 58, borderRadius: radius.sm, borderWidth: 1, borderColor: color.ruleStrong }} />
        <View style={{ flex: 1, gap: 2 }}>
          <Text variant="bodyStrong" numberOfLines={1} maxFontSizeMultiplier={1.6}>
            {title}
          </Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            {isCover ? <Badge label="Cover" /> : null}
            <Text variant="caption" color="ink3" numberOfLines={1} maxFontSizeMultiplier={1.6} style={{ flexShrink: 1 }}>
              @{post.creator.username}
            </Text>
          </View>
        </View>
      </Pressable>
      <IconButton icon="more" label={`Actions for ${title}`} onPress={onMenu} />
    </Animated.View>
  );
}
