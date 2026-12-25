import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { View } from 'react-native';

import type { SupportRequest } from '@/api/types';
import { formatRelativeTime } from '@/lib/format';
import { useSession } from '@/session';
import { Button, EmptyState, ErrorState, Header, Kicker, Loading, Rule, Screen, Text } from '@/ui';
import { SignInFirst } from './parts';
import { statusOf, titleOf } from './support';

/** One own request and the answers to it. */
export function SupportRequestScreen() {
  const router = useRouter();
  const { requestId } = useLocalSearchParams<{ requestId: string }>();
  const { user } = useSession();
  const { data, error, isFetching, refetch } = useQuery<{ requests: SupportRequest[] }>({ queryKey: ['/api/support/mine'], enabled: user !== null });
  const request = data?.requests.find(({ id }) => id === requestId);
  if (!user) return <SignInFirst title="Your request" />;

  return (
    <Screen scroll padded header={<Header title="Your request" />} style={{ gap: 24 }}>
      {request ? (
        <>
          <View style={{ gap: 10 }}>
            <Text variant="title">{titleOf(request)}</Text>
            <Text variant="caption" color="ink3">
              {statusOf(request)}, {formatRelativeTime(request.created_at)}
            </Text>
            <Rule variant="double" />
          </View>
          {request.replies.map((reply, index) => (
            <View key={index} style={{ gap: 6 }}>
              <Kicker>{`Support, ${formatRelativeTime(reply.created_at)}`}</Kicker>
              <Text selectable>{reply.body}</Text>
            </View>
          ))}
          {request.replies.length ? null : <Text color="ink2">No answer yet. It will show here, and we send it to your email address too.</Text>}
          <Button
            label="Write again"
            icon="reply"
            style={{ alignSelf: 'flex-start' }}
            onPress={() => router.push({ pathname: '/support', params: { // A report asks for a link again; an answer needs none.
              category: request.category === 'report_content' ? 'other' : request.category, subject: `Re: ${titleOf(request).replace(/^Re: /, '')}` } })}
          />
        </>
      ) : data ? (
        <EmptyState title="This request is not here." body="It may be older, or sent from another account." />
      ) : error ? (
        <ErrorState title="Your request did not load." error={error} retrying={isFetching} onRetry={() => void refetch()} />
      ) : (
        <Loading />
      )}
    </Screen>
  );
}
