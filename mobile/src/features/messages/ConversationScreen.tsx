import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import { useIsFocused, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Platform, Pressable, View } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';

import { useBlock } from '@/api/engagement';
import type { Profile } from '@/api/types';
import { useQuietConversation } from '@/features/notifications/Notifications';
import { askForNotifications } from '@/features/notifications/permission';
import { useSession } from '@/session';
import { useTheme } from '@/theme';
import {
  Avatar, Button, ConfirmDialog, EmptyState, ErrorState, Header, IconButton, Loading, Menu, Notice, ReportSheet, Screen, Skeleton, Text,
  errorText, haptic, useBottomInset, useToast, type MenuItem,
} from '@/ui';

import { Bubble } from './Bubble';
import { Composer } from './Composer';
import { threadItems, type ThreadItem } from './display';
import { hideMessage, useHidden } from './hidden';
import { useConversationWith, useForeground, useMessaging, useOutbox, useThread } from './MessagesProvider';
import { OfflineStrip, PrivacyCover, SignedOut } from './parts';
import { nameOf } from './people';
import { conversationsOf } from './state/boxes';
import { boxQuery } from './state/queries';
import { threadRows } from './state/thread';
import type { Conversation, Message, MessageBody } from './types';
import { MOSTLY_SEEN, useReelPreviews } from './useReelPreviews';

// This close to the newest message the list follows along.
const AT_END = 80;

/** /messages/:id, or /messages/@name for the conversation with somebody, which may not exist yet. */
export function ConversationScreen() {
  const { conversationId } = useLocalSearchParams<{ conversationId: string }>();
  const { status } = useSession();
  if (status === 'signedOut') return <Screen header={<Header title="Messages" />}><SignedOut /></Screen>;
  return <Thread key={conversationId} address={conversationId} />;
}

