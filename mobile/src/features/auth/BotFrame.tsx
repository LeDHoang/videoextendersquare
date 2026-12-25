import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { WebView } from 'react-native-webview';

import { API_ORIGIN } from '@/config';
import { BOT_HEIGHT, botPage, type BotPageProps } from './botPage';

/** The bot check in a web view. Its base URL makes it a page of the site, the only host the site key works on. */
export function BotFrame({ onAnswer, ...page }: BotPageProps) {
  const [source] = useState(() => ({ html: botPage(page), baseUrl: API_ORIGIN }));
  return (
    <WebView<object>
      source={source}
      style={{ height: BOT_HEIGHT, flex: 0, backgroundColor: 'transparent' }}
      onMessage={(event) => onAnswer(JSON.parse(event.nativeEvent.data))}
      onError={() => onAnswer({ token: null })}
      // The widget's own frames load here; its Privacy and Help links open in the browser.
      onShouldStartLoadWithRequest={({ url, isTopFrame }) => {
        if (isTopFrame === false || url === 'about:blank' || url.replace(/\/$/, '') === API_ORIGIN) return true;
        if (url.startsWith('https://')) WebBrowser.openBrowserAsync(url).catch(() => {});
        return false;
      }}
      scrollEnabled={false}
      setSupportMultipleWindows={false}
    />
  );
}
