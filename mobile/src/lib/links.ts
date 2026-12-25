import * as WebBrowser from 'expo-web-browser';
import { router, type Href } from 'expo-router';

import { API_ORIGIN, SITE_ORIGIN } from '@/config';

export const reelUrl = (id: string) => `${SITE_ORIGIN}/reels/${encodeURIComponent(id)}`;
export const packUrl = (id: string) => `${SITE_ORIGIN}/packs/${encodeURIComponent(id)}`;
export const profileUrl = (username: string) => `${SITE_ORIGIN}/profile/${encodeURIComponent(username)}`;
export const tagUrl = (tag: string) => `${SITE_ORIGIN}/explore/tag/${encodeURIComponent(tag)}`;
export const locationUrl = (key: string) => `${SITE_ORIGIN}/explore/location/${encodeURIComponent(key)}`;

export type LinkTarget =
  /** A screen of this app. */
  | { kind: 'app'; path: string }
  /** A page of the site that the app does not have. */
  | { kind: 'browser'; url: string };

// Every page of the site that the app has a screen for, with the query parameters the screen reads.
const SCREENS: [path: RegExp, params?: string[]][] = [
  [/^\/reels$/, ['author', 'tag', 'location', 'search', 'sort', 'feed']],
  [/^\/reels\/(?!immersive-preview$)[^/]+$/, ['author', 'tag', 'location']],
  [/^\/explore$/, ['search', 'type']],
  [/^\/explore\/(tag|location)\/[^/]+$/],
  [/^\/profile\/[^/]+$/, ['tab']],
  [/^\/packs\/[^/]+$/, ['play', 'item', 'restart']],
  [/^\/packs\/[^/]+\/edit$/],
  [/^\/messages$/],
  [/^\/messages\/[^/]+$/],
  [/^\/(upload|settings\/profile|terms|privacy|rules|about|forgot-password|notices)$/],
  [/^\/support$/, ['category', 'link']],
  [/^\/(login|signup)$/, ['next']],
  [/^\/(verify-email|reset-password)$/, ['token']],
];

const AUTH_PATH = /^\/(login|signup|forgot-password|verify-email|reset-password)(\?|$)/;

/** The app's path for a path of the site, or null when the app has no such screen. */
export function appPath(pathname: string, query: URLSearchParams): string | null {
  const path = pathname.replace(/\/+$/, '') || '/reels';
  // The site's old form of a reel link.
  const post = path === '/reels' ? query.get('post') : null;
  if (post) return `/reels/${encodeURIComponent(post)}`;
  // The site's link to write to somebody.
  const user = path === '/messages' ? query.get('user') : null;
  if (user) return `/messages/@${encodeURIComponent(user)}`;
  const screen = SCREENS.find(([pattern]) => pattern.test(path));
  if (!screen) return null;
  const kept = new URLSearchParams();
  for (const name of screen[1] ?? []) {
    const value = name === 'next' ? safeNext(query.get('next')) : query.get(name);
    if (value) kept.set(name, value);
  }
  const text = kept.toString();
  return text ? `${path}?${text}` : path;
}

/** Where to go after sign-in: one of the app's own screens, never another host or a sign-in page. */
export function safeNext(value: string | null | undefined): string | null {
  // "//host" and "/\host" name another host.
  if (!value || !/^\/(?![/\\])/.test(value) || AUTH_PATH.test(value)) return null;
  const at = value.search(/[?#]/);
  const pathname = at < 0 ? value : value.slice(0, at);
  return appPath(pathname, new URLSearchParams(at < 0 || value[at] === '#' ? '' : value.slice(at).split('#')[0]));
}

const HOSTS = [SITE_ORIGIN, API_ORIGIN].map((origin) => origin.replace(/^https?:\/\//, ''));

/** What a link opens. Null when it is not a link to ECHO. */
export function parseLink(link: string): LinkTarget | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol === 'echo:') {
    // echo://reels/1 and echo:///reels/1 are the same link.
    const path = appPath(`${url.host ? `/${url.host}` : ''}${url.pathname}`, url.searchParams);
    // Another app can claim echo://, so a sign-in token never counts there.
    return path && !path.includes('?token=') ? { kind: 'app', path } : null;
  }
  if (!/^https?:$/.test(url.protocol) || !HOSTS.includes(url.host)) return null;
  const path = appPath(url.pathname, url.searchParams);
  return path ? { kind: 'app', path } : { kind: 'browser', url: link };
}

/** Open a link that a person tapped: ECHO's screens in the app, any other web page in the in-app browser. */
export function openLink(address: string): void {
  // The server's own notices name a page of the site by its path.
  const link = /^\/(?!\/)/.test(address) ? SITE_ORIGIN + address : address;
  const target = parseLink(link);
  if (target?.kind === 'app') router.push(target.path as Href);
  else if (/^https?:\/\//i.test(link)) WebBrowser.openBrowserAsync(link).catch(() => {});
}
