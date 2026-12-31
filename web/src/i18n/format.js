// Dates, times and numbers in the viewer's chosen language: <html lang>, which
// LanguageProvider keeps in step with the pick. Intl knows every one of ECHO's languages.
import { LANG_CODES } from './languages.js';

export function appLocale() {
  if (typeof document === 'undefined') return 'en';
  const lang = document.documentElement.getAttribute('lang');
  return LANG_CODES.includes(lang) ? lang : 'en';
}

const valid = (date) => date instanceof Date && !Number.isNaN(date.getTime());

export function formatDate(value, options) {
  const date = value instanceof Date ? value : new Date(value);
  return valid(date) ? date.toLocaleDateString(appLocale(), options) : '';
}

export function formatDateTime(value, options) {
  const date = value instanceof Date ? value : new Date(value);
  return valid(date) ? date.toLocaleString(appLocale(), options) : '';
}

export function formatTime(value, options) {
  const date = value instanceof Date ? value : new Date(value);
  return valid(date) ? date.toLocaleTimeString(appLocale(), options) : '';
}

export function formatNumber(value, options) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString(appLocale(), options) : '';
}
