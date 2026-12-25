import { useQuery } from '@tanstack/react-query';
import { useIsFocused } from 'expo-router';

import type { BlockedUser, Profile } from '@/api/types';
import { useSession } from '@/session';

/** The name in a link, without the "@" that people put before it. */
export const cleanName = (username: string) => username.replace(/^@/, '').toLowerCase();

export const userPath = (username: string) => `/api/users/${encodeURIComponent(cleanName(username))}`;

/** One person. The server hides someone I blocked like someone who does not exist, so `blocked` tells the two apart. */
export function useProfile(username: string) {
  const { status } = useSession();
  const query = useQuery({
    queryKey: [userPath(username)],
    select: (answer: { user: Profile }) => answer.user,
    subscribed: useIsFocused(),
  });
  const isGone = query.error?.status === 404;
  const list = useQuery({
    queryKey: ['/api/users/me/blocked'],
    enabled: isGone && status === 'signedIn',
    select: (answer: { users: BlockedUser[] }) => answer.users,
  });
  const blocked = isGone ? list.data?.find((user) => user.username.toLowerCase() === cleanName(username)) : undefined;
  // Blocked, or closed since: the copy from before must not show.
  return { ...query, data: isGone ? undefined : query.data, isGone, blocked, isPending: query.isPending || (isGone && list.isLoading) };
}
