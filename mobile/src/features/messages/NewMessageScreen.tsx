import { FlashList } from '@shopify/flash-list';
import { useRouter } from 'expo-router';
import { useState } from 'react';

import { useSession } from '@/session';
import { Avatar, ErrorState, Header, ListRow, Loading, Screen, SearchField, Skeleton, Text, useBottomInset } from '@/ui';

import { SignedOut } from './parts';
import { nameOf, usePeople } from './people';

export function NewMessageScreen() {
  const { status } = useSession();
  const header = <Header title="New message" />;
  return status === 'signedOut' ? <Screen header={header}><SignedOut /></Screen> : <Screen header={header}><Recipients /></Screen>;
}

function Recipients() {
  const router = useRouter();
  const bottom = useBottomInset();
  const [search, setSearch] = useState('');
  const { people, isSearching, error, retry } = usePeople(search);
  return (
    <>
      <SearchField label="Search people" placeholder="Name or @username" autoFocus value={search} onChangeText={setSearch} style={{ margin: 16, marginBottom: 8 }} />
      <FlashList
        data={people}
        keyExtractor={(person) => person.username}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingBottom: bottom }}
        renderItem={({ item }) => (
          <ListRow
            title={nameOf(item)}
            subtitle={`@${item.username}`}
            leading={<Avatar user={item} size={44} />}
            onPress={() => router.replace({ pathname: '/messages/[conversationId]', params: { conversationId: `@${item.username}` } })}
          />
        )}
        ListEmptyComponent={isSearching ? (
          <Loading label="Looking for people" style={{ padding: 16, gap: 16 }}>
            <Skeleton height={44} />
            <Skeleton height={44} />
          </Loading>
        ) : error ? (
          <ErrorState error={error} title="The search did not work." onRetry={() => void retry()} />
        ) : (
          <Text color="ink2" style={{ padding: 16 }}>
            {search.trim() ? 'Nobody with that name.' : 'People you follow and write to show up here. Search for anyone else.'}
          </Text>
        )}
      />
    </>
  );
}
