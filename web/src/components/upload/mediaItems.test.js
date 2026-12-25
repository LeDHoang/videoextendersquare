import { describe, expect, it } from 'vitest';
import {
  ACCEPT, acceptFor, noStereoReason, asIsTargetOf, emptyDraft, flatMeta, formatLeft, groupProblem, mergeServerRenders, pairLensFiles, postProjectionOf, postSource, projectionOf, publishBody, metaOf, kindOf, restoredItem, shelfOf, sortItems,
  spatialOf, stagedItem, stereoOf, storedItem, suggestedStereoOf, timeLeft, eyeOrderOf, LENS_FILES_REFUSED,
} from './mediaItems.js';

const meta = (name, width, height, extra = {}) => ({
  stage_id: `st-${name}`, filename: name, width, height,
  orientation: width > height ? 'LANDSCAPE' : height > width ? 'PORTRAIT' : 'SQUARE', ...extra,
});
const item = (name, width, height, extra = {}) => stagedItem({ name }, meta(name, width, height, extra), name.endsWith('.mp4') ? 'video' : 'image', 1000);
const ready = (jobId, extra = {}) => ({ jobId, status: 'ready', result: { download_url: `/d/${jobId}` }, ...extra });
const row = (jobId, extra = {}) => ({
  job_id: jobId, kind: 'image', role: 'square', source_stage_id: null, source_job_id: null, filename: 'beach.png',
  status: 'ready', kept: true, post_id: null, created_at: '2026-11-15T10:00:00+00:00', updated_at: '2026-11-15T10:05:00+00:00',
  expires_at: '2026-12-15T10:05:00+00:00', download_url: `/api/image/jobs/${jobId}/download`,
  media_url: `https://media.example.com/${jobId}.png`, thumb_url: `https://media.example.com/${jobId}-poster.jpg`, ...extra,
});
const SBS = { stereo: { candidate: 'sbs', detected: true } };

