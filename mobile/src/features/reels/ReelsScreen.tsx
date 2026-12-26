import { useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { EchoMark } from '@/icons';
import { useRequireSignIn, useSession } from '@/session';
import { DarkIsland } from '@/theme';
import { Chip, EmptyState, haptic } from '@/ui';
import { useReelFeed, type FeedScope } from './feed';
import { Pager, type PagerHandle } from './Pager';
import type { Room as RoomSize } from './Eye';
import { Choice, End, PagerStates, Room, SoundKey } from './Room';

type Surface = 'for_you' | 'following';
type Params = { feed?: string; author?: string; tag?: string; location?: string; search?: string; sort?: string };

/** The first tab: For you and Following, or the list a link names (`/reels?tag=night`). */
export function ReelsScreen() {
  const { feed, ...params } = useLocalSearchParams<Params>();
  const router = useRouter();
  const requireSignIn = useRequireSignIn();
  const { status } = useSession();
  const [picked, setPicked] = useState<Surface | null>(null);
  const surface = status === 'signedOut' ? 'for_you' : (picked ?? (feed === 'following' ? 'following' : 'for_you'));
  const label = listLabel(params);
  const pager = useRef<PagerHandle>(null);
  // Where the viewer was in each feed, for when they come back to it.
  const [places] = useState(() => new Map<string, string | null>());

  const navigation = useNavigation();
  useEffect(
    () =>
      // @ts-expect-error The tab bar sends it; the type of a plain screen does not know it.
      navigation.addListener('tabPress', () => {
        if (navigation.isFocused()) pager.current?.toTop();
      }),
    [navigation],
  );

  const scope: FeedScope = label ? { surface: 'for_you', sort: params.author ? 'newest' : 'trending', ...params } : { surface };
  const pick = (next: Surface) => {
    if (next === 'following' && !requireSignIn()) return;
    haptic('tick');
    if (next === surface) pager.current?.toTop();
    setPicked(next);
  };

  return (
    <DarkIsland>
      <Room
        left={
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
            <EchoMark size={32} />
            {label ? (
              <Chip label={label} selected removable onPress={() => router.replace('/reels')} />
            ) : (
              <View accessibilityRole="tablist" accessibilityLabel="Feed" style={{ flexDirection: 'row', gap: 20 }}>
                <Choice label="For you" on={surface === 'for_you'} onPress={() => pick('for_you')} />
                <Choice label="Following" on={surface === 'following'} onPress={() => pick('following')} />
              </View>
            )}
          </View>
        }
        right={<SoundKey />}>
        {(room) =>
          status === 'loading' ? null : (
            <Feed
              key={JSON.stringify(scope)}
              ref={pager}
              scope={scope}
              places={places}
              room={room}
              empty={
                label ? (
                  <EmptyState title="Nothing here yet." body={`There are no reels for ${label}.`} action={{ label: 'All reels', onPress: () => router.replace('/reels') }} />
                ) : surface === 'following' ? (
                  <EmptyState title="Follow someone." body="Their new reels appear here." action={{ label: 'Find people', onPress: () => router.push('/explore') }} />
                ) : (
                  <EmptyState title="Nothing in print yet." body="The first reels are on their way." />
                )
              }
            />
          )
        }
      </Room>
    </DarkIsland>
  );
}

function listLabel({ author, tag, location, search }: Params): string | null {
  if (author) return `@${author}`;
  if (tag) return `#${tag}`;
  if (location) return location.split('--')[0].replaceAll('-', ' ');
  return search ? `“${search}”` : null;
}

type FeedProps = { ref: React.Ref<PagerHandle>; scope: FeedScope; places: Map<string, string | null>; room: RoomSize; empty: React.ReactNode };

function Feed({ ref, scope, places, room, empty }: FeedProps) {
  const feed = useReelFeed(scope);
  const key = `${JSON.stringify(scope)} ${feed.session}`;
  const [place] = useState(() => ({ get: () => places.get(key) ?? null, set: (id: string | null) => void places.set(key, id) }));
  return (
    <PagerStates feed={feed} empty={empty}>
      {() => (
        <Pager
          key={feed.session}
          ref={ref}
          feed={feed}
          room={room}
          place={place}
          bottomInset={0}
          end={<End title="That is every reel for now." body="New ones come in all the time." action={{ label: 'Start again', onPress: () => feed.restart.mutate(), loading: feed.restart.isPending }} error={feed.restart.error} />}
        />
      )}
    </PagerStates>
  );
}
