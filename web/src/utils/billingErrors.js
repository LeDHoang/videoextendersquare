import { tNow } from '../i18n/translate.js';

// Maps backend billing/reward error codes to user-facing copy so raw
// Stripe/Fal/500 internals never render verbatim. Unknown 4xx keeps the
// server message (usually validation); 5xx/network fall back to generic.

const EXTEND_PLUS_FAILED = 'billing.extendPlusFailed';

const CODE_COPY = {
  INSUFFICIENT_CREDITS: 'billing.insufficientCredits',
  DAILY_SPEND_CAP: 'billing.dailySpendCap',
  INVALID_QUOTE: 'billing.invalidQuote',
  BILLING_CONFLICT: 'billing.billingConflict',
  BILLING_MISCONFIGURED: 'billing.billingMisconfigured',
  BILLING_ERROR: 'billing.billingError',
  CHECKOUT_MISCONFIGURED: 'billing.checkoutMisconfigured',
  CREDITS_DISABLED: 'billing.creditsDisabled',
  STRIPE_DISABLED: 'billing.stripeDisabled',
  REWARDS_DISABLED: 'billing.rewardsDisabled',
  REWARD_ALREADY_CLAIMED: 'billing.rewardAlreadyClaimed',
  REWARD_RETRYABLE: 'billing.rewardRetryable',
  AUTH_REQUIRED: 'billing.authRequired',
  INVALID_STAGE: 'billing.invalidStage',
  JOB_ENQUEUE_FAILED: 'billing.jobEnqueueFailed',
  STORAGE_FULL: 'billing.storageFull',
  STEREO_CONVERT_UNAVAILABLE: 'billing.stereoConvertUnavailable',
  FREE_USAGE_PAUSED: 'billing.freeUsagePaused',
  EXTEND_PLUS_BUSY: 'billing.extendPlusBusy',
  EXTEND_PLUS_USER_LIMIT: 'billing.extendPlusUserLimit',
  EXTEND_PLUS_PAUSED: 'billing.extendPlusPaused',
  EXTEND_PLUS_OFFLINE: 'billing.extendPlusOffline',
  EXTEND_PLUS_SOURCE: 'billing.extendPlusSource',
  NO_CAPACITY: EXTEND_PLUS_FAILED,
  TIMEOUT: EXTEND_PLUS_FAILED,
  EXPIRED: EXTEND_PLUS_FAILED,
  PROCESSING_PAUSED: 'billing.processingPaused',
};

// A failed Extend+ job, whatever its worker code: the credits were returned.
export const extendPlusFailedMessage = () => tNow(EXTEND_PLUS_FAILED);

function retryHint(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return tNow('billing.tryShortly');
  if (n < 60) return tNow(Math.ceil(n) === 1 ? 'billing.trySecond' : 'billing.trySeconds', { count: Math.ceil(n) });
  const minutes = Math.ceil(n / 60);
  return tNow(minutes === 1 ? 'billing.tryMinute' : 'billing.tryMinutes', { count: minutes });
}

export function billingErrorMessage(error, fallback = tNow('billing.requestFailed')) {
  if (!error) return fallback;
  // 429 QUEUE_FULL: the per-user or global job cap is reached; Retry-After says when a slot frees.
  if (error.code === 'QUEUE_FULL') {
    return tNow('billing.queueFull', { retry: retryHint(error.retryAfter) });
  }
  if (error.code && CODE_COPY[error.code]) return tNow(CODE_COPY[error.code]);
  // REWARD_INELIGIBLE carries deliberate progress feedback ("Watch at least
  // N seconds…") — keep the server message.
  if (error.code === 'REWARD_INELIGIBLE' && error.message) return error.message;
  const status = Number(error.status);
  if (status === 401 || status === 403) return tNow('billing.authRequired');
  if (status === 429) {
    return error.retryAfter ? tNow('billing.tooMany', { retry: retryHint(error.retryAfter) }) : tNow('billing.tooManyWait');
  }
  if (status === 507) return tNow(CODE_COPY.STORAGE_FULL);
  if (Number.isFinite(status) && status >= 500) return tNow('billing.serverError');
  if (error.message) return error.message;
  return fallback;
}
