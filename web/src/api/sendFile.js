import { api } from './client.js';

// Pieces of a file sent in parts. On a slow line one request carrying a whole
// file runs for minutes, and Cloudflare ends a request body still arriving
// after about 125 s; a piece sized to take about `aimMs` always lands in time.
export const PIECE = {
  first: 1024 * 1024,
  min: 256 * 1024,
  max: 8 * 1024 * 1024,
  aimMs: 30_000,
  // A piece cut on the way can hang with no error: give up on it well before 125 s.
  timeoutMs: 90_000,
  // Cuts in a row before the file is given up.
  tries: 4,
  // A whole-file PUT to storage with no progress for this long is given up for pieces.
  stallMs: 30_000,
};

// Files send one at a time: pieces sent side by side share one line, so each
// takes longer and may not land in time.
let lane = Promise.resolve();
function inLane(work) {
  const run = lane.then(work, work);
  lane = run.catch(() => {});
  return run;
}

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

// Sends *file* a piece at a time and returns its upload id. `onSent(bytes)`.
async function sendInParts(file, kind, onSent) {
  const { upload_id: id, part_max: partMax, put_url: putUrl } = await api.post('/api/uploads/parts', { name: file.name, size: file.size, kind });
  // With direct uploads on, the server gives a signed link to its storage, which
  // some lines reach far faster than the site (server/upload_parts.py). The whole
  // file goes there in one PUT; if that fails in any way, the pieces go to the same upload.
  if (putUrl) {
    try {
      await api.putDirect(putUrl, file, { onProgress: (share) => onSent(share * file.size), stallMs: PIECE.stallMs });
      return id;
    } catch {
      onSent(0);
    }
  }
  const most = Math.min(PIECE.max, partMax || PIECE.max);
  let offset = 0;
  let piece = PIECE.first;
  let cuts = 0;
  while (offset < file.size) {
    const size = Math.min(piece, most, file.size - offset);
    const from = offset;
    const began = Date.now();
    try {
      const { received } = await api.sendPart(`/api/uploads/parts/${id}?offset=${from}`, file.slice(from, from + size), {
        timeoutMs: PIECE.timeoutMs,
        onProgress: (share) => onSent(from + share * size),
      });
      offset = received;
      cuts = 0;
      // The next piece is what this line carries in about aimMs.
      piece = clamp(Math.round((size * PIECE.aimMs) / Math.max(Date.now() - began, 1)), PIECE.min, most);
    } catch (e) {
      const resync = e?.status === 409 && Number.isInteger(e.detail?.received);
      // A refusal (a bad file, no budget left) is final; a cut, a timeout or a server hiccup is sent again.
      if (!resync && e?.status && e.status < 500 && e.status !== 408) throw e;
      if (++cuts >= PIECE.tries) throw e;
      if (resync) offset = e.detail.received;
      else piece = Math.max(PIECE.min, Math.floor(piece / 2));
      onSent(offset);
    }
  }
  return id;
}

// While the server still converts a video after replying (server/upload_work.py),
// the page asks for the result this often (the first time sooner: most are quick).
export const POLL = { firstMs: 500, everyMs: 2000, cuts: 5 };

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The upload's metadata, once the server has finished with it.
async function settled(path, reply) {
  let meta = reply;
  let cuts = 0;
  let asked = 0;
  while (meta?.processing) {
    await pause(asked++ ? POLL.everyMs : POLL.firstMs);
    try {
      meta = await api.get(`${path}/${meta.stage_id}`);
      cuts = 0;
    } catch (e) {
      // A dropped connection is asked again; the server's own error is final.
      if (e?.status || ++cuts >= POLL.cuts) throw e;
    }
  }
  return meta;
}

// Uploads a picked file (and the other lens file of an Insta360 pair) to *path*
// and returns its metadata. A file larger than one piece goes in parts first;
// `onProgress(share)` counts every byte sent, so it reaches 1 only when the
// server has the whole file. `onKept()` when the server has taken the work on
// and lists it: from then a reloaded page finds it again.
export async function sendFile(path, files, kind, onProgress, onKept = () => {}) {
  const reply = await sendBytes(path, files, kind, onProgress);
  if (reply?.processing) onKept();
  return settled(path, reply);
}

// The metadata of an upload the server is still reading, sent before this page loaded.
export function uploadResult(path, stageId) {
  return settled(path, { stage_id: stageId, processing: true });
}

async function sendBytes(path, { file, pair }, kind, onProgress) {
  const parts = [file, pair].filter(Boolean);
  // A video's reply comes at once and the result is asked for: the server keeps
  // the work listed, so a page reloaded while it converts picks it up again.
  const defer = kind === 'video';
  if (parts.every((part) => part.size <= PIECE.first)) {
    if (!pair && !defer) return api.upload(path, file, 'file', { onProgress });
    const form = new FormData();
    form.append('file', file);
    if (pair) form.append('pair', pair);
    if (defer) form.append('defer', '1');
    return api.form(path, form, 'POST', { onProgress });
  }
  const total = parts.reduce((sum, part) => sum + part.size, 0);
  let done = 0;
  const form = await inLane(async () => {
    const fields = new FormData();
    for (const [field, idField, part] of [['file', 'upload_id', file], ['pair', 'pair_upload_id', pair]]) {
      if (!part) continue;
      if (part.size <= PIECE.first) {
        fields.append(field, part);
        continue;
      }
      const before = done;
      fields.append(idField, await sendInParts(part, kind, (sent) => onProgress((before + sent) / total)));
      done += part.size;
    }
    if (defer) fields.append('defer', '1');
    return fields;
  });
  // What is left (a small lens file) goes with the request that stages the upload.
  const rest = total - done;
  return api.form(path, form, 'POST', { onProgress: (share) => onProgress((done + share * rest) / total) });
}
