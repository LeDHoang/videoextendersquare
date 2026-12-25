import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { BackHandler, View } from 'react-native';

import { ApiError, api } from '@/api/client';
import { checkAge, type AgeBand, type Birth } from '@/session';
import { Button, Checkbox, Field, Notice, Text } from '@/ui';
import { AuthFoot, AuthPage } from './AuthPage';
import { BotCheck, useBotCheck } from './BotCheck';
import { CheckEmail } from './CheckEmail';
import { USERNAME_MAX, checkEmail, checkNewPassword, checkUsername, newPassword, useForm } from './form';
import { rememberSignup } from './signup';
import { useLeave } from './useLeave';

const TITLE = 'Create an account';
const AGREE = 'I agree to the Terms, the Community Rules and the Privacy Policy.';

type Step = { at: 'birth' } | { at: 'refused' } | { at: 'account' } | { at: 'sent'; token?: string };

export function SignupScreen() {
  const router = useRouter();
  const next = useLeave();
  const [step, setStep] = useState<Step>({ at: 'birth' });
  const [age, setAge] = useState<{ birth: Birth; band: AgeBand } | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [termsError, setTermsError] = useState<string | null>(null);
  const bot = useBotCheck('signup', step.at === 'account');

  const birthday = useForm({
    names: ['month', 'year'],
    check: ({ month, year }) => ({
      month: Number(month) >= 1 && Number(month) <= 12 ? null : 'Use a number from 1 to 12.',
      year: Number(year) >= 1900 && Number(year) <= new Date().getUTCFullYear() ? null : 'Use all four digits.',
    }),
    send: async ({ month, year }) => {
      const birth = { month: Number(month), year: Number(year) };
      const band = await checkAge(birth);
      if (!band || band === 'under-13') return setStep({ at: 'refused' });
      setAge({ birth, band });
      setStep({ at: 'account' });
    },
  });

  const askForTerms = () => setTermsError('Agree to these to create an account.');
  const account = useForm({
    names: ['email', 'username', 'password'],
    check: ({ email, username, password }) => ({ email: checkEmail(email), username: checkUsername(username), password: checkNewPassword(password) }),
    send: async ({ email, username, password }) => {
      if (!agreed) return askForTerms();
      try {
        const answer = await api.post<{ debug_token?: string }>('/api/auth/register', {
          email: email.trim(),
          username,
          password,
          accept_terms: agreed,
          birth_month: age?.birth.month,
          birth_year: age?.birth.year,
          age_band: age?.band,
          ...bot.take(),
        });
        await rememberSignup(username);
        setStep({ at: 'sent', token: answer.debug_token });
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'UNDER_AGE')) throw error;
        setStep({ at: 'refused' });
      }
    },
  });

  const isAccount = step.at === 'account';
  useEffect(() => {
    if (!isAccount) return undefined;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      setStep({ at: 'birth' });
      return true;
    });
    return () => back.remove();
  }, [isAccount]);

  if (step.at === 'refused') {
    return (
      <AuthPage title={TITLE} lead="You can’t create an account.">
        <Button label="Back to ECHO" onPress={() => router.dismissTo('/reels')} />
      </AuthPage>
    );
  }

  if (step.at === 'sent') {
    const { token } = step;
    const email = account.values.email.trim();
    return (
      <CheckEmail
        title={TITLE}
        email={email}
        body="We sent you a link. Open it on this phone, and your account is ready."
        validFor="24 hours"
        action="resend"
        send={async (checked) => {
          const answer = await api.post<{ debug_token?: string }>('/api/auth/resend-verification', { email, ...checked });
          setStep({ at: 'sent', token: answer.debug_token });
        }}
        onChangeEmail={() => setStep({ at: 'account' })}
        onOpenLink={token ? () => router.push({ pathname: '/verify-email', params: { token } }) : undefined}
      />
    );
  }

  if (step.at === 'birth') {
    const { onChangeText, ...month } = birthday.bind('month');
    return (
      <AuthPage title={TITLE} lead="When were you born?" body="We keep your age group, not the date.">
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 14 }}>
          <Field
            label="Month"
            placeholder="MM"
            keyboardType="number-pad"
            autoComplete="birthdate-month"
            maxLength={2}
            {...month}
            onChangeText={(text) => {
              onChangeText(text.replace(/\D/g, ''));
              // The number pad has no Next key.
              if (text.length === 2) birthday.focus('year');
            }}
            style={{ flex: 1, minWidth: 120 }}
          />
          <Field label="Year" placeholder="YYYY" keyboardType="number-pad" autoComplete="birthdate-year" maxLength={4} {...birthday.bind('year')} style={{ flex: 2, minWidth: 140 }} />
        </View>
        {birthday.error ? <Notice tone="danger">{birthday.error}</Notice> : null}
        <Button label="Continue" variant="primary" size="lg" loading={birthday.busy} onPress={birthday.submit} />
        <AuthFoot>
          <Text color="ink2">Have an account?</Text>
          <Button label="Sign in" onPress={() => router.replace({ pathname: '/login', params: next ? { next } : {} })} />
        </AuthFoot>
      </AuthPage>
    );
  }

  const { onChangeText: setUsername, ...username } = account.bind('username');
  const agree = (value: boolean) => {
    setAgreed(value);
    setTermsError(null);
  };
  const link = (label: string, to: '/terms' | '/rules' | '/privacy') => (
    <Text variant="smallStrong" color="accent" accessibilityRole="link" onPress={() => router.push(to)} style={{ textDecorationLine: 'underline' }}>
      {label}
    </Text>
  );
  return (
    <AuthPage title={TITLE} lead="Make your profile." onBack={() => setStep({ at: 'birth' })}>
      <Field label="Email" keyboardType="email-address" autoComplete="email" autoCapitalize="none" autoCorrect={false} {...account.bind('email')} />
      <Field
        label="Username"
        prefix="@"
        hint="Letters a to z, numbers and underscores."
        autoComplete="username-new"
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={USERNAME_MAX}
        {...username}
        onChangeText={(text) => setUsername(text.toLowerCase().replace(/\s/g, ''))}
      />
      <Field label="Password" {...newPassword} {...account.bind('password')} />
      <Checkbox label={AGREE} value={agreed} onChange={agree} error={termsError}>
        <Text variant="small" color="ink2" onPress={() => agree(!agreed)}>
          I agree to the {link('Terms', '/terms')}, the {link('Community Rules', '/rules')} and the {link('Privacy Policy', '/privacy')}.
        </Text>
      </Checkbox>
      <BotCheck {...bot.widget} />
      {account.error ? <Notice tone="danger">{account.error}</Notice> : null}
      <Button
        label="Create account"
        variant="primary"
        size="lg"
        loading={account.busy}
        onPress={() => {
          if (!agreed) askForTerms();
          void account.submit();
        }}
      />
    </AuthPage>
  );
}
