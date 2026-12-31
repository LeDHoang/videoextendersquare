import { tNow } from '../i18n/translate.js';
import { appLocale } from '../i18n/format.js';

// Display helpers for the messaging UI. Pure functions so they can be tested
// without rendering (and without depending on the machine's locale).

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

function parse(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function dayKey(value) {
  const date = parse(value);
  if (!date) return '';
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function dateLabel(date, now) {
  const sameYear = date.getFullYear() === now.getFullYear();
  // English keeps its own short caps form (JAN 5); other languages take Intl's short date.
  if (appLocale() !== 'en') {
    return date.toLocaleDateString(appLocale(), sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' }).toUpperCase();
  }
  const base = `${MONTHS[date.getMonth()]} ${date.getDate()}`;
  return sameYear ? base : `${base}, ${date.getFullYear()}`;
}

/** Day divider text inside a thread: TODAY, YESTERDAY, or a short date. */
export function dayLabel(value, now = new Date()) {
  const date = parse(value);
  if (!date) return '';
  const diff = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (diff === 0) return tNow('msg.today');
  if (diff === 1) return tNow('msg.yesterday');
  return dateLabel(date, now);
}

export function clockTime(value) {
  const date = parse(value);
  return date ? date.toLocaleTimeString(appLocale() === 'en' ? [] : appLocale(), { hour: '2-digit', minute: '2-digit' }) : '';
}

/** Compact timestamp for the conversation list: clock today, else a day label. */
export function listTime(value, now = new Date()) {
  const date = parse(value);
  if (!date) return '';
  const diff = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  return diff === 0 ? clockTime(value) : dayLabel(value, now);
}

/** One-line preview of a conversation's latest message. */
export function lastMessagePreview(conversation, viewerId) {
  const last = conversation?.last_message;
  if (!last) return tNow('msg.newConversation');
  if (last.deleted) return tNow('msg.deleted');
  let body;
  if (last.kind === 'pack') body = last.pack ? tNow('msg.sharedPack', { title: last.pack.title }) : tNow('msg.packUnavailable');
  else if (last.kind === 'reel') body = last.post ? tNow('msg.sharedReel') : tNow('msg.reelUnavailable');
  else if (last.kind === 'gif') body = 'GIF';
  else body = last.text || last.content?.emote || last.content?.text || last.kind || tNow('msg.newConversation');
  return viewerId && last.sender_id === viewerId ? tNow('msg.you', { body }) : body;
}

export const REPORT_REASONS = [
  ['spam', 'SPAM'],
  ['child_safety', 'CHILD SAFETY'],
  ['illegal', 'ILLEGAL CONTENT'],
  ['harassment', 'HARASSMENT'],
  ['hate', 'HATE'],
  ['sexual', 'SEXUAL CONTENT'],
  ['violence', 'VIOLENCE'],
  ['impersonation', 'IMPERSONATION'],
  ['privacy', 'PRIVACY'],
  ['other', 'OTHER'],
];

/** A report reason's name in the page's language. */
export const reasonLabel = (code) => tNow('report.' + code);

/** Case-insensitive match on handle, display name and the latest message text. */
export function matchesConversation(conversation, query) {
  const needle = String(query || '').trim().toLowerCase().replace(/^@/, '');
  if (!needle) return true;
  const person = conversation?.participant || {};
  const haystack = [person.username, person.display_name, conversation?.last_message?.text]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}
