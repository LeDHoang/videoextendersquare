import { useEffect, useRef, useState } from 'react';

import { BOT_HEIGHT, botPage, type BotPageProps } from './botPage';

/** The same page in a frame, for the web simulation. */
export function BotFrame({ onAnswer, ...page }: BotPageProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [html] = useState(() => botPage(page));
  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (event.source === frame.current?.contentWindow) onAnswer(JSON.parse(event.data));
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [onAnswer]);
  return <iframe ref={frame} srcDoc={html} title="Bot check" style={{ height: BOT_HEIGHT, border: 0, width: '100%' }} />;
}
