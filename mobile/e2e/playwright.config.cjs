// Started by run.cjs, which serves the app and says where (ECHO_WEB, ECHO_DEMO).
'use strict';

const { defineConfig } = require('playwright/test');

const PHONES = {
  iphone: { viewport: { width: 393, height: 852 }, deviceScaleFactor: 3 },
  // The smallest phone that the app is drawn for.
  small: { viewport: { width: 360, height: 640 }, deviceScaleFactor: 2 },
  pixel: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625 },
};

module.exports = defineConfig({
  testDir: './flows',
  testMatch: '*.spec.cjs',
  outputDir: '../sim-output/e2e/results',
  reporter: [['list']],
  fullyParallel: true,
  workers: 2,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  use: { baseURL: process.env.ECHO_WEB, browserName: 'chromium', isMobile: true, hasTouch: true, locale: 'en-US' },
  projects: Object.entries(PHONES).flatMap(([phone, screen]) =>
    ['light', 'dark'].map((colorScheme) => ({ name: `${phone}-${colorScheme}`, use: { ...screen, colorScheme } }))),
});
