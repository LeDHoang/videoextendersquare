import * as Notifications from 'expo-notifications';
import { usePathname, useRouter, type Href } from 'expo-router';
import { useEffect, useState } from 'react';
import { Keyboard, Platform, View } from 'react-native';

import { useUnreadTotal } from '@/features/messages/MessagesProvider';
import { useSession } from '@/session';
import { Button, Notice, Sheet, Text, errorText } from '@/ui';

import { conversationOf, pathOf } from './payload';
import { onAsk, pushState, turnOn } from './permission';
import { registerPush } from './push';

/** Stands once in the app, beside the pages: opens what was tapped, keeps the badge right, and holds the question. */
export function AppNotifications() {
  return (
    <>
      {Platform.OS === 'web' ? null : <Native />}
      <AskSheet />
    </>
  );
}

let openConversation: string | null = null;

if (Platform.OS !== 'web') {
  Notifications.setNotificationHandler({
    handleNotification: async ({ request }) => {
      const isNews = openConversation === null || conversationOf(request) !== openConversation;
      return { shouldShowBanner: isNews, shouldShowList: isNews, shouldPlaySound: isNews, shouldSetBadge: false };
    },
  });
}

/** For the open conversation: its messages need no notification, and those that wait for it go away. */
export function useQuietConversation(id: string | null): void {
  useEffect(() => {
    if (!id || Platform.OS === 'web') return;
    openConversation = id;
    void Notifications.getPresentedNotificationsAsync()
      .then((shown) => Promise.all(shown.filter(({ request }) => conversationOf(request) === id).map(({ request }) => Notifications.dismissNotificationAsync(request.identifier))))
      .catch(() => {});
    return () => {
      openConversation = null;
    };
  }, [id]);
}

function Native() {
  const router = useRouter();
  const pathname = usePathname();
  const unread = useUnreadTotal();
  const { status } = useSession();
  // The same for a tap that started the app and for one while it runs.
  const response = Notifications.useLastNotificationResponse();

  useEffect(() => {
    if (!response || status === 'loading') return;
    Notifications.clearLastNotificationResponse();
    const path = pathOf(response.notification.request);
    if (path && path !== pathname) router.push(path as Href);
  }, [response, status, pathname, router]);

  useEffect(() => {
    if (status !== 'signedIn') return;
    void pushState().then((state) => (state === 'on' ? registerPush() : undefined)).catch(() => {});
  }, [status]);

  useEffect(() => {
    void Notifications.setBadgeCountAsync(unread).catch(() => {});
  }, [unread]);

  return null;
}

function AskSheet() {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const close = () => setOpen(false);
  useEffect(() => onAsk(() => {
    Keyboard.dismiss();
    setOpen(true);
  }), []);
  const accept = () => {
    setBusy(true);
    turnOn().then(close, setError).finally(() => setBusy(false));
  };

  return (
    <Sheet open={open} onClose={close} title="Hear when they answer">
      <View style={{ gap: 16, padding: 16 }}>
        <Text color="ink2">ECHO can tell you about new messages and message requests. It says who wrote, never what they wrote.</Text>
        {error ? <Notice tone="danger">{errorText(error)}</Notice> : null}
        <Button label="Turn on notifications" icon="bell" variant="primary" loading={busy} onPress={accept} />
        <Button label="Not now" variant="quiet" onPress={close} />
        <Text variant="small" color="ink3">You can change this at any time in Settings.</Text>
      </View>
    </Sheet>
  );
}