describe('shelves', () => {
  it('puts a file where its next step is', () => {
    const wide = item('wide.png', 1600, 900);
    expect(shelfOf(wide)).toBe('needs');
    expect(shelfOf(item('square.png', 512, 512))).toBe('ready');
    expect(shelfOf({ ...wide, render: { jobId: 'j1', status: 'working' } })).toBe('working');
    expect(shelfOf({ ...wide, render: ready('j1') })).toBe('ready');
    expect(shelfOf({ ...wide, render: { jobId: 'j1', status: 'failed' } })).toBe('needs');
    expect(shelfOf({ ...wide, render: ready('j1'), posted: { post_id: 'p1' } })).toBe('posted');
  });

  it('counts a file ready when it already has the target shape, or any shape for a null target', () => {
    const wide = item('wide.png', 1600, 900);
    const tall = item('tall.mp4', 1080, 1920);
    expect(shelfOf(wide, '16:9')).toBe('ready');
    expect(postSource(wide, '16:9')).toEqual({ stage_id: 'st-wide.png' });
    expect(shelfOf(wide, '9:16')).toBe('needs');
    expect(shelfOf(tall, '9:16')).toBe('ready');
    expect(shelfOf(item('square.png', 512, 512), '16:9')).toBe('needs');
    expect(shelfOf(item('odd.png', 1500, 1200), null)).toBe('ready');
    // Within 1% still counts as the shape.
    expect(shelfOf(item('near.png', 1910, 1080), '16:9')).toBe('ready');
  });

  it('posts a 9:8 / 8:9 frame in 3D only with a picked layout', () => {
    const frame = item('pair.png', 2304, 2048);
    expect(frame.stereoPick).toBeNull();
    expect(stereoOf(frame)).toBeNull();
    expect(stereoOf({ ...frame, stereoPick: 'sbs' })).toBe('sbs');
    expect(stereoOf({ ...frame, stereoPick: 'tb' })).toBe('tb');
    expect(shelfOf({ ...frame, stereoPick: 'tb' })).toBe('ready');
    expect(storedItem({ ...frame, stereoPick: 'tb' }).stereoPick).toBe('tb');
  });

  it('keeps a detected 3D upload ready while 3D is picked, and sends it to be made square on 2D', () => {
    const eyes = item('eyes.png', 800, 400, SBS);
    expect(stereoOf(eyes)).toBe('sbs');
    expect(postSource(eyes)).toEqual({ stage_id: 'st-eyes.png' });
    expect(stereoOf({ ...eyes, stereoPick: 'mono' })).toBeNull();
    expect(shelfOf({ ...eyes, stereoPick: 'mono' })).toBe('needs');
    expect(stereoOf({ ...eyes, render: ready('j1') })).toBeNull();
  });

  it('suggests the detected layout, else the frame shape for the view, never one with eyes under 64×64', () => {
    const frame = (width, height, extra = {}) => ({ width, height, ...extra });
    expect(suggestedStereoOf(frame(800, 400, SBS), 'flat')).toBe('sbs');
    expect(suggestedStereoOf(frame(800, 400, { stereo: { candidate: 'sbs', detected: false } }), 'flat')).toBeNull();
    expect(suggestedStereoOf(frame(800, 400), 'flat')).toBe('sbs');
    expect(suggestedStereoOf(frame(400, 800), 'equirect180')).toBe('tb');
    // A 2:1 360° frame is one plain panorama; a square or 4:1 one is an eye pair.
    expect(suggestedStereoOf(frame(2048, 1024), 'equirect360')).toBeNull();
    expect(suggestedStereoOf(frame(4096, 4096), 'equirect360')).toBe('tb');
    expect(suggestedStereoOf(frame(8192, 2048), 'equirect360')).toBe('sbs');
    expect(suggestedStereoOf(frame(4096, 4096), 'flat')).toBeNull();
    expect(suggestedStereoOf(frame(2304, 2048), 'flat')).toBeNull();
    expect(suggestedStereoOf(frame(100, 50), 'flat')).toBeNull();
    expect(suggestedStereoOf(frame(100, 50, SBS), 'flat')).toBeNull();
  });

  it('falls back to the frame shape when the server did not compare the halves, never when it said there is no depth', () => {
    const frame = (width, height, stereo) => ({ width, height, stereo: { detected: false, method: null, score: null, ...stereo } });
    // Real stage responses always carry `stereo`; candidate is null for square and 4:1 frames.
    expect(suggestedStereoOf(frame(4096, 4096, { candidate: null }), 'equirect360')).toBe('tb');
    expect(suggestedStereoOf(frame(8192, 2048, { candidate: null }), 'equirect360')).toBe('sbs');
    expect(suggestedStereoOf(frame(4096, 4096, { candidate: null }), 'flat')).toBeNull();
    // The halves were compared: one picture twice, or a plain panorama, stays 2D.
    expect(suggestedStereoOf(frame(3840, 1920, { candidate: 'sbs', method: 'no_parallax', score: 0.97 }), 'flat')).toBeNull();
    expect(suggestedStereoOf(frame(3840, 1920, { candidate: 'sbs', method: 'panorama', score: 0.75 }), 'flat')).toBeNull();
    expect(suggestedStereoOf(frame(2048, 1024, { candidate: 'sbs', method: 'spherical' }), 'equirect360')).toBeNull();
  });

  it('keeps 3D off for a draft saved with the old 3D switch off', () => {
    const eyes = item('eyes.png', 800, 400, SBS);
    const { stereoPick, ...old } = storedItem(eyes);
    const restored = restoredItem({ ...old, stereoOn: false });
    expect(restored.stereoPick).toBe('mono');
    expect(restored).not.toHaveProperty('stereoOn');
    expect(stereoOf({ ...restored, live: true })).toBeNull();
    // Switched on, the layout comes from the suggestion as before.
    expect(stereoOf({ ...restoredItem({ ...old, stereoOn: true }), live: true })).toBe('sbs');
    expect(restoredItem({ ...old, stereoOn: false, stereoPick: 'tb' }).stereoPick).toBe('tb');
  });

  it('posts the 3D version over the square result over the upload', () => {
    const square = item('square.png', 512, 512);
    expect(postSource(square)).toEqual({ stage_id: 'st-square.png' });
    expect(postSource({ ...square, render: ready('j1') })).toEqual({ job_id: 'j1' });
    expect(postSource({ ...square, render: ready('j1'), convert: ready('j3d', { result: { stereo_layout: 'sbs' } }) }))
      .toEqual({ job_id: 'j3d', stereo_layout: 'sbs' });
    expect(postSource({ ...square, live: false })).toBeNull();
  });
});

