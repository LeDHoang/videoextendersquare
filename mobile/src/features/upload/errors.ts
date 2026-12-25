import { ApiError } from '@/api/client';

import { PIXELS_MAX } from './form';
import type { Form, Problem } from './types';

/** The connection failed: no answer came. */
export const cut = () => new ApiError('Could not reach ECHO. Check your connection and try again.', 0, 'NETWORK_ERROR');

/** The picked file is not on the phone any more. */
export class FileGone extends Error {}

/** What the server said to a piece. */
export function refusal(status: number, body: string): ApiError {
  let detail: unknown = body;
  try {
    detail = JSON.parse(body).detail ?? body;
  } catch {
    // A page of the proxy in front of ECHO.
  }
  const { message, code } = (detail ?? {}) as { message?: string; code?: string };
  return new ApiError(message ?? (typeof detail === 'string' ? detail : ''), status, code, null, detail);
}

/** Worth repeating by itself: no answer, or an answer of the proxy while the server restarts. A 500 is the server's own failure. */
export function isCut(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  const { status, code } = error;
  return status === 0 || status === 408 || (status > 500 && status !== 507 && !(code in PAUSED));
}

const PAUSED = {
  PROCESSING_PAUSED: 'Posting on ECHO is paused for maintenance. Your post is saved here. Try again later.',
  FREE_USAGE_PAUSED: 'Posting on ECHO is paused for now. Your post is saved here. Try again later.',
};
const FULL = 'ECHO has no room for new uploads right now. Your post is saved here. Try again later.';

export const UNREADABLE = 'ECHO could not read this file.';

/** Sending the same file again cannot help. */
export const isFinal = (error: unknown): boolean => error instanceof ApiError && ![429, 507].includes(error.status) && !(error.code in PAUSED) && !/too many uploads/i.test(error.message);

/** Why a file did not go up. */
export function fileProblem(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Your phone could not prepare this file. Free some space, then try again.';
  if (error.code in PAUSED) return PAUSED[error.code as keyof typeof PAUSED];
  if (error.status === 429) return "You have reached this hour's upload limit. Try again in an hour.";
  if (error.status === 507) return FULL;
  if (error.status === 413 && /dimensions/i.test(error.message)) return `This photo is too large. ECHO takes photos up to ${PIXELS_MAX / 1_000_000} megapixels.`;
  if (/too many uploads/i.test(error.message)) return 'Too many unfinished uploads. Wait an hour or two, then try again.';
  return error.status >= 500 ? UNREADABLE : error.message;
}

const FIELDS: Record<string, keyof Form> = { title: 'title', caption: 'caption', tags: 'tags', location: 'place', city: 'place', place: 'place', visibility: 'visibility' };

/** Why the server did not take the post, and which field of the form it is about. */
export function postProblem(error: unknown): Problem {
  const { status, code, field: name } = error instanceof ApiError ? error : cut();
  const field = (name && FIELDS[name]) || null;
  const say = (message: string): Problem => ({ message, field });
  if (code in PAUSED) return say(PAUSED[code as keyof typeof PAUSED]);
  if (code === 'CONTENT_NOT_ALLOWED') {
    return say(field === 'tags' ? 'One of these tags has a word that is not allowed on ECHO. Remove it, then post again.' : `This ${field ?? 'text'} has a word that is not allowed on ECHO. Change it, then post again.`);
  }
  if (code === 'STORAGE_QUOTA_EXCEEDED') return say((error as ApiError).message);
  if (status === 429) return say('You have reached the limit for new posts for now. Your post is saved here. Try again in an hour.');
  if (status === 507) return say(FULL);
  if (status === 422 && field) return say(`ECHO did not accept this ${field}. Change it, then post again.`);
  if (status >= 500) return say('ECHO could not make this post. It is saved here. Try again.');
  return say((error as ApiError).message);
}
