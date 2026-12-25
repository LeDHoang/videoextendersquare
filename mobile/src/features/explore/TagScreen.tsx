import { useLocalSearchParams, useRouter } from 'expo-router';

import type { TagPage } from '@/api/types';
import { CollectionPage } from '@/features/explore/CollectionPage';
import { slug } from '@/features/explore/locationKey';
import { usePagedList } from '@/features/explore/usePagedList';
import { Chip } from '@/ui';

export function TagScreen() {
  const router = useRouter();
  const tag = useLocalSearchParams<{ tag: string }>().tag.replace(/^#/, '');
  // A label can hold what an address cannot: "24/7".
  const key = slug(tag) || tag;
  const list = usePagedList<TagPage>(`/api/reels/tags/${encodeURIComponent(key)}`, { sort: 'trending', limit: 24 });
  const first = list.pages?.[0];
  const name = `#${first?.tag.name ?? tag}`;
  return (
    <CollectionPage
      list={list}
      kind="Tag"
      title={name}
      stats={first?.tag}
      filter={{ tag: key }}
      packsTitle={`Curated for ${name}`}
      related={{
        title: 'Related tags',
        chips: (first?.related_tags ?? []).map((row) => (
          <Chip key={row.slug} label={row.name} icon="tag" count={row.reel_count} onPress={() => router.push({ pathname: '/explore/tag/[tag]', params: { tag: row.slug } })} />
        )),
      }}
      emptyTitle="Nothing under this tag."
      emptyBody="No current reels or Reel Packs use this tag. Tags match exactly, ignoring case and punctuation."
      errorTitle="This tag did not load."
    />
  );
}
