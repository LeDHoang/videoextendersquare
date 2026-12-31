import { tNow } from '../i18n/translate.js';
import { appLocale } from '../i18n/format.js';

/*
 * Every web text about notices from ECHO staff and support replies, in one place for review.
 * The notice titles and bodies themselves (and their emails) come from the server:
 * server/social/notice_texts.py.
 */
export const NOTICE_TEXT = {
  // Getters, so each read is in the page's language.
  banner: (count) => (count === 1 ? tNow('notice.one') : tNow('notice.many', { count })),
  get bannerLink() { return tNow('notice.read'); },
  get noticesTitle() { return tNow('notice.title'); },
  get noticesEmpty() { return tNow('notice.empty'); },
  get requestsTitle() { return tNow('notice.requests'); },
  get requestsEmpty() { return tNow('notice.requestsEmpty'); },
  get replyFrom() { return tNow('notice.replyFrom'); },
  get noReplyYet() { return tNow('notice.noReply'); },
  get loadFailed() { return tNow('notice.loadFailed'); },
};

export const REQUEST_STATUS = {
  get open() { return tNow('notice.open'); },
  get in_progress() { return tNow('notice.inProgress'); },
  get closed() { return tNow('notice.closed'); },
};

export function shortDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(appLocale() === 'en' ? undefined : appLocale(), { year: 'numeric', month: 'short', day: 'numeric' });
}
