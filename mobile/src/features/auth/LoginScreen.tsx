import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable } from 'react-native';

import { ApiError } from '@/api/client';
import { useSession } from '@/session';
import { Button, Field, Notice, Text } from '@/ui';
import { AuthFoot, AuthPage } from './AuthPage';
import { BotCheck, useBotCheck } from './BotCheck';
import { useForm } from './form';
import { useLeave } from './useLeave';

export function LoginScreen() {
  const router = useRouter();
  const next = useLeave();
  const { signIn } = useSession();
  // The server asks for the bot check only after several wrong passwords.
  const [botWanted, setBotWanted] = useState(false);
  const bot = useBotCheck('login', botWanted);
  const [code, setCode] = useState<string | null>(null);
  const form = useForm({
    names: ['identifier', 'password'],
    check: ({ identifier, password }) => ({
      identifier: identifier.trim() ? null : 'Enter your email or username.',
      password: password ? null : 'Enter your password.',
    }),
    send: async ({ identifier, password }) => {
      setCode(null);
      try {
        await signIn({ identifier: identifier.trim(), password, ...bot.take() });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        setCode(error.code);
        if (error.code === 'INVALID_CREDENTIALS') {
          form.set('password', '');
          form.leave('password', false);
          throw new ApiError('That email, username or password is not right.', error.status, error.code, 'password');
        }
        if (error.code === 'BOT_CHECK_FAILED' && !botWanted) {
          setBotWanted(true);
          throw new ApiError('Too many wrong passwords. Finish the bot check, then sign in.', error.status, 'BOT_CHECK_MISSING');
        }
        throw error;
      }
    },
  });

  const askForLink = () => {
    const email = form.values.identifier.trim();
    router.push({ pathname: '/verify-email', params: email.includes('@') ? { email } : {} });
  };

  return (
    <AuthPage title="Sign in" lead="Welcome back.">
      <Field label="Email or username" autoComplete="username" autoCapitalize="none" autoCorrect={false} {...form.bind('identifier')} />
      <Field
        label="Password"
        secret
        autoComplete="current-password"
        {...form.bind('password')}
        aside={
          <Pressable accessibilityRole="link" hitSlop={12} onPress={() => router.push('/forgot-password')}>
            <Text variant="smallStrong" color="accent">
              Forgot it?
            </Text>
          </Pressable>
        }
      />
      <BotCheck {...bot.widget} />
      {form.error ? (
        <Notice tone="danger" action={code === 'ACCOUNT_SUSPENDED' ? { label: 'Appeal', onPress: () => router.push('/support?category=appeal') } : undefined}>
          {form.error}
        </Notice>
      ) : null}
      <Button label="Sign in" variant="primary" size="lg" loading={form.busy} onPress={form.submit} />
      {code === 'INVALID_CREDENTIALS' ? (
        <Notice action={{ label: 'Send the link again', onPress: askForLink }}>
          Just signed up? Open the link in our email first.
        </Notice>
      ) : null}
      <AuthFoot>
        <Text color="ink2">New to ECHO?</Text>
        <Button label="Create an account" onPress={() => router.replace({ pathname: '/signup', params: next ? { next } : {} })} />
      </AuthFoot>
    </AuthPage>
  );
}
