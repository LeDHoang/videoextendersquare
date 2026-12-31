import { Fragment, createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { LANG_CODES, LANG_KEY, LANGUAGES, DEFAULT_LANG, applyLanguage, initialLanguage, savedLanguage, detectLanguage, deviceLanguages } from './languages.js';
import { pageLanguage, tNow, translate } from './translate.js';
import { serverMessage } from './serverErrors.js';

export { LANGUAGES, LANG_KEY } from './languages.js';
export { tNow, translate };

// null clears the pick, so the device language decides again.
function saveLanguage(code) {
  try {
    if (code) localStorage.setItem(LANG_KEY, code);
    else localStorage.removeItem(LANG_KEY);
  } catch {
    /* storage unavailable: the choice lasts for this visit only */
  }
}

// Called by main.jsx before the first render, so the first paint is in the right language.
export function startLanguage() {
  applyLanguage(initialLanguage());
}

const I18nContext = createContext(null);

export function LanguageProvider({ children }) {
  const [lang, setLang] = useState(pageLanguage);
  const [picked, setPicked] = useState(() => savedLanguage() !== null);

  // The VR nav bar switches <html lang> itself: follow it here.
  useEffect(() => {
    if (typeof MutationObserver !== 'function') return undefined;
    const observer = new MutationObserver(() => {
      setLang(pageLanguage());
      setPicked(savedLanguage() !== null);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
    return () => observer.disconnect();
  }, []);

  const setLanguage = useCallback((code) => {
    const next = code && LANG_CODES.includes(code) ? code : null;
    saveLanguage(next);
    setPicked(next !== null);
    const resolved = next || detectLanguage(deviceLanguages());
    applyLanguage(resolved);
    setLang(resolved);
  }, []);

  const t = useCallback((key, vars) => translate(lang, key, vars), [lang]);
  const value = useMemo(() => ({ lang, picked, setLanguage, t }), [lang, picked, setLanguage, t]);

  // The VR player is plain script, not React: it reads its labels through this.
  useEffect(() => {
    window.ECHO_I18N = {
      lang,
      languages: LANGUAGES.map(({ code, name, short }) => ({ code, name, short })),
      t: (key, fallback, vars) => {
        const text = translate(lang, key, vars);
        return text === key && fallback !== undefined ? fallback : text;
      },
      setLanguage,
      // The server's English error message in this language, for the player's own requests.
      server: serverMessage,
    };
  }, [lang, setLanguage]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

// Outside the provider (a component rendered alone in a test) this answers in English.
const ENGLISH = { lang: DEFAULT_LANG, picked: false, setLanguage: () => {}, t: (key, vars) => translate(DEFAULT_LANG, key, vars) };

export function useI18n() {
  return useContext(I18nContext) || ENGLISH;
}

export function useT() {
  return useI18n().t;
}

// A translated sentence with elements inside it, such as links: the text keeps
// {name} where parts.name goes, so each language can put the link where it reads well.
export function richText(text, parts) {
  return String(text).split(/(\{\w+\})/).map((piece, index) => {
    const match = /^\{(\w+)\}$/.exec(piece);
    if (match && parts[match[1]] !== undefined) return <Fragment key={index}>{parts[match[1]]}</Fragment>;
    return piece;
  });
}
