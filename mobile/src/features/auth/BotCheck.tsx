import { useState } from 'react';

import { ApiError } from '@/api/client';
import { useConfig } from '@/api/config';
import { useTheme } from '@/theme';
import { BotFrame } from './BotFrame';
import type { BotAnswer } from './botPage';

type Action = 'signup' | 'login' | 'resend' | 'reset' | 'support';

/**
 * The bot check of one form. Without a site key from the server there is none. `take()` hands out the fields to
 * send and starts a new check, because a token works once; it throws while the person has not finished.
 */
export function useBotCheck(action: Action, wanted = true) {
  const siteKey = useConfig().data?.turnstile_site_key;
  const [answer, setAnswer] = useState<BotAnswer>({ token: '' });
  const [round, setRound] = useState(0);
  const active = wanted && Boolean(siteKey);

  const take = (): { turnstile_token?: string } => {
    if (!active) return {};
    if (answer.token === '') throw new ApiError('Finish the bot check first.', 400, 'BOT_CHECK_MISSING');
    setAnswer({ token: '' });
    setRound((now) => now + 1);
    // Null: the check did not load, so the server decides.
    return answer.token === null ? {} : { turnstile_token: answer.token };
  };

  return { take, widget: { siteKey: active ? siteKey : undefined, action, round, onAnswer: setAnswer } };
}

export function BotCheck({ siteKey, action, round, onAnswer }: ReturnType<typeof useBotCheck>['widget']) {
  const { scheme } = useTheme();
  if (!siteKey) return null;
  return <BotFrame key={`${round} ${scheme}`} siteKey={siteKey} action={action} scheme={scheme} onAnswer={onAnswer} />;
}
