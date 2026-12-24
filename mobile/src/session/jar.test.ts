const SESSION = 'echo_session=s1; Max-Age=2592000; Path=/, echo_csrf=c1; Max-Age=2592000; Path=/';
const SIGNED_OUT = 'echo_session=""; Max-Age=0; Path=/, echo_csrf=""; Max-Age=0; Path=/';

type Jar = typeof import('@/session/jar');
type Store = jest.Mocked<typeof import('expo-secure-store')>;

/** Starts the app again: the memory is gone, the Keychain stays. */
async function start({ installed = true } = {}): Promise<{ jar: Jar; store: Store }> {
  jest.resetModules();
  const storage = jest.requireMock('@react-native-async-storage/async-storage');
  if (installed) await storage.setItem('echo.installed', '1');
  return { jar: jest.requireActual('@/session/jar'), store: jest.requireMock('expo-secure-store') };
}

/** An answer to a request that is sent now. */
async function answer(jar: Jar, header: string) {
  jar.absorb(header, await jar.ready());
}

const cookie = async (jar: Jar) => jar.apiHeaders('GET', await jar.ready()).Cookie;
const written = () => new Promise((resolve) => setTimeout(resolve));

beforeEach(async () => {
  await start({ installed: false }).then(({ jar }) => jar.ready());
});
afterEach(() => jest.useRealTimers());

test('sends what it received, with the CSRF token on writes', async () => {
  const { jar } = await start();
  await answer(jar, `${SESSION}, echo_anon=a.b; Max-Age=60`);
  const sent = await jar.ready();
  expect(jar.apiHeaders('GET', sent)).toEqual({ Cookie: 'echo_session=s1; echo_csrf=c1; echo_anon=a.b' });
  expect(jar.apiHeaders('PUT', sent)['X-CSRF-Token']).toBe('c1');
});

test('a restart keeps the session, visitor and device, but not the 15 second pin', async () => {
  const first = await start();
  await answer(first.jar, `${SESSION}, echo_anon=a.b; Max-Age=60, sx_device=d.e; Max-Age=60, echo_fresh=1; Max-Age=15`);
  expect(await cookie(first.jar)).toContain('echo_fresh=1');
  await written();

  const { jar } = await start();
  expect(await jar.hasSession()).toBe(true);
  expect(await cookie(jar)).toBe('echo_session=s1; echo_csrf=c1; echo_anon=a.b; sx_device=d.e');
});

test('signing out removes the session for good and keeps the visitor', async () => {
  const first = await start();
  await answer(first.jar, `${SESSION}, echo_anon=a.b; Max-Age=60`);
  await answer(first.jar, SIGNED_OUT);
  expect(await cookie(first.jar)).toBe('echo_anon=a.b');
  await written();
  expect(await cookie((await start()).jar)).toBe('echo_anon=a.b');
});

test('an expired session is not sent, and never half of one', async () => {
  const { jar } = await start();
  await answer(jar, 'echo_session=s1; Max-Age=60, echo_csrf=c1; Max-Age=30');
  jest.useFakeTimers({ now: Date.now() + 40_000 });
  expect(await cookie(jar)).toBeUndefined();
});

test('a late answer to an old request does not touch a newer session', async () => {
  const { jar } = await start();
  await answer(jar, SESSION);
  const old = await jar.ready();
  expect(jar.dropSession(old)).toBe(true);
  await answer(jar, 'echo_session=s2; Max-Age=60, echo_csrf=c2; Max-Age=60');

  jar.absorb(SIGNED_OUT, old);
  expect(jar.dropSession(old)).toBe(false);
  expect(await cookie(jar)).toBe('echo_session=s2; echo_csrf=c2');
});

test('two requests that both get a visitor cookie leave one', async () => {
  const { jar } = await start();
  const sent = await jar.ready();
  jar.absorb('echo_anon=first.x; Max-Age=60', sent);
  jar.absorb('echo_anon=second.y; Max-Age=60', sent);
  expect(await cookie(jar)).toBe('echo_anon=first.x');
});

test('a new installation does not inherit the Keychain of the last one', async () => {
  const first = await start();
  await answer(first.jar, `${SESSION}, sx_device=d.e; Max-Age=60`);
  await written();

  const { jar } = await start({ installed: false });
  expect(await cookie(jar)).toBeUndefined();
  expect(await cookie((await start()).jar)).toBeUndefined();
});

test('a store that cannot be read is left alone', async () => {
  const first = await start();
  await answer(first.jar, SESSION);
  await written();

  const locked = await start();
  locked.store.getItemAsync.mockRejectedValue(new Error('User interaction is not allowed.'));
  expect(await locked.jar.hasSession()).toBe(false);
  await answer(locked.jar, 'echo_anon=a.b; Max-Age=60');
  await written();
  locked.store.getItemAsync.mockReset();

  expect(await cookie((await start()).jar)).toBe('echo_session=s1; echo_csrf=c1; echo_anon=a.b');
});

test('images and videos get the cookies for the API only', async () => {
  const { jar } = await start();
  await answer(jar, SESSION);
  expect(jar.mediaHeaders('https://echomultiverse.com/api/image/staged/1')).toEqual({ Cookie: 'echo_session=s1; echo_csrf=c1' });
  for (const other of ['https://media.echomultiverse.com/a.mp4', 'https://echomultiverse.com.example.org/a', 'file:///a.jpg', null]) {
    expect(jar.mediaHeaders(other)).toEqual({});
  }
});
