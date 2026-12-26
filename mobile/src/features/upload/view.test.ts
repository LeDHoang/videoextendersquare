import { stage, uploadFile } from './testing';
import type { StageResult, View } from './types';
import { finding, isGuess, pickedView, suggestedView, viewFields, viewLabel, viewOf, viewQuestion } from './view';

// Answers of a local server to real files (upload.md, section 4).
const pano = stage({ width: 10000, height: 2600 });
const photoSphere = stage({ width: 4096, height: 2048, stereo: { candidate: 'sbs', detected: false, method: null }, projection: { projection: 'equirect360', method: 'metadata' } });
const spatialPhoto = stage({ width: 2048, height: 576, stereo: { candidate: 'sbs', detected: true, method: 'metadata' }, stereo_half: false });
const spatialVideo = stage({ width: 3840, height: 1080, duration: 0.5, stereo: { candidate: 'sbs', detected: true, method: 'mvhevc' }, spatial: { converted: true, base: { width: 1920, height: 1080 } } });
const guess = stage({ width: 2000, height: 1000, stereo: { candidate: 'sbs', detected: false, method: null } });

const FLAT: View = { projection: 'flat', stereo: 'mono' };
const files = (...results: StageResult[]) => results.map((result) => uploadFile({ result }));
const auto = (result: StageResult) => viewFields(result, suggestedView(result), true);

it('posts a plain picture with no view fields', () => {
  expect(auto(stage())).toEqual({});
  expect(auto(pano)).toEqual({});
});

it('posts a spatial video and a spatial photo in 3D with whole eyes', () => {
  const whole = { stereo_layout: 'sbs', stereo_half: false, eye_order: 'lr' };
  expect(auto(spatialVideo)).toEqual(whole);
  expect(auto(spatialPhoto)).toEqual(whole);
  expect(viewFields(spatialVideo, FLAT, true)).toEqual({});
});

it('posts a panorama around the viewer, in 3D only when the server saw both eyes', () => {
  expect(auto(photoSphere)).toEqual({ projection: 'equirect360' });
  const vr180 = stage({ width: 4096, height: 2048, stereo: { candidate: 'sbs', detected: true, method: 'metadata' }, projection: { projection: 'equirect180', method: 'metadata' }, geometry: { eye_order: 'rl' } });
  expect(auto(vr180)).toEqual({ projection: 'equirect180', stereo_layout: 'sbs', eye_order: 'rl' });
});

it('sends raw lens circles as fisheye, alone and in a frame that holds them', () => {
  const pair = stage({ width: 8192, height: 4096, fisheye: true, stereo: { candidate: 'sbs', detected: true, method: null } });
  expect(auto(pair)).toEqual({ projection: 'equirect180', stereo_layout: 'sbs', eye_order: 'lr', fisheye: true });
  expect(viewFields(pair, suggestedView(pair), false).fisheye).toBeUndefined();
  const back = stage({ width: 5760, height: 2880, fisheye360: true, stereo: { candidate: 'sbs', detected: false, method: null } });
  expect(auto(back)).toEqual({ projection: 'equirect360', fisheye: true });
  expect(viewFields(back, FLAT, true)).toEqual({});
});

it('never suggests eyes under 64 by 64', () => {
  expect(suggestedView(stage({ width: 126, height: 63, stereo: { candidate: 'sbs', detected: true, method: null } })).stereo).toBe('mono');
  expect(isGuess(stage({ width: 126, height: 63, stereo: { candidate: 'sbs', detected: false, method: null } }))).toBe(false);
});

it('lets a suggested layout follow the shape that is picked, and leaves a chosen one alone', () => {
  const square = stage({ width: 4096, height: 4096 });
  expect(pickedView(square, FLAT, { projection: 'equirect360', stereo: 'mono' })).toEqual({ projection: 'equirect360', stereo: 'tb' });
  expect(pickedView(square, { projection: 'equirect360', stereo: 'tb' }, { projection: 'flat', stereo: 'tb' })).toEqual(FLAT);
  expect(pickedView(square, { projection: 'flat', stereo: 'sbs' }, { projection: 'equirect180', stereo: 'sbs' })).toEqual({ projection: 'equirect180', stereo: 'sbs' });
  expect(pickedView(square, { projection: 'equirect360', stereo: 'tb' }, { projection: 'equirect360', stereo: 'mono' })).toEqual({ projection: 'equirect360', stereo: 'mono' });
});

describe('viewQuestion', () => {
  it('asks about a guess until the person has chosen', () => {
    expect(viewQuestion({ view: null, files: files(guess) })).toMatch(/not sure/);
    expect(viewQuestion({ view: FLAT, files: files(guess) })).toBeNull();
    expect(viewQuestion({ view: null, files: files(photoSphere) })).toBeNull();
  });

  it('asks for one view when the photos differ', () => {
    expect(viewQuestion({ view: null, files: files(stage(), photoSphere) })).toMatch(/one view/);
    expect(viewQuestion({ view: { projection: 'equirect360', stereo: 'mono' }, files: files(stage(), photoSphere) })).toBeNull();
  });

  it('never lets a spatial photo go out in 2D, where it would show double', () => {
    expect(viewQuestion({ view: FLAT, files: files(spatialPhoto) })).toMatch(/only play in 3D/);
  });

  it('keeps a fisheye photo out of a group', () => {
    const circle = stage({ fisheye: true });
    expect(viewQuestion({ view: null, files: files(circle, circle) })).toMatch(/on its own/);
  });

  it('has nothing to ask before the server answered', () => {
    expect(viewQuestion({ view: null, files: [uploadFile()] })).toBeNull();
    expect(viewOf({ view: null, files: [uploadFile()] })).toBeNull();
  });
});

it('names the view in plain words', () => {
  expect(viewLabel(FLAT)).toBe('Normal');
  expect(viewLabel({ projection: 'equirect180', stereo: 'sbs' })).toBe('180°, 3D side by side');
  expect(finding(spatialVideo)).toMatch(/spatial video/);
  expect(finding(photoSphere)).toMatch(/360° photo/);
  expect(finding(stage())).toBeNull();
});
