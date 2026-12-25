import AsyncStorage from '@react-native-async-storage/async-storage';

import { registerPush } from '@/session';

const ASKED = 'echo.notifications.asked';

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
    if (!openSheet || (await AsyncStorage.getItem(ASKED))) return;
    const state = await registerPush();
    if (state === 'unavailable') return;
    await AsyncStorage.setItem(ASKED, 'yes');
    if (state === 'unasked') openSheet?.();
  } catch {
    // Not worth a word: Settings has the same question.
  }
}
