import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useIsFocused } from 'expo-router';
import { useEffect, useRef } from 'react';

import type { PendingPost, PostPage } from '@/api/types';
import { userPath } from '@/features/profile/useProfile';

const EVERY_MS = 3000;

/** My posts that are still being prepared, or failed. It asks again while one is on its way and the screen is open. */
export function usePending(username: string, isMe: boolean): PendingPost[] {
  const client = useQueryClient();
  const path = `${userPath(username)}/posts`;
  const { data } = useQuery({
    // The posts themselves come with the grid.
    queryKey: [path, { limit: 10 }],
    select: (page: PostPage) => page.pending,
    enabled: isMe,
    subscribed: useIsFocused(),
    refetchInterval: (query) => (query.state.data?.pending.some((post) => post.processing) ? EVERY_MS : false),
  });

  const waiting = useRef(new Set<string>());
  useEffect(() => {
    if (!data) return;
    const isLive = [...waiting.current].some((id) => !data.some((post) => post.id === id));
    waiting.current = new Set(data.filter((post) => post.processing).map((post) => post.id));
    if (isLive) void client.invalidateQueries({ queryKey: [path] });
  }, [data, client, path]);
  return data ?? [];
}
