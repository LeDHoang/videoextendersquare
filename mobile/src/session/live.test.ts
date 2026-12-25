import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, renderHook, waitFor } from '@testing-library/react-native';

import { api } from '@/api/client';
import { queryClient } from '@/api/query';
import type { Me } from '@/api/types';
import { SessionProvider, useSession } from '@/session';
import { hasSession, ready } from '@/session/jar';

import { installPhoneNetwork } from '../../test/phoneNetwork';

// The native cookie path against a real server. Start one with SX_PASSWORD_RESET_EXPOSE_TOKEN=1 (it hands
// out the email tokens), SX_LOGIN_RATE_LIMIT=0 and no Turnstile secret. Then:
//   EXPO_PUBLIC_API_ORIGIN=http://localhost:8101 npx jest src/session/live.test.ts
const live = process.env.EXPO_PUBLIC_API_ORIGIN ? test : test.skip;

const PASSWORD = 'correct-horse-battery';
const name = `live${Date.now().toString(36)}`;
const credentials = { identifier: name, password: PASSWORD };

const jar = async () => Object.keys(await ready()).sort();

beforeAll(installPhoneNetwork);
afterAll(() => queryClient.clear());

live('register, verify, write, sign out, sign in again and lose the session', async () => {
  const { result, unmount } = await renderHook(useSession, { wrapper: SessionProvider });
  await waitFor(() => expect(result.current.status).toBe('signedOut'));

  const registered = await api.post<{ verification_sent: boolean; debug_token: string }>('/api/auth/register', {
    email: `${name}@example.com`,
    username: name,
    password: PASSWORD,
    display_name: 'Live',
    accept_terms: true,
    confirm_age: true,
  });
  expect(registered.verification_sent).toBe(true);
  expect(await jar()).toEqual(['sx_device']);

  const verified = await api.post<{ user: Me }>('/api/auth/verify-email', { token: registered.debug_token });
  await act(async () => result.current.setUser(verified.user));
  expect(result.current).toMatchObject({ status: 'signedIn', user: { username: name, is_me: true } });
  expect(await jar()).toEqual(['echo_csrf', 'echo_session', 'sx_device']);

  // A write is accepted with the CSRF header, and it pins the next reads to the process that wrote.
  await api.patch('/api/users/me', { bio: 'Made on a phone.' });
  expect(await jar()).toContain('echo_fresh');
  expect((await act(() => result.current.refresh()))?.bio).toBe('Made on a phone.');

  await act(() => result.current.signOut());
  expect(result.current).toMatchObject({ status: 'signedOut', user: null });
  expect(await hasSession()).toBe(false);
  expect(await jar()).toContain('sx_device');
  await act(() => expect(api.patch('/api/users/me', { bio: 'x' })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' }));

  await expect(result.current.signIn({ ...credentials, password: 'wrong-password' })).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  await act(() => result.current.signIn(credentials));
  expect(result.current).toMatchObject({ status: 'signedIn', user: { bio: 'Made on a phone.' } });
  expect(await AsyncStorage.getItem('echo.user')).toContain(name);

  // A password reset ends every session. A public read still answers; a private one signs out.
  const reset = await api.post<{ debug_token: string }>('/api/auth/password-reset/request', { email: `${name}@example.com` });
  await api.post('/api/auth/password-reset/confirm', { token: reset.debug_token, new_password: `${PASSWORD}-2` });
  await api.get('/api/config');
  expect(result.current.status).toBe('signedIn');
  await act(() => api.get('/api/messages/unread-count').catch(() => {}));
  expect(result.current.status).toBe('signedOut');
  expect(await hasSession()).toBe(false);
  await unmount();
}, 60_000);
