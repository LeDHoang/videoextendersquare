import { useMutation, useQuery } from '@tanstack/react-query';
import { View } from 'react-native';

import { ApiError, api } from '@/api/client';
import { queryClient } from '@/api/query';
import type { Device } from '@/api/types';
import { formatRelativeTime } from '@/lib/format';
import { useSession } from '@/session';
import { Button, ErrorState, Header, ListRow, Loading, Notice, Rule, Screen, Text, errorText, useToast } from '@/ui';
import { SignInFirst } from './parts';

const PATH = '/api/users/me/sessions';

export function DevicesScreen() {
  const { user } = useSession();
  return user ? <Devices /> : <SignInFirst title="Signed-in devices" />;
}

function Devices() {
  const toast = useToast();
  const { data, error, isFetching, refetch } = useQuery<{ sessions: Device[] }>({ queryKey: [PATH], staleTime: 0 });
  // Without a device: all the others.
  const signOut = useMutation({
    mutationFn: (device: Device | null) =>
      api.delete(device ? `${PATH}/${encodeURIComponent(device.id)}` : PATH).catch((thrown) => {
        // Somebody was faster.
        if (!(thrown instanceof ApiError && thrown.code === 'SESSION_NOT_FOUND')) throw thrown;
      }),
    onSuccess: (_answer, device) => {
      queryClient.setQueryData<{ sessions: Device[] }>([PATH], (old) => old && { sessions: old.sessions.filter((row) => (device ? row.id !== device.id : row.current)) });
      toast(device ? `${device.device} is signed out.` : 'All other devices are signed out.');
    },
  });

  if (!data) {
    return (
      <Screen header={<Header title="Signed-in devices" />}>
        {error ? <ErrorState title="The list did not load." error={error} retrying={isFetching} onRetry={() => void refetch()} /> : <Loading label="Loading your devices" />}
      </Screen>
    );
  }
  return (
    <Screen scroll header={<Header title="Signed-in devices" />} style={{ gap: 20 }}>
      <Text color="ink2" style={{ paddingHorizontal: 16 }}>
        Do you see a device you do not know? Sign it out, then change your password.
      </Text>
      {signOut.error ? (
        <Notice tone="danger" style={{ marginHorizontal: 16 }}>
          {errorText(signOut.error)}
        </Notice>
      ) : null}
      <View>
        <Rule />
        {data.sessions.map((device) => (
          <ListRow
            key={device.id}
            title={device.device}
            subtitle={device.current ? 'This phone' : lastUsed(device.last_used_at)}
            trailing={device.current ? null : <Button label="Sign out" size="sm" hint={device.device} disabled={signOut.isPending} onPress={() => signOut.mutate(device)} />}
          />
        ))}
      </View>
      {data.sessions.some((device) => !device.current) ? (
        <Button label="Sign out all other devices" size="lg" loading={signOut.isPending && signOut.variables === null} disabled={signOut.isPending} onPress={() => signOut.mutate(null)} style={{ marginHorizontal: 16 }} />
      ) : null}
    </Screen>
  );
}

/** "Last used now", "Last used 3h ago", "Last used 4 Mar". */
function lastUsed(iso: string): string {
  const time = formatRelativeTime(iso);
  return `Last used ${/^\d+[mhd]$/.test(time) ? `${time} ago` : time}`;
}
