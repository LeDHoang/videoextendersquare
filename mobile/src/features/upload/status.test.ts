import { stage, uploadFile, uploadPost } from './testing';
import { shareOf, statusOf } from './status';

const MB = 1024 * 1024;
const big = (over = {}) => uploadFile({ size: 40 * MB, phase: 'sending', ...over });

it('counts what is on its way, and does not say it is all there before the server has', () => {
  expect(shareOf([big()], { f1: 10 * MB })).toBe(0.25);
  expect(shareOf([big()], { f1: 40 * MB })).toBe(0.99);
  expect(shareOf([big({ key: 'a', phase: 'ready' }), big({ key: 'b', phase: 'waiting' })], {})).toBe(0.5);
  expect(shareOf([big({ phase: 'ready' })], {})).toBeNull();
});

it('tells the truth about the line', () => {
  const post = uploadPost({ files: [big()] });
  expect(statusOf(post, { f1: 10 * MB }, 'ok')).toEqual({ text: 'Sending, 10 of 40 MB', share: 0.25, needsPerson: false });
  expect(statusOf(post, {}, 'offline').text).toMatch(/No connection/);
  expect(statusOf(post, {}, 'weak').text).toMatch(/Still trying/);
});

it('asks for the person only when nothing goes on without them', () => {
  const guess = uploadFile({ phase: 'ready', result: stage({ width: 2000, height: 1000, stereo: { candidate: 'sbs', detected: false, method: null } }) });
  const asks = (over: Parameters<typeof uploadPost>[0]) => statusOf(uploadPost(over), {}, 'ok').needsPerson;
  expect(asks({ files: [guess], phase: 'queued' })).toBe(true);
  expect(asks({ files: [guess], phase: 'editing' })).toBe(false);
  expect(asks({ files: [uploadFile({ phase: 'failed', problem: 'No.' })] })).toBe(true);
  expect(asks({ files: [uploadFile({ phase: 'gone' })] })).toBe(true);
  expect(asks({ phase: 'posted', live: 'failed' })).toBe(true);
  expect(asks({ phase: 'posted', live: 'preparing' })).toBe(false);
});
