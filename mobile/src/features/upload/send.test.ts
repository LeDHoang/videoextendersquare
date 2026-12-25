import { AppState } from 'react-native';

import { ApiError, api } from '@/api/client';

import { FileGone, cut } from './errors';
import { WAIT, line, watchLine } from './line';
import { PIECE, sendFile } from './send';
import { local } from './testing';
import * as transport from './transport';
import type { SendOptions } from './transport';

let mockPhone = { exists: true, size: 0 };
let mockNetwork: (state: { isConnected: boolean }) => void = () => {};
jest.mock('./transport');
jest.mock('./files', () => ({ exists: () => mockPhone.exists, sizeOf: () => mockPhone.size }));
jest.mock('expo-network', () => ({
  addNetworkStateListener: (listener: typeof mockNetwork) => {
    mockNetwork = listener;
    return { remove() {} };
  },
  getNetworkStateAsync: async () => ({ isConnected: true }),
}));

const MB = 1024 * 1024;
const sendPiece = jest.mocked(transport.sendPiece);
const sendWhole = jest.mocked(transport.sendWhole);
const post = jest.spyOn(api, 'post');
const put = jest.spyOn(api, 'put');

/** The server: how much it holds. */
let held = 0;
const arrive = async (_path: string, _file: unknown, start: number, length: number, { onProgress }: SendOptions) => {
  onProgress(0.5);
  onProgress(1);
  held = start + length;
  return { status: 200, body: JSON.stringify({ received: held }) };
};
/** What each piece sent: [upload id, offset, size]. */
const pieces = () => sendPiece.mock.calls.map(([path, , start, length]) => [path.match(/parts\/(\w+)\?/)![1], start, length]);

const stop = new AbortController();
const sent: number[] = [];
const hooks = { signal: stop.signal, onOpen: jest.fn(async () => {}), onReceived: jest.fn(), onSent: (bytes: number) => void sent.push(bytes) };
const start = (size: number, resume: string | null = null) => {
  mockPhone = { exists: true, size };
  return sendFile(local({ size }), 'big.mov', resume, hooks);
};

let unwatch = () => {};
beforeEach(() => {
  jest.useFakeTimers();
  unwatch = watchLine();
  held = 0;
  sent.length = 0;
  post.mockResolvedValue({ upload_id: 'u1', part_max: 16 * MB });
  put.mockImplementation(async () => {
    throw new ApiError('gap', 409, undefined, null, { message: 'gap', received: held });
  });
  sendPiece.mockReset().mockImplementation(arrive);
});
afterEach(() => {
  mockNetwork({ isConnected: true });
  unwatch();
  jest.useRealTimers();
  jest.clearAllMocks();
  sendWhole.mockReset();
});

/** Lets time pass until the work is done. */
async function finish<T>(work: Promise<T>): Promise<T> {
  let settled = false;
  work.then(() => (settled = true), () => (settled = true));
  for (let second = 0; !settled && second < 3600; second += 1) await jest.advanceTimersByTimeAsync(1000);
  return work;
}

it('sends a file a piece at a time, and larger pieces as the line allows', async () => {
  await expect(finish(start(3 * MB + 5))).resolves.toBe('u1');
  expect(post).toHaveBeenCalledWith('/api/uploads/parts', { name: 'big.mov', size: 3 * MB + 5, kind: 'video' }, expect.anything());
  expect(hooks.onOpen).toHaveBeenCalledWith('u1');
  expect(pieces()).toEqual([['u1', 0, PIECE.first], ['u1', PIECE.first, 2 * MB + 5]]);
  expect(sent.at(-1)).toBe(3 * MB + 5);
  expect(sent).toEqual([...sent].sort((a, b) => a - b));
});

it('goes on where the server stands after a restart of the app', async () => {
  held = 2 * MB;
  await expect(finish(start(3 * MB, 'u7'))).resolves.toBe('u7');
  expect(post).not.toHaveBeenCalled();
  expect(put.mock.calls[0][0]).toBe(`/api/uploads/parts/u7?offset=${3 * MB}`);
  expect(put.mock.calls[0][1]).toHaveLength(0);
  expect(pieces()).toEqual([['u7', 2 * MB, MB]]);
});

it('asks the server where it stands after a cut, and goes on with a smaller piece', async () => {
  sendPiece.mockImplementationOnce(async () => {
    // The piece arrived, but its answer was lost.
    held = MB;
    throw cut();
  });
  await finish(start(2 * MB));
  expect(pieces()).toEqual([['u1', 0, PIECE.first], ['u1', MB, PIECE.first / 2], ['u1', 1.5 * MB, PIECE.first / 2]]);
});

it('goes on at the byte a 409 names', async () => {
  sendPiece.mockResolvedValueOnce({ status: 409, body: JSON.stringify({ detail: { message: 'gap', received: 4096 } }) });
  await finish(start(2 * MB));
  expect(pieces()[1][1]).toBe(4096);
  expect(put).not.toHaveBeenCalled();
});

it('never gives up on a bad line, and says that it is weak', async () => {
  let failures = 40;
  let before: string | null = null;
  sendPiece.mockImplementation(async (...args) => {
    if (failures-- > 0) throw cut();
    before ??= line.state();
    return arrive(...args);
  });
  await expect(finish(start(MB))).resolves.toBe('u1');
  expect(before).toBe('weak');
  expect(line.state()).toBe('ok');
  expect(Math.min(...pieces().map(([, , size]) => Number(size)))).toBe(PIECE.min);
});

