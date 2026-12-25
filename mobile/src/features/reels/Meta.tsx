import { useRouter } from 'expo-router';
import { Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { useFollow } from '@/api/engagement';
import { locationKey, placeName } from '@/features/explore/locationKey';
import { askForNotifications } from '@/features/notifications/permission';
import { Icon, type IconName } from '@/icons';
import { formatRelativeTime } from '@/lib/format';
import { useTheme } from '@/theme';
import { Avatar, Text, errorText, haptic, useToast } from '@/ui';
import type { PostedReel } from './feed';
import { formatLabel, isAiEdited } from './media';
import { useAsk } from './useAsk';
import { recordReelEvent } from './watch';

/** Longer captions fold to two lines. */
const FOLD = 90;
/** So do longer titles. */
const FOLD_TITLE = 45;

type MetaProps = { reel: PostedReel; packId?: string; expanded: boolean; onExpand: (expanded: boolean) => void; onLook: (() => void) | null };

/** Who made it, what it is, and where the words lead. */
export function Meta({ reel, packId, expanded, onExpand, onLook }: MetaProps) {
  const { color, radius } = useTheme();
  const { height } = useWindowDimensions();
  const router = useRouter();
  const ask = useAsk();
  const follow = useFollow();
  const toast = useToast();
  const { creator } = reel;
  const place = locationKey(reel.location);
  // One row, with the place.
  const tags = expanded ? reel.tags : reel.tags.slice(0, place ? 2 : 3);
  const folds = (reel.title?.length ?? 0) > FOLD_TITLE || reel.caption.length > FOLD || reel.caption.includes('\n') || expanded || tags.length < reel.tags.length;
  const following = reel.viewer_state.following_creator;
  const format = formatLabel(reel);

  return (
    <View pointerEvents="box-none" style={{ gap: 6 }}>
      {onLook ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Look around, ${format}`}
          onPress={onLook}
          style={({ pressed }) => ({ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingHorizontal: 12, marginBottom: 4, borderRadius: radius.sm, backgroundColor: pressed ? color.accentPressed : color.accent })}>
          <Icon name="look-around" size={22} color="onAccent" accent="onAccent" />
          <Text variant="label" color="onAccent">Look around</Text>
          <Text variant="caption" color="onAccent">{format}</Text>
        </Pressable>
      ) : null}

      {creator ? (
        <View pointerEvents="box-none" style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={`${creator.display_name}, @${creator.username}`}
            onPress={() => {
              recordReelEvent('profile_open', reel, packId, { target_user_id: creator.id });
              router.push({ pathname: '/profile/[username]', params: { username: creator.username } });
            }}
            style={({ pressed }) => ({ flexShrink: 1, minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 10, opacity: pressed ? 0.6 : 1 })}>
            <Avatar user={creator} size={38} style={{ borderColor: color.onMedia }} />
            <View style={{ flexShrink: 1 }}>
              <Text variant="bodyStrong" color="onMedia" numberOfLines={1} maxFontSizeMultiplier={1.6} style={{ lineHeight: 20 }}>{creator.display_name}</Text>
              <Text variant="caption" color="ink2" numberOfLines={1} maxFontSizeMultiplier={1.5}>
                @{creator.username} · {formatRelativeTime(reel.created_at)}
              </Text>
            </View>
          </Pressable>
          {creator.is_me ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={following ? `Following ${creator.display_name}` : `Follow ${creator.display_name}`}
              accessibilityState={{ selected: following }}
              hitSlop={6}
              onPress={() => {
                if (!ask(reel.post_id)) return;
                haptic('tap');
                follow.mutate(
                  { username: creator.username, on: !following, impressionId: reel.recommendation?.impression_id },
                  { onSuccess: () => void (following || askForNotifications()), onError: (error) => toast(errorText(error)) },
                );
              }}
              style={({ pressed }) => ({ minHeight: 34, justifyContent: 'center', paddingHorizontal: 12, borderWidth: 1, borderColor: color.onMedia, borderRadius: radius.sm, backgroundColor: following ? 'transparent' : color.onMedia, opacity: pressed ? 0.6 : 1 })}>
              <Text variant="smallStrong" color={following ? 'onMedia' : 'carbon'} maxFontSizeMultiplier={1.4}>{following ? 'Following' : 'Follow'}</Text>
            </Pressable>
          )}
        </View>
      ) : null}

      <ScrollView scrollEnabled={expanded} style={{ flexGrow: 0, maxHeight: height * 0.36 }} contentContainerStyle={{ gap: 4 }} nestedScrollEnabled>
        {reel.title ? <Text variant="heading" color="onMedia" numberOfLines={expanded ? undefined : 2}>{reel.title}</Text> : null}
        {reel.caption ? (
          <Text variant="small" color="onMedia" numberOfLines={expanded ? undefined : 2}>{reel.caption}</Text>
        ) : null}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 14 }}>
          {isAiEdited(reel) ? (
            <View style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.sm, backgroundColor: color.spot }}>
              <Text variant="kicker" color="onSpot">AI edited</Text>
            </View>
          ) : null}
          {place ? <Words icon="location" label={placeName(reel.location)} onPress={() => router.push({ pathname: '/explore/location/[key]', params: { key: place } })} /> : null}
          {tags.map((tag) => (
            <Words key={tag} label={`#${tag}`} onPress={() => router.push({ pathname: '/explore/tag/[tag]', params: { tag } })} />
          ))}
          {folds ? (
            <Pressable accessibilityRole="button" accessibilityState={{ expanded }} hitSlop={{ left: 8, right: 8 }} onPress={() => onExpand(!expanded)} style={{ minHeight: 36, justifyContent: 'center' }}>
              <Text variant="smallStrong" color="ink2">{expanded ? 'Less' : 'More'}</Text>
            </Pressable>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

function Words({ label, icon, onPress }: { label: string; icon?: IconName; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="link" onPress={onPress} hitSlop={{ left: 6, right: 6 }} style={({ pressed }) => ({ minHeight: 36, flexDirection: 'row', alignItems: 'center', gap: 5, opacity: pressed ? 0.6 : 1 })}>
      {icon ? <Icon name={icon} size={15} color="onMedia" /> : null}
      <Text variant="smallStrong" color="onMedia">{label}</Text>
    </Pressable>
  );
}
