import { useRouter, type Href } from 'expo-router';
import { useState, type ReactNode } from 'react';
import { View } from 'react-native';

import { many } from '@/features/explore/labels';
import { Poster } from '@/features/explore/Poster';
import { useSuggestions } from '@/features/explore/useSuggestions';
import { Avatar, EmptyState, ErrorState, Header, Kicker, ListRow, Loading, Screen, SearchField, Skeleton } from '@/ui';

export function SearchScreen() {
  const router = useRouter();
  const [typed, setTyped] = useState('');
  const text = typed.trim();
  const { data, error, isOld, isFetching, refetch } = useSuggestions(typed);
  // Always the typed text, never the first row: that one may still belong to an older text.
  const search = () => {
    if (text) router.dismissTo({ pathname: '/explore', params: { search: text } });
  };
  const open = (href: Href) => () => router.push(href);
  // The server fills the tags up with others that often stand beside a match.
  const tags = data?.tags.filter((tag) => tag.reason !== 'RELATED CONTENT') ?? [];
  const nothing = data && ![data.users, data.locations, tags, data.posts].some((rows) => rows.length);

  return (
    <Screen
      scroll
      style={{ paddingTop: 0 }}
      header={
        <Header>
          <SearchField label="Search ECHO" placeholder="People, places, tags, reels" autoFocus value={typed} onChangeText={setTyped} onSubmitEditing={search} maxLength={120} />
        </Header>
      }>
      {text ? <ListRow title={`Search for “${text}”`} icon="search" onPress={search} /> : null}
      {error && !data ? (
        <ErrorState title="Search did not answer." error={error} onRetry={() => void refetch()} retrying={isFetching} />
      ) : !data ? (
        <Loading label="Searching" style={{ padding: 16, gap: 24 }}>
          {[0, 1, 2, 3, 4].map((row) => (
            <Skeleton key={row} height={40} />
          ))}
        </Loading>
      ) : nothing && !isOld ? (
        <EmptyState title="No match." body="No people, places, tags or reels under that name." />
      ) : (
        <View style={{ opacity: isOld ? 0.5 : 1 }}>
          <Group title={text ? 'People' : 'Popular people'} isEmpty={!data.users.length}>
            {data.users.map((user) => (
              <ListRow
                key={user.id}
                leading={<Avatar user={user} size={44} />}
                title={user.display_name || user.username}
                subtitle={`@${user.username} · ${many(user.follower_count, 'follower')}`}
                onPress={open({ pathname: '/profile/[username]', params: { username: user.username } })}
              />
            ))}
          </Group>
          <Group title="Places" isEmpty={!data.locations.length}>
            {data.locations.map((place) => (
              <ListRow key={place.slug} icon="location" title={place.name} subtitle={many(place.reel_count, 'reel')} onPress={open({ pathname: '/explore/location/[key]', params: { key: place.slug } })} />
            ))}
          </Group>
          <Group title={text ? 'Tags' : 'Popular tags'} isEmpty={!tags.length}>
            {tags.map((tag) => (
              <ListRow key={tag.slug} icon="tag" title={tag.name} subtitle={many(tag.reel_count, 'reel')} onPress={open({ pathname: '/explore/tag/[tag]', params: { tag: tag.slug } })} />
            ))}
          </Group>
          <Group title="Reels" isEmpty={!data.posts.length}>
            {data.posts.map((post) => (
              <ListRow
                key={post.post_id}
                leading={<Poster post={post} style={{ width: 44, height: 56, borderRadius: 4 }} />}
                title={post.title || 'Untitled'}
                subtitle={`@${post.creator.username}`}
                onPress={open({ pathname: '/reels/[postId]', params: { postId: post.post_id } })}
              />
            ))}
          </Group>
        </View>
      )}
    </Screen>
  );
}

function Group({ title, isEmpty, children }: { title: string; isEmpty: boolean; children: ReactNode }) {
  if (isEmpty) return null;
  return (
    <View style={{ paddingTop: 22 }}>
      <Kicker style={{ paddingHorizontal: 16, paddingBottom: 6 }}>{title}</Kicker>
      {children}
    </View>
  );
}
