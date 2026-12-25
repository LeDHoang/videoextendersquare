/** "999", "1.2K", "3M": the web app's compact counts. */
export function formatCount(value: number | null | undefined): string {
  const count = Number(value) || 0;
  if (count >= 1_000_000) return `${parseFloat((count / 1_000_000).toFixed(1))}M`;
  if (count >= 1000) return `${parseFloat((count / 1000).toFixed(1))}K`;
  return String(count);
}

/** Whole seconds as "0:29", "1:05" or "1:02:03". */
export function formatClock(totalSeconds: number): string {
  const total = Math.max(0, Math.round(totalSeconds || 0));
  const two = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`;
}

/** A runtime in milliseconds as a clock; empty when it is unknown. */
export function formatDuration(ms: number | null | undefined): string {
  return ms && ms > 0 ? formatClock(Math.max(1, ms / 1000)) : '';
}

/** A server time. It carries microseconds, which not every engine reads, and a local SQLite server leaves the zone out. */
export function parseTime(iso: string): Date {
  const time = iso.replace(/(\.\d{3})\d+/, '$1');
  return new Date(/(Z|[+-]\d\d:\d\d)$/.test(time) ? time : `${time}Z`);
}

/** "now", "5m", "3h", "2d", then the date: "4 Mar", or "4 Mar 2025" outside this year. Empty without a date. */
export function formatRelativeTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const at = parseTime(iso);
  const minutes = Math.floor((now - at.getTime()) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`;
  const day = `${at.getDate()} ${MONTHS[at.getMonth()]}`;
  return at.getFullYear() === new Date(now).getFullYear() ? day : `${day} ${at.getFullYear()}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A stored size: "1.5 GB", "12 MB". */
export function formatStorage(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  if (megabytes >= 1024) return `${(megabytes / 1024).toFixed(1)} GB`;
  return bytes > 0 && megabytes < 1 ? 'under 1 MB' : `${Math.round(megabytes)} MB`;
}
