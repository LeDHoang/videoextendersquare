import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { AndroidImportance } from 'expo-notifications';
import { Platform } from 'react-native';

import { api } from '@/api/client';
import { queryClient } from '@/api/query';

/** `denied`: only the phone's settings can change it. `unasked`: call again with `ask`. `unavailable`: not on this device or server. */
export type PushState = 'on' | 'denied' | 'unasked' | 'unavailable';

/**
 * Registers this phone for the signed-in person's pushes. Call it after each sign-in and app start, because a
 * phone counts only for the sign-in it was registered with. Only with `ask` does it show the system's question.
 */
export async function registerPush({ ask = false } = {}): Promise<PushState> {
  const projectId: string | undefined = Constants.easConfig?.projectId ?? Constants.expoConfig?.extra?.eas?.projectId;
  if (Platform.OS === 'web' || !projectId) return 'unavailable';
  const { push } = await queryClient.fetchQuery<{ push: { available: boolean } }>({ queryKey: ['/api/messages/capabilities'], staleTime: Infinity });
  if (!push.available) return 'unavailable';
  // Android asks only when a channel exists. The server names these two (server/social/push.py).
  await Notifications.setNotificationChannelAsync('messages', { name: 'Messages', importance: AndroidImportance.HIGH });
  await Notifications.setNotificationChannelAsync('notices', { name: 'Notices from ECHO', importance: AndroidImportance.DEFAULT });
  let permission = await Notifications.getPermissionsAsync();
  if (!permission.granted && permission.canAskAgain) {
    if (!ask) return 'unasked';
    permission = await Notifications.requestPermissionsAsync();
  }
  if (!permission.granted) return 'denied';
  const { data: token } = await Notifications.getExpoPushTokenAsync({ projectId });
  const { registered } = await api.put<{ registered: boolean }>('/api/push/token', { token });
  return registered ? 'on' : 'unavailable';
}

/** Part of signing out: the phone stops taking pushes, also when the server cannot be told, and shows none of the old ones. */
export async function stopPush() {
  if (Platform.OS === 'web') return;
  await Promise.allSettled([Notifications.unregisterForNotificationsAsync(), Notifications.dismissAllNotificationsAsync()]);
}
