import AsyncStorage from '@react-native-async-storage/async-storage';
import { createContext, use, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Appearance, useColorScheme } from 'react-native';
import { font, motion, palette, radius, shadow, space, type, type Scheme } from './tokens';

export { font, fontFiles, motion, radius, space, type, type ColorName, type Palette, type Scheme, type TypeVariant } from './tokens';

export type ThemePreference = 'system' | 'light' | 'dark';

const PREFERENCE_KEY = 'sx.theme';

function themeFor(scheme: Scheme) {
  return { scheme, color: palette[scheme], shadow: shadow[scheme], space, radius, font, type, motion };
}
const themes = { light: themeFor('light'), dark: themeFor('dark') };

export type Theme = (typeof themes)[Scheme];

const ThemeContext = createContext<Theme>(themes.light);
/** The app's own theme, which a DarkIsland does not change: sheets and dialogs opened from the player use it. */
const AppThemeContext = createContext<Theme>(themes.light);
const PreferenceContext = createContext<[ThemePreference, (next: ThemePreference) => void]>(['system', () => {}]);

/** Light, dark or whatever the phone is set to. Renders nothing until the saved choice is read, so the wrong one never flashes. */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState<ThemePreference | null>(null);
  const system = useColorScheme() === 'dark' ? 'dark' : 'light';
  const scheme = preference === 'light' || preference === 'dark' ? preference : system;

  useEffect(() => {
    AsyncStorage.getItem(PREFERENCE_KEY)
      .catch(() => null)
      .then((saved) => setPreference(saved === 'light' || saved === 'dark' ? saved : 'system'));
  }, []);

  // Alerts, the keyboard and the share sheet are drawn by the system: they follow this.
  useEffect(() => {
    if (preference) Appearance.setColorScheme?.(preference === 'system' ? 'unspecified' : preference);
  }, [preference]);

  const choose = useCallback((next: ThemePreference) => {
    setPreference(next);
    // Storage can be full or blocked; the choice then lasts until the app closes.
    AsyncStorage.setItem(PREFERENCE_KEY, next).catch(() => {});
  }, []);
  const preferenceValue = useMemo<[ThemePreference, typeof choose]>(() => [preference ?? 'system', choose], [preference, choose]);

  if (!preference) return null;
  return (
    <PreferenceContext value={preferenceValue}>
      <AppThemeContext value={themes[scheme]}>
        <ThemeContext value={themes[scheme]}>{children}</ThemeContext>
      </AppThemeContext>
    </PreferenceContext>
  );
}

export function useTheme(): Theme {
  return use(ThemeContext);
}

export function useThemePreference() {
  return use(PreferenceContext);
}

/** Forces the dark palette on what is inside: the reels player is a screening room in both themes. */
export function DarkIsland({ children }: { children: ReactNode }) {
  return <ThemeContext value={themes.dark}>{children}</ThemeContext>;
}

/** Back to the app's own theme inside a DarkIsland: a panel over the player prints on paper when the app is light. */
export function AppTheme({ children }: { children: ReactNode }) {
  return <ThemeContext value={use(AppThemeContext)}>{children}</ThemeContext>;
}
