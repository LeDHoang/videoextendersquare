import { useQuery, type QueryClient } from '@tanstack/react-query';
import { useIsFocused } from 'expo-router';

import { patchCached } from '@/api/engagement';
import type { PackDetail } from '@/api/types';
import { forgetPackFeed } from '@/features/reels/feed';
import { userPath } from '@/features/profile/useProfile';

export type PackAnswer = { pack: PackDetail };

export const packPath = (id: string) => `/api/packs/${encodeURIComponent(id)}`;

export function usePack(id: string, enabled = true) {
  return useQuery({
    queryKey: [packPath(id)],
    select: (answer: PackAnswer) => answer.pack,
    enabled,
    // Coming back from the player the place to go on from has moved.
    staleTime: 0,
    subscribed: useIsFocused(),
  });
}

/** Takes over the pack from an answer to a change, on its page and in every list. */
export function showPack(client: QueryClient, pack: PackDetail) {
  const { items: _items, progress: _progress, ...card } = pack;
  patchCached('pack', pack.id, card);
  client.setQueryData<PackAnswer>([packPath(pack.id)], { pack });
  forgetPackFeed(pack.id);
  // A new pack, or a first cover: the lists on the creator's page read again when they are next shown.
  void client.invalidateQueries({ queryKey: [`${userPath(pack.creator.username)}/packs`] });
}