function Thread({ address }: { address: string }) {
  const router = useRouter();
  const { color } = useTheme();
  const bottom = useBottomInset();
  const { user } = useSession();
  const me = user?.id ?? '';
  const { messaging } = useMessaging();
  const [menu, setMenu] = useState(false);
  const [asked, setAsked] = useState<'block' | 'decline' | 'report' | null>(null);

  const username = address.startsWith('@') ? address.slice(1) : undefined;
  const found = useConversationWith(username);
  const id = username ? found.data?.conversation?.id : address;
  const thread = useThread(id);
  const listed = useListed(id);
  const conversation = thread.data?.conversation ?? found.data?.conversation ?? listed;
  const stranger = useQuery<{ user: Profile }>({
    queryKey: [`/api/users/${encodeURIComponent(username ?? '')}`],
    enabled: found.data?.conversation === null,
  });
  const person = conversation?.participant ?? stranger.data?.user;

  const name = (person?.username ?? username)?.toLowerCase();
  const outbox = useOutbox();
  const hidden = useHidden();
  const isFocused = useIsFocused();
  useQuietConversation(isFocused && id ? id : null);
  const items = useMemo(() => {
    const mine = outbox.filter((entry) => entry.to === id || (name && [entry.to, `user:${entry.username}`].some((to) => to.toLowerCase() === `user:${name}`)));
    return threadItems(threadRows(thread.data?.messages ?? [], mine, me).filter((row) => !hidden.has(row.message.id)), me);
  }, [thread.data, outbox, hidden, id, name, me]);

  const error = thread.error ?? found.error;
  // Blocked, closed, or never there: the server does not say which, and neither does the app.
  const isGone = error !== null && error.status >= 400 && error.status < 500 && error.status !== 429;
  const leave = () => (router.canGoBack() ? router.back() : router.replace('/messages'));
  const blocking = useBlockPerson();

  const actions: MenuItem[] = person ? [
    { label: 'View profile', icon: 'profile', onPress: () => router.push({ pathname: '/profile/[username]', params: { username: person.username } }) },
    { label: `Report @${person.username}`, icon: 'report', onPress: () => setAsked('report') },
    { label: `Block @${person.username}`, icon: 'hide-creator', destructive: true, onPress: () => setAsked('block') },
  ] : [];

  return (
    <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={-bottom} style={{ flex: 1, backgroundColor: color.bg }}>
      <Screen
        header={
          <Header right={person && !isGone ? <IconButton icon="more" label="More" onPress={() => setMenu(true)} /> : undefined}>
            {person && !isGone ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={nameOf(person)}
                accessibilityHint="Opens the profile"
                onPress={actions[0]!.onPress}
                style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44, opacity: pressed ? 0.6 : 1 })}>
                <Avatar user={person} size={34} />
                <View style={{ flex: 1 }}>
                  <Text variant="bodyStrong" numberOfLines={1} maxFontSizeMultiplier={1.4} style={{ lineHeight: 20 }}>{nameOf(person)}</Text>
                  <Text variant="caption" color="ink3" numberOfLines={1} maxFontSizeMultiplier={1.4}>{`@${person.username}`}</Text>
                </View>
              </Pressable>
            ) : null}
          </Header>
        }>
        <OfflineStrip />
        {isGone ? (
          <EmptyState title="Nothing to read here." body="This conversation is not available." action={{ label: 'Back to messages', onPress: leave }} />
        ) : items.length ? (
          <Messages items={items} name={person ? nameOf(person) : ''} conversation={thread.data?.conversation} before={thread.data?.before ?? null} />
        ) : error ? (
          <ErrorState title="This conversation did not load." error={error} retrying={thread.isFetching || found.isFetching} onRetry={() => void (thread.error ? thread : found).refetch()} />
        ) : person && (thread.data || found.data?.conversation === null) ? (
          <Beginning person={person} />
        ) : (
          <Placeholders />
        )}
        {isGone || !messaging || !(person || items.length) ? null : (
          <View style={{ paddingBottom: bottom, borderTopWidth: 1, borderColor: color.rule }}>
            {conversation?.is_request ? (
              <Request name={nameOf(conversation.participant)} onAccept={() => messaging.decide(conversation.id, 'accept')} onDecline={() => setAsked('decline')} />
            ) : conversation && !conversation.can_message ? (
              <Text variant="small" color="ink2" style={{ paddingHorizontal: 16, paddingVertical: 14, textAlign: 'center' }}>{whyClosed(conversation)}</Text>
            ) : (
              <Composer
                draftKey={`${me} ${name}`}
                held={!id && items.length > 0}
                autoFocus={found.data?.conversation === null && !items.length}
                onSend={(body: MessageBody) => {
                  messaging.outbox.add(id ?? `user:${person?.username ?? username}`, body);
                  void askForNotifications();
                }}
              />
            )}
          </View>
        )}
        <PrivacyCover />
      </Screen>
      {person ? (
        <>
          <Menu open={menu} onClose={() => setMenu(false)} title={nameOf(person)} items={actions} />
          <ReportSheet open={asked === 'report'} onClose={() => setAsked(null)} subject={`@${person.username}`} target={{ target_type: 'user', target_id: person.id }} path={`/profile/${person.username}`} />
          <ConfirmDialog
            open={asked === 'block'}
            onClose={() => setAsked(null)}
            title={`Block @${person.username}?`}
            body="You will not see each other on ECHO, and this conversation goes away. You can undo it in Settings."
            confirmLabel="Block"
            destructive
            onConfirm={() => blocking(person.username, id).then(leave)}
          />
          <ConfirmDialog
            open={asked === 'decline'}
            onClose={() => setAsked(null)}
            title="Decline this request?"
            body={`It closes the conversation with ${nameOf(person)} for both of you. That cannot be undone.`}
            confirmLabel="Decline"
            destructive
            onConfirm={() => messaging!.decide(id!, 'decline').then(leave)}
          />
        </>
      ) : null}
    </KeyboardAvoidingView>
  );
}

function whyClosed({ state, participant }: Conversation): string {
  if (state === 'declined') return 'This request was declined. You cannot write to each other.';
  if (participant.status !== 'active') return 'This account is not active.';
  if (state === 'pending') return `You can write more when ${nameOf(participant)} accepts your message.`;
  return 'You cannot write in this conversation.';
}

