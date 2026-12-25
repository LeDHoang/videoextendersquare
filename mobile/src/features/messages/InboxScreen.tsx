import { FlashList } from '@shopify/flash-list';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';

import { useSession } from '@/session';
import { useTheme } from '@/theme';
import { Avatar, Badge, EmptyState, ErrorState, Header, IconButton, Loading, Refresh, Screen, Skeleton, Tabs, Text } from '@/ui';

import { inboxRows, rowLabel, type InboxRow } from './display';
import { useHidden } from './hidden';
import { useBox, useMessaging, useOutbox } from './MessagesProvider';
import { OfflineStrip, PrivacyCover, SignedOut } from './parts';
import { nameOf } from './people';
import { threadQuery, unreadQuery } from './state/queries';
import type { Box } from './types';

export function InboxScreen() {
  const router = useRouter();
  const { user, status } = useSession();
  const { ready } = useMessaging();
  const [box, setBox] = useState<Box>('inbox');
  const requests = useQuery({ ...unreadQuery, enabled: ready }).data?.requests;
  const notices = user?.unread_notices ?? 0;

  return (
    <Screen
      header={
        <Header
          masthead
          title="Messages"
          right={user ? (
            <>
              <IconButton icon="bell" label={notices ? `Notices, ${notices} new` : 'Notices'} badge={notices} onPress={() => router.push('/notices')} />
              <IconButton icon="edit" label="New message" onPress={() => router.push('/messages/new')} />
            </>
          ) : undefined}
        />
      }>
      {status === 'signedOut' ? (
        <SignedOut />
      ) : (
        <>
          <OfflineStrip />
          <Tabs
            label="Messages"
            items={[{ key: 'inbox', label: 'Inbox' }, { key: 'requests', label: 'Requests', count: requests || undefined }]}
            value={box}
            onChange={setBox}
          />
          <Conversations key={box} box={box} />
        </>
      )}
      <PrivacyCover />
    </Screen>
  );
}

function Conversations({ box }: { box: Box }) {
  const router = useRouter();
  const client = useQueryClient();
  const { user } = useSession();
  const list = useBox(box);
  const outbox = useOutbox();
  const hidden = useHidden();
  const [refreshing, setRefreshing] = useState(false);

  // What was written to somebody new waits here until it has arrived, also while the list cannot load.
  const rows = inboxRows(list.data ?? [], box === 'inbox' ? outbox : [], user?.id ?? '', hidden);
  if (!rows.length) {
    if (list.error) return <ErrorState title="Your messages did not load." error={list.error} retrying={list.isFetching} onRetry={() => void list.refetch()} />;
    if (!list.data) return <Placeholders />;
  }

  return (
    <FlashList
      data={rows}
      keyExtractor={(row) => row.key}
      renderItem={({ item }) => (
        <ConversationRow
          row={item}
          // The messages are on their way before the screen has slid in.
          onPressIn={() => { if (!item.address.startsWith('@')) void client.prefetchQuery(threadQuery(item.address)); }}
          onPress={() => router.push({ pathname: '/messages/[conversationId]', params: { conversationId: item.address } })}
        />
      )}
      onEndReached={() => { if (list.hasNextPage && !list.isFetchingNextPage) void list.fetchNextPage(); }}
      refreshControl={
        <Refresh
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            void list.refetch().finally(() => setRefreshing(false));
          }}
        />
      }
      ListEmptyComponent={box === 'inbox' ? (
        <EmptyState
          title="Nobody has written yet."
          body="Write to someone, or send them a reel you like."
          action={{ label: 'New message', onPress: () => router.push('/messages/new') }}
        />
      ) : (
        <EmptyState title="No requests." body="People you do not follow can send you one message. It waits here until you accept it." />
      )}
    />
  );
}

function ConversationRow({ row, onPressIn, onPress }: { row: InboxRow; onPressIn: () => void; onPress: () => void }) {
  const { color } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={rowLabel(row)}
      onPressIn={onPressIn}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 76, paddingVertical: 11, paddingHorizontal: 16,
        borderBottomWidth: 1, borderColor: color.rule, backgroundColor: pressed ? color.pressed : 'transparent',
      })}>
      <Avatar user={row.person} size={50} />
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 10 }}>
          <Text variant="bodyStrong" numberOfLines={1} style={{ flex: 1 }}>{nameOf(row.person)}</Text>
          <Text variant="caption" color={row.unread ? 'accent' : 'ink3'}>{row.time}</Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Text variant={row.unread ? 'smallStrong' : 'small'} color={row.failed ? 'danger' : row.unread ? 'ink' : 'ink3'} numberOfLines={1} style={{ flex: 1 }}>
            {row.preview}
          </Text>
          <Badge count={row.unread} />
        </View>
      </View>
    </Pressable>
  );
}

function Placeholders() {
  return (
    <Loading label="Loading messages">
      {[0.5, 0.35, 0.6, 0.45].map((width) => (
        <View key={width} style={{ flexDirection: 'row', alignItems: 'center', gap: 14, height: 76, paddingHorizontal: 16 }}>
          <Skeleton width={50} height={50} />
          <View style={{ flex: 1, gap: 8 }}>
            <Skeleton width={`${width * 100}%`} />
            <Skeleton width="80%" height={12} />
          </View>
        </View>
      ))}
    </Loading>
  );
}
