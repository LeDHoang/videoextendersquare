import { useImperativeHandle, useRef, useState } from 'react';
import { StyleSheet } from 'react-native';
import { WebView } from 'react-native-webview';
import { API_ORIGIN } from '@/config';
import { lookPage } from './page';
import type { LookViewProps } from './types';

/**
 * The look-around page in a web view. The page ships with the app; its base URL makes it a page of the site,
 * the only origin whose pages may read the media bucket's files into WebGL (docs/deploy-runbook.md, bucket CORS).
 */
export function LookView({ ref, media, start, muted, paused, still, onMessage, onGone }: LookViewProps) {
  const webView = useRef<WebView<object>>(null);
  // The page's starting point. Later changes go to it as messages: a new `source` would load it again.
  const [source] = useState(() => ({ html: lookPage({ ...media, start, muted, paused, still }), baseUrl: API_ORIGIN }));
  useImperativeHandle(ref, () => ({ send: (command) => webView.current?.postMessage(JSON.stringify(command)) }), []);

  return (
    <WebView<object>
      ref={webView}
      source={source}
      style={styles.page}
      onMessage={(event) => onMessage(JSON.parse(event.nativeEvent.data))}
      onContentProcessDidTerminate={onGone}
      onRenderProcessGone={onGone}
      // Nothing in the page leads anywhere else.
      onShouldStartLoadWithRequest={({ url }) => url === 'about:blank' || url.replace(/\/$/, '') === API_ORIGIN}
      allowsInlineMediaPlayback
      mediaPlaybackRequiresUserAction={false}
      allowsAirPlayForMediaPlayback={false}
      automaticallyAdjustContentInsets={false}
      contentInsetAdjustmentBehavior="never"
      scrollEnabled={false}
      bounces={false}
      overScrollMode="never"
      setBuiltInZoomControls={false}
      setSupportMultipleWindows={false}
    />
  );
}

const styles = StyleSheet.create({ page: { flex: 1, backgroundColor: '#000' } });
