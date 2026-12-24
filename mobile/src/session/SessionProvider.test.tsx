import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, renderHook, waitFor } from '@testing-library/react-native';

import { api } from '@/api/client';
import { queryClient } from '@/api/query';
import type { Me } from '@/api/types';
import { SessionProvider, useSession, type Session } from '@/session';
import { absorb, dropSession, hasSession, ready } from '@/session/jar';

const MINA = { id: 'u1', username: 'mina' } as Me;
const OMAR = { id: 'u2', username: 'omar' } as Me;
const SESSION = 'echo_session=s1; Max-Age=60, echo_csrf=c1; Max-Age=60';
const SIGNED_OUT = 'echo_session=""; Max-Age=0, echo_csrf=""; Max-Age=0';

let hook: { current: Session };
type Route = { status?: number; body?: unknown; cookies?: string } | 'offline';
let routes: Record<string, Route>;

/** Starts the app with what the last run left behind. */
async function start({ signedIn = false, lastUser }: { signedIn?: boolean; lastUser?: Me } = {}) {
  if (signedIn) absorb(SESSION, await ready());
  if (lastUser) await AsyncStorage.setItem('echo.user', JSON.stringify(lastUser));
  ({ result: hook } = await renderHook(useSession, { wrapper: SessionProvider }));
}

beforeEach(async () => {
  await AsyncStorage.clear();
  dropSession(await ready());
  queryClient.clear();
  routes = { '/api/auth/me': { body: { user: null } }, '/api/auth/logout': { body: { ok: true }, cookies: SIGNED_OUT } };
  globalThis.fetch = jest.fn(async (input) => {
    const route = routes[new URL(String(input)).pathname];
    if (route === 'offline') throw new TypeError('offline');
    const { status = 200, body, cookies } = route;
    return new Response(JSON.stringify(body), { status, headers: cookies ? { 'Set-Cookie': cookies } : {} });
  }) as typeof fetch;
});

afterAll(() => queryClient.clear());

test('without a stored session it starts signed out, without asking the server', async () => {
  await start();
  await waitFor(() => expect(hook.current.status).toBe('signedOut'));
  expect(fetch).not.toHaveBeenCalled();
});

test('an offline start keeps the last known user, and asks again', async () => {
  jest.useFakeTimers();
  routes['/api/auth/me'] = 'offline';
  await start({ signedIn: true, lastUser: MINA });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(hook.current).toMatchObject({ status: 'signedIn', user: MINA });

  routes['/api/auth/me'] = { body: { user: { ...MINA, display_name: 'Mina' } } };
  await act(() => jest.advanceTimersByTimeAsync(2000));
  expect(hook.current.user?.display_name).toBe('Mina');
  jest.useRealTimers();
});

test('a server error does not sign out', async () => {
  routes['/api/auth/me'] = { status: 503, body: { detail: 'Deploying' } };
  await start({ signedIn: true, lastUser: MINA });
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(hook.current.status).toBe('signedIn');
  expect(await hasSession()).toBe(true);
});

test('a session that ended elsewhere signs out and forgets the user', async () => {
  await start({ signedIn: true, lastUser: MINA });
  await waitFor(() => expect(hook.current.status).toBe('signedOut'));
  expect(await hasSession()).toBe(false);
  expect(await AsyncStorage.getItem('echo.user')).toBeNull();
});

test('a refused call signs out and empties the cache', async () => {
  routes['/api/auth/me'] = { body: { user: MINA } };
  await start({ signedIn: true });
  await waitFor(() => expect(hook.current.status).toBe('signedIn'));
  queryClient.setQueryData(['/api/messages/bootstrap'], { conversations: ['private'] });

  routes['/api/messages/direct'] = { status: 401, body: { detail: { code: 'AUTH_REQUIRED', message: 'Sign in.' } } };
  await act(() => api.post('/api/messages/direct').catch(() => {}));
  expect(hook.current.status).toBe('signedOut');
  expect(queryClient.getQueryData(['/api/messages/bootstrap'])).toBeUndefined();
});

test('signing in and out again; what the first start loaded stays', async () => {
  await start();
  await waitFor(() => expect(hook.current.status).toBe('signedOut'));
  routes['/api/auth/login'] = { body: { user: MINA }, cookies: SESSION };
  await act(() => hook.current.signIn({ identifier: 'mina', password: 'x' }));
  expect(hook.current).toMatchObject({ status: 'signedIn', user: MINA });
  expect(await hasSession()).toBe(true);

  // Another account takes over (a verification link, say): nothing of the first one is left.
  queryClient.setQueryData(['/api/users/me/saved'], { items: ['private'] });
  await act(async () => hook.current.setUser(OMAR));
  expect(queryClient.getQueryData(['/api/users/me/saved'])).toBeUndefined();

  routes['/api/auth/logout'] = 'offline';
  await act(() => hook.current.signOut());
  expect(hook.current).toMatchObject({ status: 'signedOut', user: null });
  expect(await hasSession()).toBe(false);
});

test('a wrong password leaves the visitor signed out', async () => {
  await start();
  await waitFor(() => expect(hook.current.status).toBe('signedOut'));
  routes['/api/auth/login'] = { status: 401, body: { detail: { code: 'INVALID_CREDENTIALS', message: 'Wrong.' } } };
  await expect(hook.current.signIn({ identifier: 'mina', password: 'x' })).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  expect(hook.current.status).toBe('signedOut');
});
