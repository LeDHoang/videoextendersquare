import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { View } from 'react-native';

import { ApiError, api } from '@/api/client';
import type { Me, StorageUsage } from '@/api/types';
import { formatStorage } from '@/lib/format';
import { useSession } from '@/session';
import { Button, Header, Kicker, Notice, ProgressBar, Screen, Text, errorText, useToast } from '@/ui';
import { giveFile } from './exportFile';
import { SignInFirst } from './parts';

/** The server gathers all of it before it answers. */
const EXPORT_LIMIT_MS = 180_000;

export function YourDataScreen() {
  const { user } = useSession();
  return user ? <YourData user={user} /> : <SignInFirst title="Your data" />;
}

function YourData({ user }: { user: Me }) {
  const toast = useToast();
  const storage = useQuery<StorageUsage>({ queryKey: ['/api/users/me/storage'] }).data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Kept while the page is open: the server makes only a few copies a day.
  const [copy, setCopy] = useState<string | null>(null);

  const get = async () => {
    setBusy(true);
    setError(null);
    let text = copy;
    try {
      text ??= JSON.stringify(await api.get<object>('/api/users/me/export', {}, { limitMs: EXPORT_LIMIT_MS }), null, 2);
      setCopy(text);
      if (await giveFile(`echo-export-${user.username}-${new Date().toISOString().slice(0, 10)}.json`, text)) toast('Your data is saved.');
    } catch (thrown) {
      if (text) setError('The file was not saved. Try again.');
      else if (thrown instanceof ApiError && thrown.status === 429) setError('You have asked for your data several times today. Try again tomorrow.');
      else setError(errorText(thrown));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen scroll padded header={<Header title="Your data" />} style={{ gap: 28 }}>
      <View style={{ gap: 12 }}>
        <Kicker>A copy of your data</Kicker>
        <Text>
          One file with your profile, your posts and links to their pictures and videos, comments, likes, saves, follows, packs, messages, support requests and notices.
        </Text>
        <Text variant="small" color="ink3">
          It also holds your private messages. Keep it where only you can open it.
        </Text>
        {error ? <Notice tone="danger">{error}</Notice> : null}
        <Button label={copy ? 'Save the file' : 'Get a copy'} icon="download" variant="primary" size="lg" loading={busy} onPress={() => void get()} />
      </View>
      {storage ? (
        <View style={{ gap: 12 }}>
          <Kicker>Space on ECHO</Kicker>
          <Text>
            Your posts use {formatStorage(storage.used_bytes)}
            {storage.limit_bytes ? ` of ${formatStorage(storage.limit_bytes)}` : ''}.
          </Text>
          {storage.limit_bytes ? <ProgressBar label="Space used" value={storage.used_bytes / storage.limit_bytes} /> : null}
        </View>
      ) : null}
    </Screen>
  );
}
