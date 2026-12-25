import { ApiError } from '@/api/client';
import { API_ORIGIN } from '@/config';
import { absorb, ready } from '@/session/jar';

import { current, sweep, sweepPieces } from './files';
import { Directory, File, Paths, seen } from './phoneFiles';
import { local } from './testing';
import { sendPiece, sendWhole } from './transport';

jest.mock('expo-file-system', () => jest.requireActual('./phoneFiles'));
jest.mock('@/config', () => ({ API_ORIGIN: 'http://127.0.0.1:43117' }));

const { createServer } = jest.requireActual('node:http');
const { Buffer } = jest.requireActual('node:buffer');
const { writeFileSync, mkdirSync } = jest.requireActual('node:fs');

type Got = { url: string; headers: Record<string, string>; body: Uint8Array };
const got: Got[] = [];
let answer: { status: number; headers?: object; body: string } | null;
const server = createServer(async (request: AsyncIterable<Uint8Array> & Got & { socket: { destroy: () => void } }, response: { writeHead: (status: number, headers?: object) => { end: (body: string) => void } }) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  got.push({ url: request.url, headers: request.headers, body: Buffer.concat(chunks) });
  if (answer) response.writeHead(answer.status, answer.headers).end(answer.body);
  else request.socket.destroy();
});

const SIZE = 5 * 1024 * 1024;
const bytes = Uint8Array.from({ length: SIZE }, (_, index) => (index * 7) % 251);
const folder = new Directory(Paths.cache, 'ImagePicker');
const file = local({ uri: new File(folder, 'clip.mov').uri, size: SIZE });
const options = { onProgress: jest.fn(), signal: new AbortController().signal };
const pieces = () => new Directory(Paths.cache, 'UploadPieces').list();

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(43117, '127.0.0.1', resolve));
  mkdirSync(folder.path);
  writeFileSync(new File(file.uri).path, bytes);
  absorb('echo_session=s3cret; Max-Age=1000, echo_csrf=tok3n; Max-Age=1000', await ready());
});
afterAll(() => {
  Paths.cache.delete();
  server.close();
});
beforeEach(() => {
  got.length = 0;
  answer = { status: 200, body: '{"received":1}' };
});

it('sends exactly the asked range with the session, and never holds more than 1 MiB of the file', async () => {
  const start = 1_234_567;
  const length = 3_000_001;
  await expect(sendPiece('/api/uploads/parts/u1?offset=1234567', file, start, length, options)).resolves.toMatchObject(answer!);
  expect(got[0].url).toBe('/api/uploads/parts/u1?offset=1234567');
  expect(Buffer.compare(got[0].body, bytes.subarray(start, start + length))).toBe(0);
  expect(got[0].headers).toMatchObject({ cookie: 'echo_session=s3cret; echo_csrf=tok3n', 'x-csrf-token': 'tok3n', 'content-type': 'application/octet-stream' });
  expect(options.onProgress).toHaveBeenLastCalledWith(1);
  expect(seen.largestRead).toBe(1024 * 1024);
  expect(pieces()).toEqual([]);
});

it('keeps our session out of the request to the storage', async () => {
  await sendWhole(`${API_ORIGIN}/bucket/key?signature`, file, options);
  expect(got[0].body).toHaveLength(SIZE);
  expect(got[0].headers).not.toHaveProperty('cookie');
  expect(got[0].headers).not.toHaveProperty('x-csrf-token');
});

it('reports a lost connection as one, and cleans up', async () => {
  answer = null;
  await expect(sendPiece('/x', file, 0, 10, options)).rejects.toMatchObject({ name: 'ApiError', status: 0 });
  expect(pieces()).toEqual([]);
});

it('does not take a problem of the phone for a lost connection', async () => {
  await expect(sendPiece('/x', local({ uri: `${folder.uri}/gone.mov` }), 0, 10, options)).rejects.not.toBeInstanceOf(ApiError);
  await expect(sendPiece('/x', file, SIZE - 5, 10, options)).rejects.toThrow('ended early');
  expect(got).toEqual([]);
  expect(pieces()).toEqual([]);
});

it('takes over a cookie that comes with the answer', async () => {
  answer = { status: 200, headers: { 'Set-Cookie': 'echo_csrf=newer; Max-Age=1000' }, body: '{"received":1}' };
  await sendPiece('/x', file, 0, 10, options);
  expect((await ready()).echo_csrf?.value).toBe('newer');
});

describe('files left behind', () => {
  it('finds a copy again when the app has moved, as after an update on iOS', () => {
    const old = 'file:///var/mobile/Containers/Data/Application/OLD/Library/Caches/ImagePicker/clip.mov';
    expect(current(old)).toBe(file.uri);
    expect(current('content://media/1')).toBe('content://media/1');
  });

  it('deletes copies and pieces that no post names', () => {
    for (const path of ['ImagePicker/old.mov', 'DocumentPicker/A1.insv', 'DocumentPicker/B2.mp4', 'UploadPieces/1-1']) new File(Paths.cache, path).create();
    const kept = new File(Paths.cache, 'DocumentPicker/A1.insv');
    sweepPieces();
    sweep([file.uri.replace('file:///', 'file:///private/'), kept.uri]);
    expect(folder.list().map(({ name }) => name)).toEqual(['clip.mov']);
    expect(new Directory(Paths.cache, 'DocumentPicker').list().map(({ name }) => name)).toEqual(['A1.insv']);
    expect(new Directory(Paths.cache, 'UploadPieces').exists).toBe(false);
  });
});
