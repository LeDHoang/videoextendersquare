/** What the page answers: a token, '' when it ran out or failed, or null when the check could not load. */
export type BotAnswer = { token: string | null };
export type BotPageProps = { siteKey: string; action: string; scheme: 'light' | 'dark'; onAnswer: (answer: BotAnswer) => void };

/** The height of Cloudflare's widget. */
export const BOT_HEIGHT = 65;

/** Cloudflare Turnstile alone on a page. `action` names the form: the server takes a token only for its own form. */
export function botPage({ siteKey, action, scheme }: Omit<BotPageProps, 'onAnswer'>): string {
  const options = JSON.stringify({ sitekey: siteKey, action, theme: scheme, size: 'flexible' }).replace(/</g, '\\u003c');
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="${scheme}">
<style>html, body { margin: 0; background: transparent; overflow: hidden }</style>
<div id="check"></div>
<script>
  const answer = (token) => (window.ReactNativeWebView || { postMessage: (text) => parent.postMessage(text, '*') }).postMessage(JSON.stringify({ token }));
  const start = () => turnstile.render('#check', { ...${options}, callback: answer, 'expired-callback': () => answer(''), 'error-callback': () => answer('') });
</script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=start" async onerror="answer(null)"></script>`;
}
