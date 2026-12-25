import { useRouter } from 'expo-router';
import { Pressable } from 'react-native';

import { ApiError, api } from '@/api/client';
import { checkNewPassword, newPassword, useForm } from '@/features/auth/form';
import { useSession } from '@/session';
import { Button, Field, Header, Notice, Screen, Text, useToast } from '@/ui';
import { SignInFirst } from './parts';

export function PasswordScreen() {
  const router = useRouter();
  const toast = useToast();
  const { user } = useSession();
  const form = useForm({
    names: ['current_password', 'new_password'],
    check: ({ current_password: current, new_password: next }) => ({
      current_password: current ? null : 'Enter your current password.',
      new_password: checkNewPassword(next) ?? (next === current ? 'Choose one that is different from the current one.' : null),
    }),
    send: async (values) => {
      try {
        await api.patch('/api/auth/password', values);
      } catch (error) {
        // The server's word for the new one.
        if (error instanceof ApiError && error.field === 'password') throw new ApiError(error.message, error.status, error.code, 'new_password');
        throw error;
      }
      toast('Password changed. Other devices are signed out.');
      router.back();
    },
  });

  if (!user) return <SignInFirst title="Password" />;
  return (
    <Screen scroll padded header={<Header title="Password" />} style={{ gap: 20 }}>
      <Text color="ink2">A new password signs you out on every other phone and browser. You stay signed in here.</Text>
      <Field
        label="Current password"
        secret
        autoComplete="current-password"
        {...form.bind('current_password')}
        aside={
          <Pressable accessibilityRole="link" hitSlop={12} onPress={() => router.push('/forgot-password')}>
            <Text variant="smallStrong" color="accent">
              Forgot it?
            </Text>
          </Pressable>
        }
      />
      <Field label="New password" {...newPassword} {...form.bind('new_password')} />
      {form.error ? <Notice tone="danger">{form.error}</Notice> : null}
      <Button label="Change password" variant="primary" size="lg" loading={form.busy} onPress={form.submit} />
    </Screen>
  );
}
