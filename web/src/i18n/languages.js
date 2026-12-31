// The languages ECHO's own text comes in. Posts, captions and names stay in the
// language they were written in; only the app's menus, buttons and settings follow this.
// The VR player (ui/assets/*.js) shares the choice through LANG_KEY and <html lang>.
export const LANG_KEY = 'sx.lang';
export const DEFAULT_LANG = 'en';

// name is how the language calls itself, so a reader can find theirs in any language.
// font: the Google Fonts family that covers its script, loaded only when it is picked.
export const LANGUAGES = [
  { code: 'en', name: 'English', short: 'EN' },
  { code: 'vi', name: 'Tiếng Việt', short: 'VI', font: 'Be Vietnam Pro', fontQuery: 'Be+Vietnam+Pro:wght@400;500;600;700' },
  { code: 'ja', name: '日本語', short: '日本語', font: 'Noto Sans JP', fontQuery: 'Noto+Sans+JP:wght@400..700' },
  { code: 'ko', name: '한국어', short: '한국어', font: 'Noto Sans KR', fontQuery: 'Noto+Sans+KR:wght@400..700' },
  { code: 'zh-Hans', name: '简体中文', short: '简体', font: 'Noto Sans SC', fontQuery: 'Noto+Sans+SC:wght@400..700' },
  { code: 'zh-Hant', name: '繁體中文', short: '繁體', font: 'Noto Sans TC', fontQuery: 'Noto+Sans+TC:wght@400..700' },
  { code: 'de', name: 'Deutsch', short: 'DE' },
  { code: 'fr', name: 'Français', short: 'FR' },
];

export const LANG_CODES = LANGUAGES.map((lang) => lang.code);

export function languageInfo(code) {
  return LANGUAGES.find((lang) => lang.code === code) || LANGUAGES[0];
}

// One BCP 47 tag (zh-TW, ja-JP, vi, en-GB …) to a supported code, or null.
// Chinese: Traditional for the Hant script or Taiwan, Hong Kong and Macau, else Simplified.
export function matchLanguage(tag) {
  const parts = String(tag || '').trim().toLowerCase().replace(/_/g, '-').split('-').filter(Boolean);
  if (!parts.length) return null;
  const [base, ...rest] = parts;
  if (base === 'zh') {
    if (rest.includes('hans')) return 'zh-Hans';
    if (rest.includes('hant') || rest.some((part) => part === 'tw' || part === 'hk' || part === 'mo')) return 'zh-Hant';
    return 'zh-Hans';
  }
  return LANG_CODES.includes(base) ? base : null;
}

// The first of the device's languages that ECHO has, else English. The device language
// (a headset's or a browser's own setting) is used rather than the viewer's location:
// a traveller, an expat or a VPN would get the wrong language from where they are.
export function detectLanguage(tags) {
  for (const tag of tags || []) {
    const match = matchLanguage(tag);
    if (match) return match;
  }
  return DEFAULT_LANG;
}

export function deviceLanguages() {
  if (typeof navigator === 'undefined') return [];
  if (Array.isArray(navigator.languages) && navigator.languages.length) return navigator.languages;
  return navigator.language ? [navigator.language] : [];
}

export function savedLanguage() {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    return LANG_CODES.includes(saved) ? saved : null;
  } catch {
    return null;
  }
}

// A language the viewer picked wins; until then the device decides.
export function initialLanguage() {
  return savedLanguage() || detectLanguage(deviceLanguages());
}

// <html lang> drives the per-script font stacks in styles/i18n.css, screen readers and
// the VR player. The script's font is fetched once, the first time the language is used.
export function applyLanguage(code) {
  if (typeof document === 'undefined') return;
  const info = languageInfo(code);
  const root = document.documentElement;
  if (root.getAttribute('lang') !== info.code) root.setAttribute('lang', info.code);
  if (!info.fontQuery) return;
  const id = 'sx-font-' + info.code;
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = 'https://fonts.googleapis.com/css2?family=' + info.fontQuery + '&display=swap';
  document.head.appendChild(link);
}