it('waits while the phone is offline, however long that is, and goes on at once when it is back', async () => {
  sendPiece.mockImplementationOnce(async () => {
    mockNetwork({ isConnected: false });
    throw cut();
  });
  const work = start(2 * MB);
  await jest.advanceTimersByTimeAsync(8 * 3600_000);
  expect(line.state()).toBe('offline');
  expect(sendPiece).toHaveBeenCalledTimes(1);
  mockNetwork({ isConnected: true });
  await expect(finish(work)).resolves.toBe('u1');
});

it('waits while the app is away', async () => {
  const active = AppState.currentState;
  AppState.currentState = 'background';
  sendPiece.mockRejectedValueOnce(cut());
  const work = start(MB);
  await jest.advanceTimersByTimeAsync(3600_000);
  expect(sendPiece).toHaveBeenCalledTimes(1);
  AppState.currentState = active;
  jest.mocked(AppState.addEventListener).mock.calls.at(-1)![1]('active');
  await expect(finish(work)).resolves.toBe('u1');
});

it('gives up on a piece that stands still, not on one that moves slowly', async () => {
  sendPiece.mockImplementationOnce((_path, _file, _start, _length, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(cut()))));
  const work = start(MB);
  await jest.advanceTimersByTimeAsync((PIECE.stallTicks - 1) * 1000);
  expect(sendPiece).toHaveBeenCalledTimes(1);
  await finish(work);
  expect(pieces()).toEqual([['u1', 0, MB], ['u1', 0, MB / 2], ['u1', MB / 2, MB / 2]]);

  sendPiece.mockClear();
  sendPiece.mockImplementationOnce(async (...args) => {
    for (let second = 0; second < 80; second += 1) {
      args[4].onProgress(second / 80);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return arrive(...args);
  });
  await finish(start(MB));
  expect(sendPiece).toHaveBeenCalledTimes(1);
});

it('stops at once on a refusal, and on an upload the server does not know', async () => {
  sendPiece.mockResolvedValueOnce({ status: 400, body: '{"detail":"This piece runs past the size given at the start"}' });
  await expect(finish(start(MB))).rejects.toMatchObject({ status: 400, message: expect.stringContaining('runs past') });
  sendPiece.mockResolvedValueOnce({ status: 404, body: '{"detail":"No such upload"}' });
  await expect(finish(start(MB))).rejects.toMatchObject({ status: 404 });
  expect(sendPiece).toHaveBeenCalledTimes(2);
});

it('leaves a lost session to the client, which signs the person out', async () => {
  sendPiece.mockResolvedValueOnce({ status: 401, body: '{"detail":{"code":"AUTH_REQUIRED","message":"Sign in to continue."}}' });
  put.mockRejectedValueOnce(new ApiError('Sign in to continue.', 401, 'AUTH_REQUIRED'));
  await expect(finish(start(MB))).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(put).toHaveBeenCalledTimes(1);
});

it('says when the picked file is gone, and does not repeat a problem of the phone', async () => {
  sendPiece.mockImplementationOnce(async () => {
    mockPhone.exists = false;
    throw new Error('no such file');
  });
  await expect(finish(start(MB))).rejects.toThrow(FileGone);
  sendPiece.mockRejectedValueOnce(new Error('no space left'));
  await expect(finish(start(MB))).rejects.toThrow('no space left');
  expect(sendPiece).toHaveBeenCalledTimes(2);
});

it('stops when it is cancelled, also while it waits', async () => {
  const own = new AbortController();
  sendPiece.mockRejectedValue(cut());
  mockPhone = { exists: true, size: MB };
  const work = sendFile(local({ size: MB }), 'a.mov', null, { ...hooks, signal: own.signal });
  work.catch(() => {});
  await jest.advanceTimersByTimeAsync(10_000);
  own.abort(new Error('stopped'));
  await expect(work).rejects.toThrow('stopped');
});

describe('a link to the storage', () => {
  beforeEach(() => post.mockResolvedValue({ upload_id: 'u1', part_max: 16 * MB, put_url: 'https://store.test/u1?sig' }));

  it('takes the whole file', async () => {
    sendWhole.mockResolvedValueOnce({ status: 200, body: '' });
    await finish(start(20 * MB));
    expect(sendWhole.mock.calls[0][0]).toBe('https://store.test/u1?sig');
    expect(sendPiece).not.toHaveBeenCalled();
  });

  it.each([['is cut', () => Promise.reject(cut())], ['is refused', async () => ({ status: 403, body: '<xml/>' })]])('sends pieces to the same upload when it %s', async (_name, fail) => {
    sendWhole.mockImplementationOnce(fail);
    await finish(start(MB));
    expect(post).toHaveBeenCalledTimes(1);
    expect(pieces()).toEqual([['u1', 0, MB]]);
  });
});

it('waits longer each time, up to half a minute', async () => {
  const times: number[] = [];
  sendPiece.mockImplementation(async () => {
    times.push(Date.now());
    throw cut();
  });
  const own = new AbortController();
  mockPhone = { exists: true, size: MB };
  sendFile(local({ size: MB }), 'a.mov', null, { ...hooks, signal: own.signal }).catch(() => {});
  await jest.advanceTimersByTimeAsync(200_000);
  own.abort();
  const gaps = times.slice(1).map((time, index) => time - times[index]);
  expect(gaps.slice(0, 6)).toEqual([1000, 2000, 4000, 8000, 16_000, WAIT.maxMs]);
});