describe('publishBody', () => {
  const draft = { title: ' Beach ', caption: 'c', tags: ['a'], location: { city: 'Hue' } };

  it('sends uploads as extra_stage_ids and switches to extra_items once a result is among them', () => {
    const [a, b, c] = ['a.png', 'b.png', 'c.png'].map((name) => item(name, 400, 400));
    expect(publishBody([c, b], draft, null)).toMatchObject({
      kind: 'image', title: 'Beach', caption: 'c', tags: ['a'], stage_id: 'st-c.png', extra_stage_ids: ['st-b.png'],
      location: { city: 'Hue', country: '', display_name: '', lat: null, lon: null, osm_id: null },
    });
    const body = publishBody([a, { ...b, render: ready('j-b') }, c], draft, ['s1', 's2', 's3']);
    expect(body.extra_items).toEqual([{ job_id: 'j-b' }, { stage_id: 'st-c.png' }]);
    expect(body.extra_stage_ids).toBeUndefined();
    expect(body.spatial_job_ids).toEqual(['s1', 's2', 's3']);
  });

  it('sends the half / full call only when the uploader made one for a flat 3D post', () => {
    const scope = item('scope.mp4', 1920, 800, SBS);
    expect(publishBody([scope], draft, null).stereo_half).toBeUndefined();
    expect(publishBody([{ ...scope, stereoHalf: true }], draft, null)).toMatchObject({ stereo_layout: 'sbs', stereo_half: true });
    expect(publishBody([{ ...scope, stereoHalf: false }], draft, null).stereo_half).toBe(false);
    expect(publishBody([{ ...scope, stereoHalf: true, projectionPick: 'equirect180' }], draft, null).stereo_half).toBeUndefined();
    expect(restoredItem(storedItem({ ...scope, stereoHalf: true })).stereoHalf).toBe(true);
  });

  it('starts FULL when the stage says the eyes are whole photos (an MPO in a 16:9 frame)', () => {
    const chart = item('chart.mpo', 1920, 1080, { ...SBS, stereo_half: false });
    expect(chart.stereoHalf).toBe(false);
    expect(publishBody([chart], draft, null)).toMatchObject({ stereo_layout: 'sbs', stereo_half: false });
    expect(item('frame.png', 1920, 1080, SBS).stereoHalf ?? null).toBeNull();
  });

  it('sends the 3D layout only for an as-is upload', () => {
    const eyes = item('eyes.png', 800, 400, SBS);
    expect(publishBody([eyes], draft, null)).toMatchObject({ stage_id: 'st-eyes.png', stereo_layout: 'sbs' });
    const flat = publishBody([{ ...eyes, render: ready('j1') }], draft, null);
    expect(flat.job_id).toBe('j1');
    expect(flat.stereo_layout).toBeUndefined();
    expect(flat.spatial_job_ids).toBeUndefined();
  });

  it('sends a 180/360 projection: the pick, else the detected one', () => {
    const plain = item('clip.mp4', 1088, 1088);
    expect(publishBody([plain], draft, null).projection).toBeUndefined();
    const made = { ...plain, render: ready('j1'), projectionPick: 'equirect180' };
    expect(publishBody([made], draft, null)).toMatchObject({ job_id: 'j1', projection: 'equirect180' });
    const tagged = item('pano.mp4', 2048, 1024, { projection: { projection: 'equirect360', method: 'metadata' } });
    expect(projectionOf(tagged)).toBe('equirect360');
    expect(publishBody([{ ...tagged, projectionPick: 'flat' }], draft, null).projection).toBeUndefined();
    const sphere = { ...item('a.png', 400, 400), projectionPick: 'equirect360' };
    expect(projectionOf(sphere)).toBe('equirect360');
    expect(publishBody([sphere], draft, null)).toMatchObject({ kind: 'image', stage_id: 'st-a.png', projection: 'equirect360' });
    expect(projectionOf({ ...made, convert: ready('j3d') })).toBe('flat');
    expect(restoredItem(storedItem(made)).projectionPick).toBe('equirect180');
  });

  it('suggests the eye layout of a 360° pair only while the video is shown as 360°', () => {
    const square = { ...item('pano.mp4', 4096, 4096), projectionPick: 'equirect360' };
    expect(stereoOf(square)).toBe('tb');
    expect(publishBody([square], draft, null)).toMatchObject({ stage_id: 'st-pano.mp4', stereo_layout: 'tb', projection: 'equirect360' });
    expect(stereoOf({ ...item('wide.mp4', 8192, 2048), projectionPick: 'equirect360' })).toBe('sbs');
    for (const projectionPick of ['equirect180', 'flat']) {
      expect(stereoOf({ ...square, projectionPick })).toBeNull();
      expect(publishBody([{ ...square, projectionPick }], draft, null).stereo_layout).toBeUndefined();
    }
    expect(publishBody([{ ...square, projectionPick: 'flat', stereoPick: 'tb' }], draft, null).stereo_layout).toBe('tb');
  });

  it('sends fisheye only when ticked on an as-is 180° SBS upload', () => {
    const pair = { ...item('fish.mp4', 3840, 1920), projectionPick: 'equirect180', stereoPick: 'sbs' };
    expect(pair.fisheye).toBe(false);
    expect('fisheye' in publishBody([pair], draft, null)).toBe(false);
    expect(publishBody([{ ...pair, fisheye: true }], draft, null))
      .toMatchObject({ stage_id: 'st-fish.mp4', stereo_layout: 'sbs', projection: 'equirect180', fisheye: true });
    for (const change of [{ stereoPick: 'tb' }, { stereoPick: 'mono' }, { projectionPick: 'equirect360' }, { render: ready('j1') }]) {
      expect('fisheye' in publishBody([{ ...pair, fisheye: true, ...change }], draft, null)).toBe(false);
    }
    expect(storedItem({ ...pair, fisheye: true }).fisheye).toBe(true);
  });

  it('keeps a ticked fisheye photo out of a multi-photo post', () => {
    const base = item('circle.jpg', 3000, 2000);
    const circle = { ...base, kind: 'image', meta: { ...base.meta, fisheye: true }, projectionPick: 'equirect180', fisheye: true };
    const other = { ...item('b.jpg', 3000, 2000), kind: 'image', projectionPick: 'equirect180' };
    expect(groupProblem([circle, other])).toMatch(/fisheye photo is converted to 180° on its own/);
    expect(groupProblem([{ ...circle, fisheye: false }, other])).toBe('');
    expect(groupProblem([circle])).toBe('');
  });

  it('starts a detected back-to-back pair on 360°, ticked, and sends it only as 360° 2D', () => {
    const pair = item('b2b.mp4', 3840, 1920, { fisheye360: true, stereo: { candidate: 'sbs', detected: false, method: null, score: 0.6 } });
    const base = pair;
    expect(pair.projectionPick).toBe('equirect360');
    expect(pair.fisheye).toBe(true);
    expect(publishBody([pair], draft, null)).toMatchObject({ stage_id: base.meta.stage_id, projection: 'equirect360', fisheye: true });
    expect(publishBody([pair], draft, null).stereo_layout).toBeUndefined();
    for (const change of [{ stereoPick: 'sbs' }, { projectionPick: 'equirect180' }, { projectionPick: 'flat' }, { meta: { ...pair.meta, width: 1920, height: 1920 } }]) {
      expect('fisheye' in publishBody([{ ...pair, ...change }], draft, null)).toBe(false);
    }
    // Ticked by hand when the server missed it: any wide or tall frame.
    expect(publishBody([{ ...pair, meta: { ...pair.meta, fisheye360: false } }], draft, null).fisheye).toBe(true);
    const photo = { ...pair, kind: 'image' };
    const other = { ...item('b.jpg', 3840, 1920), kind: 'image', projectionPick: 'equirect360' };
    expect(groupProblem([photo, other])).toMatch(/fisheye photo is converted to 360° on its own/);
  });

  it('sends fisheye for one detected circle posted as 180° 2D, and for a photo upscaled or not, alone', () => {
    const base = item('circle.jpg', 3000, 2000);
    const circle = { ...base, kind: 'image', meta: { ...base.meta, fisheye: true }, projectionPick: 'equirect180', fisheye: true };
    expect(publishBody([circle], draft, null)).toMatchObject({ projection: 'equirect180', fisheye: true });
    expect(publishBody([circle], draft, null).stereo_layout).toBeUndefined();
    // Not found by the server: never sent as one circle.
    expect('fisheye' in publishBody([{ ...circle, meta: base.meta }], draft, null)).toBe(false);
    // A photo converts from its upscale too, but only on its own.
    expect(publishBody([{ ...circle, render: ready('j-up') }], draft, null)).toMatchObject({ fisheye: true });
    expect('fisheye' in publishBody([circle, { ...circle, name: 'b.jpg', stageId: 'st-b' }], draft, null)).toBe(false);
  });

  it('sends fisheye for stacked circles posted as 180° TB, and starts a detected one ticked on 180°', () => {
    const stacked = { ...item('q360.mp4', 3840, 7680), projectionPick: 'equirect180', stereoPick: 'tb', fisheye: true };
    expect(publishBody([stacked], draft, null))
      .toMatchObject({ stage_id: 'st-q360.mp4', stereo_layout: 'tb', projection: 'equirect180', fisheye: true });
    // A tall frame holds stacked circles, never side-by-side ones.
    expect('fisheye' in publishBody([{ ...stacked, stereoPick: 'sbs' }], draft, null)).toBe(false);
    expect('fisheye' in publishBody([{ ...stacked, stereoPick: 'mono' }], draft, null)).toBe(false);
    const staged = stagedItem({ name: 'q360.mp4' }, { stage_id: 'st-q', width: 3840, height: 7680, fisheye: true }, 'video', 1);
    expect(staged).toMatchObject({ projectionPick: 'equirect180', fisheye: true });
    // A video converts from its upscale too.
    expect(publishBody([{ ...stacked, render: ready('j-up', { result: { upscaled: true, stereo_layout: 'tb' } }) }], draft, null))
      .toMatchObject({ job_id: 'j-up', stereo_layout: 'tb', projection: 'equirect180', fisheye: true });
    expect(stagedItem({ name: 'a.mp4' }, { stage_id: 'st-a', width: 3840, height: 7680 }, 'video', 1))
      .toMatchObject({ projectionPick: null, fisheye: false });
  });

  it('sends the visibility, public unless the draft is private', () => {
    const a = item('a.png', 400, 400);
    expect(publishBody([a], draft, null).visibility).toBe('public');
    expect(publishBody([a], { ...draft, visibility: 'private' }, null).visibility).toBe('private');
    expect(emptyDraft('t').visibility).toBe('public');
  });

  it('allows comments unless the draft turns them off', () => {
    const a = item('a.png', 400, 400);
    expect(emptyDraft('t').comments_enabled).toBe(true);
    expect(publishBody([a], draft, null).comments_enabled).toBe(true);
    expect(publishBody([a], { ...draft, comments_enabled: false }, null).comments_enabled).toBe(false);
  });
});

