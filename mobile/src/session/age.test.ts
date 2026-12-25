import AsyncStorage from '@react-native-async-storage/async-storage';
import { getRequiredRegulatoryFeaturesAsync, requestAgeRangeAsync, requestAgeSignalsAccessAsync } from 'expo-age-range';
import { Platform } from 'react-native';

import { checkAge } from '@/session/age';

jest.mock('expo-age-range');
const features = jest.mocked(getRequiredRegulatoryFeaturesAsync);
const access = jest.mocked(requestAgeSignalsAccessAsync);
const range = jest.mocked(requestAgeRangeAsync);

const says = (lowerBound: number | null, upperBound: number | null) => {
  features.mockResolvedValue(['declaredAgeRangeRequired']);
  range.mockResolvedValue({ lowerBound, upperBound });
};

beforeEach(async () => {
  jest.useFakeTimers({ now: Date.UTC(2026, 11, 25), doNotFake: ['nextTick', 'setImmediate'] });
  [features, access, range].forEach((mock) => mock.mockReset());
  await AsyncStorage.clear();
  features.mockResolvedValue([]);
});
afterEach(() => jest.useRealTimers());

test('the typed month and year alone: the birthday counts when its month is over', async () => {
  expect(await checkAge({ year: 2008, month: 11 })).toBe('18+');
  expect(await checkAge({ year: 2008, month: 12 })).toBe('16-17');
  expect(await checkAge({ year: 2013, month: 11 })).toBe('13-15');
  expect(range).not.toHaveBeenCalled();
});

test('the lower of the two ages counts', async () => {
  says(13, 15);
  expect(await checkAge({ year: 1990, month: 1 })).toBe('13-15');
  says(18, null);
  expect(await checkAge({ year: 2010, month: 1 })).toBe('16-17');
  says(null, 12);
  expect(await checkAge({ year: 1990, month: 1 })).toBe('under-13');
});

test('a refusal lasts a day, whatever is typed next', async () => {
  expect(await checkAge({ year: 2013, month: 12 })).toBe('under-13');
  expect(await checkAge({ year: 1990, month: 1 })).toBe('under-13');
  // It closes the sign-up, not the app.
  expect(await checkAge()).toBeNull();
  jest.setSystemTime(Date.UTC(2026, 11, 26, 1));
  expect(await checkAge({ year: 1990, month: 1 })).toBe('18+');
});

test('at launch the store is asked once, and a child every time', async () => {
  says(null, 12);
  expect(await checkAge()).toBe('under-13');
  says(16, 17);
  expect(await checkAge()).toBe('16-17');
  expect(await checkAge()).toBeNull();
  expect(range).toHaveBeenCalledTimes(2);
});

test('no answer from the store leaves the typed age, and the next launch asks again', async () => {
  features.mockResolvedValue(['declaredAgeRangeRequired']);
  range.mockRejectedValue(new Error('offline'));
  expect(await checkAge()).toBeNull();
  expect(await checkAge({ year: 1990, month: 1 })).toBe('18+');
  says(null, null);
  expect(await checkAge()).toBeNull();
  expect(range).toHaveBeenCalledTimes(3);
});

test('who declines to share the age is not asked at every launch', async () => {
  features.mockResolvedValue(['declaredAgeRangeRequired']);
  range.mockRejectedValue(Object.assign(new Error('declined'), { code: 'ERR_AGE_RANGE_USER_DECLINED' }));
  expect(await checkAge()).toBeNull();
  expect(await checkAge()).toBeNull();
  expect(range).toHaveBeenCalledTimes(1);
});

test('Android asks for consent first', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  range.mockResolvedValue({ lowerBound: 13, upperBound: 15 });
  access.mockResolvedValue('NOT_SHARED');
  expect(await checkAge({ year: 1990, month: 1 })).toBe('18+');
  access.mockResolvedValue('SHARED');
  expect(await checkAge({ year: 1990, month: 1 })).toBe('13-15');
  expect(features).not.toHaveBeenCalled();
});
