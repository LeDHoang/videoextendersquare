import { useRouter } from 'expo-router';
import { useSession } from '@/session';

/** Before an action that needs an account: signed out, it opens the login page, which leads back to this reel. */
export function useAsk(): (postId: string) => boolean {
  const router = useRouter();
  const { status } = useSession();
  return (postId) => {
    if (status !== 'signedOut') return true;
    router.push({ pathname: '/login', params: { next: `/reels/${postId}` } });
    return false;
  };
}