describe('groupProblem', () => {
  it('allows 2 to 10 flat or same-layout images and names what blocks the rest', () => {
    const flat = ['a.png', 'b.png'].map((name) => item(name, 400, 400));
    const eyes = item('eyes.png', 800, 400, SBS);
    expect(groupProblem(flat)).toBe('');
    expect(groupProblem([eyes, item('eyes2.png', 800, 400, SBS)])).toBe('');
    expect(groupProblem([...flat, eyes])).toBe('Images in one post need the same VR view.');
    expect(groupProblem([eyes, item('eyes2.png', 800, 400, { stereo: { candidate: 'tb', detected: true } })])).toMatch(/same VR view/);
    expect(groupProblem([flat[0], { ...flat[1], projectionPick: 'equirect360' }])).toMatch(/same VR view/);
    expect(groupProblem(flat.map((one) => ({ ...one, projectionPick: 'equirect360' })))).toBe('');
    expect(groupProblem([...flat, item('clip.mp4', 480, 480)])).toBe('Images and videos can’t be posted together.');
    expect(groupProblem([item('a.mp4', 480, 480), item('b.mp4', 480, 480)])).toBe('A video can only be posted on its own.');
    expect(groupProblem(Array.from({ length: 11 }, (_, i) => item(`i${i}.png`, 400, 400)))).toMatch(/at most 10 images \(you picked 11\)/);
    expect(groupProblem([flat[0], { ...flat[1], convert: ready('j3d') }])).toMatch(/posted on its own/);
  });
});

