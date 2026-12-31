import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import en from './locales/en.js';
import vi from './locales/vi.js';
import ja from './locales/ja.js';
import ko from './locales/ko.js';
import zhHans from './locales/zh-Hans.js';
import zhHant from './locales/zh-Hant.js';
import de from './locales/de.js';
import fr from './locales/fr.js';
import { LANG_KEY, LANGUAGES, applyLanguage, detectLanguage, matchLanguage } from './languages.js';
import { LanguageProvider, richText, translate, useI18n } from './index.jsx';
import LanguageMenu from '../components/layout/LanguageMenu.jsx';

const TRANSLATIONS = { vi, ja, ko, 'zh-Hans': zhHans, 'zh-Hant': zhHant, de, fr };
const placeholders = (text) => (text.match(/\{\w+\}/g) || []).sort();

describe('language detection', () => {
  it('maps device tags to the languages ECHO has', () => {
    expect(matchLanguage('en-US')).toBe('en');
    expect(matchLanguage('vi-VN')).toBe('vi');
    expect(matchLanguage('ja')).toBe('ja');
    expect(matchLanguage('ko_KR')).toBe('ko');
    expect(matchLanguage('de-AT')).toBe('de');
    expect(matchLanguage('fr-CA')).toBe('fr');
    expect(matchLanguage('es-ES')).toBeNull();
  });

  it('picks Traditional Chinese for Taiwan, Hong Kong, Macau and the Hant script', () => {
    expect(matchLanguage('zh-TW')).toBe('zh-Hant');
    expect(matchLanguage('zh-HK')).toBe('zh-Hant');
    expect(matchLanguage('zh-MO')).toBe('zh-Hant');
    expect(matchLanguage('zh-Hant-SG')).toBe('zh-Hant');
    expect(matchLanguage('zh-CN')).toBe('zh-Hans');
    expect(matchLanguage('zh-Hans-HK')).toBe('zh-Hans');
    expect(matchLanguage('zh')).toBe('zh-Hans');
  });

  it('takes the first device language it has, else English', () => {
    expect(detectLanguage(['es-ES', 'ja-JP', 'en'])).toBe('ja');
    expect(detectLanguage(['es-ES', 'pt-BR'])).toBe('en');
    expect(detectLanguage([])).toBe('en');
  });
});

describe('translations', () => {
  for (const [code, table] of Object.entries(TRANSLATIONS)) {
    it(`${code} has every English key with the same placeholders`, () => {
      expect(Object.keys(table).sort()).toEqual(Object.keys(en).sort());
      for (const key of Object.keys(en)) expect(placeholders(table[key]), key).toEqual(placeholders(en[key]));
    });
  }

  it('lists every language by its own name', () => {
    expect(LANGUAGES.map((lang) => lang.code)).toEqual(['en', 'vi', 'ja', 'ko', 'zh-Hans', 'zh-Hant', 'de', 'fr']);
  });

  it('falls back to English, then to the key, and fills placeholders', () => {
    expect(translate('ja', 'nav.reels')).toBe('リール');
    expect(translate('xx', 'nav.reels')).toBe('Reels');
    expect(translate('ja', 'no.such.key')).toBe('no.such.key');
    expect(translate('en', 'nav.unread', { label: 'Messages', count: 3 })).toBe('Messages, 3 unread');
  });

  it('puts elements where each language places them', () => {
    const { container } = render(<p>{richText('A {link} B', { link: <a href="/x">L</a> })}</p>);
    expect(container.textContent).toBe('A L B');
    expect(container.querySelector('a').getAttribute('href')).toBe('/x');
  });
});

function Probe() {
  const { lang, t } = useI18n();
  return <span data-testid="probe">{lang}:{t('nav.explore')}</span>;
}

describe('language menu', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    document.documentElement.setAttribute('lang', 'en');
  });

  it('switches the app text and saves the pick, and Match my device clears it', () => {
    applyLanguage('en');
    render(<LanguageProvider><LanguageMenu /><Probe /></LanguageProvider>);
    expect(screen.getByTestId('probe').textContent).toBe('en:Explore');
    fireEvent.click(screen.getByRole('button', { name: /Language/ }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /日本語/ }));
    expect(screen.getByTestId('probe').textContent).toBe('ja:見つける');
    expect(localStorage.getItem(LANG_KEY)).toBe('ja');
    expect(document.documentElement.getAttribute('lang')).toBe('ja');
    fireEvent.click(screen.getByRole('button', { name: /言語/ }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'デバイスに合わせる' }));
    expect(localStorage.getItem(LANG_KEY)).toBeNull();
  });

  it('follows <html lang> when the VR nav bar changes it', async () => {
    applyLanguage('en');
    render(<LanguageProvider><Probe /></LanguageProvider>);
    await act(async () => {
      document.documentElement.setAttribute('lang', 'ko');
      await Promise.resolve();
    });
    expect(screen.getByTestId('probe').textContent).toBe('ko:탐색');
    expect(window.ECHO_I18N.t('vr.nav.explore', 'EXPLORE')).toBe('탐색');
  });
});
