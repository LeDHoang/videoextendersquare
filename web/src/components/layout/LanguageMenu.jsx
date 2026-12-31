import { useEffect, useRef, useState } from 'react';
import { LANGUAGES, useI18n } from '../../i18n/index.jsx';
import { languageInfo } from '../../i18n/languages.js';

/**
 * The header's language switch, at the top right beside the account avatar. Each
 * language is listed by its own name. "Match my device" clears the pick, so the
 * headset's or browser's language decides again. Posts keep the language they were
 * written in; only ECHO's own text changes. The VR nav bar has the same switch.
 */
export default function LanguageMenu() {
  const { lang, picked, setLanguage, t } = useI18n();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event) => {
      if (ref.current && !ref.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const choose = (code) => {
    setLanguage(code);
    setOpen(false);
  };

  return (
    <div className="sx-account-menu sx-lang-menu" ref={ref}>
      <button
        type="button"
        className="sx-lang-btn"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('lang.button') + ': ' + languageInfo(lang).name}
        title={t('lang.menu')}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9M12 3c-2.5 2.6-3.8 5.6-3.8 9s1.3 6.4 3.8 9" />
        </svg>
        <span className="sx-lang-btn-code" lang={lang}>{languageInfo(lang).short}</span>
      </button>
      {open ? (
        <div className="sx-account-popover sx-lang-popover" role="menu" aria-label={t('lang.menu')}>
          {LANGUAGES.map(({ code, name }) => (
            <button
              key={code}
              type="button"
              role="menuitemradio"
              aria-checked={picked && lang === code}
              lang={code}
              onClick={() => choose(code)}
            >
              <span className="sx-lang-check" aria-hidden="true">{picked && lang === code ? '✓' : ''}</span>
              {name}
            </button>
          ))}
          <button type="button" role="menuitemradio" aria-checked={!picked} onClick={() => choose(null)}>
            <span className="sx-lang-check" aria-hidden="true">{picked ? '' : '✓'}</span>
            {t('lang.auto')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The same choice as a row in the sidebar menu, for phones, where the header has no
 * room for the switch. A native select, so the phone shows its own picker.
 */
export function LanguageRow() {
  const { lang, picked, setLanguage, t } = useI18n();
  return (
    <label className="sx-sidebar-nav-card sx-lang-row">
      <svg className="sx-sidebar-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9M12 3c-2.5 2.6-3.8 5.6-3.8 9s1.3 6.4 3.8 9" />
      </svg>
      <span className="sx-sidebar-nav-label">{t('lang.button')}</span>
      <select
        className="sx-lang-select"
        value={picked ? lang : ''}
        onChange={(event) => setLanguage(event.target.value || null)}
      >
        <option value="">{t('lang.auto')}</option>
        {LANGUAGES.map(({ code, name }) => (
          <option key={code} value={code} lang={code}>{name}</option>
        ))}
      </select>
    </label>
  );
}
