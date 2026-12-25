import AsyncStorage from '@react-native-async-storage/async-storage';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactElement } from 'react';

import { queryClient } from '@/api/query';
import { SessionProvider, useSession } from '@/session';
import { ThemeProvider } from '@/theme';
import { Button } from '@/ui';
import { DeleteAccountScreen } from './DeleteAccountScreen';
import { DevicesScreen } from './DevicesScreen';
import { EditProfileScreen } from './EditProfileScreen';
import { EmailScreen } from './EmailScreen';
import { SupportScreen } from './SupportScreen';
import { TermsBar, TermsNoticeScreen } from './TermsNoticeScreen';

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
let me: (typeof ME & { terms_notice?: object }) | null;
const sent = (what: string) =>
  jest
    .mocked(fetch)
    .mock.calls.filter(([url, init]) => `${init?.method} ${new URL(String(url)).pathname}` === what)
    .map(([, init]) => (init?.body ? JSON.parse(String(init.body)) : null));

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

describe('the signed-in devices', () => {
  const row = (id: string, device: string, current = false) => ({ id, device, current, signed_in_at: '2026-12-01T10:00:00Z', last_used_at: '2020-03-04T10:00:00Z' });
  const LIST = '/api/users/me/sessions';
  beforeEach(() => {
    answers[`GET ${LIST}`] = () => ({ body: { sessions: [row('s1', 'ECHO app on iPhone', true), row('s2', 'Chrome on Mac'), row('s3', 'Firefox on Linux')] } });
  });

  test('one can be signed out, also when somebody was faster; this phone cannot', async () => {
    answers[`DELETE ${LIST}/s2`] = () => ({ status: 404, body: { detail: { code: 'SESSION_NOT_FOUND', message: 'That device is already signed out.' } } });
    await show(<DevicesScreen />);
    await screen.findByText('This phone');
    expect(screen.getAllByText('Last used 4 Mar 2020')).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Sign out' })).toHaveLength(2);
    await fireEvent.press(screen.getAllByRole('button', { name: 'Sign out' })[0]);
    await waitFor(() => expect(screen.queryByText('Chrome on Mac')).toBeNull());
    expect(screen.getByText('Firefox on Linux')).toBeOnTheScreen();
  });

  test('all the others go at once', async () => {
    answers[`DELETE ${LIST}`] = () => ({ body: { signed_out: 2 } });
    await show(<DevicesScreen />);
    await screen.findByText('This phone');
    await press('Sign out all other devices');
    await waitFor(() => expect(screen.queryByText('Firefox on Linux')).toBeNull());
    expect(screen.getByText('ECHO app on iPhone')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Sign out all other devices' })).toBeNull();
  });

  test('a refusal keeps the device in the list and says why', async () => {
    answers[`DELETE ${LIST}/s2`] = () => ({ status: 400, body: { detail: { code: 'X', message: 'Not now.' } } });
    await show(<DevicesScreen />);
    await screen.findByText('This phone');
    await fireEvent.press(screen.getAllByRole('button', { name: 'Sign out' })[0]);
    await screen.findByText('Not now.');
    expect(screen.getByText('Chrome on Mac')).toBeOnTheScreen();
  });
});

test('a new email waits for its link and can be cancelled', async () => {
  const PATH = '/api/users/me/email-change';
  let wrong = true;
  answers[`GET ${PATH}`] = () => ({ body: { pending_email: null } });
  answers[`DELETE ${PATH}`] = () => ({ body: { pending_email: null } });
  answers[`POST ${PATH}`] = () =>
    wrong ? { status: 400, body: { detail: { code: 'INVALID_PASSWORD', message: 'Current password is incorrect.', field: 'current_password' } } } : { status: 202, body: { pending_email: 'new@example.com' } };
  await show(<EmailScreen />);
  await screen.findByLabelText('New email');
  await type('New email', ' new@example.com ');
  await type('Your password', 'secret-words');
  await press('Change email');
  await screen.findByText('Current password is incorrect.');
  wrong = false;
  await press('Change email');
  await screen.findByText(/We sent a link to new@example.com/);
  expect(sent(`POST ${PATH}`)[1]).toEqual({ new_email: 'new@example.com', current_password: 'secret-words' });
  await press('Cancel the change');
  await screen.findByLabelText('New email');
});

describe('Terms to accept', () => {
  const due = { version: '2026-10-20', accept_terms: true, confirm_age: true };

  test('the bar shows only while something is due', async () => {
    await show(<TermsBar />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByText('Please accept the current Terms')).toBeNull();
    me = { ...ME, terms_notice: due };
    await press('End the session');
    await fireEvent.press(await screen.findByText('Please accept the current Terms'));
    expect(mockRouter.push).toHaveBeenCalledWith('/settings/terms');
  });

  test('need the age ticked, and then the notice is gone', async () => {
    me = { ...ME, terms_notice: due };
    answers['POST /api/users/me/terms'] = () => ({ body: { user: { ...ME, terms_notice: null } } });
    await show(<TermsNoticeScreen />);
    await fireEvent.press(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByText('Tick the box to confirm that you are 13 or older.');
    expect(sent('POST /api/users/me/terms')).toEqual([]);
    await fireEvent.press(screen.getByRole('checkbox', { name: 'I am 13 or older' }));
    await press('Accept');
    await waitFor(() => expect(mockRouter.back).toHaveBeenCalled());
    expect(sent('POST /api/users/me/terms')).toEqual([{ version: '2026-10-20', accept_terms: true, confirm_age: true }]);
    await screen.findByText('Nothing to accept.');
  });

  test('that changed again are asked for again, in their new version', async () => {
    me = { ...ME, terms_notice: { ...due, confirm_age: false } };
    answers['POST /api/users/me/terms'] = () => {
      me = { ...ME, terms_notice: { ...due, version: '2027-01-01', confirm_age: false } };
      return { status: 409, body: { detail: { code: 'TERMS_CHANGED', message: 'Reload the page.' } } };
    };
    await show(<TermsNoticeScreen />);
    await fireEvent.press(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByText(/The Terms changed again/);
    await press('Accept');
    await waitFor(() => expect(sent('POST /api/users/me/terms').map(({ version }) => version)).toEqual(['2026-10-20', '2027-01-01']));
  });
});
