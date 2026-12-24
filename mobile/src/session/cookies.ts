/** The cookies ECHO sets. A proxy's own cookies are ignored. */
const NAMES = ['echo_session', 'echo_csrf', 'echo_anon', 'sx_device', 'echo_fresh'] as const;

export type CookieName = (typeof NAMES)[number];
/** `expires` is a time in milliseconds. */
export type Cookies = Partial<Record<CookieName, { value: string; expires: number }>>;

const YEAR = 365 * 24 * 60 * 60;

/**
 * Reads a Set-Cookie header. iOS and Android join several of them with a comma, so a comma ends a
 * cookie only when a new `name=` follows it: the one inside an Expires date does not count.
 * A deleted cookie comes back as already expired.
 */
export function parseSetCookie(header: string | null | undefined, now = Date.now()): Cookies {
  const cookies: Cookies = {};
  for (const line of (header ?? '').split(/,(?=\s*[\w-]+=)/)) {
    const [pair, ...attributes] = line.split(';').map((part) => part.trim());
    const [name, value] = split(pair);
    if (!NAMES.includes(name as CookieName)) continue;
    const maxAge = attributes.map(split).find(([key]) => key.toLowerCase() === 'max-age')?.[1];
    cookies[name as CookieName] = { value: value.replace(/^"(.*)"$/, '$1'), expires: now + Number(maxAge ?? YEAR) * 1000 };
  }
  return cookies;
}

function split(pair: string): [string, string] {
  const at = pair.indexOf('=');
  return at < 0 ? [pair, ''] : [pair.slice(0, at), pair.slice(at + 1)];
}