describe('mergeServerRenders', () => {
  it('shows a reloaded converted upload from the server copy while its stage lives', () => {
    const stored = { id: 'st-h', kind: 'image', name: 'still.heic', meta: { stage_id: 'st-h', width: 96, height: 64, preview_url: '/api/image/staged/st-h' } };
    const plain = { id: 'st-p', kind: 'image', name: 'wide.png', meta: { stage_id: 'st-p', width: 96, height: 64 } };
    const stages = [{ stage_id: 'st-h', staged_at: '2026-12-04T00:00:00Z' }, { stage_id: 'st-p', staged_at: '2026-12-04T00:00:00Z' }];
    const [heic, png] = mergeServerRenders([restoredItem(stored), restoredItem(plain)], [], stages);
    expect(heic).toMatchObject({ live: true, url: '/api/image/staged/st-h' });
    expect(png).toMatchObject({ live: true, url: null });
  });

  it('marks an Extend+ row so a reload follows and cancels it on the Extend+ routes', () => {
    const [working] = mergeServerRenders([], [row('ep1', { kind: 'video', role: 'ext180', status: 'working' })], []);
    expect(working.render).toMatchObject({ jobId: 'ep1', status: 'working', kind: 'extend_plus' });
    const [plain] = mergeServerRenders([], [row('j9')], []);
    expect(plain.render.kind).toBeUndefined();
  });

  it('fills a ready Extend+ tile from the row when the local job has no result', () => {
    const local = { id: 'st-e', kind: 'video', name: 'clip.mp4', meta: null, render: { jobId: 'ep1', kind: 'extend_plus', status: 'ready', result: null } };
    const [made] = mergeServerRenders([local], [row('ep1', { kind: 'video', role: 'ext180', source_stage_id: 'st-e', master_url: 'https://media.example.com/ep1-master.mp4' })], []);
    expect(made.render.status).toBe('ready');
    expect(made.render.result).toMatchObject({ master_url: 'https://media.example.com/ep1-master.mp4', preview_url: 'https://media.example.com/ep1.png' });
    expect(shelfOf(made)).toBe('ready');
  });

  it('a ready Extend+ result posts as 180° while a redo starts from the flat upload', () => {
    // The job ended on this device (JobWatcher marks it ready with no result); the row brings the files.
    const local = { ...item('clip.mp4', 1280, 720), id: 'st-e', render: { jobId: 'ep1', kind: 'extend_plus', status: 'ready', result: null } };
    const ext = row('ep1', { kind: 'video', role: 'ext180', source_stage_id: 'st-e', projection: 'equirect180' });
    const [made] = mergeServerRenders([local], [ext], []);
    expect(postProjectionOf(made)).toBe('equirect180');
    expect(publishBody([made], emptyDraft('t'), null)).toMatchObject({ job_id: 'ep1', projection: 'equirect180' });
    // The upload it was made from stays flat: Extend and Extend+ are offered again, an upscale is sent flat.
    expect(projectionOf(made)).toBe('flat');
    expect(made.projectionPick).toBeNull();
    expect(postProjectionOf(local)).toBe('equirect180');  // before the row is folded in
    expect(postProjectionOf({ ...local, render: { ...local.render, status: 'working' } })).toBe('flat');
  });

  it('gives only an Extend+ result the master codec the player checks', () => {
    const [ext] = mergeServerRenders([], [row('ep1', { kind: 'video', role: 'ext180', master_url: 'https://m/ep1-master.mp4' })], []);
    expect(ext.render.result).toMatchObject({ master_url: 'https://m/ep1-master.mp4', master_codec: 'hevc', master_width: 3840, master_height: 3840 });
    const [square] = mergeServerRenders([], [row('j1', { kind: 'video', master_url: 'https://m/j1-master.mp4' })], []);
    expect(square.render.result.master_codec).toBeUndefined();
  });

  it('lists a result made elsewhere as its own ready tile', () => {
    const [made] = mergeServerRenders([], [row('j1')], []);
    expect(made).toMatchObject({ id: 'j1', name: 'beach.png', live: false, thumb: 'https://media.example.com/j1-poster.jpg' });
    expect(made.render).toMatchObject({ jobId: 'j1', status: 'ready', kept: true });
    expect(made.render.result).toEqual({ download_url: '/api/image/jobs/j1/download', preview_url: 'https://media.example.com/j1.png' });
    expect(shelfOf(made)).toBe('ready');
    expect(made.draft.title).toBe('beach');
  });

  it('shows a 180° / 360° result made elsewhere in its view', () => {
    const [pano, plain] = mergeServerRenders([], [
      row('j1', { projection: 'equirect360', stereo_layout: 'tb' }),
      row('j2', { projection: 'flat', created_at: '2026-11-15T11:00:00+00:00' }),
    ], []);
    expect(projectionOf(pano)).toBe('equirect360');
    expect(pano.render.result).toMatchObject({ stereo_layout: 'tb', upscaled: true });
    expect(projectionOf(plain)).toBe('flat');
  });

  it('keeps one tile per upload: a redo replaces the earlier result', () => {
    const wide = item('wide.png', 1600, 900);
    const merged = mergeServerRenders([wide], [
      row('j2', { source_stage_id: 'st-wide.png', created_at: '2026-11-15T11:00:00+00:00' }),
      row('j1', { source_stage_id: 'st-wide.png' }),
    ], [{ stage_id: 'st-wide.png', staged_at: '2026-11-15T09:00:00+00:00' }]);
    expect(merged).toHaveLength(1);
    expect(merged[0].render.jobId).toBe('j2');
    expect(merged[0].file).toBe(wide.file);
  });

  it('attaches 3D and depth versions to the item they were made from, never as tiles', () => {
    const merged = mergeServerRenders([], [
      row('j1'),
      row('j3d', { role: '3d', source_job_id: 'j1', created_at: '2026-11-15T10:10:00+00:00' }),
      row('jsp', { role: 'spatial', source_job_id: 'j1', created_at: '2026-11-15T10:11:00+00:00', updated_at: '2026-11-15T10:30:00+00:00' }),
      row('orphan', { role: '3d', source_job_id: 'gone' }),
    ], []);
    expect(merged).toHaveLength(1);
    expect(merged[0].convert).toMatchObject({ jobId: 'j3d', status: 'ready', result: { stereo_layout: 'sbs' } });
    expect(spatialOf(merged[0])).toEqual({ source: 'j1', jobId: 'jsp', status: 'done' });
    expect(merged[0].lastActionAt).toBe(Date.parse('2026-11-15T10:30:00+00:00'));
  });

  it('marks a posted result and makes no tile for a failed job with nothing left', () => {
    const merged = mergeServerRenders([], [row('j1', { post_id: 'post-1' }), row('j2', { status: 'failed' })], []);
    expect(merged.map((entry) => entry.id)).toEqual(['j1']);
    expect(shelfOf(merged[0])).toBe('posted');
  });

  it('shows a failed job on the upload that is still here', () => {
    const wide = item('wide.png', 1600, 900);
    const [merged] = mergeServerRenders([wide], [row('j1', { source_stage_id: 'st-wide.png', status: 'failed' })], []);
    expect(merged.render.status).toBe('failed');
    expect(shelfOf(merged)).toBe('needs');
  });

  it('does not overwrite a job this page is following', () => {
    const wide = item('wide.png', 1600, 900);
    const local = { ...wide, render: ready('j1', { result: { download_url: '/local' } }) };
    const [same] = mergeServerRenders([local], [row('j1', { source_stage_id: 'st-wide.png' })], []);
    expect(same.render).toMatchObject({ result: { download_url: '/local' }, kept: true, expiresAt: Date.parse('2026-12-15T10:05:00+00:00') });
    const newer = { ...wide, render: { jobId: 'j9', status: 'working', startedAt: Date.parse('2026-11-15T12:00:00+00:00') } };
    expect(mergeServerRenders([newer], [row('j1', { source_stage_id: 'st-wide.png' })], [])[0].render.jobId).toBe('j9');
  });

  it('keeps a lost job failed when its row still says working, so the tile does not spin again', () => {
    const wide = item('wide.png', 1600, 900);
    const lost = { ...wide, render: { jobId: 'j1', status: 'failed', lost: true, startedAt: 1 } };
    const [merged] = mergeServerRenders([lost], [row('j1', { source_stage_id: 'st-wide.png', status: 'working' })], []);
    expect(merged.render).toMatchObject({ jobId: 'j1', status: 'failed', lost: true });
    expect(shelfOf(merged)).toBe('needs');
  });

  it('keeps a lost depth version failed when its row still says working', () => {
    const wide = item('wide.png', 1600, 900);
    const owner = { ...wide, spatial: { source: 'st-wide.png', jobId: 'sp1', status: 'failed', lost: true } };
    const [merged] = mergeServerRenders([owner], [row('sp1', { role: 'spatial', source_stage_id: 'st-wide.png', status: 'working' })], []);
    expect(merged.spatial).toMatchObject({ jobId: 'sp1', status: 'failed', lost: true });
  });

  it('drops a restored upload the server no longer holds, and keeps one staged this visit', () => {
    const gone = restoredItem(storedItem(item('gone.png', 1600, 900)));
    const alive = restoredItem(storedItem(item('alive.png', 1600, 900)));
    const fresh = item('fresh.png', 1600, 900);
    const merged = mergeServerRenders([gone, alive, fresh], [], [{ stage_id: 'st-alive.png', staged_at: '2026-11-15T09:00:00+00:00' }]);
    expect(merged.map((entry) => entry.id)).toEqual(['st-alive.png', 'st-fresh.png']);
    expect(merged[0]).toMatchObject({ live: true, stagedAt: Date.parse('2026-11-15T09:00:00+00:00') });
  });
});

