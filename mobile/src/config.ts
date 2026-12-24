/** The ECHO server this build talks to. Unset means production. */
export const API_ORIGIN = (process.env.EXPO_PUBLIC_API_ORIGIN || 'https://echomultiverse.com').replace(/\/+$/, '');

/** The public site: share links, universal links and the legal pages. */
export const SITE_ORIGIN = 'https://echomultiverse.com';
