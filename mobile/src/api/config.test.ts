import { isOlder } from '@/api/config';

test.each([
  ['1.0.0', '1.0.1', true],
  ['1.9.0', '1.10.0', true],
  ['1.2', '1.2.0', false],
  ['2.0.0', '1.9.9', false],
  ['1.0.0', '', false],
  [null, '1.0.0', false],
])('version %s with a minimum of %s: older is %s', (version, minimum, older) => {
  expect(isOlder(version, minimum)).toBe(older);
});
