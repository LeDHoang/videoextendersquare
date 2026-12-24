import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

import { API_ORIGIN } from '@/config';
import { parseSetCookie, type CookieName, type Cookies } from '@/session/cookies';

// The app's own cookie jar on iOS and Android. The platform jars are not used: they share one store
// with web views, and a hand-set Cookie header next to theirs comes out broken on iOS.

/** How a native request is sent: no platform cookies, and none of ours follow a redirect. */
export const transport = { credentials: 'omit', redirect: 'error' } as const;

// One secure-store item per group. The session and its CSRF token share one: a session without the
// token can read, but it cannot write or even sign out. echo_fresh lives 15 seconds and stays in memory.
const ITEMS: Record<string, CookieName[]> = {
  'echo.session': ['echo_session', 'echo_csrf'],
  'echo.anon': ['echo_anon'],
  'echo.device': ['sx_device'],
};
const OPTIONS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
const INSTALLED = 'echo.installed';
const READ_TRIES = 3;

let cookies: Cookies = {};
let loading: Promise<void> | null = null;
let writes: Promise<unknown> = Promise.resolve();

/** The cookies a request made now carries. The first call reads the secure store. */
export async function ready(): Promise<Cookies> {
  await (loading ??= load());
  return live();
}

/** Whether a session is stored; null where only the browser knows. */
export async function hasSession(): Promise<boolean | null> {
  return Boolean((await ready()).echo_session);
}

/** The headers a request to the API carries. Never use them for another host. */
export function apiHeaders(method: string, sent: Cookies): Record<string, string> {
  const headers: Record<string, string> = {};
  const cookie = Object.entries(sent).map(([name, { value }]) => `${name}=${value}`).join('; ');
  if (cookie) headers.Cookie = cookie;
  if (method !== 'GET') headers['X-CSRF-Token'] = sent.echo_csrf?.value ?? '';
  return headers;
}

/**
 * Headers for a native image, video or download component that loads `url`. The API's own origin
 * (a staged upload preview, say) gets the cookies; any other host, the media bucket included, gets nothing.
 */
export function mediaHeaders(url: string | null | undefined): Record<string, string> {
  return url?.startsWith(`${API_ORIGIN}/`) ? apiHeaders('GET', live()) : {};
}

/** Takes over the cookies of an answer to a request that carried `sent`. */
export function absorb(header: string | null | undefined, sent: Cookies): void {
  const received = parseSetCookie(header);
  for (const name of Object.keys(received) as CookieName[]) {
    // Answers can arrive late or out of order. One may change a cookie only while the jar still holds
    // what its request carried, so an old sign-out cannot remove a newer session.
    if (name === 'echo_fresh' || cookies[name]?.value === sent[name]?.value) cookies[name] = received[name];
  }
  for (const [item, names] of Object.entries(ITEMS)) {
    if (names.some((name) => received[name])) save(item);
  }
}

/** Forgets the session that `sent` carried. False when the jar holds a newer one. */
export function dropSession(sent: Cookies): boolean {
  if (cookies.echo_session?.value !== sent.echo_session?.value) return false;
  delete cookies.echo_session;
  delete cookies.echo_csrf;
  save('echo.session');
  return true;
}

function live(): Cookies {
  const now = Date.now();
  const kept = Object.entries(cookies).filter(([, { expires }]) => expires > now);
  cookies = Object.fromEntries(kept);
  if (!cookies.echo_session || !cookies.echo_csrf) {
    delete cookies.echo_session;
    delete cookies.echo_csrf;
  }
  return { ...cookies };
}

async function load(): Promise<void> {
  // The iOS Keychain outlives the app. Without this mark the app is newly installed, and what the
  // Keychain holds belongs to an earlier installation.
  const installed = await AsyncStorage.getItem(INSTALLED).catch(() => '1');
  if (!installed) {
    try {
      await Promise.all(Object.keys(ITEMS).map((item) => SecureStore.deleteItemAsync(item, OPTIONS)));
      await AsyncStorage.setItem(INSTALLED, '1');
    } catch {
      // Not marked as installed: the next start tries again.
    }
    return;
  }
  cookies = Object.assign({}, ...(await Promise.all(Object.keys(ITEMS).map(read))));
}

/** One stored item. A store that cannot be read leaves the item alone: this run starts without it, the next may read it. */
async function read(item: string): Promise<Cookies> {
  for (let tries = 1; ; tries += 1) {
    try {
      return JSON.parse((await SecureStore.getItemAsync(item, OPTIONS)) ?? '{}');
    } catch {
      if (tries === READ_TRIES) return {};
      await new Promise((resolve) => setTimeout(resolve, 200 * tries));
    }
  }
}

/** Stores a group as it is now. One write at a time, so the last state is the one that stays. */
function save(item: string): void {
  const now = live();
  const group = Object.fromEntries(ITEMS[item].filter((name) => now[name]).map((name) => [name, now[name]]));
  writes = writes
    .then(() =>
      Object.keys(group).length
        ? SecureStore.setItemAsync(item, JSON.stringify(group), OPTIONS)
        : SecureStore.deleteItemAsync(item, OPTIONS),
    )
    .catch(() => {});
}
