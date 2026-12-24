import type { Cookies } from '@/session/cookies';

// In the web simulation the browser keeps the cookies, so most of the jar has nothing to do.

export const transport = { credentials: 'include' } as const;

export async function ready(): Promise<Cookies> {
  return {};
}

export async function hasSession(): Promise<boolean | null> {
  return null;
}

export function apiHeaders(method: string, _sent: Cookies): Record<string, string> {
  if (method === 'GET') return {};
  const row = document.cookie.split('; ').find((part) => part.startsWith('echo_csrf='));
  return { 'X-CSRF-Token': row ? decodeURIComponent(row.slice('echo_csrf='.length)) : '' };
}

export function mediaHeaders(_url: string | null | undefined): Record<string, string> {
  return {};
}

export function absorb(_header: string | null | undefined, _sent: Cookies): void {}

export function dropSession(_sent: Cookies): boolean {
  return true;
}
