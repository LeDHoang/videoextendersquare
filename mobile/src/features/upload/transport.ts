import { File, FileMode, Paths, UploadType } from 'expo-file-system';

import { API_ORIGIN } from '@/config';
import { absorb, apiHeaders, ready } from '@/session/jar';

import { cut } from './errors';
import { PIECES } from './files';
import type { LocalFile } from './types';

// The system's own upload task, not fetch: on iOS a request that is under way goes on while the app is in the
// background. It can only send whole files, so a piece is first written to a small file of its own.

export type Answer = { status: number; body: string };
export type SendOptions = { onProgress: (share: number) => void; signal: AbortSignal };

const BYTES = { 'Content-Type': 'application/octet-stream' };
// Never more of a video than this in memory.
const CHUNK = 1024 * 1024;
let pieces = 0;

async function send(file: File, url: string, headers: Record<string, string>, { onProgress, signal }: SendOptions) {
  const task = file.createUploadTask(url, {
    httpMethod: 'PUT',
    uploadType: UploadType.BINARY_CONTENT,
    sessionType: 'background',
    headers: { ...BYTES, ...headers },
    onProgress: ({ bytesSent, totalBytes }) => onProgress(totalBytes > 0 ? bytesSent / totalBytes : 0),
    signal,
  });
  try {
    return await task.uploadAsync();
  } catch {
    throw cut();
  }
}

async function copyRange(from: File, to: File, start: number, length: number): Promise<void> {
  const input = from.open(FileMode.ReadOnly);
  try {
    const output = to.open(FileMode.WriteOnly);
    try {
      input.offset = start;
      for (let left = length; left > 0; ) {
        const bytes = await input.readBytes(Math.min(CHUNK, left));
        if (!bytes.length) throw new Error('The file ended early');
        await output.writeBytes(bytes);
        left -= bytes.length;
      }
    } finally {
      output.close();
    }
  } finally {
    input.close();
  }
}

/** PUTs `length` bytes of the file, from `start`, to an API path. Any other error than an ApiError is the phone's own: an unreadable file, no space. */
export async function sendPiece(path: string, { uri }: LocalFile, start: number, length: number, options: SendOptions): Promise<Answer> {
  // A new name each time: after a cancel iOS may still be reading the last one.
  const piece = new File(Paths.cache, PIECES, `${Date.now()}-${(pieces += 1)}`);
  try {
    piece.create({ intermediates: true });
    await copyRange(new File(uri), piece, start, length);
    const sent = await ready();
    const answer = await send(piece, API_ORIGIN + path, apiHeaders('PUT', sent), options);
    const cookies = Object.keys(answer.headers).find((name) => name.toLowerCase() === 'set-cookie');
    if (cookies) absorb(answer.headers[cookies], sent);
    return answer;
  } finally {
    if (piece.exists) piece.delete();
  }
}

/** PUTs the whole file to a signed storage link. It is another host: neither our cookies nor the CSRF token go there. */
export function sendWhole(link: string, { uri }: LocalFile, options: SendOptions): Promise<Answer> {
  return send(new File(uri), link, {}, options);
}
