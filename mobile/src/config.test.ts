import { API_ORIGIN, SITE_ORIGIN } from '@/config';

test('a build with no override talks to production', () => {
  expect(API_ORIGIN).toBe('https://echomultiverse.com');
  expect(SITE_ORIGIN).toBe('https://echomultiverse.com');
});
