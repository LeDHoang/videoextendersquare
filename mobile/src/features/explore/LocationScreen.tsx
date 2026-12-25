import { useLocalSearchParams, useRouter } from 'expo-router';

import type { PlacePage } from '@/api/types';
import { CollectionPage } from '@/features/explore/CollectionPage';
import { usePagedList } from '@/features/explore/usePagedList';
import { Chip } from '@/ui';

export function LocationScreen() {
  const router = useRouter();
  const { key } = useLocalSearchParams<{ key: string }>();
  const list = usePagedList<PlacePage>(`/api/reels/locations/${encodeURIComponent(key)}`, { sort: 'trending', limit: 24 });
  const first = list.pages?.[0];
  // For a place without posts the server knows only the key.
  const name = first?.location.city || key.split('--')[0]!.replaceAll('-', ' ');
  return (
    <CollectionPage
      list={list}
      kind="Place"
      title={name}
      subtitle={first?.location.country}
      stats={first?.location}
      filter={{ location: key }}
      packsTitle={`Curated in ${name}`}
      related={{
        title: 'Related places',
        chips: (first?.related_locations ?? []).map((row) => (
          <Chip key={row.slug} label={row.name.split(',')[0]!} icon="location" count={row.reel_count} onPress={() => router.push({ pathname: '/explore/location/[key]', params: { key: row.slug } })} />
        )),
      }}
      emptyTitle="Nothing from this place."
      emptyBody="No current reels or Reel Packs use this place. Places match on the exact city and country."
      errorTitle="This place did not load."
    />
  );
}
