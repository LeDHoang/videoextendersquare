import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';

import { redirectSystemPath } from '@/app/+native-intent';
import { locationUrl, openLink, packUrl, parseLink, profileUrl, reelUrl, safeNext, tagUrl } from './links';

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn(() => Promise.resolve()) }));

const SITE = 'https://echomultiverse.com';
const ID = '6f1f3c1e-8a55-4a0e-9d52-0a7b8f1f2c11';

beforeEach(() => jest.clearAllMocks());

test('the links the app shares', () => {
  expect(reelUrl(ID)).toBe(`${SITE}/reels/${ID}`);
  expect(packUrl(ID)).toBe(`${SITE}/packs/${ID}`);
  expect(profileUrl('ana_1')).toBe(`${SITE}/profile/ana_1`);
  expect(tagUrl('new york')).toBe(`${SITE}/explore/tag/new%20york`);
  expect(locationUrl('são-paulo--brazil')).toBe(`${SITE}/explore/location/s%C3%A3o-paulo--brazil`);
});

// Each path opens the same screen as an https link and as an echo:// link, in both of its spellings.
test.each([
  ['/', '/reels'],
  ['/reels', '/reels'],
  ['/reels/', '/reels'],
  [`/reels/${ID}`, `/reels/${ID}`],
  [`/reels/${ID}/?utm_source=mail`, `/reels/${ID}`],
  [`/reels/${ID}?tag=tokyo&play=1`, `/reels/${ID}?tag=tokyo`],
  [`/reels?post=${ID}`, `/reels/${ID}`],
  ['/reels?tag=tokyo&sort=popular&codec=hevc', '/reels?tag=tokyo&sort=popular'],
  ['/reels?search=salt%20%26%20stone', '/reels?search=salt+%26+stone'],
  ['/reels?feed=following', '/reels?feed=following'],
  ['/explore?search=harbour&type=packs', '/explore?search=harbour&type=packs'],
  ['/explore/tag/new%20york', '/explore/tag/new%20york'],
  ['/explore/location/tokyo-jp', '/explore/location/tokyo-jp'],
  ['/profile/ana_1?tab=packs', '/profile/ana_1?tab=packs'],
  ['/packs/new', '/packs/new'],
  [`/packs/${ID}?play=1&item=2`, `/packs/${ID}?play=1&item=2`],
  [`/packs/${ID}/edit`, `/packs/${ID}/edit`],
  ['/messages', '/messages'],
  ['/messages?user=ana_1', '/messages/@ana_1'],
  ['/messages/@ana_1', '/messages/@ana_1'],
  ['/notices', '/notices'],
  [`/messages/${ID}`, `/messages/${ID}`],
  ['/upload', '/upload'],
  ['/settings/profile', '/settings/profile'],
  ['/support?category=appeal', '/support?category=appeal'],
  ['/terms', '/terms'],
  ['/privacy', '/privacy'],
  ['/rules', '/rules'],
  ['/about', '/about'],
  ['/signup', '/signup'],
  ['/forgot-password', '/forgot-password'],
  [`/login?next=${encodeURIComponent(`/packs/${ID}?play=1`)}`, `/login?next=${encodeURIComponent(`/packs/${ID}?play=1`)}`],
  ['/login?next=https%3A%2F%2Fevil.example', '/login'],
  ['/login?next=%2F%2Fevil.example', '/login'],
  ['/login?next=%2Fwallet', '/login'],
])('%s opens %s', (path, screen) => {
  expect(parseLink(SITE + path)).toEqual({ kind: 'app', path: screen });
  if (path !== '/') expect(parseLink(`echo:/${path}`)).toEqual({ kind: 'app', path: screen });
  expect(parseLink(`echo://${path}`)).toEqual({ kind: 'app', path: screen });
});

test('sign-in tokens count in https links only', () => {
  expect(parseLink(`${SITE}/verify-email?token=abc-_1`)).toEqual({ kind: 'app', path: '/verify-email?token=abc-_1' });
  expect(parseLink(`${SITE}/reset-password?token=abc`)).toEqual({ kind: 'app', path: '/reset-password?token=abc' });
  expect(parseLink('echo://verify-email?token=abc')).toBeNull();
  expect(parseLink('echo:///reset-password?token=abc')).toBeNull();
});

test.each([
  '/wallet', '/pricing', '/moderation', '/image', '/video', '/reels/immersive-preview', '/api/healthz',
  '/share-vr180-360-video', '/vr-social-media', '/media/output/a.mp4', '/avatars/a.webp', '/assets/index.js', '/sitemap.xml', '/no-such-page',
  // Screens of the app that the site does not have: a link cannot open them.
  '/settings', '/settings/delete-account', `/look/${ID}`, '/profile/ana_1/followers',
])('%s stays in the browser', (path) => {
  expect(parseLink(SITE + path)).toEqual({ kind: 'browser', url: SITE + path });
  expect(parseLink(`echo:/${path}`)).toBeNull();
});

test.each([
  'https://evil.example/reels/1', `https://echomultiverse.com.evil.example/reels/${ID}`, 'https://echomultiverse.com@evil.example/reels/1',
  'javascript:alert(1)', 'file:///etc/passwd', 'intent://reels/1', 'mailto:a@example.com', 'reels/1', '',
])('%s is not ours', (link) => {
  expect(parseLink(link)).toBeNull();
});

test('after sign-in the app only goes to its own screens', () => {
  expect(safeNext(`/reels/${ID}#comments`)).toBe(`/reels/${ID}`);
  expect(safeNext('/messages?user=ana_1')).toBe('/messages/@ana_1');
  for (const bad of [null, '', 'reels', '//evil.example/reels', '/\\evil.example', '/login?next=/login', '/reset-password?token=x', '/wallet']) {
    expect(safeNext(bad)).toBeNull();
  }
});

test('a tapped link opens a screen, the in-app browser, or nothing', () => {
  openLink(reelUrl(ID));
  expect(router.push).toHaveBeenCalledWith(`/reels/${ID}`);
  openLink(`${SITE}/pricing`);
  openLink('https://example.com/');
  expect(jest.mocked(WebBrowser.openBrowserAsync).mock.calls).toEqual([[`${SITE}/pricing`], ['https://example.com/']]);
  openLink('javascript:alert(1)');
  expect(router.push).toHaveBeenCalledTimes(1);
  expect(WebBrowser.openBrowserAsync).toHaveBeenCalledTimes(2);
});

test('a link that starts the app opens home when it is not ours, and changes nothing when the app is open', () => {
  expect(redirectSystemPath({ path: reelUrl(ID), initial: true })).toBe(`/reels/${ID}`);
  expect(redirectSystemPath({ path: 'echo://nowhere/1', initial: true })).toBe('/');
  expect(redirectSystemPath({ path: 'echo://nowhere/1', initial: false })).toBeNull();
  expect(redirectSystemPath({ path: `${SITE}/pricing`, initial: false })).toBeNull();
  expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith(`${SITE}/pricing`);
});

test('a notice names a page of the site by its path', () => {
  openLink('/support?category=appeal');
  expect(router.push).toHaveBeenCalledWith('/support?category=appeal');
  openLink('//evil.example/x');
  expect(router.push).toHaveBeenCalledTimes(1);
  expect(WebBrowser.openBrowserAsync).not.toHaveBeenCalled();
});
