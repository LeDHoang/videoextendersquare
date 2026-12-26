import type { ExpoConfig } from 'expo/config';

// Identity. Both ids are permanent once the first build is submitted to a store.
// The Meta Quest web app has its own id, com.echomultiverse.echo (docs/horizon-store.md).
const APP_ID = 'com.echomultiverse.app';
const SITE_HOST = 'echomultiverse.com';

// Set by the production profile in eas.json: a build for the stores.
const storeBuild = process.env.ECHO_STORE_BUILD === '1';
// A build that talks to a local server (EXPO_PUBLIC_API_ORIGIN=http://...) needs clear-text HTTP. A store build never does.
const localServer = !storeBuild && (process.env.EXPO_PUBLIC_API_ORIGIN ?? '').startsWith('http://');

// The web pages this app has a screen for. Every other page (home, landing pages, prices, legal and staff pages) stays
// in the browser. The server gives iPhones the same list in /.well-known/apple-app-site-association.
const LINK_PATHS = [
  { path: '/reels' },
  // Post ids have 36 characters. The fixed length keeps /reels/immersive-preview, a staff page, in the browser.
  { pathPattern: `/reels/${'.'.repeat(36)}` },
  { pathPrefix: '/packs/' },
  { pathPrefix: '/profile/' },
  { path: '/explore' },
  { pathPrefix: '/explore/' },
  { path: '/messages' },
  { pathPrefix: '/messages/' },
  { path: '/verify-email' },
  { path: '/reset-password' },
  { path: '/forgot-password' },
  { path: '/login' },
  { path: '/signup' },
  { path: '/notices' },
];

// Apple's privacy manifest. Keep it equal to the answers in docs/mobile-release.md, section 8.
const COLLECTED_DATA: Record<string, string[]> = {
  Name: ['AppFunctionality'],
  EmailAddress: ['AppFunctionality'],
  UserID: ['AppFunctionality'],
  DeviceID: ['AppFunctionality'],
  PhotosorVideos: ['AppFunctionality'],
  EmailsOrTextMessages: ['AppFunctionality'],
  OtherUserContent: ['AppFunctionality'],
  CustomerSupport: ['AppFunctionality'],
  SearchHistory: ['AppFunctionality'],
  ProductInteraction: ['AppFunctionality', 'ProductPersonalization'],
  OtherDiagnosticData: ['AppFunctionality'],
  OtherDataTypes: ['AppFunctionality'],
};
// The reasons the installed libraries give for these system calls.
const SYSTEM_CALLS: Record<string, string[]> = {
  FileTimestamp: ['C617.1', '3B52.1'],
  DiskSpace: ['E174.1'],
  UserDefaults: ['CA92.1'],
  SystemBootTime: ['35F9.1'],
};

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
    associatedDomains: [`applinks:${SITE_HOST}`, `webcredentials:${SITE_HOST}`],
    infoPlist: {
      ITSAppUsesNonExemptEncryption: false,
      // Expo's template allows it in every build. A development build needs it to load its code from this computer.
      NSAppTransportSecurity: { NSAllowsLocalNetworking: !storeBuild },
    },
    // Lets expo-age-range ask the App Store for the person's age group, which some US states require.
    entitlements: { 'com.apple.developer.declared-age-range': true },
    privacyManifests: {
      NSPrivacyTracking: false,
      NSPrivacyTrackingDomains: [],
      NSPrivacyCollectedDataTypes: Object.entries(COLLECTED_DATA).map(([type, purposes]) => ({
        NSPrivacyCollectedDataType: `NSPrivacyCollectedDataType${type}`,
        NSPrivacyCollectedDataTypeLinked: true,
        NSPrivacyCollectedDataTypeTracking: false,
        NSPrivacyCollectedDataTypePurposes: purposes.map((p) => `NSPrivacyCollectedDataTypePurpose${p}`),
      })),
      NSPrivacyAccessedAPITypes: Object.entries(SYSTEM_CALLS).map(([type, reasons]) => ({
        NSPrivacyAccessedAPIType: `NSPrivacyAccessedAPICategory${type}`,
        NSPrivacyAccessedAPITypeReasons: reasons,
      })),
    },
  },
  android: {
    package: APP_ID,
    adaptiveIcon: { foregroundImage: './assets/icon-foreground.png', backgroundColor: '#08090a' },
    // The session is stored on the phone: keep it out of backups.
    allowBackup: false,
    // Pushes need Firebase's file. The build service provides it, the public repo never holds it (docs/mobile-release.md).
    googleServicesFile: process.env.GOOGLE_SERVICES_JSON,
    // Libraries add these. The app picks files with the system picker and needs none of them.
    blockedPermissions: [
      'android.permission.CAMERA',
      'android.permission.RECORD_AUDIO',
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
      'android.permission.ACTIVITY_RECOGNITION',
      'android.permission.SYSTEM_ALERT_WINDOW',
    ],
    intentFilters: [
      {
        action: 'VIEW',
        autoVerify: true,
        data: LINK_PATHS.map((path) => ({ scheme: 'https', host: SITE_HOST, ...path })),
        category: ['BROWSABLE', 'DEFAULT'],
      },
    ],
  },
  // The web build is for simulation and tests only (e2e/); the product's web app is web/.
  web: { output: 'single' },
  plugins: [
    'expo-router',
    ['expo-splash-screen', { backgroundColor: '#f2ede3', image: './assets/splash.png', imageWidth: 160, dark: { backgroundColor: '#0c0b09', image: './assets/splash-dark.png' } }],
    ['expo-build-properties', { android: { usesCleartextTraffic: localServer } }],
    // The app never asks for photos, camera or microphone. The library could, and Apple refuses a build without the texts.
    [
      'expo-image-picker',
      {
        photosPermission: 'ECHO opens the photos and videos you choose, so you can post them.',
        cameraPermission: 'ECHO uses the camera when you take a photo or video to post.',
        microphonePermission: 'ECHO records sound when you take a video to post.',
      },
    ],
    ['expo-sensors', { motionPermission: 'ECHO turns the view as you move your phone, when you look around in a 180° or 360° reel.' }],
    ['expo-secure-store', { faceIDPermission: false }],
    ['expo-notifications', { mode: storeBuild ? 'production' : 'development' }],
    // Without this a store build would also answer to the development scheme exp+echo.
    ['expo-dev-client', { addGeneratedScheme: false }],
  ],
  experiments: { typedRoutes: true, reactCompiler: true },
};

export default config;
