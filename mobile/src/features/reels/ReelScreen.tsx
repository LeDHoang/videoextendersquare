import { useIsFocused, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useEffectEvent, useState } from 'react';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { EchoMark } from '@/icons';
import { useSession } from '@/session';
import { DarkIsland, useTheme } from '@/theme';
import { Button, EmptyState, IconButton, Text } from '@/ui';
import { useReelFeed, type FeedScope } from './feed';
import { Pager } from './Pager';
import { End, PagerStates, Room, SoundKey } from './Room';

type Params = {
  postId: string;
  /** Plays this Reel Pack from the reel on. `t`: the second to start at. */
  pack?: string;
  t?: string;
  /** The list the reel was opened from: it goes on with that. */
  author?: string;
  tag?: string;
  location?: string;
};

/** One reel by its link, and what goes on from it: its list, its pack, or reels like it. */
export function ReelScreen() {
  const { postId, pack, t, author, tag, location } = useLocalSearchParams<Params>();
  // Another link to this screen is another player.
  return <Player key={`${postId} ${pack}`} postId={postId} pack={pack} start={Number(t) || 0} list={{ author, tag, location }} />;
}

type PlayerProps = { postId: string; pack?: string; start: number; list: Pick<FeedScope, 'author' | 'tag' | 'location'> };

function Player({ postId, pack, start, list }: PlayerProps) {
  const { color } = useTheme();
  const router = useRouter();
  const { bottom } = useSafeAreaInsets();
  const { status } = useSession();
  // Not before the session is known: its answer clears what was loaded.
  const feed = useReelFeed(pack ? { pack_id: pack } : { post: postId, ...list }, status !== 'loading');
  /** `round` counts the times a pack was played again. */
  const [at, setAt] = useState({ start, round: 0 });
  const [place] = useState(() => {
    let id: string | null = postId;
    return { get: () => id, set: (next: string | null) => void (id = next) };
  });
  const close = () => (router.canGoBack() ? router.back() : router.replace('/reels'));

  // The last reel was reported or blocked away.
  const isGone = feed.query.isSuccess && feed.reels.length === 0;
  const [hadReels, setHadReels] = useState(false);
  if (feed.reels.length && !hadReels) setHadReels(true);
  // The server leaves out a reel the viewer may not see, and what follows it would play in its place.
  const [found, setFound] = useState(false);
  if (!found && feed.reels.some((reel) => reel.post_id === postId)) setFound(true);
  const isLost = !pack && !found && feed.reels.length > 0;
  const leave = useEffectEvent(close);
  // Blocked from the profile that lies over it: that one goes first.
  const focused = useIsFocused();
  useEffect(() => {
    if (isGone && hadReels && focused) leave();
  }, [isGone, hadReels, focused]);

  const again = () => {
    place.set(feed.reels[0].post_id);
    setAt({ start: 0, round: at.round + 1 });
  };
  const removed = <EmptyState title="This reel is not here." body="It may have been removed." action={{ label: 'All reels', onPress: () => router.replace('/reels') }} />;

  return (
    <DarkIsland>
      <Room
        left={
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <IconButton icon="back" label="Back" variant="media" onPress={close} />
            <EchoMark size={28} />
            {feed.pack ? (
              <Text variant="label" color="onMedia" numberOfLines={1} style={{ flexShrink: 1, paddingHorizontal: 8, paddingVertical: 4, backgroundColor: color.mediaScrim }}>
                {feed.pack.title}
              </Text>
            ) : null}
          </View>
        }
        right={<SoundKey />}>
        {(room) => isLost ? <View style={{ flex: 1, justifyContent: 'center' }}>{removed}</View> : (
          <PagerStates
            feed={feed}
            missing={pack ? <EmptyState title="This pack is not here." body="It may have been removed." action={{ label: 'All reels', onPress: () => router.replace('/reels') }} /> : removed}
            empty={removed}>
            {() => (
              <Pager
                key={`${feed.session} ${at.round}`}
                feed={feed}
                room={room}
                place={place}
                start={at.start}
                bottomInset={bottom}
                packId={pack}
                end={
                  pack ? (
                    <End title="End of the pack." body={feed.pack?.title ?? ''} action={{ label: 'Play again', onPress: again }}>
                      <Button label="Back" onPress={close} />
                    </End>
                  ) : (
                    <End title="That is every reel for now." body="New ones come in all the time." action={{ label: 'All reels', onPress: () => router.replace('/reels') }} />
                  )
                }
              />
            )}
          </PagerStates>
        )}
      </Room>
    </DarkIsland>
  );
}
