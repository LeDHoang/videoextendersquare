import type { ExpoConfig } from 'expo/config';

// Identity. Both ids are permanent once the first build is submitted to a store.
// The Meta Quest web app has its own id, com.echomultiverse.echo (docs/horizon-store.md).
const APP_ID = 'com.echomultiverse.app';
const SITE_HOST = 'echomultiverse.com';

// A build that talks to a local server (EXPO_PUBLIC_API_ORIGIN=http://...) needs clear-text HTTP.
const localServer = (process.env.EXPO_PUBLIC_API_ORIGIN ?? '').startsWith('http://');

const config: ExpoConfig = {
  name: 'ECHO',
  slug: 'echo',
  version: '1.0.0',
  scheme: 'echo',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  icon: './assets/icon.png',
  ios: {
    bundleIdentifier: APP_ID,
    supportsTablet: false,
    associatedDomains: [`applinks:${SITE_HOST}`],
    infoPlist: {
      ITSAppUsesNonExemptEncryption: false,
      ...(localServer ? { NSAppTransportSecurity: { NSAllowsLocalNetworking: true } } : {}),
    },
  },
  android: {
    package: APP_ID,
    adaptiveIcon: { foregroundImage: './assets/icon-foreground.png', backgroundColor: '#08090a' },
    intentFilters: [
      {
        action: 'VIEW',
        autoVerify: true,
        data: [{ scheme: 'https', host: SITE_HOST }],
        category: ['BROWSABLE', 'DEFAULT'],
      },
    ],
  },
  // The web build is for simulation and tests only (e2e/); the product's web app is web/.
  web: { output: 'single' },
  plugins: [
    'expo-router',
    ['expo-splash-screen', { backgroundColor: '#f2ede3', image: './assets/splash.png', imageWidth: 160, dark: { backgroundColor: '#0c0b09', image: './assets/splash.png' } }],
    ['expo-build-properties', { android: { usesCleartextTraffic: localServer } }],
  ],
  experiments: { typedRoutes: true, reactCompiler: true },
};

export default config;
