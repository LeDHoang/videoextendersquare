import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';

import { ApiError, api } from '@/api/client';
import type { Me } from '@/api/types';
import { useSession } from '@/session';
import { Button, ErrorState, Field, Header, Loading, Notice, Screen, useToast } from '@/ui';
import { AuthFoot, AuthPage } from './AuthPage';
import { BotCheck, useBotCheck } from './BotCheck';
import { CheckEmail } from './CheckEmail';
import { checkEmail, useForm } from './form';
import { rememberSignup, startedSignup } from './signup';

const TITLE = 'Confirm your email';

/** The link in the email opens this with a token. Without one it sends a new link. */
export function VerifyEmailScreen() {
  const { token } = useLocalSearchParams<{ token?: string }>();
  return token ? <UseLink key={token} token={token} /> : <AskForLink />;
}

type State = { step: 'working' } | { step: 'ask'; username: string } | { step: 'dead' } | { step: 'failed'; error: unknown };

function UseLink({ token }: { token: string }) {
  const router = useRouter();
  const toast = useToast();
  const { user, setUser } = useSession();
  const [state, setState] = useState<State>({ step: 'working' });

  /** Uses the link and leaves, or says what to show instead. */
  const open = useCallback(
    async (agreed: boolean): Promise<State> => {
      try {
        // A link from a stranger would sign this phone in to the stranger's account, so only the account that was
        // made here goes on without a question.
        if (!agreed) {
          const { username } = await api.post<{ username: string }>('/api/auth/verify-email', { token, peek: true });
          if (username !== (await startedSignup())) return { step: 'ask', username };
        }
        const answer = await api.post<{ user: Me }>('/api/auth/verify-email', { token });
        await rememberSignup(null);
        router.dismissTo('/reels');
        setUser(answer.user);
        toast(`Welcome to ECHO, @${answer.user.username}.`);
        return { step: 'working' };
      } catch (error) {
        return error instanceof ApiError && error.code === 'INVALID_VERIFICATION_TOKEN' ? { step: 'dead' } : { step: 'failed', error };
      }
    },
    [token, router, setUser, toast],
  );
  useEffect(() => {
    void open(false).then(setState);
  }, [open]);

  const again = (agreed: boolean) => {
    setState({ step: 'working' });
    void open(agreed).then(setState);
  };

  if (state.step === 'dead') return <AskForLink dead />;
  if (state.step === 'ask') {
    return (
      <AuthPage
        title={TITLE}
        lead={`Sign in as @${state.username}?`}
        body={`This link confirms the email of @${state.username} and signs this phone in to that account.${user ? ` You are signed in as @${user.username} now.` : ''} Go on only if the account is yours.`}>
        <Button label={`Sign in as @${state.username}`} variant="primary" size="lg" onPress={() => again(true)} />
        <Button label="No, this is not mine" onPress={() => router.dismissTo('/reels')} />
      </AuthPage>
    );
  }
  return (
    <Screen header={<Header title={TITLE} />}>
      {state.step === 'failed' ? <ErrorState title="We could not check the link." error={state.error} onRetry={() => again(false)} /> : <Loading label="Checking your link" />}
    </Screen>
  );
}

function AskForLink({ dead = false }: { dead?: boolean }) {
  const router = useRouter();
  const { email: known } = useLocalSearchParams<{ email?: string }>();
  const [sent, setSent] = useState<{ token?: string } | null>(null);
  const bot = useBotCheck('resend');
  const request = async (email: string, checked: { turnstile_token?: string }) => {
    const answer = await api.post<{ debug_token?: string }>('/api/auth/resend-verification', { email: email.trim(), ...checked });
    setSent({ token: answer.debug_token });
  };
  const form = useForm({
    names: ['email'],
    initial: { email: known },
    check: ({ email }) => ({ email: checkEmail(email) }),
    send: ({ email }) => request(email, bot.take()),
  });

  if (sent) {
    return (
      <CheckEmail
        title={TITLE}
        email={form.values.email.trim()}
        body="If that address waits for its first sign-in, we sent it a new link. Open it on this phone."
        validFor="24 hours"
        action="resend"
        send={(checked) => request(form.values.email, checked)}
        onChangeEmail={() => setSent(null)}
        onOpenLink={sent.token ? () => router.setParams({ token: sent.token }) : undefined}
      />
    );
  }
  return (
    <AuthPage
      title={TITLE}
      lead={dead ? 'This link no longer works.' : 'Need a new link?'}
      body={dead ? 'A link works once, for 24 hours. If you used it before, sign in. If not, ask for a new one.' : 'Enter the email address you signed up with.'}>
      <Field label="Email" keyboardType="email-address" autoComplete="email" autoCapitalize="none" autoCorrect={false} {...form.bind('email')} />
      <BotCheck {...bot.widget} />
      {form.error ? <Notice tone="danger">{form.error}</Notice> : null}
      <Button label="Send a new link" variant={dead ? 'outline' : 'primary'} size="lg" loading={form.busy} onPress={form.submit} />
      <AuthFoot>
        <Button label="Sign in" variant={dead ? 'primary' : 'outline'} onPress={() => router.dismissTo('/login')} />
      </AuthFoot>
    </AuthPage>
  );
}
