import { useQuery } from '@tanstack/react-query';
import * as Application from 'expo-application';

import type { Config } from '@/api/types';

/** The server's settings: the Turnstile site key, upload limits, the oldest app version it works with. */
export function useConfig() {
  return useQuery<Config>({ queryKey: ['/api/config'], staleTime: 10 * 60_000 });
}

/** True when the server no longer works with this build. Without an answer from it, no. */
export function useUpdateRequired(): boolean {
  const { data } = useConfig();
  return isOlder(Application.nativeApplicationVersion, data?.mobile_min_version);
}

export function isOlder(version: string | null | undefined, minimum: string | null | undefined): boolean {
  if (!version || !minimum) return false;
  const [have, need] = [version, minimum].map((text) => text.split('.').map(Number));
  const at = [0, 1, 2].find((index) => (have[index] || 0) !== (need[index] || 0));
  return at !== undefined && (have[at] || 0) < (need[at] || 0);
}
