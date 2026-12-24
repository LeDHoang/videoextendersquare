import { useRouter } from 'expo-router';
import { useCallback } from 'react';

import { useSession } from '@/session/SessionProvider';

/** Returns a check for a tap that needs an account: signed out, it opens the login screen and answers false. */
export function useRequireSignIn(): () => boolean {
  const router = useRouter();
  const { status } = useSession();
  return useCallback(() => {
    if (status !== 'signedOut') return true;
    router.push('/login');
    return false;
  }, [router, status]);
}
