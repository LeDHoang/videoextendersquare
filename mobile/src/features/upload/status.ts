import type { LineState } from './line';
import type { UploadFile, UploadPost } from './types';
import { viewQuestion } from './view';

const MB = 1024 * 1024;

export type Status = {
  text: string;
  /** From 0 to 1 while files are being sent. */
  share: number | null;
  /** Nothing goes on until the person does something. */
  needsPerson: boolean;
};

/** Bytes of these files that the server has or that are on their way to it. */
function sentBytes(files: UploadFile[], sent: Record<string, number>): number {
  return files.reduce((sum, file) => sum + (file.phase === 'waiting' || file.phase === 'sending' ? Math.min(sent[file.key] ?? file.received, file.size) : file.size), 0);
}
const allBytes = (files: UploadFile[]) => files.reduce((sum, file) => sum + file.size, 0);
const isGoingUp = (file: UploadFile) => ['waiting', 'sending', 'claiming'].includes(file.phase);

/** How far the files are, from 0 to 1. Never all of it before the server has confirmed the last byte. Null when nothing is being sent. */
export function shareOf(files: UploadFile[], sent: Record<string, number>): number | null {
  if (!files.some(isGoingUp)) return null;
  return Math.min(0.99, sentBytes(files, sent) / allBytes(files));
}

/** Where a post stands, in a line for the person. */
export function statusOf(post: UploadPost, sent: Record<string, number>, line: LineState): Status {
  const { files, phase, live, problem } = post;
  const say = (text: string, share: number | null = null): Status => ({ text, share, needsPerson: false });
  const ask = (text: string): Status => ({ text, share: null, needsPerson: true });

  if (live === 'live') return say(post.form.visibility === 'private' ? 'Posted, for people with the link' : 'Live on ECHO');
  if (live === 'failed') return ask('ECHO could not get this video ready.');
  if (phase === 'posted') return say('Posted. ECHO is getting it ready to play.');
  if (phase === 'publishing') return say(line === 'ok' ? 'Posting' : 'Posting. Waiting for a better connection.');

  const failed = files.find((file) => file.phase === 'failed');
  if (failed) return ask(failed.problem!);
  if (files.some((file) => file.phase === 'gone')) return ask('A file is no longer on this phone. Choose it again.');
  if (problem) return ask(problem.message);
  const { render } = post;
  if (render?.phase === 'failed') return ask(render.problem!);
  if (render?.phase === 'ready') return phase === 'queued' ? say('Posting') : say('The AI version is ready. Have a look, then post it.');
  if (render) return say(line === 'offline' ? 'No connection. The AI goes on without you.' : render.share ? `${render.text}, ${Math.round(render.share * 100)}%` : render.text);

  const share = shareOf(files, sent);
  if (share !== null) {
    if (line === 'offline') return say('No connection. It goes on by itself.', share);
    if (line === 'weak') return say('The connection is weak. Still trying.', share);
    if (files.every((file) => file.phase === 'waiting')) return say('Waiting in line', share);
    const [done, total] = [sentBytes(files, sent), allBytes(files)].map((bytes) => bytes / MB);
    return say(total < 10 ? `Sending, ${done.toFixed(1)} of ${total.toFixed(1)} MB` : `Sending, ${Math.floor(done)} of ${Math.round(total)} MB`, share);
  }
  if (files.some((file) => file.phase === 'processing')) return say('ECHO is reading the file');
  if (viewQuestion(post)) return phase === 'queued' ? ask('Choose how it plays') : say('Choose how it plays');
  return say(phase === 'queued' ? 'Posting' : post.form.title.trim() ? 'Ready to post' : 'Ready. It needs a title.');
}
