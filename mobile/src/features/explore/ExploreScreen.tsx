import { useLocalSearchParams, useRouter } from 'expo-router';
import { useMemo } from 'react';
import { View } from 'react-native';

import { useConfig } from '@/api/config';
import type { PackPage } from '@/api/types';
import { ChipRow } from '@/features/explore/ChipRow';
import { feedItems, packItem, unique, type ReelsListPage } from '@/features/explore/feedItems';
import { FULL_WIDTH, Grid } from '@/features/explore/Grid';
import { trending } from '@/features/explore/trending';
import { usePagedList } from '@/features/explore/usePagedList';
import { Chip, EmptyState, Header, IconButton, Kicker, Screen, Skeleton, Tabs } from '@/ui';

const PAGE = 24;
type Kind = 'all' | 'reels' | 'packs';

export function ExploreScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ search?: string; type?: string }>();
  const search = params.search?.trim() || undefined;
  const hasPacks = useConfig().data?.features.reel_packs.discovery !== false;
  const kind: Kind = params.type === 'reels' || (params.type === 'packs' && hasPacks) ? params.type : 'all';

  const reels = usePagedList<ReelsListPage & { next_cursor: string | null }>(
    '/api/reels',
    { sort: 'for_you', limit: PAGE, search, packs: kind === 'all' && hasPacks ? true : undefined },
    kind !== 'packs',
  );
  const packs = usePagedList<PackPage>('/api/packs', { limit: PAGE, search }, kind === 'packs');
  const list = kind === 'packs' ? packs : reels;
  const items = useMemo(
    () => (kind === 'packs' ? unique((packs.pages ?? []).flatMap((page) => page.items.map(packItem)), (item) => item.key) : feedItems(reels.pages ?? [])),
    [kind, packs.pages, reels.pages],
  );
  // From the first page alone, so the chips do not move while the list grows.
  const firstPage = reels.pages?.[0];
  const trends = useMemo(() => (firstPage && !search ? trending(firstPage.videos) : []), [firstPage, search]);

  return (
    <Screen
      style={FULL_WIDTH}
      header={
        <>
          <Header masthead title="Explore" right={<IconButton icon="search" label="Search" onPress={() => router.push('/explore/search')} />} />
          <Tabs<Kind>
            label="What to show"
            items={[{ key: 'all', label: 'All' }, { key: 'reels', label: 'Reels' }, ...(hasPacks ? [{ key: 'packs' as const, label: 'Packs' }] : [])]}
            value={kind}
            onChange={(type) => router.setParams({ type: type === 'all' ? undefined : type })}
          />
        </>
      }>
      <Grid
        // Another list starts at its top.
        key={`${kind} ${search ?? ''}`}
        list={list}
        items={items}
        source="explore"
        errorTitle="Explore did not load."
        header={
          search ? (
            <View style={{ gap: 10, paddingTop: 16, paddingHorizontal: 16, alignItems: 'flex-start' }}>
              <Kicker>Results for</Kicker>
              <Chip label={search} icon="search" removable onPress={() => router.setParams({ search: undefined })} />
            </View>
          ) : kind !== 'packs' && (trends.length || (!firstPage && !list.error)) ? (
            <View style={{ gap: 8, paddingTop: 16 }}>
              <Kicker style={{ paddingHorizontal: 16 }}>Most trending</Kicker>
              <ChipRow label="Most trending tags and places">
                {firstPage ? null : [96, 96, 84, 90].map((width, index) => <Skeleton key={index} width={width} height={36} />)}
                {trends.map((trend) => (
                  <Chip
                    key={`${trend.kind} ${trend.key}`}
                    label={trend.label}
                    icon={trend.kind === 'tag' ? 'tag' : 'location'}
                    count={trend.count}
                    onPress={() =>
                      router.push(
                        trend.kind === 'tag'
                          ? { pathname: '/explore/tag/[tag]', params: { tag: trend.label } }
                          : { pathname: '/explore/location/[key]', params: { key: trend.key } },
                      )
                    }
                  />
                ))}
              </ChipRow>
            </View>
          ) : (
            <View style={{ height: 8 }} />
          )
        }
        empty={
          search ? (
            <EmptyState title="Nothing under that name." body={`No ${kind === 'packs' ? 'Reel Packs match' : 'content matches'} “${search}”.`} action={{ label: 'Search again', onPress: () => router.push('/explore/search') }} />
          ) : (
            <EmptyState title="Nothing in print yet." body={kind === 'packs' ? 'Public Reel Packs will appear here.' : 'New reels will appear here.'} />
          )
        }
      />
    </Screen>
  );
}
