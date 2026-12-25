import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

import { isPushAvailable, registerPush } from './push';

const ASKED = 'echo.notifications.asked';

export type PushState = 'unavailable' | 'on' | 'off' | 'refused';

/** `off`: the system has not asked yet. `refused`: only the phone's own settings can change it. */
export async function pushState(): Promise<PushState> {
  if (Platform.OS === 'web' || !(await isPushAvailable())) return 'unavailable';
  const { granted, canAskAgain } = await Notifications.getPermissionsAsync();
  return granted ? 'on' : canAskAgain ? 'off' : 'refused';
}

/** The system's question. Android wants the channels first: they are what the person says yes to. */
export async function turnOn(): Promise<PushState> {
  if (Platform.OS === 'android') {
    // eslint-disable-next-line import/namespace -- it is there; the rule does not follow the package's `export *`
    const { HIGH, DEFAULT } = Notifications.AndroidImportance;
    await Notifications.setNotificationChannelAsync('messages', { name: 'Messages', importance: HIGH });
    await Notifications.setNotificationChannelAsync('notices', { name: 'Notices from ECHO', importance: DEFAULT });
  }
  const { granted, canAskAgain } = await Notifications.requestPermissionsAsync();
  if (granted) await registerPush();
  return granted ? 'on' : canAskAgain ? 'off' : 'refused';
}

let openSheet: (() => void) | null = null;

export function onAsk(open: () => void): () => void {
  openSheet = open;
  return () => {
    openSheet = null;
  };
}

/**
 * Asks once per device whether the person wants to hear about answers. Call it after something that gets one: the
 * first message, a follow. It does nothing where there is nothing to ask.
 */
export async function askForNotifications(): Promise<void> {
  try {
    if (!openSheet || (await AsyncStorage.getItem(ASKED)) || (await pushState()) !== 'off') return;
    await AsyncStorage.setItem(ASKED, 'yes');
    openSheet?.();
  } catch {
    // Not worth a word: Settings has the same question.
  }
}
