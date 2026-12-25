import * as WebBrowser from 'expo-web-browser';

import { parseLink } from '@/lib/links';

/** A link the phone opened the app with. Null keeps the screen that is open. */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string | null {
  const target = parseLink(path);
  if (target?.kind === 'app') return target.path;
  if (target?.kind === 'browser') WebBrowser.openBrowserAsync(target.url).catch(() => {});
  return initial ? '/' : null;
}