describe('sorting and time left', () => {
  it('sorts by time added or by last action, newest first', () => {
    const list = [{ id: 'a', addedAt: 1, lastActionAt: 9 }, { id: 'b', addedAt: 2, lastActionAt: 3 }];
    expect(sortItems(list, 'added').map((entry) => entry.id)).toEqual(['b', 'a']);
    expect(sortItems(list, 'last_action').map((entry) => entry.id)).toEqual(['a', 'b']);
  });

  it('counts an upload down from when it was staged and a result down to its expiry', () => {
    const retention = { stage_seconds: 6 * 3600, result_seconds: 30 * 86400 };
    const wide = item('wide.png', 1600, 900);
    expect(timeLeft(wide, retention, 1000 + 3 * 3600 * 1000)).toEqual({ ms: 3 * 3600 * 1000, fraction: 0.5 });
    expect(timeLeft(wide, retention, 1000 + 7 * 3600 * 1000)).toEqual({ ms: 0, fraction: 0 });
    const kept = { ...wide, render: ready('j1', { kept: true, expiresAt: 15 * 86400 * 1000 }) };
    expect(timeLeft(kept, retention, 0)).toEqual({ ms: 15 * 86400 * 1000, fraction: 0.5 });
    expect(timeLeft({ ...kept, posted: { post_id: 'p' } }, retention, 0)).toBeNull();
    expect(timeLeft(wide, null, 0)).toBeNull();
  });

  it('words the time left', () => {
    expect(formatLeft(27 * 86400 * 1000)).toBe('27 days left');
    expect(formatLeft((5 * 60 + 12) * 60000)).toBe('5 h 12 min left');
    expect(formatLeft(12 * 60000 + 59000)).toBe('12 min left');
  });
});

