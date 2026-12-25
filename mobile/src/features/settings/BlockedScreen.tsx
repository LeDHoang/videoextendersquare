import { FlashList } from '@shopify/flash-list';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { View } from 'react-native';

import { useBlock } from '@/api/engagement';
import type { BlockedUser } from '@/api/types';
import { useSession } from '@/session';
import { Avatar, Button, EmptyState, ErrorState, Header, ListRow, Loading, Notice, Refresh, Screen, Skeleton, Text, errorText, useBottomInset, useToast } from '@/ui';
import { SignInFirst } from './parts';

export function BlockedScreen() {
  const { user } = useSession();
  return user ? <Blocked /> : <SignInFirst title="Blocked accounts" />;
}

function Blocked() {
  const toast = useToast();
  const bottom = useBottomInset();
  const block = useBlock();
  const [refreshing, setRefreshing] = useState(false);
  const { data, error, isFetching, refetch } = useQuery<{ users: BlockedUser[] }>({ queryKey: ['/api/users/me/blocked'], staleTime: 0 });

  const unblock = (username: string) =>
    // Not a callback of `mutate`: of two quick taps only the last one gets that.
    block.mutateAsync({ username, on: false }).then(
      () =>
        toast(`@${username} is unblocked.`, {
          label: 'Undo',
          // The list has lost the row, so it loads again.
          onPress: () => block.mutate({ username, on: true }, { onSuccess: () => void refetch() }),
        }),
      () => {},
    );

  return (
    <Screen header={<Header title="Blocked accounts" />}>
      {data ? (
        <FlashList
          data={data.users}
          keyExtractor={(person) => person.id}
          contentContainerStyle={{ paddingBottom: bottom }}
          refreshControl={
            <Refresh
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true);
                void refetch().finally(() => setRefreshing(false));
              }}
            />
          }
          ListHeaderComponent={
            block.error ? (
              <Notice tone="danger" style={{ margin: 16 }}>
                {errorText(block.error)}
              </Notice>
            ) : data.users.length ? (
              <Text variant="small" color="ink3" style={{ padding: 16 }}>
                You do not see each other’s reels and comments, and cannot write to each other. ECHO does not tell them.
              </Text>
            ) : null
          }
          renderItem={({ item }) => (
            <ListRow
              title={item.display_name || item.username}
              subtitle={`@${item.username}`}
              leading={<Avatar user={item} />}
              trailing={<Button label="Unblock" size="sm" hint={`@${item.username}`} onPress={() => unblock(item.username)} />}
            />
          )}
          ListEmptyComponent={<EmptyState title="Nobody is blocked." body="You can block someone from the menu on their profile, reels and comments." />}
        />
      ) : error ? (
        <ErrorState title="The list did not load." error={error} retrying={isFetching} onRetry={() => void refetch()} />
      ) : (
        <Loading label="Loading blocked accounts">
          {[0.5, 0.35, 0.45].map((width) => (
            <View key={width} style={{ flexDirection: 'row', alignItems: 'center', gap: 14, height: 62, paddingHorizontal: 16 }}>
              <Skeleton width={40} height={40} />
              <Skeleton width={`${width * 100}%`} />
            </View>
          ))}
        </Loading>
      )}
    </Screen>
  );
}
