import AsyncStorage from '@react-native-async-storage/async-storage';

import { api } from '@/api/client';
import type { Me } from '@/api/types';

import { installPhoneNetwork } from '../../../test/phoneNetwork';
import { WAIT } from './line';
import { File, Paths } from './phoneFiles';
import { createQueue, STORE, type Queue } from './queue';
import { PIECE } from './send';

jest.mock('expo-file-system', () => jest.requireActual('./phoneFiles'));
jest.mock('expo-network', () => ({ addNetworkStateListener: () => ({ remove() {} }), getNetworkStateAsync: async () => ({ isConnected: true }) }));

// The whole way of a large clip against a real server, over a line that cuts, stalls and loses answers. Start a server
// with SX_PASSWORD_RESET_EXPOSE_TOKEN=1 (it hands out the email tokens) and put a proxy that breaks requests in front.
//   EXPO_PUBLIC_API_ORIGIN=http://127.0.0.1:4206 ECHO_CLIP=/path/to/clip.mp4 npx jest src/features/upload/live.test.ts
// ECHO_BREAK names a command that restarts the server. It runs in the middle of the second clip.
const clip = process.env.ECHO_CLIP;
const live = process.env.EXPO_PUBLIC_API_ORIGIN && clip ? test : test.skip;

const { copyFileSync, mkdirSync, statSync } = jest.requireActual('node:fs');
const { exec } = jest.requireActual('node:child_process');
const name = `clip${Date.now().toString(36)}`;
const LIMIT = 10 * 60_000;

beforeAll(async () => {
  installPhoneNetwork();
  // The network stack of the tests does not stop a request; the phone's does.
  const send = globalThis.fetch;
  globalThis.fetch = ((url: string, init: RequestInit = {}) =>
    Promise.race([send(url, init), new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))])) as typeof fetch;
  XMLHttpRequest.prototype.abort = function () {
    this.onabort?.(undefined as never);
  };
  Object.assign(WAIT, { firstMs: 50, maxMs: 1000 });
  Object.assign(PIECE, { stallTicks: 3 });
});
afterAll(() => Paths.cache.delete());

const pick = (title: string) => {
  const copy = new File(Paths.cache, 'ImagePicker', `${title}.mp4`);
  mkdirSync(new File(Paths.cache, 'ImagePicker').path, { recursive: true });
  copyFileSync(clip, copy.path);
  return { key: title, uri: copy.uri, name: 'IMG_0001.mp4', size: statSync(copy.path).size, kind: 'video' as const, width: 1920, height: 1080 };
};
const until = async (queue: Queue, done: () => boolean) => {
  const end = Date.now() + LIMIT;
  while (!done()) {
    if (Date.now() > end) throw new Error(`Still waiting: ${JSON.stringify(queue.state())}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const share = (queue: Queue) => {
  const [file] = queue.state().posts[0].files;
  return file.received / file.size;
};

live(
  'a large clip arrives whole and is posted once, over a broken line and through a kill of the app',
  async () => {
    const password = 'correct-horse-battery';
    const { debug_token: token } = await api.post<{ debug_token: string }>('/api/auth/register', { email: `${name}@example.com`, username: name, password, display_name: 'Clip', accept_terms: true, confirm_age: true });
    const { user } = await api.post<{ user: Me }>('/api/auth/verify-email', { token });

    let queue = createQueue();
    await queue.open(user.id);
    const first = queue.add([pick('first')]);
    await queue.setForm(first, { title: 'First clip' });
    await queue.post(first);

    // The app dies in the middle: what is stored at that moment is all the next start has.
    await until(queue, () => share(queue) > 0.4);
    const stored = (await AsyncStorage.getItem(STORE + user.id))!;
    await queue.open(null);
    await AsyncStorage.setItem(STORE + user.id, stored);
    queue = createQueue();
    await queue.open(user.id);
    expect(share(queue)).toBeGreaterThan(0.3);
    await until(queue, () => queue.state().posts[0].phase === 'posted');

    // The server restarts in the middle, and forgets what it had.
    const second = queue.add([pick('second')]);
    await queue.setForm(second, { title: 'Second clip' });
    await queue.post(second);
    await until(queue, () => share(queue) > 0.5);
    if (process.env.ECHO_BREAK) exec(process.env.ECHO_BREAK);
    await until(queue, () => queue.state().posts[0].phase === 'posted');

    const { items, pending } = await api.get<{ items: { title: string }[]; pending: { title: string }[] }>(`/api/users/${name}/posts`);
    expect([...items, ...pending].map(({ title }) => title).sort()).toEqual(['First clip', 'Second clip']);
    await queue.open(null);
  },
  2 * LIMIT,
);
