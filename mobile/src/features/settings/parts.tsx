import { useRouter } from 'expo-router';
import type { ReactNode } from 'react';
import { View } from 'react-native';

import { useSession } from '@/session';
import { EmptyState, Header, Kicker, Loading, Rule, Screen } from '@/ui';

/** Rows that belong together, under their name. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View>
      <Kicker style={{ paddingHorizontal: 16, paddingBottom: 10 }}>{title}</Kicker>
      <Rule />
      {children}
    </View>
  );
}

/** Stands in for a page about the own account while nobody is signed in. */
export function SignInFirst({ title }: { title: string }) {
  const router = useRouter();
  const { status } = useSession();
  return (
    <Screen header={<Header title={title} />}>
      {status === 'loading' ? (
        <Loading />
      ) : (
        <EmptyState title="This page needs your account." body="Sign in to open it." action={{ label: 'Sign in', onPress: () => router.push('/login') }} />
      )}
    </Screen>
  );
}
