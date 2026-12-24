import { formatClock, formatCount, formatDuration, formatRelativeTime, parseTime } from '@/lib/format';

test('counts', () => {
  expect([0, 999, 1000, 1240, 15_960, 2_000_000, null].map(formatCount)).toEqual(['0', '999', '1K', '1.2K', '16K', '2M', '0']);
});

test('clocks and durations', () => {
  expect([0, 29, 65, 3723].map(formatClock)).toEqual(['0:00', '0:29', '1:05', '1:02:03']);
  expect([null, 0, 200, 29_000].map(formatDuration)).toEqual(['', '', '0:01', '0:29']);
});

test('server times: microseconds are cut, a missing zone is UTC', () => {
  expect(parseTime('2026-12-24T05:48:35.123456+00:00').toISOString()).toBe('2026-12-24T05:48:35.123Z');
  expect(parseTime('2026-12-24T05:48:35').toISOString()).toBe('2026-12-24T05:48:35.000Z');
});

test('relative times', () => {
  const now = Date.parse('2026-12-24T12:00:00Z');
  const ago = (iso: string | null) => formatRelativeTime(iso, now);
  expect(ago('2026-12-24T11:59:30Z')).toBe('now');
  expect(ago('2026-12-24T11:55:00Z')).toBe('5m');
  expect(ago('2026-12-24T09:00:00Z')).toBe('3h');
  expect(ago('2026-12-22T09:00:00Z')).toBe('2d');
  expect(ago('2026-03-04T12:00:00Z')).toBe('4 Mar');
  expect(ago('2025-03-04T12:00:00Z')).toBe('4 Mar 2025');
  expect(ago(null)).toBe('');
});
