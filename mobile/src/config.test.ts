import type { ExpoConfig } from 'expo/config';

import { API_ORIGIN, SITE_ORIGIN } from '@/config';

test('a build with no override talks to production', () => {
  expect(API_ORIGIN).toBe('https://echomultiverse.com');
  expect(SITE_ORIGIN).toBe('https://echomultiverse.com');
});

describe('clear-text HTTP', () => {
  const env = process.env;
  afterEach(() => {
    process.env = env;
  });

  /** What app.config.ts allows a build made with these variables. */
  function allowed(variables: Record<string, string>) {
    process.env = { ...env, EXPO_PUBLIC_API_ORIGIN: undefined, ECHO_STORE_BUILD: undefined, ...variables };
    let config!: ExpoConfig;
    jest.isolateModules(() => {
      config = require('../app.config').default;
    });
    const properties = config.plugins?.find((plugin) => plugin[0] === 'expo-build-properties')?.[1];
    return { android: properties.android.usesCleartextTraffic, ios: config.ios?.infoPlist?.NSAppTransportSecurity };
  }

  test('a build against a local server may use it', () => {
    expect(allowed({ EXPO_PUBLIC_API_ORIGIN: 'http://localhost:8787' })).toEqual({ android: true, ios: { NSAllowsLocalNetworking: true } });
  });

  test('Android refuses it in a build without a local server', () => {
    expect(allowed({}).android).toBe(false);
  });

  test('a store build refuses it, also when a local server is set', () => {
    const store = { ...require('../eas.json').build.production.env, EXPO_PUBLIC_API_ORIGIN: 'http://localhost:8787' };
    expect(allowed(store)).toEqual({ android: false, ios: { NSAllowsLocalNetworking: false } });
  });
});
