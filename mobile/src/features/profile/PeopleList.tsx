import { FlashList } from '@shopify/flash-list';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useMemo } from 'react';
import { ActivityIndicator, View } from 'react-native';

import { useFollow } from '@/api/engagement';
import type { UserPage } from '@/api/types';
import { unique } from '@/features/explore/feedItems';
import { usePagedList } from '@/features/explore/usePagedList';
import { FollowButton } from '@/features/profile/FollowButton';
import { cleanName, userPath } from '@/features/profile/useProfile';
import { useTheme } from '@/theme';
import { Avatar, EmptyState, ErrorState, Header, ListRow, Loading, Notice, Refresh, Screen, Skeleton, errorText, useBottomInset } from '@/ui';

/** Who follows a person, or whom that person follows. */
export function PeopleList({ kind }: { kind: 'followers' | 'following' }) {
  const router = useRouter();
  const { color } = useTheme();
  const bottom = useBottomInset();
  const username = cleanName(useLocalSearchParams<{ username: string }>().username);
  const list = usePagedList<UserPage>(`${userPath(username)}/${kind}`, { limit: 30 });
  const people = useMemo(() => unique(list.pages?.flatMap((page) => page.users) ?? [], (user) => user.id), [list.pages]);
  const follow = useFollow();
  const error = follow.error ?? (list.pages && list.error);

  return (
    <Screen header={<Header title={kind === 'followers' ? 'Followers' : 'Following'} subtitle={`@${username}`} />}>
      {error ? (
        <Notice tone={follow.error ? 'danger' : 'warn'} action={follow.error ? undefined : { label: 'Try again', onPress: list.retry }} style={{ margin: 12 }}>
          {errorText(error)}
        </Notice>
      ) : null}
      <FlashList
        data={people}
        keyExtractor={(user) => user.id}
        renderItem={({ item: user }) => (
          <ListRow
            leading={<Avatar user={user} size={44} />}
            title={user.display_name || user.username}
            subtitle={`@${user.username}`}
            trailing={user.is_me ? null : <FollowButton user={user} follow={follow} />}
            onPress={() => router.push({ pathname: '/profile/[username]', params: { username: user.username } })}
          />
        )}
        onEndReached={list.loadMore}
        ListEmptyComponent={
          list.pages ? (
            <EmptyState title="Nobody yet." body={kind === 'followers' ? `Nobody follows @${username} yet.` : `@${username} does not follow anybody yet.`} />
          ) : list.error ? (
            <ErrorState title="This list did not load." error={list.error} onRetry={list.retry} retrying={list.retrying} />
          ) : (
            <Loading label="Loading people" style={{ padding: 16, gap: 20 }}>
              {Array.from({ length: 8 }, (_, row) => (
                <View key={row} style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
                  <Skeleton width={44} height={44} />
                  <Skeleton width="50%" height={18} />
                </View>
              ))}
            </Loading>
          )
        }
        ListFooterComponent={list.loadingMore ? <ActivityIndicator accessibilityLabel="Loading more" color={color.accent} style={{ margin: 24 }} /> : null}
        refreshControl={<Refresh refreshing={list.refreshing} onRefresh={list.refresh} />}
        contentContainerStyle={{ paddingBottom: bottom + 24 }}
      />
    </Screen>
  );
}