describe('Apple spatial video', () => {
  // Staged as its left | right copy; spatial.base is the file as uploaded, one eye.
  const base = { width: 1920, height: 1080, padding: { top: 420, bottom: 420, left: 0, right: 0 } };
  const spatial = () => item('spatial.mp4', 3840, 1080, {
    stereo: { candidate: 'sbs', detected: true, method: 'metadata' },
    spatial: { converted: true, reason: null, base },
  });

  it('reads the uploaded frame for 2D and the left | right copy for 3D', () => {
    const flat = flatMeta(spatial().meta);
    expect([flat.width, flat.height, flat.orientation, flat.padding]).toEqual([1920, 1080, 'LANDSCAPE', base.padding]);
    expect(metaOf(spatial()).width).toBe(3840);
    expect(metaOf({ ...spatial(), stereoPick: 'mono' }).width).toBe(1920);
    // Not converted, or not spatial: the meta as it is.
    const plain = item('plain.mp4', 1920, 1080);
    expect(flatMeta(plain.meta)).toBe(plain.meta);
    const kept = item('kept.mp4', 1920, 1080, { spatial: { converted: false, reason: 'too long' } });
    expect(flatMeta(kept.meta)).toBe(kept.meta);
  });

  it('posts the 16:9 upload as it is in 2D, with no Extend', () => {
    const flat = { ...spatial(), stereoPick: 'mono' };
    expect(postSource(flat, '16:9')).toEqual({ stage_id: 'st-spatial.mp4' });
    expect(shelfOf(flat, '16:9')).toBe('ready');
    expect(shelfOf(flat, '1:1')).toBe('needs');
    expect(postSource(spatial(), '1:1')).toEqual({ stage_id: 'st-spatial.mp4' });
  });
});

