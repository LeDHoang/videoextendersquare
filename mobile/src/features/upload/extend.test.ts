import { ApiError } from '@/api/client';

import { fitChoice, hasShape, jobText, longestPart, makeProblem, originalChoice, parametersFor, partLengths } from './extend';
import { stage } from './testing';

const wide = stage({ width: 1920, height: 1080, duration: 30 });
const extend = { ...originalChoice(), way: 'extend' as const };

it('knows the shape a file has, of one eye of a spatial video too', () => {
  expect([hasShape(wide, '16:9'), hasShape(wide, '1:1')]).toEqual([true, false]);
  const spatial = stage({ width: 3840, height: 1080, spatial: { converted: true, base: { width: 1920, height: 1080 } } });
  expect(hasShape(spatial, '16:9')).toBe(true);
});

it('starts at a shape that leaves something to fill', () => {
  expect(fitChoice(extend, wide, {}).shape).toBe('1:1');
  expect(fitChoice(extend, stage({ width: 1000, height: 1000 }), {}).shape).toBe('16:9');
});

it('takes at most 15 seconds, or what the model takes', () => {
  const models = { outpaint_vid: 'luma', video_outpaint_catalog: [{ model: 'luma', max_source_seconds: 10 }] };
  expect([longestPart(wide, 'extend', {}), longestPart(wide, 'extend', models), longestPart(wide, 'extendPlus', models)]).toEqual([15, 10, 15]);
  expect([partLengths(15), partLengths(8.2), partLengths(4)]).toEqual([[5, 10, 15], [5, 8.2], [4]]);
});

it('keeps the part inside the video', () => {
  expect(fitChoice({ ...extend, start: 28, seconds: 5 }, wide, {})).toMatchObject({ start: 25, seconds: 5 });
  expect(fitChoice({ ...extend, start: 3 }, stage({ duration: 8 }), {})).toMatchObject({ start: 0, seconds: 8 });
});

it('cuts a video only when a part of it is taken, and never a photo', () => {
  const part = { trim_enabled: true, trim_start: 4, trim_duration: 5 };
  expect(parametersFor('video', wide, { ...extend, start: 4, seconds: 5 })).toMatchObject(part);
  expect(parametersFor('video', stage({ duration: 5 }), { ...extend, seconds: 5 })).not.toHaveProperty('trim_enabled');
  expect(parametersFor('image', stage(), fitChoice(extend, stage(), {}))).not.toHaveProperty('trim_enabled');
});

it('says what an Extend+ job does and how long it takes', () => {
  const plus = { ...extend, way: 'extendPlus' as const };
  expect(jobText({ status: 'queued', queue_position: 2, eta_s: 1000 }, plus)).toBe('Number 2 in line, about 17 min');
  expect(jobText({ status: 'running', phase: 'generating', eta_s: 200 }, plus)).toBe('Building the 180° view, about 4 min');
  expect(jobText({ status: 'submitted' }, plus)).toBe('Starting');
});

it.each(['INSUFFICIENT_CREDITS', 'DAILY_SPEND_CAP', 'INVALID_QUOTE', 'UNKNOWN'])('never says how to get credits (%s)', (code) => {
  expect(makeProblem(new ApiError('Add credits at $5', 402, code))).not.toMatch(/buy|add credits|\$|fal key/i);
});
