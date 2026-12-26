import AsyncStorage from '@react-native-async-storage/async-storage';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';

import { api } from '@/api/client';
import { useConfig } from '@/api/config';

import { parametersFor, quoteKind } from './extend';
import { queue } from './queue';
import type { Choice, StageResult, UploadPost } from './types';

// The credits of the account: what a job costs and what is left. The app only spends them. It must not sell any, or
// say where they are sold (docs/mobile-release.md).

/** What the server offers this person, or null while that is unknown or credits are off. */
export function useOffer(): { extendPlus: boolean; models: unknown } | null {
  const { data: config } = useConfig();
  const { data: catalog } = useQuery<{ credits_enabled: boolean }>({ queryKey: ['/api/billing/catalog'], staleTime: 10 * 60_000 });
  return config && catalog?.credits_enabled ? { extendPlus: config.features.extend_plus === true, models: config.models } : null;
}

/** The credits that can be spent now. */
export function useBalance(): number | null {
  const { data } = useQuery<{ available_credits: number }>({ queryKey: ['/api/billing/wallet'] });
  return data?.available_credits ?? null;
}

export type Quote = { quote_id: string; credits: number };

/** The server keeps a price for ten minutes (core/pricing.py). It is asked for again before that. */
const QUOTE_FRESH_MS = 8 * 60_000;

/** The price of this choice. One quote pays for one job. */
export function useQuote({ key, files: [file] }: UploadPost, result: StageResult, choice: Choice) {
  const body = { kind: quoteKind(file.kind, choice), stage_id: result.stage_id, parameters: parametersFor(file.kind, result, choice) };
  const quote = useQuery<Quote>({
    queryKey: ['/api/billing/quote', body],
    queryFn: ({ signal }) => api.post('/api/billing/quote', body, { signal }),
    staleTime: QUOTE_FRESH_MS,
    refetchInterval: QUOTE_FRESH_MS,
    retry: (failures, { status }) => failures < 3 && (status === 0 || status === 429 || status === 502),
  });
  const isLost = quote.error?.code === 'INVALID_STAGE';
  useEffect(() => {
    if (isLost) void queue.recheck(key);
  }, [isLost, key]);
  return quote;
}

const AGREED = 'echo.ai.agreed.';

/** Whether this person has agreed that their files go to the outside AI service. Asked once per account and phone. */
export const hasAgreed = async (account: string) => (await AsyncStorage.getItem(AGREED + account).catch(() => null)) === 'yes';
export const agree = (account: string) => AsyncStorage.setItem(AGREED + account, 'yes').catch(() => {});
