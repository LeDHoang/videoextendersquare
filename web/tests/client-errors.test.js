import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../ui/assets/client_errors.js', import.meta.url), 'utf8');

function page() {
  const listeners = {};
  const posts = [];
  const context = {
    location: { pathname: '/reels', search: '?q=secret' },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    fetch: (url, options) => {
      posts.push({ url, options, body: JSON.parse(options.body) });
      return Promise.reject(new TypeError('Failed to fetch'));
    },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(source, context);
  return { context, listeners, posts };
}

const failure = (message = 'boom') => Object.assign(new TypeError(message), { stack: 'TypeError: ' + message + '\n at f' });

test('an uncaught error is posted without the query string, and with the cookies that Cloudflare Access on SIT needs', () => {
  const { listeners, posts } = page();
  listeners.error({ error: failure(), message: 'Uncaught TypeError: boom', filename: 'https://x/a.js', lineno: 3, colno: 4 });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/api/client-errors');
  assert.equal(posts[0].options.credentials, 'same-origin');
  assert.equal(posts[0].options.keepalive, true);
  assert.deepEqual(posts[0].body, {
    type: 'TypeError', message: 'boom', stack: 'TypeError: boom\n at f', page: '/reels',
    file: 'https://x/a.js', line: 3, column: 4, handled: false,
  });
});

test('a rejected promise and an error our code caught are posted', () => {
  const { context, listeners, posts } = page();
  listeners.unhandledrejection({ reason: failure('async') });
  context.__echoReportError(failure('caught'));
  assert.deepEqual(posts.map((p) => [p.body.message, p.body.handled]), [['async', false], ['caught', true]]);
});

test('an error on every frame is posted once, and a page posts five at most', () => {
  const { listeners, posts } = page();
  for (let i = 0; i < 100; i += 1) listeners.error({ error: failure() });
  assert.equal(posts.length, 1);
  for (let i = 0; i < 100; i += 1) listeners.error({ error: failure('n' + i) });
  assert.equal(posts.length, 5);
});

test('the reporter never throws, whatever was thrown', () => {
  const { listeners, posts } = page();
  const hostile = { get stack() { throw new Error('no'); } };
  for (const reason of [undefined, null, 'text', 7, {}, hostile]) listeners.unhandledrejection({ reason });
  listeners.error({ error: failure('x'.repeat(99999)) });
  assert.ok(posts.at(-1).body.message.length <= 500);
});
