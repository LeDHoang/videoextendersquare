import { useMutation, useQuery } from '@tanstack/react-query';

import { api } from '@/api/client';
import { queryClient } from '@/api/query';
import { checkEmail, useForm } from '@/features/auth/form';
import { useSession } from '@/session';
import { Button, Field, Header, Loading, Notice, Screen, Text, errorText } from '@/ui';
import { SignInFirst } from './parts';

const PATH = '/api/users/me/email-change';
type Waiting = { pending_email: string | null };
const take = (answer: Waiting) => queryClient.setQueryData([PATH], answer);

/** The address changes only when the link sent to the new one is opened. The link leads to the site, on any device. */
export function EmailScreen() {
  const { user } = useSession();
  // Asked for again when the person comes back from the link, as the account itself is.
  const { data, error } = useQuery<Waiting>({ queryKey: [PATH], staleTime: 0, enabled: user !== null });
  if (!user) return <SignInFirst title="Email" />;
  const waiting = data?.pending_email;
  return (
    <Screen scroll padded header={<Header title="Email" />} style={{ gap: 20 }}>
      <Text color="ink2">
        Your email is <Text variant="bodyStrong">{user.email}</Text>
      </Text>
      {waiting ? <OnItsWay email={waiting} /> : data || error ? <NewEmail /> : <Loading />}
    </Screen>
  );
}

function OnItsWay({ email }: { email: string }) {
  const cancel = useMutation({ mutationFn: () => api.delete<Waiting>(PATH), onSuccess: take });
  return (
    <>
      <Notice>{`We sent a link to ${email}. Open it within 1 hour to finish. Until then your email stays the same. Nothing there? Look in spam.`}</Notice>
      {cancel.error ? <Notice tone="danger">{errorText(cancel.error)}</Notice> : null}
      <Button label="Cancel the change" size="lg" loading={cancel.isPending} onPress={() => cancel.mutate()} />
    </>
  );
}

function NewEmail() {
  const form = useForm({
    names: ['new_email', 'current_password'],
    check: ({ new_email: email, current_password: password }) => ({ new_email: checkEmail(email), current_password: password ? null : 'Enter your password.' }),
    send: async ({ new_email: email, current_password }) => {
      take(await api.post<Waiting>(PATH, { new_email: email.trim(), current_password }));
    },
  });
  return (
    <>
      <Field label="New email" keyboardType="email-address" autoComplete="email" autoCapitalize="none" autoCorrect={false} {...form.bind('new_email')} />
      <Field label="Your password" secret autoComplete="current-password" {...form.bind('current_password')} />
      {form.error ? <Notice tone="danger">{form.error}</Notice> : null}
      <Button label="Change email" variant="primary" size="lg" loading={form.busy} onPress={form.submit} />
    </>
  );
}
