import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { FlatList, View } from 'react-native';

import { api } from '@/api/client';
import { formatRelativeTime } from '@/lib/format';
import { openLink } from '@/lib/links';
import { useSession } from '@/session';
import { useTheme } from '@/theme';
import { Button, EmptyState, ErrorState, Header, Loading, Refresh, Screen, Skeleton, Text, useBottomInset } from '@/ui';

type StaffNotice = { id: string; title: string; body: string; link: string | null; link_label: string | null; created_at: string; read: boolean };
type Notices = { notices: StaffNotice[]; unread: number };

const KEY = ['/api/notices'];

/** What ECHO has to say to this account: decisions, answers to reports, replies from support. */
export function NoticesScreen() {
  const router = useRouter();
  const { status } = useSession();
  const query = useQuery<Notices>({ queryKey: KEY, enabled: status === 'signedIn', refetchOnMount: 'always' });
  return (
    <Screen header={<Header title="Notices" />}>
      {status === 'signedOut' ? (
        <EmptyState title="Notices are for your account." body="Sign in to read what ECHO has written to you." action={{ label: 'Sign in', onPress: () => router.push('/login') }} />
      ) : query.data ? (
        <List notices={query.data.notices} unread={query.data.unread} onRefresh={query.refetch} />
      ) : query.error ? (
        <ErrorState title="Your notices did not load." error={query.error} retrying={query.isFetching} onRetry={() => void query.refetch()} />
      ) : (
        <Loading label="Loading notices" style={{ gap: 12, padding: 16 }}>
          <Skeleton width="60%" />
          <Skeleton height={48} />
          <Skeleton width="45%" style={{ marginTop: 16 }} />
          <Skeleton height={48} />
        </Loading>
      )}
    </Screen>
  );
}

function List({ notices, unread, onRefresh }: Notices & { onRefresh: () => Promise<unknown> }) {
  const { color } = useTheme();
  const bottom = useBottomInset();
  const client = useQueryClient();
  const { refresh } = useSession();
  const [refreshing, setRefreshing] = useState(false);
  /** They stay marked as new for this visit, although the server counts them as read from now on. */
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  const fresh = notices.filter((notice) => !notice.read && !seen.has(notice.id));
  if (fresh.length) setSeen(new Set([...seen, ...fresh.map((notice) => notice.id)]));

  useEffect(() => {
    if (!unread) return;
    // Read again afterwards: one may have come in between.
    api.post('/api/notices/read').then(() => Promise.all([client.invalidateQueries({ queryKey: KEY }), refresh()])).catch(() => {});
  }, [unread, client, refresh]);

  return (
    <FlatList
      data={notices}
      keyExtractor={(notice) => notice.id}
      contentContainerStyle={{ paddingBottom: bottom }}
      refreshControl={
        <Refresh
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            void onRefresh().finally(() => setRefreshing(false));
          }}
        />
      }
      renderItem={({ item }) => {
        const isNew = seen.has(item.id);
        const { link } = item;
        return (
          <View style={{ gap: 6, paddingHorizontal: 16, paddingVertical: 16, borderBottomWidth: 1, borderColor: color.rule }}>
            <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 10 }}>
              {isNew ? <View style={{ width: 8, height: 8, backgroundColor: color.accent }} /> : null}
              <Text variant="bodyStrong" accessibilityRole="header" accessibilityLabel={isNew ? `New: ${item.title}` : item.title} style={{ flex: 1 }}>{item.title}</Text>
              <Text variant="caption" color="ink3">{formatRelativeTime(item.created_at)}</Text>
            </View>
            <Text selectable color="ink2">{item.body}</Text>
            {link ? <Button label={item.link_label ?? 'Open'} size="sm" onPress={() => openLink(link)} style={{ alignSelf: 'flex-start', marginTop: 6 }} /> : null}
          </View>
        );
      }}
      ListEmptyComponent={<EmptyState title="Nothing from us." body="Decisions about your posts and answers to your reports show up here." />}
    />
  );
}
