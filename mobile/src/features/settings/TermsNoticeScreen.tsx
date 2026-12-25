import { useMutation } from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { ApiError, api } from '@/api/client';
import type { Me } from '@/api/types';
import { SITE_ORIGIN } from '@/config';
import { useSession } from '@/session';
import { useTheme } from '@/theme';
import { Button, Checkbox, EmptyState, Header, ListRow, Notice, Rule, Screen, Text, errorText, useToast } from '@/ui';
import { SignInFirst } from './parts';

/** Stands over the tab bar while there are Terms to accept or an age to confirm. It only asks: everything keeps working. */
export function TermsBar() {
  const router = useRouter();
  const { color } = useTheme();
  const { user } = useSession();
  const due = user?.terms_notice;
  if (!due) return null;
  return (
    <ListRow
      title={due.accept_terms ? 'Please accept the current Terms' : 'Please confirm your age'}
      icon="about"
      onPress={() => router.push('/settings/terms')}
      style={{ borderTopWidth: 1, borderBottomWidth: 0, backgroundColor: color.surface2 }}
    />
  );
}

// On the site and not in the app: an app that was not updated still holds the old words.
const read = (page: '/terms' | '/privacy') => void WebBrowser.openBrowserAsync(SITE_ORIGIN + page).catch(() => {});

/** Where the bar leads. The website asks the same in a banner (web/src/components/layout/TermsNotice.jsx). */
export function TermsNoticeScreen() {
  const router = useRouter();
  const toast = useToast();
  const { user, setUser, refresh } = useSession();
  const [aged, setAged] = useState(false);
  const [missing, setMissing] = useState(false);
  const due = user?.terms_notice;
  const agree = useMutation({
    mutationFn: () => api.post<{ user: Me }>('/api/users/me/terms', { version: due!.version, accept_terms: due!.accept_terms, confirm_age: aged }),
    onSuccess: (answer) => {
      toast('Thank you. That is saved.');
      router.back();
      setUser(answer.user);
    },
    onError: (error) => {
      if (isNewer(error)) void refresh();
    },
  });

  if (!user) return <SignInFirst title="Terms of Service" />;
  if (!due) {
    return (
      <Screen header={<Header title="Terms of Service" />}>
        <EmptyState title="Nothing to accept." body="You have accepted the current Terms." />
      </Screen>
    );
  }
  const submit = () => {
    if (due.confirm_age && !aged) setMissing(true);
    else agree.mutate();
  };
  return (
    <Screen scroll padded header={<Header title="Terms of Service" />} style={{ gap: 20 }}>
      <Text color="ink2">
        {due.accept_terms ? 'You have not accepted the current Terms of Service and Privacy Policy yet. Please read them, then accept.' : 'Please confirm your age. The Terms say who can use ECHO.'}
      </Text>
      <View style={{ marginHorizontal: -16 }}>
        <Rule />
        <ListRow title="Terms of Service" onPress={() => read('/terms')} />
        <ListRow title="Privacy Policy" onPress={() => read('/privacy')} />
      </View>
      {due.confirm_age ? (
        <Checkbox
          label="I am 13 or older"
          value={aged}
          onChange={(value) => {
            setAged(value);
            setMissing(false);
          }}
          error={missing ? 'Tick the box to confirm that you are 13 or older.' : null}
        />
      ) : null}
      {agree.error ? <Notice tone="danger">{isNewer(agree.error) ? 'The Terms changed again. Please read the current ones, then accept.' : errorText(agree.error)}</Notice> : null}
      <Button label={due.accept_terms ? 'Accept' : 'Confirm'} variant="primary" size="lg" loading={agree.isPending} onPress={submit} />
    </Screen>
  );
}

const isNewer = (error: unknown) => error instanceof ApiError && error.code === 'TERMS_CHANGED';
