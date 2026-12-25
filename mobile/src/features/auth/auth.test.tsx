import AsyncStorage from '@react-native-async-storage/async-storage';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactElement } from 'react';

import { useUpdateRequired } from '@/api/config';
import { queryClient } from '@/api/query';
import { SessionProvider, checkAge } from '@/session';
import { ThemeProvider } from '@/theme';
import { Text } from '@/ui';
import { AppGate } from './AppGate';
import { LoginScreen } from './LoginScreen';
import { SignupScreen } from './SignupScreen';
import { VerifyEmailScreen } from './VerifyEmailScreen';

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), dismissTo: jest.fn(), setParams: jest.fn(), canGoBack: () => true };
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter, useLocalSearchParams: () => mockParams, useIsFocused: () => true }));
jest.mock('expo-router/js-tabs', () => ({ BottomTabBarHeightContext: jest.requireActual('react').createContext(undefined) }));
jest.mock('@/session/age', () => ({ checkAge: jest.fn() }));
jest.mock('@/api/config', () => ({ useConfig: () => ({ data: { turnstile_site_key: 'key' } }), useUpdateRequired: jest.fn(() => false) }));
jest.mock('./BotFrame', () => ({
  BotFrame: ({ action, onAnswer }: { action: string; onAnswer: (answer: { token: string }) => void }) => {
    const { Button } = jest.requireActual('@/ui');
    return <Button label="I am a person" onPress={() => onAnswer({ token: `${action}-token` })} />;
  },
}));

type Answer = { status?: number; body: unknown };
let answers: Record<string, (body: Record<string, unknown>) => Answer>;
const sent = (path: string) =>
  jest
    .mocked(fetch)
    .mock.calls.filter(([url]) => String(url).endsWith(path))
    .map(([, init]) => JSON.parse(String(init?.body)));
const refuse = (code: string, field: string | null = null) => ({ status: 400, body: { detail: { code, message: `server: ${code}`, field } } });

const show = (page: ReactElement) =>
  render(
    <ThemeProvider>
      <SessionProvider>{page}</SessionProvider>
    </ThemeProvider>,
  );
const type = (label: string, text: string) => fireEvent.changeText(screen.getByLabelText(label), text);
const press = (name: string) => fireEvent.press(screen.getByRole('button', { name }));

beforeEach(async () => {
  jest.clearAllMocks();
  mockParams = {};
  await AsyncStorage.clear();
  answers = {
    '/api/auth/verify-email': ({ peek }) => ({ body: peek ? { username: 'mina' } : { user: { id: 'u1', username: 'mina' } } }),
  };
  globalThis.fetch = jest.fn(async (url, init) => {
    const { status = 200, body } = answers[new URL(String(url)).pathname](JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify(body), { status });
  });
});
afterEach(() => queryClient.clear());

describe('the email link', () => {
  beforeEach(() => {
    mockParams = { token: 't1' };
  });

  test('goes on by itself for the account that was made on this phone', async () => {
    await AsyncStorage.setItem('echo.signup', 'mina');
    await show(<VerifyEmailScreen />);
    await waitFor(() => expect(mockRouter.dismissTo).toHaveBeenCalledWith('/reels'));
    expect(sent('/verify-email')).toEqual([{ token: 't1', peek: true }, { token: 't1' }]);
    expect(await AsyncStorage.getItem('echo.signup')).toBeNull();
  });

  test('asks before it signs in to any other account', async () => {
    await AsyncStorage.setItem('echo.signup', 'omar');
    await show(<VerifyEmailScreen />);
    await screen.findByText('Sign in as @mina?');
    expect(sent('/verify-email')).toEqual([{ token: 't1', peek: true }]);
    await press('Sign in as @mina');
    await waitFor(() => expect(mockRouter.dismissTo).toHaveBeenCalledWith('/reels'));
  });

  test('a used link offers a new one, no answer offers another try', async () => {
    answers['/api/auth/verify-email'] = () => ({ status: 503, body: {} });
    await show(<VerifyEmailScreen />);
    await screen.findByText('We could not check the link.');
    answers['/api/auth/verify-email'] = () => refuse('INVALID_VERIFICATION_TOKEN');
    await press('Try again');
    await screen.findByText('This link no longer works.');
  });
});