describe('3D upscale', () => {
  const cfg = (noUpscale) => ({ noUpscale, asIsShapeFor: () => (noUpscale ? '1:1' : false) });
  const eyes = () => item('eyes.mp4', 3840, 1080, SBS);
  const upscaled = (layout) => ready('j1', { result: { download_url: '/d/j1', stereo_layout: layout, upscaled: true } });

  it('posts a 3D upload as it is, or sends it to be upscaled whole once a quality is picked', () => {
    expect(asIsTargetOf(eyes(), cfg(true))).toBeNull();
    expect(shelfOf(eyes(), asIsTargetOf(eyes(), cfg(true)))).toBe('ready');
    expect(asIsTargetOf(eyes(), cfg(false))).toBe(false);
    expect(postSource(eyes(), false)).toBeNull();
    expect(shelfOf(eyes(), false)).toBe('needs');
  });

  it('keeps the layout of an upscaled 3D result and publishes it in that layout', () => {
    const made = { ...eyes(), render: upscaled('sbs') };
    expect(stereoOf(made)).toBe('sbs');
    expect(publishBody([made], emptyDraft('t'), null)).toMatchObject({ job_id: 'j1', stereo_layout: 'sbs' });
    // Its 3D pick no longer applies: the file is made.
    expect(stereoOf({ ...made, stereoPick: 'mono' })).toBe('sbs');
    // An extended or 2D upscaled result is flat.
    expect(stereoOf({ ...eyes(), render: ready('j2') })).toBeNull();
    expect(publishBody([{ ...eyes(), render: ready('j2') }], emptyDraft('t'), null).stereo_layout).toBeUndefined();
  });

  it('reads the layout of an upscaled 3D result back from the server', () => {
    const [made] = mergeServerRenders([], [row('j1', { kind: 'video', stereo_layout: 'tb' })], []);
    expect(made.render.result).toMatchObject({ stereo_layout: 'tb', upscaled: true });
    expect(stereoOf(made)).toBe('tb');
    const [flat] = mergeServerRenders([], [row('j2', { stereo_layout: null })], []);
    expect(stereoOf(flat)).toBeNull();
  });
});

describe('accepted files', () => {
  it('takes a dropped HEIC, MPO, JPS, MKV and WMV', () => {
    for (const name of ['a.heic', 'b.HEIF', 'c.mpo', 'd.jps']) expect(kindOf(name)).toBe('image');
    expect(kindOf('movie.mkv')).toBe('video');
    expect(kindOf('clip.wmv')).toBe('video');
    expect(ACCEPT.split(',')).toEqual(expect.arrayContaining(['.mpo', '.jps', '.mkv', '.wmv']));
  });

  const MAC = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 0 };
  const WINDOWS = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0 Safari/537.36', platform: 'Win32', maxTouchPoints: 0 };
  const IPHONE = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', platform: 'iPhone', maxTouchPoints: 5 };
  // iPadOS Safari asks for the desktop site: a Mac user agent, but a touch screen.
  const IPAD = { ...MAC, maxTouchPoints: 5 };

  it('lists HEIC in the picker on a computer, where nothing turns it into a JPEG', () => {
    for (const nav of [MAC, WINDOWS]) expect(acceptFor(nav).split(',')).toEqual(expect.arrayContaining(['.heic', '.heif']));
  });

  it('leaves HEIC out of the picker on an iPhone or iPad, so iOS hands over a JPEG', () => {
    for (const nav of [IPHONE, IPAD]) {
      expect(acceptFor(nav).split(',')).not.toContain('.heic');
      expect(acceptFor(nav).split(',')).not.toContain('.heif');
    }
  });
});

describe('Insta360 lens files', () => {
  const named = (name) => ({ name });
  it('refuses both halves of a _00_ / _10_ lens pair and lets a lone file upload', () => {
    // A lone _00_ file can hold both lenses in one video; the server checks its tracks.
    const files = ['VID_1_10_008.insv', 'clip.mp4', 'vid_1_00_008.INSV', 'VID_2_00_009.insv', 'VID_3.insv'].map(named);
    expect(pairLensFiles(files)).toEqual({
      pairs: [{ file: files[1] }, { file: files[3] }, { file: files[4] }],
      refused: [files[0], files[2]],
    });
  });

  it('refuses the export message verbatim', () => {
    expect(LENS_FILES_REFUSED).toBe(
      'This is a raw camera file with one video per lens. Export it as a 360° MP4 from the camera\'s own app or editing software, then upload that file.',
    );
  });
});

describe('eye order', () => {
  const draft = { ...emptyDraft('t') };
  it('sends eye_order only for 3D posts, from the detected label until toggled', () => {
    const rl = item('rl.mp4', 3840, 1920, { ...SBS, geometry: { eye_order: 'rl' } });
    expect(eyeOrderOf(rl)).toBe('rl');
    expect(publishBody([rl], draft, null).eye_order).toBe('rl');
    expect(publishBody([{ ...rl, eyeOrderPick: 'lr' }], draft, null).eye_order).toBe('lr');
    const plain = item('sbs.mp4', 3840, 1920, SBS);
    expect(publishBody([{ ...plain, eyeOrderPick: 'rl' }], draft, null).eye_order).toBe('rl');
    expect('eye_order' in publishBody([{ ...rl, stereoPick: 'mono' }], draft, null)).toBe(false);
    expect('eye_order' in publishBody([item('flat.mp4', 1920, 1080)], draft, null)).toBe(false);
    expect(storedItem({ ...plain, eyeOrderPick: 'rl' }).eyeOrderPick).toBe('rl');
  });
});

describe('noStereoReason', () => {
  const upload = { live: true };
  it('names the reason 3D is off', () => {
    expect(noStereoReason([upload])).toBe('');
    expect(noStereoReason([{ ...upload, render: { status: 'ready' } }])).toBe('Only a file posted as it is or upscaled can be 3D.');
    expect(noStereoReason([upload, { live: false, render: { status: 'failed' } }])).toBe('A file is no longer on the server. Add it again to post it in 3D.');
  });
});
