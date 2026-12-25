import { useRouter } from 'expo-router';
import { useState } from 'react';

import { api } from '@/api/client';
import { Button, Field, Notice } from '@/ui';
import { AuthPage } from './AuthPage';
import { BotCheck, useBotCheck } from './BotCheck';
import { CheckEmail } from './CheckEmail';
import { checkEmail, useForm } from './form';

export function ForgotPasswordScreen() {
  const router = useRouter();
  const [sent, setSent] = useState<{ token?: string } | null>(null);
  const bot = useBotCheck('reset');
  const request = async (email: string, checked: { turnstile_token?: string }) => {
    const answer = await api.post<{ debug_token?: string }>('/api/auth/password-reset/request', { email: email.trim(), ...checked });
    setSent({ token: answer.debug_token });
  };
  const form = useForm({
    names: ['email'],
    check: ({ email }) => ({ email: checkEmail(email) }),
    send: ({ email }) => request(email, bot.take()),
  });

  if (sent) {
    const { token } = sent;
    return (
      <CheckEmail
        title="Reset password"
        email={form.values.email.trim()}
        body="If there is an account with that address, we sent it a link that sets a new password."
        validFor="30 minutes"
        action="reset"
        send={(checked) => request(form.values.email, checked)}
        onChangeEmail={() => setSent(null)}
        onOpenLink={token ? () => router.push({ pathname: '/reset-password', params: { token } }) : undefined}
      />
    );
  }
  return (
    <AuthPage title="Reset password" lead="Forgot it?" body="Enter the email address of your account. We send a link that sets a new password.">
      <Field label="Email" keyboardType="email-address" autoComplete="email" autoCapitalize="none" autoCorrect={false} {...form.bind('email')} />
      <BotCheck {...bot.widget} />
      {form.error ? <Notice tone="danger">{form.error}</Notice> : null}
      <Button label="Send the link" variant="primary" size="lg" loading={form.busy} onPress={form.submit} />
    </AuthPage>
  );
}
