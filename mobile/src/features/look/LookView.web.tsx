import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { lookPage } from './page';
import type { LookViewProps } from './types';

/** The look-around page in a frame: how the web simulation shows it. */
export function LookView({ ref, media, start, muted, paused, still, onMessage }: LookViewProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [html] = useState(() => lookPage({ ...media, start, muted, paused, still }));
  useImperativeHandle(ref, () => ({ send: (command) => frame.current?.contentWindow?.postMessage(JSON.stringify(command), '*') }), []);
  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (event.source === frame.current?.contentWindow) onMessage(JSON.parse(event.data));
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [onMessage]);

  return <iframe ref={frame} srcDoc={html} title="Look around" allow="autoplay" style={{ flex: 1, border: 0 }} />;
}
