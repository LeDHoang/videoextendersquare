import type { Reel } from '@/api/types';
import { locationKey } from '@/features/explore/locationKey';

export type Trend = { kind: 'tag' | 'place'; key: string; label: string; count: number };

/** The tags and cities that come up most often in the first page of Explore. */
export function trending(reels: Pick<Reel, 'tags' | 'location'>[]): Trend[] {
  const tags = new Map<string, Trend>();
  const places = new Map<string, Trend>();
  const add = (trends: Map<string, Trend>, kind: Trend['kind'], key: string, label: string) => {
    if (key) trends.set(key, { kind, key, label, count: (trends.get(key)?.count ?? 0) + 1 });
  };
  for (const { tags: names, location } of reels) {
    names.forEach((name) => add(tags, 'tag', name.toLowerCase(), name));
    add(places, 'place', locationKey(location), location.city ?? '');
  }
  const top = (trends: Map<string, Trend>, most: number) => [...trends.values()].sort((a, b) => b.count - a.count).slice(0, most);
  return [...top(tags, 8), ...top(places, 4)];
}