describe('sign-up', () => {
  const born = async (month: string, year: string) => {
    await type('Month', month);
    await type('Year', year);
    await press('Continue');
  };

  test('says no without a reason to someone too young, and sends nothing', async () => {
    jest.mocked(checkAge).mockResolvedValue('under-13');
    await show(<SignupScreen />);
    await born('6', '2016');
    await screen.findByText('You can’t create an account.');
    expect(screen.queryByText(/13/)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  test('needs the box and the bot check, and puts a refusal at its field', async () => {
    jest.mocked(checkAge).mockResolvedValue('16-17');
    answers['/api/auth/register'] = ({ username }) => (username === 'taken' ? refuse('USERNAME_TAKEN', 'username') : { status: 202, body: { verification_sent: true } });
    await show(<SignupScreen />);
    await born('6', '1990');
    await screen.findByLabelText('Email');
    await type('Email', ' mina@example.com ');
    await type('Username', 'Ta ken');
    await type('Password', 'long-enough-1');
    await press('Create account');
    await screen.findByText('Agree to these to create an account.');
    await fireEvent.press(screen.getByRole('checkbox'));
    await press('Create account');
    await screen.findByText('Finish the bot check first.');
    expect(fetch).not.toHaveBeenCalled();

    await press('I am a person');
    await press('Create account');
    await screen.findByText('server: USERNAME_TAKEN');
    await type('Username', 'mina');
    await press('I am a person');
    await press('Create account');
    await screen.findByText('Check your email.');
    expect(sent('/register')[1]).toEqual({
      email: 'mina@example.com',
      username: 'mina',
      password: 'long-enough-1',
      accept_terms: true,
      birth_month: 6,
      birth_year: 1990,
      age_band: '16-17',
      turnstile_token: 'signup-token',
    });
    expect(await AsyncStorage.getItem('echo.signup')).toBe('mina');
  });
});

describe('sign-in', () => {
  const signIn = async () => {
    await type('Email or username', 'mina');
    await type('Password', 'some-password');
    await press('Sign in');
  };

  test('shows the bot check only when the server asks for it, then goes to `next`', async () => {
    mockParams = { next: '/profile/omar' };
    answers['/api/auth/login'] = ({ turnstile_token: token }) => (token ? { body: { user: { id: 'u1', username: 'mina' } } } : refuse('BOT_CHECK_FAILED', 'turnstile_token'));
    await show(<LoginScreen />);
    expect(screen.queryByText('I am a person')).toBeNull();
    await signIn();
    await screen.findByText(/Too many wrong passwords/);
    await press('I am a person');
    await press('Sign in');
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/profile/omar'));
    expect(sent('/login')[1].turnstile_token).toBe('login-token');
  });

  test('goes back to where it was opened, never to a foreign `next`', async () => {
    mockParams = { next: '//evil.example/reels' };
    answers['/api/auth/login'] = () => ({ body: { user: { id: 'u1', username: 'mina' } } });
    await show(<LoginScreen />);
    await signIn();
    await waitFor(() => expect(mockRouter.back).toHaveBeenCalledTimes(1));
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  test('a wrong password empties its field and offers the email link again', async () => {
    answers['/api/auth/login'] = () => refuse('INVALID_CREDENTIALS');
    await show(<LoginScreen />);
    await signIn();
    await screen.findByText('That email, username or password is not right.');
    expect(screen.getByLabelText('Password').props.value).toBe('');
    await press('Send the link again');
    expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/verify-email', params: {} });
  });
});

describe('the gate', () => {
  const app = (
    <AppGate>
      <Text>The app</Text>
    </AppGate>
  );

  test('lets everyone in but a child', async () => {
    jest.mocked(checkAge).mockResolvedValue(null);
    await show(app);
    await screen.findByText('The app');
    jest.mocked(checkAge).mockResolvedValue('under-13');
    await screen.unmount();
    await show(app);
    await screen.findByText('ECHO is for people 13 and older.');
    expect(screen.queryByText('The app')).toBeNull();
  });

  test('asks for an update', async () => {
    jest.mocked(checkAge).mockResolvedValue(null);
    jest.mocked(useUpdateRequired).mockReturnValue(true);
    await show(app);
    await screen.findByRole('button', { name: 'Update ECHO' });
  });
});
