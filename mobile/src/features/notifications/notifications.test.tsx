import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as Expo from 'expo-notifications';

import { AppNotifications } from './Notifications';
import { pathOf } from './payload';
import { askForNotifications } from './permission';
import * as push from './push';

const mockPush = jest.fn();
let mockPathname = '/reels';
let mockStatus = 'signedIn';
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }), usePathname: () => mockPathname }));
jest.mock('@/session', () => ({ useSession: () => ({ status: mockStatus }) }));
jest.mock('@/features/messages/MessagesProvider', () => ({ useUnreadTotal: () => 4 }));
jest.mock('expo-notifications', () => ({
  AndroidImportance: { HIGH: 6, DEFAULT: 5 },
  setNotificationHandler: jest.fn(),
  setBadgeCountAsync: jest.fn(async () => true),
  setNotificationChannelAsync: jest.fn(async () => null),
  clearLastNotificationResponse: jest.fn(),
  useLastNotificationResponse: jest.fn(() => null),
  getPermissionsAsync: jest.fn(async () => ({ granted: false, canAskAgain: true })),
  requestPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true })),
}));

const ID = '6f1c1c0e-8f7f-4a55-9a53-0d2f6f3b8a11';
const request = (data: Record<string, unknown>) => ({ content: { data } });

beforeEach(async () => {
  jest.clearAllMocks();
  mockPathname = '/reels';
  mockStatus = 'signedIn';
  await AsyncStorage.clear();
});
afterEach(() => jest.restoreAllMocks());

test('a tap opens the conversation or the notices, and never what a payload makes up', () => {
  expect(pathOf(request({ type: 'message', conversation_id: ID }))).toBe(`/messages/${ID}`);
  expect(pathOf(request({ type: 'request', conversation_id: ID }))).toBe(`/messages/${ID}`);
  expect(pathOf(request({ type: 'message' }))).toBe('/messages');
  expect(pathOf(request({ type: 'notice' }))).toBe('/notices');
  expect(pathOf(request({ type: 'other', conversation_id: ID }))).toBeNull();
  expect(pathOf({ content: { data: null } })).toBeNull();
  expect(pathOf(request({ type: 'message', conversation_id: '../settings' })) ?? '').not.toContain('settings/');
});

describe('a tap', () => {
  const tapped = () => jest.mocked(Expo.useLastNotificationResponse).mockReturnValue({ notification: { request: request({ type: 'message', conversation_id: ID }) } } as never);

  test('that started the app waits for the session, then opens the conversation once', async () => {
    tapped();
    mockStatus = 'loading';
    const app = await render(<AppNotifications />);
    expect(mockPush).not.toHaveBeenCalled();
    mockStatus = 'signedIn';
    await app.rerender(<AppNotifications />);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith(`/messages/${ID}`);
    expect(Expo.clearLastNotificationResponse).toHaveBeenCalled();
  });

  test('for the screen that is open stays there', async () => {
    tapped();
    mockPathname = `/messages/${ID}`;
    await render(<AppNotifications />);
    expect(mockPush).not.toHaveBeenCalled();
  });
});

describe('the question', () => {
  const ask = () => act(async () => void (await askForNotifications()));
  const isAsked = () => screen.queryByText('Turn on notifications') !== null;

  test('comes once, and only the yes reaches the system', async () => {
    jest.spyOn(push, 'isPushAvailable').mockResolvedValue(true);
    const register = jest.spyOn(push, 'registerPush').mockResolvedValue();
    await render(<AppNotifications />);
    expect(isAsked()).toBe(false);
    await ask();
    expect(isAsked()).toBe(true);
    expect(Expo.requestPermissionsAsync).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('Turn on notifications'));
    await act(async () => {});
    expect(Expo.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);
    expect(await AsyncStorage.getItem('echo.notifications.asked')).toBe('yes');
  });

  test('does not come where the server sends nothing, after a no, or a second time', async () => {
    await render(<AppNotifications />);
    await ask();
    expect(isAsked()).toBe(false);
    jest.spyOn(push, 'isPushAvailable').mockResolvedValue(true);
    jest.mocked(Expo.getPermissionsAsync).mockResolvedValueOnce({ granted: false, canAskAgain: false } as never);
    await ask();
    expect(isAsked()).toBe(false);
    await AsyncStorage.setItem('echo.notifications.asked', 'yes');
    await ask();
    expect(isAsked()).toBe(false);
  });
});

test('the badge shows what is unread', async () => {
  await render(<AppNotifications />);
  expect(Expo.setBadgeCountAsync).toHaveBeenCalledWith(4);
});
