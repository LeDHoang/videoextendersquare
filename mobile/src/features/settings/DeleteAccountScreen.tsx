import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { api, type ApiError } from '@/api/client';
import type { Me } from '@/api/types';
import { useForm } from '@/features/auth/form';
import { useMessaging } from '@/features/messages/MessagesProvider';
import { queue } from '@/features/upload/queue';
import { useSession } from '@/session';
import { useTheme } from '@/theme';
import { Button, ConfirmDialog, Field, Header, Kicker, ListRow, Notice, Rule, Screen, Text, useToast } from '@/ui';
import { SignInFirst } from './parts';
import { forgetAccount } from './storage';

// What `erase_account` in server/routers/account_safety.py does, and server/file_deletions.py after it.
// The 30 days: docs/backup-restore-runbook.md.
const DELETED = [
  'Your email address, password, name, photo and profile text. You are signed out everywhere.',
  'Your reels, packs and comments. Nobody sees them any more.',
  'Your likes, saves, follows, blocks and notices.',
  'The files of your pictures and videos. This starts right away and takes minutes. If our storage does not answer, we try until they are gone.',
];
const KEPT = [
  'Messages you sent. The people you wrote to no longer see them. We keep them to look into abuse.',
  'The files of a reel that our team removed, or of all your reels while a report about you is open. They are evidence until the case is closed.',
  'What was watched and when, for our counts. It is no longer linked to you.',
  'Reports you made, without your name, and what you wrote to support.',
  'Records of purchases on the website, because the law requires them.',
  'Backups, for 30 days. Copies of public pictures and videos on the way to viewers, for up to a day.',
];

export function DeleteAccountScreen() {
  const { user } = useSession();
  return user ? <DeleteAccount user={user} /> : <SignInFirst title="Delete account" />;
}

function DeleteAccount({ user }: { user: Me }) {
  const router = useRouter();
  const toast = useToast();
  const { signOut } = useSession();
  const { messaging } = useMessaging();
  const [asked, setAsked] = useState(false);
  const form = useForm({
    names: ['current_password'],
    check: ({ current_password: password }) => ({ current_password: password ? null : 'Enter your password.' }),
    send: async (values) => {
      await api.delete('/api/users/me', { ...values, confirmation: 'DELETE' }).catch(async (error: ApiError) => {
        if (error.status !== 0) throw error;
        // No answer: the account may be gone all the same. The server then knows nobody here.
        const { user: left } = await api.get<{ user: Me | null }>('/api/auth/me').catch(() => {
          throw error;
        });
        if (left) throw error;
      });
      queue.state().posts.forEach(({ key }) => queue.discard(key));
      messaging?.outbox.get().forEach(({ clientId }) => messaging.outbox.remove(clientId));
      await signOut();
      router.dismissTo('/reels');
      toast('Your account is deleted.');
      await forgetAccount(user.id);
    },
  });

  return (
    <Screen scroll header={<Header title="Delete account" />} style={{ gap: 28 }}>
      <View style={{ gap: 10, paddingHorizontal: 16 }}>
        <Text variant="voice">This is for good.</Text>
        <Rule variant="double" />
        <Text color="ink2">Your account @{user.username} closes at once. Nobody can bring it back, and you cannot sign in to it again.</Text>
      </View>
      <Facts title="Deleted" lines={DELETED} />
      <Facts title="Kept, and why" lines={KEPT} />
      <View>
        <Rule />
        <ListRow title="Get a copy of your data first" icon="download" onPress={() => router.push('/settings/data')} />
      </View>
      <View style={{ gap: 20, paddingHorizontal: 16 }}>
        <Field label="Password" secret autoComplete="current-password" {...form.bind('current_password')} onSubmitEditing={undefined} />
        <Button label="Forgot your password?" variant="quiet" size="sm" onPress={() => router.push('/forgot-password')} style={{ alignSelf: 'flex-start' }} />
        {form.error ? <Notice tone="danger">{form.error}</Notice> : null}
        <Button
          label="Delete my account"
          variant="danger"
          size="lg"
          loading={form.busy}
          // Without a password there is nothing to confirm yet: the form says so.
          onPress={() => (form.values.current_password ? setAsked(true) : void form.submit())}
        />
      </View>
      <ConfirmDialog
        open={asked}
        onClose={() => setAsked(false)}
        title={`Delete @${user.username}?`}
        body="Your reels, packs, comments and profile go away for good. Messages and uploads that wait on this phone are deleted too."
        confirmLabel="Delete for good"
        cancelLabel="Keep my account"
        destructive
        onConfirm={() => void form.submit()}
      />
    </Screen>
  );
}

function Facts({ title, lines }: { title: string; lines: string[] }) {
  const { color } = useTheme();
  return (
    <View style={{ gap: 12, paddingHorizontal: 16 }}>
      <Kicker>{title}</Kicker>
      {lines.map((line) => (
        <View key={line} style={{ flexDirection: 'row', gap: 12 }}>
          <View style={{ width: 6, height: 6, marginTop: 9, backgroundColor: color.accent }} />
          <Text style={{ flex: 1 }}>{line}</Text>
        </View>
      ))}
    </View>
  );
}
