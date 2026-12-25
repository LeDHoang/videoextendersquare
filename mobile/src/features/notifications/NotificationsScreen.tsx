import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Linking, View } from 'react-native';
import { useState } from 'react';

import { Button, ErrorState, Header, Loading, Screen, Text } from '@/ui';

import { pushState, turnOn, type PushState } from './permission';

const SAYS: Record<PushState, string> = {
  on: 'Notifications are on. ECHO tells you about new messages, message requests and notices. It says who wrote, never what they wrote.',
  off: 'ECHO can tell you about new messages, message requests and notices. It says who wrote, never what they wrote.',
  refused: 'Notifications are off for ECHO in the settings of this phone.',
  unavailable: 'There are no notifications here yet. New messages show up on the Messages tab.',
};

/** Settings, Notifications. The switch itself belongs to the phone. */
export function NotificationsScreen() {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  // Looks again when the person comes back from the phone's settings.
  const query = useQuery<PushState, Error>({ queryKey: ['push-state'], queryFn: pushState, staleTime: 0 });
  const state = query.data;
  return (
    <Screen padded header={<Header title="Notifications" />}>
      {query.error ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : !state ? (
        <Loading label="Loading" />
      ) : (
        <View style={{ gap: 16, paddingTop: 20 }}>
          <Text>{SAYS[state]}</Text>
          {state === 'off' ? (
            <Button
              label="Turn on notifications"
              icon="bell"
              variant="primary"
              loading={busy}
              onPress={() => {
                setBusy(true);
                turnOn().then((next) => client.setQueryData(['push-state'], next), () => query.refetch()).finally(() => setBusy(false));
              }}
            />
          ) : state === 'unavailable' ? null : (
            <Button label="Open phone settings" icon="settings" onPress={() => void Linking.openSettings()} />
          )}
        </View>
      )}
    </Screen>
  );
}
