import { useIsFocused, useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useEffect } from 'react';

import { safeNext } from '@/lib/links';
import { useSession } from '@/session';

/** Leaves a sign-in page once someone is signed in: to `next`, or back to where they were. Returns `next`. */
export function useLeave(): string | null {
  const router = useRouter();
  const isFocused = useIsFocused();
  const { status } = useSession();
  const next = safeNext(useLocalSearchParams<{ next?: string }>().next);
  useEffect(() => {
    if (status !== 'signedIn' || !isFocused) return;
    if (next) router.replace(next as Href);
    else if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [status, isFocused, next, router]);
  return next;
}
