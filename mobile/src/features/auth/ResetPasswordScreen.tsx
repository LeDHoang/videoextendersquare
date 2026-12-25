import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';

import { ApiError, api } from '@/api/client';
import { useSession } from '@/session';
import { Button, Field, Notice } from '@/ui';
import { AuthPage } from './AuthPage';
import { checkNewPassword, newPassword, useForm } from './form';

const TITLE = 'Reset password';

/** The link in the email opens this. */
export function ResetPasswordScreen() {
  const router = useRouter();
  const { refresh } = useSession();
  const { token } = useLocalSearchParams<{ token?: string }>();
  const [state, setState] = useState<'form' | 'done' | 'invalid'>(token ? 'form' : 'invalid');
  const form = useForm({
    names: ['password'],
    check: ({ password }) => ({ password: checkNewPassword(password) }),
    send: async ({ password }) => {
      try {
        await api.post('/api/auth/password-reset/confirm', { token, new_password: password });
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'INVALID_RESET_TOKEN')) throw error;
        return setState('invalid');
      }
      setState('done');
      // The server ended every session, also the one of this phone.
      await refresh();
    },
  });

  if (state === 'done') {
    return (
      <AuthPage title={TITLE} lead="Your password is new." body="Every phone and browser was signed out. Sign in with the new password.">
        <Button label="Sign in" variant="primary" size="lg" onPress={() => router.dismissTo('/login')} />
      </AuthPage>
    );
  }
  if (state === 'invalid') {
    return (
      <AuthPage title={TITLE} lead="This link no longer works." body="A link works once, for 30 minutes. Ask for a new one.">
        <Button label="Send a new link" variant="primary" size="lg" onPress={() => router.replace('/forgot-password')} />
      </AuthPage>
    );
  }
  return (
    <AuthPage title={TITLE} lead="Choose a new password." body="You will be signed out everywhere.">
      <Field label="New password" {...newPassword} {...form.bind('password')} />
      {form.error ? <Notice tone="danger">{form.error}</Notice> : null}
      <Button label="Save the password" variant="primary" size="lg" loading={form.busy} onPress={form.submit} />
    </AuthPage>
  );
}