/** The conversation as the lists know it, so that the name stands there before the messages have loaded. */
function useListed(id: string | undefined): Conversation | undefined {
  const client = useQueryClient();
  return (['inbox', 'requests'] as const)
    .map((box) => client.getQueryData(boxQuery(box).queryKey))
    .flatMap((data) => (data ? conversationsOf(data) : []))
    .find((row) => row.id === id);
}

function useBlockPerson() {
  const toast = useToast();
  const client = useQueryClient();
  const { mutateAsync } = useBlock();
  const { messaging } = useMessaging();
  return async (username: string, conversationId: string | undefined) => {
    await mutateAsync({ username, on: true });
    if (conversationId) messaging?.forget(conversationId);
    const undo = async () => {
      await mutateAsync({ username, on: false });
      await client.invalidateQueries({ queryKey: boxQuery('inbox').queryKey.slice(0, 1) });
    };
    toast(`You blocked @${username}.`, { label: 'Undo', onPress: () => void undo().catch(() => {}) });
  };
}

type MessagesProps = { items: ThreadItem[]; name: string; conversation: Conversation | undefined; before: string | null };

function Messages({ items, name, conversation, before }: MessagesProps) {
  const toast = useToast();
  const { messaging } = useMessaging();
  const isFocused = useIsFocused();
  const isForeground = useForeground();
  const { playing, onViewableItemsChanged } = useReelPreviews(isFocused && isForeground);
  const list = useRef<FlatList<ThreadItem>>(null);
  /** The newest message at the moment of scrolling away from it; null while it is on screen. */
  const [leftAt, setLeftAt] = useState<string | null>(null);
  const [older, setOlder] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [held, setHeld] = useState<ThreadItem | null>(null);
  const [menu, setMenu] = useState(false);
  const [asked, setAsked] = useState<'delete' | 'report' | null>(null);

  const newest = items[0]!;
  const toEnd = () => list.current?.scrollToOffset({ offset: 0, animated: true });
  // What was just written comes into view, wherever the person was reading.
  const written = newest.mine && newest.status !== 'sent' ? newest.key : null;
  useEffect(() => {
    if (written) toEnd();
  }, [written]);

  const latest = items.find((item) => !item.mine)?.message;
  const isSeen = isFocused && isForeground && leftAt === null;
  useEffect(() => {
    if (isSeen && conversation && latest) messaging?.markRead(conversation, latest);
  }, [isSeen, conversation, latest, messaging]);

  const loadOlder = () => {
    if (!before || !conversation || older === 'loading') return;
    setOlder('loading');
    messaging!.loadOlder(conversation.id).then(() => setOlder('idle'), () => setOlder('failed'));
  };

  const arrived = leftAt === null ? 0 : items.slice(0, Math.max(0, items.findIndex((item) => item.key === leftAt))).filter((item) => !item.mine).length;

  const message = held?.message;
  const isSent = held?.status === 'sent';
  const actions: MenuItem[] = message ? [
    ...(message.kind === 'text' || message.content.text
      ? [{ label: 'Copy text', icon: 'edit' as const, onPress: () => void Clipboard.setStringAsync(message.content.text ?? message.text).then(() => toast('Copied.')) }] : []),
    ...(message.can_report ? [{ label: 'Report', icon: 'report' as const, onPress: () => setAsked('report') }] : []),
    ...(isSent && message.can_delete ? [{ label: 'Delete', icon: 'trash' as const, destructive: true, onPress: () => setAsked('delete') }] : []),
  ] : [];

  return (
    <View style={{ flex: 1 }}>
      <FlatList
        ref={list}
        inverted
        data={items}
        keyExtractor={(item) => item.key}
        renderItem={({ item }) => (
          <Bubble
            item={item}
            name={name}
            playing={playing}
            onMenu={(row) => {
              setHeld(row);
              setMenu(true);
            }}
            onRetry={(key) => messaging!.outbox.retry(key)}
            onDiscard={(key) => messaging!.outbox.remove(key)}
          />
        )}
        onViewableItemsChanged={onViewableItemsChanged}
        viewabilityConfig={MOSTLY_SEEN}
        initialNumToRender={16}
        // Messages that arrive while the person reads further up do not move the page.
        maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: AT_END }}
        scrollEventThrottle={32}
        onScroll={({ nativeEvent }) => {
          const isAtEnd = nativeEvent.contentOffset.y <= AT_END;
          if (isAtEnd !== (leftAt === null)) setLeftAt(isAtEnd ? null : newest.key);
        }}
        onEndReached={() => { if (older !== 'failed') loadOlder(); }}
        onEndReachedThreshold={1}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        contentContainerStyle={{ paddingTop: 12, paddingBottom: 12 }}
        ListFooterComponent={!before ? undefined : older === 'failed' ? (
          <Button label="Load older messages" size="sm" icon="redo" onPress={loadOlder} style={{ alignSelf: 'center', margin: 16 }} />
        ) : (
          <Loading label="Loading older messages" style={{ height: 64 }}><Skeleton width={120} style={{ alignSelf: 'center', marginTop: 24 }} /></Loading>
        )}
      />
      {leftAt === null ? null : (
        <IconButton
          icon="chevron-down"
          label={arrived ? `${arrived} new, go to the newest message` : 'Go to the newest message'}
          variant="key"
          badge={arrived}
          onPress={toEnd}
          style={{ position: 'absolute', right: 14, bottom: 12 }}
        />
      )}
      <Menu open={menu} onClose={() => setMenu(false)} title="Message" items={actions} />
      {message ? (
        <>
          <ReportSheet open={asked === 'report'} onClose={() => setAsked(null)} subject="this message" target={{ target_type: 'message', target_id: message.id }} path={`/messages/${message.conversation_id}`} onReported={() => hideMessage(message.id)} />
          <ConfirmDialog
            open={asked === 'delete'}
            onClose={() => setAsked(null)}
            title="Delete this message?"
            body="It goes away for both of you."
            confirmLabel="Delete"
            destructive
            onConfirm={() => messaging!.remove(message as Message)}
          />
        </>
      ) : null}
    </View>
  );
}

