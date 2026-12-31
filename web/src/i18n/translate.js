// The translation tables and lookups, with no React, so plain modules (error maps,
// date helpers) and their node tests can use them too.
import { DEFAULT_LANG, LANG_CODES } from './languages.js';
import en from './locales/en.js';
import vi from './locales/vi.js';
import ja from './locales/ja.js';
import ko from './locales/ko.js';
import zhHans from './locales/zh-Hans.js';
import zhHant from './locales/zh-Hant.js';
import de from './locales/de.js';
import fr from './locales/fr.js';

const MESSAGES = { en, vi, ja, ko, 'zh-Hans': zhHans, 'zh-Hant': zhHant, de, fr };

// The text for key in lang, else the English text, else the key itself, so a missing
// translation shows English and never a blank. {name} placeholders take vars.name.
export function translate(lang, key, vars) {
  const table = MESSAGES[lang] || MESSAGES[DEFAULT_LANG];
  let text = table[key];
  if (text === undefined) text = MESSAGES[DEFAULT_LANG][key];
  if (text === undefined) return key;
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name) => (vars[name] === undefined ? whole : String(vars[name])));
}

export function pageLanguage() {
  if (typeof document === 'undefined') return DEFAULT_LANG;
  const lang = document.documentElement.getAttribute('lang');
  return LANG_CODES.includes(lang) ? lang : DEFAULT_LANG;
}

// For code outside React (error maps, the VR scripts' helpers): the page's language now.
export function tNow(key, vars) {
  return translate(pageLanguage(), key, vars);
}
