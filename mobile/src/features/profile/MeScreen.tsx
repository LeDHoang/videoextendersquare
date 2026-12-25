import { useRouter } from 'expo-router';

import { FULL_WIDTH } from '@/features/explore/Grid';
import { ProfileSkeleton } from '@/features/profile/ProfileScreen';
import { ProfileView } from '@/features/profile/ProfileView';
import { useProfile } from '@/features/profile/useProfile';
import { useSession } from '@/session';
import type { Me } from '@/api/types';
import { Button, EmptyState, ErrorState, Header, IconButton, Screen } from '@/ui';

export function MeScreen() {
  const { user, status } = useSession();
  const router = useRouter();
  if (user) return <MyProfile user={user} />;
  return (
    <Screen style={FULL_WIDTH} header={<Header masthead title="Me" right={<IconButton icon="settings" label="Settings" onPress={() => router.push('/settings')} />} />}>
      {status === 'loading' ? (
        <ProfileSkeleton />
      ) : (
        <>
          <EmptyState title="Your page is waiting." body="Sign in to publish, to save reels and packs, and to follow people." style={{ paddingBottom: 8 }} />
          <Button label="Sign in" variant="primary" size="lg" onPress={() => router.push('/login')} style={{ marginHorizontal: 24 }} />
          <Button label="Create an account" size="lg" onPress={() => router.push('/signup')} style={{ marginHorizontal: 24, marginTop: 10 }} />
        </>
      )}
    </Screen>
  );
}

function MyProfile({ user }: { user: Me }) {
  const router = useRouter();
  const { data: profile, error, isFetching, refetch } = useProfile(user.username);
  const unread = user.unread_notices ?? 0;
  return (
    <Screen
      style={FULL_WIDTH}
      header={
        <Header
          masthead
          title="Me"
          right={
            <>
              <IconButton icon="bell" label={unread ? `Notices, ${unread} new` : 'Notices'} badge={unread} onPress={() => router.push('/notices')} />
              <IconButton icon="settings" label="Settings" onPress={() => router.push('/settings')} />
            </>
          }
        />
      }>
      {profile ? (
        <ProfileView key={profile.id} profile={profile} />
      ) : error ? (
        <ErrorState title="Your page did not load." error={error} onRetry={() => void refetch()} retrying={isFetching} />
      ) : (
        <ProfileSkeleton />
      )}
    </Screen>
  );
}
