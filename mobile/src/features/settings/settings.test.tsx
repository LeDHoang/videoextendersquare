import AsyncStorage from '@react-native-async-storage/async-storage';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactElement } from 'react';

import { queryClient } from '@/api/query';
import { SessionProvider, useSession } from '@/session';
import { ThemeProvider } from '@/theme';
import { Button } from '@/ui';
import { DeleteAccountScreen } from './DeleteAccountScreen';
import { EditProfileScreen } from './EditProfileScreen';
import { SupportScreen } from './SupportScreen';

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), dismissTo: jest.fn(), canGoBack: () => true };
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter, useLocalSearchParams: () => mockParams, useIsFocused: () => true, usePreventRemove: () => () => {}, usePathname: () => '/' }));
jest.mock('expo-router/js-tabs', () => ({ BottomTabBarHeightContext: jest.requireActual('react').createContext(undefined) }));
jest.mock('@/session/jar', () => ({ ...jest.requireActual('@/session/jar'), hasSession: async () => true }));
jest.mock('@/session/push', () => ({ stopPush: jest.fn() }));
jest.mock('@/api/config', () => ({ useConfig: () => ({ data: { turnstile_site_key: '' } }) }));
jest.mock('@/features/auth/BotFrame', () => ({ BotFrame: () => null }));
jest.mock('@/features/messages/MessagesProvider', () => ({ useMessaging: () => ({ messaging: null }) }));
jest.mock('expo-video', () => ({ clearVideoCacheAsync: jest.fn(async () => {}) }));
jest.mock('expo-network', () => ({ addNetworkStateListener: () => ({ remove() {} }), getNetworkStateAsync: async () => ({ isConnected: true }) }));

const ME = { id: 'u1', username: 'mina', email: 'mina@example.com', display_name: 'Mina', bio: 'Rain', website: '', avatar_url: null };
type Answer = { status?: number; body: unknown };
/** What the server answers, by method and path. An error is a cut connection. */
let answers: Record<string, () => Answer>;
let me: typeof ME | null;
const sent = (what: string) =>
  jest
    .mocked(fetch)
    .mock.calls.filter(([url, init]) => `${init?.method} ${new URL(String(url)).pathname}` === what)
    .map(([, init]) => JSON.parse(String(init?.body)));

function SignOut() {
  const { refresh } = useSession();
  return <Button label="End the session" onPress={() => void refresh()} />;
}
const show = (page: ReactElement) =>
  render(
    <ThemeProvider>
      <SessionProvider>
        {page}
        <SignOut />
      </SessionProvider>
    </ThemeProvider>,
  );
const type = (label: string, text: string) => fireEvent.changeText(screen.getByLabelText(label), text);
const press = (name: string) => fireEvent.press(screen.getByRole('button', { name }));

beforeEach(async () => {
  jest.clearAllMocks();
  mockParams = {};
  me = ME;
  await AsyncStorage.clear();
  answers = { 'GET /api/auth/me': () => ({ body: { user: me } }), 'POST /api/auth/logout': () => ({ body: {} }), 'POST /api/support': () => ({ body: { id: 's1' } }) };
  globalThis.fetch = jest.fn(async (url, init) => {
    const { status = 200, body } = answers[`${init?.method} ${new URL(String(url)).pathname}`]();
    return new Response(JSON.stringify(body), { status });
  });
});
afterEach(() => queryClient.clear());

describe('deleting the account', () => {
  const confirm = async () => {
    await show(<DeleteAccountScreen />);
    await screen.findByLabelText('Password');
    await type('Password', 'secret-words');
    await press('Delete my account');
    await fireEvent.press(await screen.findByRole('button', { name: 'Delete for good' }));
  };

  test('clears the phone, also when the answer was lost', async () => {
    await AsyncStorage.multiSet([['echo.uploads.u1', '[]'], ['echo.signup', 'mina'], ['echo.messages.hidden', '["m1"]'], ['echo.uploads.u2', '[]']]);
    answers['DELETE /api/users/me'] = () => {
      me = null;
      throw new TypeError('cut');
    };
    await confirm();
    await waitFor(() => expect(mockRouter.dismissTo).toHaveBeenCalledWith('/reels'));
    await waitFor(async () => expect(await AsyncStorage.getAllKeys()).not.toEqual(expect.arrayContaining(['echo.uploads.u1'])));
    const left = await AsyncStorage.getAllKeys();
    expect(left).toContain('echo.uploads.u2');
    expect(left).not.toContain('echo.signup');
    expect(left).not.toContain('echo.messages.hidden');
  });

  test('says that it did not work when the account is still there', async () => {
    answers['DELETE /api/users/me'] = () => {
      throw new TypeError('cut');
    };
    await confirm();
    await screen.findByText(/ECHO did not answer/);
    expect(mockRouter.dismissTo).not.toHaveBeenCalled();
  });
});

describe('the support form', () => {
  beforeEach(() => {
    mockParams = { category: 'bug' };
  });

  test('asks for an address when the session ends under it, and keeps the text', async () => {
    await show(<SupportScreen />);
    await screen.findByLabelText('Your message');
    await type('Your message', 'The sky is upside down.');
    expect(screen.queryByLabelText('Email')).toBeNull();
    me = null;
    await press('End the session');
    await screen.findByLabelText('Email');
    await type('Email', 'mina@example.com');
    await press('Send');
    await screen.findByText('We have your request.');
    expect(sent('POST /api/support')).toEqual([expect.objectContaining({ email: 'mina@example.com', body: 'The sky is upside down.' })]);
  });

  test('sends no email field for a signed-in person', async () => {
    await show(<SupportScreen />);
    await screen.findByLabelText('Your message');
    await type('Your message', 'Hello.');
    await press('Send');
    await screen.findByText('We have your request.');
    expect(sent('POST /api/support')[0]).not.toHaveProperty('email');
  });
});

test('a profile change sends only what changed, and stays on screen without a session', async () => {
  answers['PATCH /api/users/me'] = () => ({ body: { user: { ...ME, bio: 'Snow' } } });
  await show(<EditProfileScreen />);
  await screen.findByLabelText('About you');
  await type('About you', 'Snow');
  me = null;
  await press('End the session');
  await fireEvent.press(await screen.findByRole('button', { name: 'Sign in to save' }));
  expect(mockRouter.push).toHaveBeenCalledWith('/login');
  me = ME;
  await press('End the session');
  await screen.findByRole('button', { name: 'Save' });
  await press('Save');
  await waitFor(() => expect(sent('PATCH /api/users/me')).toEqual([{ bio: 'Snow' }]));
});
