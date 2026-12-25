import { api, type ApiError } from '@/api/client';

import { FileGone, cut, isCut, refusal } from './errors';
import { exists, sizeOf } from './files';
import { afterCut, moved, steady } from './line';
import { sendPiece, sendWhole, type Answer, type SendOptions } from './transport';
import type { LocalFile } from './types';

// Ported from web/src/api/sendFile.js, with what a phone needs: going on after a restart of the app, and no limit on
// waiting for a connection.

/** A piece that takes about `aimMs` lands before Cloudflare ends the request, which is after about 125 s. */
export const PIECE = {
  first: 1024 * 1024,
  min: 256 * 1024,
  max: 8 * 1024 * 1024,
  aimMs: 30_000,
  /** Given up on after this many seconds in all, or without a byte moving. */
  limitTicks: 90,
  stallTicks: 30,
};

type Hooks = {
  signal: AbortSignal;
  /** The server opened the upload: from now on it can be resumed. */
  onOpen: (uploadId: string) => Promise<void>;
  /** Bytes the server confirmed. */
  onReceived: (bytes: number) => void;
  /** Bytes on their way, for the progress. */
  onSent: (bytes: number) => void;
};

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/**
 * Runs one request and gives up on it when no byte moves. It counts ticks, not the time: while a phone sleeps no tick
 * comes, and the system may well be sending.
 */
async function watched(run: (options: SendOptions) => Promise<Answer>, limit: number, { signal, onShare }: { signal: AbortSignal; onShare: (share: number) => void }): Promise<Answer> {
  const stop = new AbortController();
  let ticks = 0;
  let still = 0;
  const clock = setInterval(() => {
    ticks += 1;
    still += 1;
    if (still >= PIECE.stallTicks || ticks >= limit) stop.abort();
  }, 1000);
  const onProgress = (share: number) => {
    still = 0;
    onShare(share);
  };
  try {
    signal.throwIfAborted();
    return await run({ signal: AbortSignal.any([signal, stop.signal]), onProgress });
  } catch (error) {
    throw stop.signal.aborted && !signal.aborted ? cut() : error;
  } finally {
    clearInterval(clock);
  }
}

const received = (error: unknown): number | null => {
  const { status, detail } = error as ApiError;
  const bytes = status === 409 ? (detail as { received?: number } | null)?.received : null;
  return Number.isInteger(bytes) ? bytes! : null;
};

/** How much of the file the server holds: a piece without bytes, at the end of the file, is answered with that. */
export function askReceived(uploadId: string, size: number, signal: AbortSignal): Promise<number> {
  return steady(async () => {
    // The client sets no time limit on bytes.
    const limited = AbortSignal.any([signal, AbortSignal.timeout(PIECE.stallTicks * 1000)]);
    try {
      const answer = await api.put<{ received: number }>(`/api/uploads/parts/${uploadId}?offset=${size}`, new Uint8Array(0), { signal: limited });
      return answer.received;
    } catch (error) {
      const held = received(error);
      if (held !== null) return held;
      throw limited.aborted && !signal.aborted ? cut() : error;
    }
  }, signal, true);
}

/** Sends the file, or the rest of it, and returns its upload id. Throws the server's refusal; a 404 means the upload is lost. */
export async function sendFile(file: LocalFile, name: string, resume: string | null, hooks: Hooks): Promise<string> {
  const { signal, onOpen, onReceived, onSent } = hooks;
  const { size, kind } = file;
  let id = resume;
  let offset = 0;
  const reached = (bytes: number) => {
    offset = bytes;
    onReceived(bytes);
  };

  if (id) reached(await askReceived(id, size, signal));
  else {
    const opened = await steady(() => api.post<{ upload_id: string; put_url?: string }>('/api/uploads/parts', { name, size, kind }, { signal }), signal);
    id = opened.upload_id;
    await onOpen(id);
    // A link to the server's storage: the whole file in one request, which iOS finishes also while the phone is locked.
    // It is a credential, so it is never saved. When it fails in any way, the pieces go to the same upload.
    if (opened.put_url) {
      const link = opened.put_url;
      const answer = await watched((options) => sendWhole(link, file, options), Infinity, { signal, onShare: (share) => onSent(share * size) }).catch(() => null);
      signal.throwIfAborted();
      if (answer && answer.status < 300) return id;
      onSent(0);
    }
  }

  let piece = PIECE.first;
  let cuts = 0;
  while (offset < size) {
    signal.throwIfAborted();
    const from = offset;
    const length = Math.min(piece, size - from);
    const began = Date.now();
    try {
      const path = `/api/uploads/parts/${id}?offset=${from}`;
      const { status, body } = await watched((options) => sendPiece(path, file, from, length, options), PIECE.limitTicks, { signal, onShare: (share) => onSent(from + share * length) });
      if (status !== 200) throw refusal(status, body);
      reached(JSON.parse(body).received);
      moved();
      cuts = 0;
      // The next piece is what this line carries in about aimMs.
      piece = clamp(Math.round((length * PIECE.aimMs) / Math.max(Date.now() - began, 1)), PIECE.min, PIECE.max);
    } catch (error) {
      signal.throwIfAborted();
      if (!exists(file.uri) || sizeOf(file.uri) !== size) throw new FileGone();
      const held = received(error);
      // 401 and 403 go through the client below, which knows what they mean for the session.
      const status = (error as ApiError).status;
      if (held === null && !isCut(error) && status !== 500 && status !== 401 && status !== 403) throw error;
      onSent(from);
      if (held === null) {
        piece = Math.max(PIECE.min, Math.floor(piece / 2));
        cuts = (await afterCut(cuts + 1, signal)) ? 0 : cuts + 1;
      }
      reached(held ?? (await askReceived(id, size, signal)));
    }
  }
  return id;
}