function Request({ name, onAccept, onDecline }: { name: string; onAccept: () => Promise<unknown>; onDecline: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const accept = () => {
    setBusy(true);
    setError(null);
    onAccept().then(() => haptic('success'), setError).finally(() => setBusy(false));
  };
  return (
    <View style={{ gap: 12, paddingHorizontal: 16, paddingVertical: 14 }}>
      <Text variant="small" color="ink2">{`${name} wants to write to you. They do not see that you have read this until you accept.`}</Text>
      {error ? <Notice tone="danger">{errorText(error)}</Notice> : null}
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <Button label="Decline" disabled={busy} onPress={onDecline} style={{ flex: 1 }} />
        <Button label="Accept" variant="primary" loading={busy} onPress={accept} style={{ flex: 1 }} />
      </View>
    </View>
  );
}

function Beginning({ person }: { person: { username: string; display_name: string } }) {
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, padding: 24 }}>
      <Avatar user={person} size={72} />
      <Text variant="heading" style={{ textAlign: 'center' }}>{nameOf(person)}</Text>
      <Text variant="small" color="ink2" style={{ textAlign: 'center' }}>
        If they do not follow you, your first message arrives as a request. You can write more when they accept it.
      </Text>
    </View>
  );
}

function Placeholders() {
  return (
    <Loading label="Loading messages" style={{ flex: 1, justifyContent: 'flex-end', gap: 12, padding: 16 }}>
      <Skeleton width="62%" height={42} />
      <Skeleton width="48%" height={42} style={{ alignSelf: 'flex-end' }} />
      <Skeleton width="70%" height={64} />
      <Skeleton width="36%" height={42} style={{ alignSelf: 'flex-end' }} />
    </Loading>
  );
}
