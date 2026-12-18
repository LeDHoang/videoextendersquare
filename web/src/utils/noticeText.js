/*
 * Every web text about notices from ECHO staff and support replies, in one place for review.
 * The notice titles and bodies themselves (and their emails) come from the server:
 * server/social/notice_texts.py.
 */
export const NOTICE_TEXT = {
  banner: (count) => (count === 1 ? 'You have a new notice from ECHO.' : `You have ${count} new notices from ECHO.`),
  bannerLink: 'READ',
  noticesTitle: 'Notices from ECHO',
  noticesEmpty: 'No notices yet. When our team acts on your account, your content or your reports, it shows here.',
  requestsTitle: 'Your requests',
  requestsEmpty: 'You have not sent a request while signed in.',
  replyFrom: 'Reply from ECHO support',
  noReplyYet: 'No reply yet.',
  loadFailed: 'Could not load your notices and requests. Reload the page to try again.',
};

export const REQUEST_STATUS = { open: 'OPEN', in_progress: 'IN PROGRESS', closed: 'CLOSED' };

export function shortDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
