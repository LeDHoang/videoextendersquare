import AsyncStorage from '@react-native-async-storage/async-storage';

const STARTED = 'echo.signup';

/** Remembers which account was made on this phone, for when its email link comes back. Null forgets it. */
export async function rememberSignup(username: string | null): Promise<void> {
  await (username ? AsyncStorage.setItem(STARTED, username) : AsyncStorage.removeItem(STARTED)).catch(() => {});
}

export function startedSignup(): Promise<string | null> {
  return AsyncStorage.getItem(STARTED).catch(() => null);
}
