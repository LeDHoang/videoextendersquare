import { useRouter } from 'expo-router';
import { useMemo, type ReactElement } from 'react';
import { View } from 'react-native';

import { useConfig } from '@/api/config';
import type { PackPage } from '@/api/types';
import { ChipRow } from '@/features/explore/ChipRow';
import { feedItems, unique, type ReelsListPage } from '@/features/explore/feedItems';
import { FULL_WIDTH, Grid } from '@/features/explore/Grid';
import { many } from '@/features/explore/labels';
import { PackStrip } from '@/features/explore/PackStrip';
import { usePagedList, type PagedList } from '@/features/explore/usePagedList';
import { Button, EmptyState, Header, Kicker, Screen, Skeleton, Text } from '@/ui';

type CollectionPageProps = {
  list: PagedList<ReelsListPage>;
  /** In the header: "Tag". */
  kind: string;
  /** The big name over the list. */
  title: string;
  /** Under the big name: the country of a city. */
  subtitle?: string;
  stats?: { reel_count: number; views: number; likes: number };
  /** The filter of its packs, and what the player goes on with. */
  filter: { tag: string } | { location: string };
  packsTitle: string;
  related: { title: string; chips: ReactElement[] };
  emptyTitle: string;
  emptyBody: string;
  errorTitle: string;
};

/** Everything under one tag or from one place. */
export function CollectionPage({ list, kind, title, subtitle, stats, filter, packsTitle, related, emptyTitle, emptyBody, errorTitle }: CollectionPageProps) {
  const router = useRouter();
  const hasPacks = useConfig().data?.features.reel_packs.discovery !== false;
  const packs = usePagedList<PackPage>('/api/packs', { ...filter, limit: 12 }, hasPacks);
  const items = useMemo(() => feedItems(list.pages ?? []), [list.pages]);
  const packRows = unique(packs.pages?.flatMap((page) => page.items) ?? [], (pack) => pack.id);
  const first = items[0]?.key;

  return (
    <Screen style={FULL_WIDTH} header={<Header title={kind} />}>
      <Grid
        list={{
          ...list,
          retry: () => {
            list.retry();
            if (packs.error) packs.retry();
          },
        }}
        items={items}
        from={filter}
        source={'tag' in filter ? 'tag_explore' : 'location_explore'}
        errorTitle={errorTitle}
        onRefresh={packs.refresh}
        header={
          <View style={{ paddingTop: 20, gap: 20 }}>
            <View style={{ paddingHorizontal: 16, gap: 12 }}>
              <View>
                <Text variant="hero">{title}</Text>
                {subtitle ? <Text color="ink2">{subtitle}</Text> : null}
              </View>
              {stats ? (
                stats.reel_count ? (
                  <Text variant="caption" color="ink3">
                    {[many(stats.reel_count, 'reel'), many(stats.views, 'view'), many(stats.likes, 'like')].join(' · ')}
                  </Text>
                ) : null
              ) : list.error ? null : (
                <Skeleton width={150} height={18} />
              )}
              {first ? (
                <Button
                  label="Play all"
                  icon="play"
                  variant="primary"
                  onPress={() => router.push({ pathname: '/reels/[postId]', params: { postId: first, ...filter } })}
                  style={{ alignSelf: 'flex-start' }}
                />
              ) : null}
            </View>
            {related.chips.length ? (
              <View style={{ gap: 8 }}>
                <Kicker style={{ paddingHorizontal: 16 }}>{related.title}</Kicker>
                <ChipRow label={related.title}>{related.chips}</ChipRow>
              </View>
            ) : null}
            {packRows.length ? <PackStrip title={packsTitle} packs={packRows} onEndReached={packs.loadMore} /> : null}
          </View>
        }
        empty={<EmptyState title={emptyTitle} body={emptyBody} />}
      />
    </Screen>
  );
}
