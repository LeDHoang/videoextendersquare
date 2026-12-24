import { parseSetCookie } from '@/session/cookies';

const NOW = Date.parse('2026-12-24T00:00:00Z');

test('splits headers that the platform joined, also with commas in their dates', () => {
  const header =
    'echo_session=abc-_1; HttpOnly; Max-Age=2592000; Path=/; SameSite=lax, ' +
    'echo_csrf=def; expires=Sat, 23 Jan 2027 00:00:00 GMT; Max-Age=2592000; Path=/; SameSite=lax, echo_fresh=1; Max-Age=15; Path=/';
  expect(parseSetCookie(header, NOW)).toEqual({
    echo_session: { value: 'abc-_1', expires: NOW + 2_592_000_000 },
    echo_csrf: { value: 'def', expires: NOW + 2_592_000_000 },
    echo_fresh: { value: '1', expires: NOW + 15_000 },
  });
});

test('a deleted cookie is already expired', () => {
  const header = 'echo_session=""; expires=Thu, 24 Dec 2026 00:00:00 GMT; Max-Age=0; Path=/; SameSite=lax';
  expect(parseSetCookie(header, NOW)).toEqual({ echo_session: { value: '', expires: NOW } });
});

test('ignores cookies that are not ours', () => {
  expect(parseSetCookie('__cf_bm=x.y; path=/; expires=Thu, 24-Dec-26 00:30:00 GMT; HttpOnly, echo_anon=raw.sig; Max-Age=60', NOW)).toEqual({
    echo_anon: { value: 'raw.sig', expires: NOW + 60_000 },
  });
  expect(parseSetCookie(null, NOW)).toEqual({});
});
