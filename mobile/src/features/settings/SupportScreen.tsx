import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { api, type ApiError } from '@/api/client';
import type { SupportRequest } from '@/api/types';
import { BotCheck, useBotCheck } from '@/features/auth/BotCheck';
import { checkEmail, useForm } from '@/features/auth/form';
import { formatRelativeTime } from '@/lib/format';
import { useSession } from '@/session';
import { Button, ErrorState, Field, Header, Kicker, ListRow, Loading, Notice, Rule, Screen, Skeleton, Text } from '@/ui';
import { Section } from './parts';
import { CATEGORIES, statusOf, titleOf } from './support';

const LINK_MAX = 500;
const SUBJECT_MAX = 120;
const BODY_MAX = 4000;

/** Help, signed in or not: the topics and the own requests, and with `?category=` the form of that topic. */
export function SupportScreen() {
  const { category, link, subject } = useLocalSearchParams<{ category?: string; link?: string; subject?: string }>();
  const { user, status } = useSession();
  const topic = CATEGORIES.find(({ value }) => value === category);
  if (!topic) return <Topics signedIn={user !== null} />;
  if (status === 'loading') {
    return (
      <Screen header={<Header title="Support" />}>
        <Loading />
      </Screen>
    );
  }
  return <SupportForm key={topic.value} topic={topic} link={link} subject={subject} email={user?.email} />;
}

function Topics({ signedIn }: { signedIn: boolean }) {
  const router = useRouter();
  return (
    <Screen scroll header={<Header title="Support" />} style={{ gap: 28 }}>
      <View style={{ gap: 10, paddingHorizontal: 16 }}>
        <Text variant="voice">What is it about?</Text>
        <Text color="ink2">A person reads every request and answers it.</Text>
      </View>
      <View>
        <Rule />
        {CATEGORIES.map(({ value, label }) => (
          <ListRow key={value} title={label} onPress={() => router.push({ pathname: '/support', params: { category: value } })} />
        ))}
      </View>
      {signedIn ? <Requests /> : null}
    </Screen>
  );
}

function Requests() {
  const router = useRouter();
  const { data, error, isFetching, refetch } = useQuery<{ requests: SupportRequest[] }>({ queryKey: ['/api/support/mine'], staleTime: 0 });
  return (
    <Section title="Your requests">
      {data?.requests.map((request) => (
        <ListRow
          key={request.id}
          title={titleOf(request)}
          subtitle={`${request.replies.length ? 'Answered' : statusOf(request)}, ${formatRelativeTime(request.created_at)}`}
          onPress={() => router.push({ pathname: '/support/[requestId]', params: { requestId: request.id } })}
        />
      )) ??
        (error ? (
          <ErrorState title="Your requests did not load." error={error} retrying={isFetching} onRetry={() => void refetch()} />
        ) : (
          <Loading label="Loading your requests" style={{ gap: 12, padding: 16 }}>
            <Skeleton width="60%" />
            <Skeleton width="45%" />
          </Loading>
        ))}
      {data?.requests.length === 0 ? (
        <Text variant="small" color="ink3" style={{ padding: 16 }}>
          What you send while you are signed in shows here, with our answers.
        </Text>
      ) : null}
    </Section>
  );
}

type SupportFormProps = { topic: (typeof CATEGORIES)[number]; link?: string; subject?: string; /** Of the signed-in account. */ email?: string };

function SupportForm({ topic, link, subject, email }: SupportFormProps) {
  const router = useRouter();
  const client = useQueryClient();
  const bot = useBotCheck('support', !email);
  const [sent, setSent] = useState<string | null>(null);
  const { refresh } = useSession();
  const form = useForm({
    // The email is always among them: the session can end while the form is open.
    names: ['email', ...(topic.link ? (['link'] as const) : []), 'subject', 'body'] as ('email' | 'link' | 'subject' | 'body')[],
    initial: { link: link?.slice(0, LINK_MAX), subject: subject?.slice(0, SUBJECT_MAX) },
    check: (values) => ({
      email: email ? null : checkEmail(values.email),
      link: topic.link === 'needed' && !values.link.trim() ? 'Paste the link to it.' : null,
      // A link is enough for a report.
      body: values.body.trim() || topic.link === 'needed' ? null : 'Tell us what it is about.',
    }),
    send: async (values) => {
      const trimmed = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, value.trim()]));
      if (email) delete trimmed.email;
      const answer = await api.post<{ id: string }>('/api/support', { category: topic.value, ...trimmed, ...bot.take() }).catch(async (error: ApiError) => {
        // The session ended meanwhile. Asked again, the form shows the email field.
        if (error.code === 'EMAIL_REQUIRED') await refresh();
        throw error;
      });
      void client.invalidateQueries({ queryKey: ['/api/support/mine'] });
      setSent(answer.id);
    },
  });

  if (sent) {
    return (
      <Screen scroll padded header={<Header title="Support" />} style={{ gap: 20 }}>
        <View style={{ gap: 10 }}>
          <Text variant="voice">We have your request.</Text>
          <Rule variant="double" />
          <Text color="ink2">
            We write to {email ?? form.values.email.trim()}.{email ? ' The answer is also under Your requests.' : ''}
          </Text>
        </View>
        <View style={{ gap: 4 }}>
          <Kicker>Reference</Kicker>
          <Text variant="caption" selectable>
            {sent}
          </Text>
        </View>
        <Button label="Done" variant="primary" size="lg" onPress={() => (router.canGoBack() ? router.back() : router.replace('/support'))} />
      </Screen>
    );
  }
  return (
    <Screen scroll padded header={<Header title="Support" />} style={{ gap: 20 }}>
      <View style={{ gap: 10 }}>
        <Text variant="voice">{topic.label}</Text>
        <Rule variant="double" />
      </View>
      {email ? null : (
        <Field label="Email" hint="We answer here." keyboardType="email-address" autoComplete="email" autoCapitalize="none" autoCorrect={false} {...form.bind('email')} />
      )}
      {topic.link ? (
        <Field
          label={topic.link === 'needed' ? 'Link' : 'Link, if there is one'}
          hint="On its page, choose Share, then Copy link."
          keyboardType="url"
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={LINK_MAX}
          {...form.bind('link')}
        />
      ) : null}
      <Field label="Subject, if you like" maxLength={SUBJECT_MAX} counter {...form.bind('subject')} />
      <Field
        label="Your message"
        multiline
        counter
        maxLength={BODY_MAX}
        hint={topic.hint}
        {...form.bind('body')}
        returnKeyType="default"
        submitBehavior="newline"
        onSubmitEditing={undefined}
      />
      <BotCheck {...bot.widget} />
      {form.error ? <Notice tone="danger">{form.error}</Notice> : null}
      <Button label="Send" variant="primary" size="lg" loading={form.busy} onPress={form.submit} />
      {topic.value === 'appeal' ? <Button label="Read the community rules" variant="quiet" onPress={() => router.push('/rules')} /> : null}
    </Screen>
  );
}
