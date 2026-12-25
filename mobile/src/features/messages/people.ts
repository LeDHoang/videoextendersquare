import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import type { Participant, Suggestions, UserPage } from '@/api/types';
import { useSession } from '@/session';

import { useBox } from './MessagesProvider';

export type Person = Pick<Participant, 'username' | 'display_name' | 'avatar_url' | 'avatar_color' | 'account_type' | 'is_me'>;

export const nameOf = (person: Pick<Person, 'username' | 'display_name'>) => person.display_name || `@${person.username}`;

const matches = (person: Person, text: string) => `${person.username} ${person.display_name}`.toLowerCase().includes(text);

/** Everyone once. Accounts that nobody can write to stay out. */
export function writable(...lists: (Person[] | undefined)[]): Person[] {
  const seen = new Set<string>();
  return lists.flatMap((list) => list ?? []).filter((person) => (
    person.account_type === 'real' && !person.is_me && !seen.has(person.username) && seen.add(person.username)
  ));
}

/** People to write to: the ones you talk to and follow, and with a search text everyone on ECHO who matches. */
export function usePeople(search: string) {
  const { user } = useSession();
  const text = search.trim().replace(/^@/, '').toLowerCase();
  const query = useSettled(text);
  const inbox = useBox('inbox').data?.map((conversation) => conversation.participant).filter(({ status }) => status === 'active');
  const following = useQuery<UserPage>({
    queryKey: [`/api/users/${encodeURIComponent(user?.username ?? '')}/following`, { limit: 48 }],
    enabled: user !== null,
  });
  const found = useQuery<Suggestions>({
    queryKey: ['/api/search/suggestions', { q: query, limit: 12 }],
    enabled: query !== '',
    placeholderData: keepPreviousData,
  });

  const known = writable(inbox, following.data?.users);
  if (!text) return { people: known, isSearching: following.isPending, error: following.error, retry: following.refetch };
  // While the next answer is on its way, the last one shows who still fits.
  const isAnswered = query === text && !found.isPlaceholderData;
  return {
    people: writable([...known, ...(found.data?.users ?? [])].filter((person) => matches(person, text)), isAnswered ? found.data?.users : []),
    isSearching: query !== text || found.isFetching,
    error: found.error,
    retry: found.refetch,
  };
}

/** The value once it has stood still, so that not every letter is a request. */
export function useSettled(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(setSettled, 200, value);
    return () => clearTimeout(timer);
  }, [value]);
  return settled;
}
