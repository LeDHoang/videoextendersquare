import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';

import { api } from '@/api/client';
import { registerPush } from '@/session/push';

jest.mock('expo-constants', () => ({ __esModule: true, default: { easConfig: { projectId: 'p1' } } }));
jest.mock('expo-notifications', () => ({
  AndroidImportance: { HIGH: 4 },
  setNotificationChannelAsync: jest.fn(),
  getPermissionsAsync: jest.fn(),
  requestPermissionsAsync: jest.fn(),
  getExpoPushTokenAsync: jest.fn(async () => ({ type: 'expo', data: 'ExponentPushToken[a]' })),
}));
const now = jest.mocked(Notifications.getPermissionsAsync);
const asked = jest.mocked(Notifications.requestPermissionsAsync);
const permission = (granted: boolean, canAskAgain: boolean) =>
  ({ granted, canAskAgain }) as Awaited<ReturnType<typeof Notifications.getPermissionsAsync>>;

let get: jest.SpyInstance;
let put: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(Constants, { easConfig: { projectId: 'p1' } });
  get = jest.spyOn(api, 'get').mockResolvedValue({ push: { available: true } });
  put = jest.spyOn(api, 'put').mockResolvedValue({ registered: true });
});

test('it asks only when told to, and then registers the phone', async () => {
  now.mockResolvedValue(permission(false, true));
  expect(await registerPush()).toBe('unasked');
  expect(asked).not.toHaveBeenCalled();

  asked.mockResolvedValue(permission(true, true));
  expect(await registerPush({ ask: true })).toBe('on');
  expect(put).toHaveBeenCalledWith('/api/push/token', { token: 'ExponentPushToken[a]' });
});

test('a phone that said yes registers without a question, one that said no does not', async () => {
  now.mockResolvedValue(permission(true, true));
  expect(await registerPush()).toBe('on');
  now.mockResolvedValue(permission(false, false));
  expect(await registerPush({ ask: true })).toBe('denied');
  expect(asked).not.toHaveBeenCalled();
  expect(put).toHaveBeenCalledTimes(1);
});

test('nobody is asked when the server has push off, cannot be reached, or the build has no project', async () => {
  now.mockResolvedValue(permission(false, true));
  get.mockResolvedValueOnce({ push: { available: false } });
  expect(await registerPush({ ask: true })).toBe('unavailable');
  get.mockRejectedValueOnce(new Error('offline'));
  expect(await registerPush({ ask: true })).toBe('unavailable');
  Object.assign(Constants, { easConfig: null });
  expect(await registerPush({ ask: true })).toBe('unavailable');
  expect(asked).not.toHaveBeenCalled();
});
