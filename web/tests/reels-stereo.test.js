import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', '..', 'ui', 'assets', 'reels.html'), 'utf-8');

function block(name) {
  const match = html.match(new RegExp(`// <${name}>\\n([\\s\\S]*?)// </${name}>`));
  assert.ok(match, `${name} markers present`);
  return match[1];
}

function classList() {
  const values = new Set();
  return {
    values,
    add(name) { values.add(name); },
    remove(name) { values.delete(name); },
    toggle(name, on) { if (on) values.add(name); else values.delete(name); },
    contains(name) { return values.has(name); },
  };
}

function fakeVideo() {
  const listeners = {};
  const video = {
    attributes: {},
    currentTime: 0,
    duration: 30,
    paused: true,
    muted: false,
    plays: 0,
    pauses: 0,
    get src() { return this.attributes.src || ''; },
    set src(value) { this.attributes.src = String(value); },
    getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    fire(type) { (listeners[type] || []).splice(0).forEach((fn) => fn()); },
    play() { this.paused = false; this.plays += 1; return Promise.resolve(); },
    pause() { this.paused = true; this.pauses += 1; },
  };
  return video;
}

// Runs the real stereo helpers + VR swap from reels.html.
function loadStereo(items, { presenting = false, hevc = false } = {}) {
  const engine = {
    presenting,
    previewSplit: false,
    // The desktop VR preview with one view (no split): a VR view, no stereo.
    previewMono: false,
    layouts: [],
    projections: [],
    projectionKeys: [],
    aspects: [],
    isPresenting() { return this.presenting; },
    getPreviewState() { return { running: this.previewSplit || this.previewMono, stereo: this.previewSplit }; },
    setSourceStereo(layout) { this.layouts.push(layout); },
    setSourceProjection(projection, key) { this.projections.push(projection); this.projectionKeys.push(key); },
    setSourceAspect(aspect) { this.aspects.push(aspect); },
    halves: [],
    setSourceHalf(half) { this.halves.push(half); },
    geometries: [],
    eyeWindows: [],
    setSourceGeometry(geometry, eyeWindow) { this.geometries.push(geometry); this.eyeWindows.push(eyeWindow); },
  };
  const calls = { preload: 0, notify: 0, slides: [], viewTracking: 0, flashes: [], timers: [] };
  const context = {
    console,
    WebXRVR: engine,
    videoWrap: { classList: classList() },
    video: Object.assign(fakeVideo(), { canPlayType: (type) => (hevc && type.includes('hvc1') ? 'probably' : '') }),
    videoData: items,
    idx: 0,
    isMuted: false,
    blobUrlMap: {},
    blobSourceMap: {},
    imagePostSlides: [],
    imageSlideIndex: 0,
    isImageItem: (item) => !!item && item.media_type === 'image',
    imageSlidesFor: (item) => item.images || [{ url: item.url }],
    resolveItemUrl: (item) => (item.tunnel_url ? item.tunnel_url + item.url : item.url),
    showImageSlide: (index) => calls.slides.push(index),
    preloadNext: () => { calls.preload += 1; },
    prefetched: new Set(),
    wasPrefetched: (url) => context.prefetched.has(url),
    notifyVisualSourceChange: () => { calls.notify += 1; },
    updateSoundBtnUI: () => {},
    updatePlayBtnUI: () => {},
    startViewTracking: () => { calls.viewTracking += 1; },
    showFlash: (text) => calls.flashes.push(text),
    syncLookAround: () => {},
    setTimeout: (fn, ms) => { calls.timers.push({ fn, ms }); return calls.timers.length; },
    // Resource Timing for the preload fetches, by URL.
    performance: {
      timings: {},
      getEntriesByName(name) { return this.timings[name] || []; },
    },
  };
  vm.createContext(context);
  // The real re-warm check from reels-preload, over the stubbed wasPrefetched.
  const rewarm = html.match(/\n    const PREFETCH_AHEAD = \d+;\n/)[0]
    + html.match(/\n    function unwarmedVideoUrls\([\s\S]*?\n    }\n/)[0];
  vm.runInContext(`${block('reels-stereo')}\n${block('reels-stereo-sync')}\n${rewarm}
    this.api = {
      playbackFor, playbackUrlFor, itemPlaybackUrl, blobFor, applyEntryStereo, syncStereoSource,
      handleStereoFailure, handleSourceFailure, recoverFromMediaError, clearStereoFailure, noteDownload,
      screenState, setScreen, resetScreen, spatialState,
      setLookSource: (key) => { lookSourceKey = key; },
      layout: () => activeVisualLayout,
      crop: () => activeCropLayout,
    };`, context);
  return { ...context.api, context, engine, calls };
}

const sbsPost = {
  media_type: 'video',
  url: '/media/uploads/clip-mono.mp4',
  stereo_url: '/media/uploads/clip.mp4',
  stereo_layout: 'sbs',
  stereo_crop: false,
};

test('mono posts always load their url', () => {
  const { playbackFor, engine } = loadStereo([], { presenting: true });
  const mono = { url: '/media/a.mp4', stereo_layout: 'mono', stereo_url: null };
  assert.deepEqual({ ...playbackFor(mono, mono) }, { url: '/media/a.mp4', layout: 'mono', crop: '' });
  // Older payloads without the field are mono too.
  assert.equal(playbackFor({ url: '/media/b.mp4' }, {}).layout, 'mono');
  engine.presenting = false;
});

test('every entry tells the VR engine its projection, flat when the post has none', () => {
  const { applyEntryStereo, playbackFor, engine } = loadStereo([]);
  const sphere = { url: '/media/a.mp4', stereo_layout: 'mono', projection: 'equirect180' };
  applyEntryStereo(playbackFor(sphere, sphere), sphere);
  const old = { url: '/media/b.mp4' };
  applyEntryStereo(playbackFor(old, old), old);
  assert.deepEqual(engine.projections, ['equirect180', 'flat']);
});

test('3D posts load the 2D rendition in 2D and the stereo file only in VR', () => {
  const { playbackFor, engine } = loadStereo([]);
  assert.deepEqual({ ...playbackFor(sbsPost, sbsPost) }, { url: sbsPost.url, layout: 'mono', crop: '' });
  engine.presenting = true;
  assert.deepEqual({ ...playbackFor(sbsPost, sbsPost) }, { url: sbsPost.stereo_url, layout: 'sbs', crop: '' });
  const tb = { ...sbsPost, stereo_layout: 'tb' };
  assert.equal(playbackFor(tb, tb).layout, 'tb');
  // A stereo file that failed once falls back to the 2D view (mono-flat).
  assert.equal(playbackFor(sbsPost, { stereoFailed: true }).url, sbsPost.url);
});

test('in VR an unmeasured or fast link plays the full-resolution file, a slow one the 2k rendition', () => {
  const { playbackFor, noteDownload, engine } = loadStereo([], { hevc: true });
  const mono = { url: '/media/a.mp4', stereo_layout: 'mono', vr2k_url: '/media/a-2k.mp4' };
  const sbs = { ...sbsPost, vr2k_url: '/media/uploads/clip-2k.mp4' };
  engine.presenting = true;
  // Not measured yet: the master.
  assert.deepEqual({ ...playbackFor(mono, mono) }, { url: mono.url, layout: 'mono', crop: '' });
  assert.deepEqual({ ...playbackFor(sbs, sbs) }, { url: sbs.stereo_url, layout: 'sbs', crop: '' });
  // 10 MB in 2 s = 40 Mbps, three times: still the master.
  for (const name of ['b', 'c', 'd']) noteDownload(`/media/${name}.mp4`, 10e6, 2000);
  assert.equal(playbackFor(mono, mono).url, mono.url);
  // 5 MB in 1.25 s = 32 Mbps: once the median is under 35 Mbps, the rendition.
  for (const name of ['e', 'f', 'g']) noteDownload(`/media/${name}.mp4`, 5e6, 1250);
  assert.deepEqual({ ...playbackFor(mono, mono) }, { url: mono.vr2k_url, layout: 'mono', crop: '' });
  assert.deepEqual({ ...playbackFor(sbs, sbs) }, { url: sbs.vr2k_url, layout: 'sbs', crop: '' });
  // Samples under 1 MB are mostly latency and are ignored.
  noteDownload('/media/h.mp4', 1000, 1000);
  assert.equal(playbackFor(mono, mono).url, mono.vr2k_url);
  // The split-screen preview is not the headset: the master there.
  engine.presenting = false;
  engine.previewSplit = true;
  assert.equal(playbackFor(mono, mono).url, mono.url);
  assert.equal(playbackFor(sbs, sbs).url, sbs.stereo_url);
});

test('in VR one slow download does not drop to the 2k rendition', () => {
  const { playbackFor, noteDownload } = loadStereo([], { presenting: true });
  const mono = { url: '/media/a.mp4', stereo_layout: 'mono', vr2k_url: '/media/a-2k.mp4' };
  // 5 MB in 8 s = 5 Mbps as the only sample: not enough to judge the link.
  noteDownload('/media/b.mp4', 5e6, 8000);
  assert.equal(playbackFor(mono, mono).url, mono.url);
  // Slow, then two fast: the median of three is fast.
  noteDownload('/media/c.mp4', 10e6, 1000);
  noteDownload('/media/d.mp4', 10e6, 1000);
  assert.equal(playbackFor(mono, mono).url, mono.url);
  // Only the last five count: slow samples push the fast ones out.
  for (const name of ['f', 'g']) noteDownload(`/media/${name}.mp4`, 5e6, 8000);
  assert.equal(playbackFor(mono, mono).url, mono.vr2k_url);
  // And the link speeding up again brings the master back.
  for (const name of ['h', 'i', 'j']) noteDownload(`/media/${name}.mp4`, 10e6, 1000);
  assert.equal(playbackFor(mono, mono).url, mono.url);
});

test('in VR downloads served from the HTTP cache do not count as link speed', () => {
  const { playbackFor, noteDownload, context } = loadStereo([], { presenting: true });
  const mono = { url: '/media/a.mp4', stereo_layout: 'mono', vr2k_url: '/media/a-2k.mp4' };
  // A slow link measured over the network: the rendition.
  for (const name of ['b', 'c', 'd']) noteDownload(`/media/${name}.mp4`, 5e6, 8000);
  assert.equal(playbackFor(mono, mono).url, mono.vr2k_url);
  // Instant cache hits must not lift the estimate back over 35 Mbps.
  const cached = { transferSize: 0, decodedBodySize: 10e6 };
  for (const name of ['e', 'f', 'g']) {
    const url = `https://host.example/media/${name}.mp4`;
    context.performance.timings[url] = [cached];
    noteDownload(url, 10e6, 20);
  }
  assert.equal(playbackFor(mono, mono).url, mono.vr2k_url);
  // Cross-origin without Timing-Allow-Origin zeroes both sizes: unknown, so
  // the sample counts like one with no entry at all.
  const opaque = 'https://cdn.example/media/x.mp4';
  context.performance.timings[opaque] = [{ transferSize: 0, decodedBodySize: 0 }];
  for (let i = 0; i < 3; i++) noteDownload(opaque, 10e6, 1000);
  assert.equal(playbackFor(mono, mono).url, mono.url);
});

test('2D plays the full-resolution file, and the 2k rendition of a mono post on a slow link', () => {
  const { playbackFor, noteDownload, engine } = loadStereo([], { hevc: true });
  const mono = { url: '/media/a.mp4', stereo_layout: 'mono', vr2k_url: '/media/a-2k.mp4' };
  // Not measured yet: the master.
  assert.deepEqual({ ...playbackFor(mono, mono) }, { url: mono.url, layout: 'mono', crop: '' });
  // 10 MB in 2 s = 40 Mbps: still the master.
  for (const name of ['b', 'c', 'd']) noteDownload(`/media/${name}.mp4`, 10e6, 2000);
  assert.equal(playbackFor(mono, mono).url, mono.url);
  // 5 MB in 1.25 s = 32 Mbps: once the median is under 35 Mbps, the rendition.
  for (const name of ['e', 'f', 'g']) noteDownload(`/media/${name}.mp4`, 5e6, 1250);
  assert.deepEqual({ ...playbackFor(mono, mono) }, { url: mono.vr2k_url, layout: 'mono', crop: '' });
  // No rendition yet: the url.
  const plain = { url: '/media/p.mp4', stereo_layout: 'mono', vr2k_url: null };
  assert.equal(playbackFor(plain, plain).url, plain.url);
  // On a slow link the 2k also wins over a 2160p H.264 proxy url.
  const proxied = { ...mono, url: '/media/a-preview.mp4', is_proxy: true };
  assert.equal(playbackFor(proxied, proxied).url, mono.vr2k_url);
  // A stereo post's 2k file holds both eyes: 2D keeps the left-eye rendition.
  const sbs = { ...sbsPost, vr2k_url: '/media/uploads/clip-2k.mp4' };
  assert.equal(playbackFor(sbs, sbs).url, sbs.url);
  // The split-screen preview keeps the master, as before.
  engine.previewSplit = true;
  assert.equal(playbackFor(mono, mono).url, mono.url);
});

test('a 2k rendition that fails in 2D falls back to the post url', () => {
  const mono = { media_type: 'video', url: '/media/a.mp4', stereo_layout: 'mono', vr2k_url: '/media/a-2k.mp4' };
  const { syncStereoSource, handleSourceFailure: handleVr2kFailure, playbackFor, noteDownload, context } = loadStereo([mono], { hevc: true });
  for (const name of ['b', 'c', 'd']) noteDownload(`/media/${name}.mp4`, 5e6, 8000);
  syncStereoSource();
  assert.equal(context.video.src, mono.vr2k_url);
  context.video.currentTime = 4;
  assert.equal(handleVr2kFailure(mono), true);
  assert.equal(context.video.src, mono.url);
  // The fallback is the post url, here the feed's H.264 proxy when it has one.
  const proxied = { media_type: 'video', url: '/media/q-preview.mp4', is_proxy: true, stereo_layout: 'mono', vr2k_url: '/media/q-2k.mp4' };
  assert.equal(playbackFor(proxied, proxied).url, proxied.vr2k_url);
  assert.equal(handleVr2kFailure(proxied), true);
  assert.equal(playbackFor(proxied, proxied).url, proxied.url);
  assert.equal(playbackFor(mono, mono).url, mono.url);
  // The url failing too is not this fallback's to handle.
  assert.equal(handleVr2kFailure(mono), false);
  // Nor is a post that was not playing its 2k file.
  const plain = { media_type: 'video', url: '/media/p.mp4', stereo_layout: 'mono', vr2k_url: null };
  assert.equal(handleVr2kFailure(plain), false);
});

// A worker-era mono post: the master, its headset copy and its 2D copy.
const copied = (extra = {}) => ({
  media_type: 'video', url: '/media/m.mp4', display_url: '/media/m-mono.mp4', vr2k_url: '/media/m-2k.mp4',
  stereo_layout: 'mono', master_codec: 'h264', master_mbps: 50, ...extra,
});
const fastLink = (noteDownload) => { for (const name of ['b', 'c', 'd']) noteDownload(`/media/${name}.mp4`, 10e6, 1000); }; // 80 Mbps

test('a 2D viewer on a slow link keeps the 2D copy, not the headset copy', () => {
  const { playbackFor, noteDownload } = loadStereo([], { hevc: true });
  // 10 MB in 8 s = 10 Mbps, three times: a measured slow link.
  for (const name of ['b', 'c', 'd']) noteDownload(`/media/${name}.mp4`, 10e6, 8000);
  const post = copied();
  assert.equal(playbackFor(post, post).url, post.display_url);
  // A legacy post with no 2D copy still drops to its 2k rendition.
  const legacy = copied({ display_url: undefined });
  assert.equal(playbackFor(legacy, legacy).url, legacy.vr2k_url);
});

test('headset plays master when decodable and link is 1.5x its bitrate', () => {
  const { playbackFor, noteDownload } = loadStereo([], { presenting: true, hevc: true });
  const post = copied();
  // Not measured yet: the master, never the 2D copy.
  assert.equal(playbackFor(post, post).url, post.url);
  fastLink(noteDownload);
  assert.equal(playbackFor(post, post).url, post.url);
  const hevc = copied({ master_codec: 'hevc' });
  assert.equal(playbackFor(hevc, hevc).url, hevc.url);
  const sbs = { ...sbsPost, vr2k_url: '/media/uploads/clip-2k.mp4', master_codec: 'h264', master_mbps: 50 };
  assert.equal(playbackFor(sbs, sbs).url, sbs.stereo_url);
});

test('headset plays copy when link is under 1.5x master bitrate', () => {
  const { playbackFor, noteDownload } = loadStereo([], { presenting: true, hevc: true });
  fastLink(noteDownload);
  // 80 Mbps carries 50 Mbps with room (75), not 60 Mbps (90).
  const heavy = copied({ master_mbps: 60 });
  assert.equal(playbackFor(heavy, heavy).url, heavy.vr2k_url);
  const sbs = { ...sbsPost, vr2k_url: '/media/uploads/clip-2k.mp4', master_codec: 'h264', master_mbps: 60 };
  assert.equal(playbackFor(sbs, sbs).url, sbs.vr2k_url);
  // No copy yet: the master whatever the link.
  const bare = copied({ master_mbps: 60, vr2k_url: null });
  assert.equal(playbackFor(bare, bare).url, bare.url);
});

test('headset plays copy when master codec is not decodable (mvhevc, vc1)', () => {
  const { playbackFor } = loadStereo([], { presenting: true, hevc: false });
  for (const codec of ['mvhevc', 'vc1', 'unknown', 'hevc']) {
    const post = copied({ master_codec: codec });
    assert.equal(playbackFor(post, post).url, post.vr2k_url, codec);
  }
});

test('media error on master in VR moves to the headset copy', () => {
  const post = copied();
  const { handleSourceFailure, playbackFor, context } = loadStereo([post], { presenting: true });
  assert.equal(playbackFor(post, post).url, post.url);
  context.video.currentTime = 3;
  assert.equal(handleSourceFailure(post), true);
  assert.equal(post.masterFailed, true);
  assert.equal(context.video.src, post.vr2k_url);
  // The copy failing too is not this fallback's.
  assert.equal(handleSourceFailure(post), false);
});

test('media error on the 2D copy moves to the master', () => {
  const post = copied();
  const { handleSourceFailure, playbackFor, context } = loadStereo([post]);
  assert.equal(playbackFor(post, post).url, post.display_url);
  assert.equal(handleSourceFailure(post), true);
  assert.equal(post.copyFailed, true);
  assert.equal(context.video.src, post.url);
  assert.equal(handleSourceFailure(post), false);
  // A 3D post's 2D copy is its url: the master is cropped to the left eye.
  const sbs = { ...sbsPost };
  const { handleSourceFailure: fail3d, playbackFor: play3d } = loadStereo([sbs]);
  assert.equal(fail3d(sbs), true);
  assert.deepEqual({ ...play3d(sbs, sbs) }, { url: sbs.stereo_url, layout: 'sbs', crop: 'sbs' });
});

// A 360° worker-era post in LOOK AROUND (the look block names it by screenKey).
const pano = (extra = {}) => copied({ post_id: 'p', projection: 'equirect360', ...extra });
const slowLink = (noteDownload) => { for (const name of ['b', 'c', 'd']) noteDownload(`/media/${name}.mp4`, 10e6, 8000); }; // 10 Mbps

test('LOOK AROUND plays the master on a link measured fast enough for it', () => {
  const { playbackFor, noteDownload, setLookSource } = loadStereo([]);
  const post = pano();
  setLookSource('p');
  fastLink(noteDownload);
  assert.deepEqual({ ...playbackFor(post, post) }, { url: post.url, layout: 'mono', crop: '' });
  // A legacy payload without master_mbps needs the fixed 35 Mbps.
  const legacy = pano({ master_mbps: undefined });
  assert.equal(playbackFor(legacy, legacy).url, legacy.url);
});

test('LOOK AROUND plays the headset copy on an unmeasured or slow link', () => {
  const unmeasured = loadStereo([]);
  unmeasured.setLookSource('p');
  const post = pano();
  // Not measured yet counts as slow here, unlike in the headset.
  assert.equal(unmeasured.playbackFor(post, post).url, post.vr2k_url);

  const slow = loadStereo([]);
  slow.setLookSource('p');
  slowLink(slow.noteDownload);
  assert.equal(slow.playbackFor(post, post).url, post.vr2k_url);
  const legacy = pano({ master_mbps: undefined });
  assert.equal(slow.playbackFor(legacy, legacy).url, legacy.vr2k_url);

  const fast = loadStereo([]);
  fast.setLookSource('p');
  fastLink(fast.noteDownload);
  // 80 Mbps does not carry a 60 Mbps master with room (90).
  const heavy = pano({ master_mbps: 60 });
  assert.equal(fast.playbackFor(heavy, heavy).url, heavy.vr2k_url);
});

test('LOOK AROUND plays the headset copy when the master cannot play here', () => {
  const { playbackFor, noteDownload, setLookSource } = loadStereo([]);
  setLookSource('p');
  fastLink(noteDownload);
  const vc1 = pano({ master_codec: 'vc1' });
  assert.equal(playbackFor(vc1, vc1).url, vc1.vr2k_url);
  const failed = pano({ masterFailed: true });
  assert.equal(playbackFor(failed, failed).url, failed.vr2k_url);
});

test('a 3D post in LOOK AROUND crops the left eye of its master or headset copy', () => {
  const sbs = { ...sbsPost, post_id: 'p', projection: 'equirect180', vr2k_url: '/media/uploads/clip-2k.mp4', master_codec: 'h264', master_mbps: 50 };
  const fast = loadStereo([]);
  fast.setLookSource('p');
  fastLink(fast.noteDownload);
  assert.deepEqual({ ...fast.playbackFor(sbs, sbs) }, { url: sbs.stereo_url, layout: 'sbs', crop: 'sbs' });
  const unmeasured = loadStereo([]);
  unmeasured.setLookSource('p');
  assert.deepEqual({ ...unmeasured.playbackFor(sbs, sbs) }, { url: sbs.vr2k_url, layout: 'sbs', crop: 'sbs' });
});

test('LOOK AROUND keeps the 2D copy when the headset copy failed, and changes only its own post', () => {
  const { playbackFor, setLookSource } = loadStereo([]);
  setLookSource('p');
  const failed = pano({ vr2kFailed: true });
  assert.equal(playbackFor(failed, failed).url, failed.display_url);
  const other = pano({ post_id: 'q' });
  assert.equal(playbackFor(other, other).url, other.display_url);
  // In the headset the VR rule decides: unmeasured keeps the master.
  const vr = loadStereo([], { presenting: true });
  vr.setLookSource('p');
  const post = pano();
  assert.equal(vr.playbackFor(post, post).url, post.url);
});

test('a master that fails in LOOK AROUND moves to the headset copy, then the 2D copy', () => {
  const post = pano();
  const { handleSourceFailure, playbackFor, noteDownload, setLookSource, context } = loadStereo([post]);
  setLookSource('p');
  fastLink(noteDownload);
  assert.equal(playbackFor(post, post).url, post.url);
  assert.equal(handleSourceFailure(post), true);
  assert.equal(post.masterFailed, true);
  assert.equal(context.video.src, post.vr2k_url);
  assert.equal(handleSourceFailure(post), true);
  assert.equal(post.vr2kFailed, true);
  assert.equal(context.video.src, post.display_url);
});

test('no overlay while a fallback remains', () => {
  const post = copied();
  const { recoverFromMediaError } = loadStereo([post], { presenting: true });
  // Master, then the headset copy: one fallback, then none.
  assert.equal(recoverFromMediaError(post), true);
  assert.equal(recoverFromMediaError(post), false);
  const plain = { media_type: 'video', url: '/media/p.mp4', stereo_layout: 'mono' };
  const { recoverFromMediaError: recoverPlain } = loadStereo([plain]);
  assert.equal(recoverPlain(plain), false);
});

test('image renditions: 2D WebP in 2D, VR WebP in the headset, original without them', () => {
  const { playbackFor, engine } = loadStereo([]);
  const image = {
    media_type: 'image', url: '/media/a.png', stereo_layout: 'mono',
    display_url: '/media/a-2d.webp', vr_url: '/media/a-vr.webp',
  };
  assert.deepEqual({ ...playbackFor(image, image) }, { url: image.display_url, layout: 'mono', crop: '' });
  engine.presenting = true;
  assert.deepEqual({ ...playbackFor(image, image) }, { url: image.vr_url, layout: 'mono', crop: '' });
  // Older payloads have neither field: the original everywhere.
  const old = { media_type: 'image', url: '/media/b.png', stereo_layout: 'mono' };
  assert.equal(playbackFor(old, old).url, old.url);
  engine.presenting = false;
  assert.equal(playbackFor(old, old).url, old.url);
  // A stereo still keeps the stereo file in VR and its left eye's 2D WebP in 2D.
  const sbs = {
    media_type: 'image', url: '/media/s-mono.png', stereo_url: '/media/s.png', stereo_layout: 'sbs',
    stereo_crop: false, display_url: '/media/s-mono-2d.webp', vr_url: '/media/s-mono-2d.webp',
  };
  assert.equal(playbackFor(sbs, sbs).url, sbs.display_url);
  engine.presenting = true;
  assert.deepEqual({ ...playbackFor(sbs, sbs) }, { url: sbs.stereo_url, layout: 'sbs', crop: '' });
  // A still cropped from the stereo file in 2D never takes display_url.
  const crop = { ...sbs, url: '/media/s.png', stereo_crop: true, display_url: '/media/s.png' };
  engine.presenting = false;
  assert.equal(playbackFor(crop, crop).crop, 'sbs');
});

test('an image post preloads its cover rendition, a video its own playback url', () => {
  const { itemPlaybackUrl, engine } = loadStereo([]);
  const post = {
    media_type: 'image', url: '/media/a.png', stereo_layout: 'mono',
    images: [{ url: '/media/a.png', display_url: '/media/a-2d.webp', vr_url: '/media/a-vr.webp' }],
  };
  assert.equal(itemPlaybackUrl(post), '/media/a-2d.webp');
  engine.presenting = true;
  assert.equal(itemPlaybackUrl(post), '/media/a-vr.webp');
  assert.equal(itemPlaybackUrl({ media_type: 'video', url: '/media/b.mp4', stereo_layout: 'mono' }), '/media/b.mp4');
});

test('in VR a post without a 2k rendition keeps the master', () => {
  const { playbackFor } = loadStereo([], { presenting: true });
  const mono = { url: '/media/a.mp4', stereo_layout: 'mono', vr2k_url: null };
  assert.equal(playbackFor(mono, mono).url, mono.url);
  assert.equal(playbackFor(sbsPost, sbsPost).url, sbsPost.stereo_url);
});

test('the desktop split-screen VR preview loads the stereo file like a headset', () => {
  const { playbackFor, engine } = loadStereo([]);
  engine.previewSplit = true;
  assert.equal(playbackFor(sbsPost, sbsPost).url, sbsPost.stereo_url);
  engine.previewSplit = false;
  assert.equal(playbackFor(sbsPost, sbsPost).url, sbsPost.url);
});

test('legacy stereo files without a rendition are cropped to the left eye in 2D', () => {
  const { playbackFor, applyEntryStereo, context, engine, layout, crop } = loadStereo([]);
  const legacy = { url: '/media/3d/a.mp4', stereo_url: '/media/3d/a.mp4', stereo_layout: 'sbs', stereo_crop: true };
  const flat = playbackFor(legacy, legacy);
  assert.deepEqual({ ...flat }, { url: legacy.url, layout: 'sbs', crop: 'sbs' });
  applyEntryStereo(flat);
  assert.ok(context.videoWrap.classList.contains('stereo-crop-sbs'));
  assert.equal(crop(), 'sbs');
  assert.equal(layout(), 'sbs');
  assert.deepEqual(engine.layouts, ['sbs']);

  const tb = { ...legacy, stereo_layout: 'tb' };
  applyEntryStereo(playbackFor(tb, tb));
  assert.ok(context.videoWrap.classList.contains('stereo-crop-tb'));
  assert.ok(!context.videoWrap.classList.contains('stereo-crop-sbs'));

  // In VR the raw file is split per eye, never cropped.
  engine.presenting = true;
  applyEntryStereo(playbackFor(legacy, legacy));
  assert.equal(crop(), '');
  assert.equal(context.videoWrap.classList.values.size, 0);
});

test('cached blobs are only reused for the URL they were fetched from', () => {
  const { blobFor, context } = loadStereo([]);
  context.blobUrlMap[1] = 'blob:mono';
  context.blobSourceMap[1] = '/media/uploads/clip-mono.mp4';
  assert.equal(blobFor(1, '/media/uploads/clip-mono.mp4'), 'blob:mono');
  assert.equal(blobFor(1, '/media/uploads/clip.mp4'), '');
  assert.equal(blobFor(2, '/media/uploads/clip-mono.mp4'), '');
});

test('entering and leaving VR swaps the source in place and keeps the playhead', async () => {
  const post = { ...sbsPost, tunnel_url: '' };
  const { syncStereoSource, context, engine, calls, layout } = loadStereo([post]);
  const { video } = context;
  video.src = post.url;
  video.currentTime = 12.5;
  video.paused = false;

  engine.presenting = true;
  syncStereoSource();
  assert.equal(video.src, post.stereo_url);
  assert.equal(layout(), 'sbs');
  assert.equal(engine.layouts.at(-1), 'sbs');
  assert.equal(video.plays, 1, 'keeps playing');
  assert.equal(video.pauses, 0, 'a playing reel is not paused by the swap');
  video.currentTime = 0; // a new src starts at 0 ...
  video.fire('loadedmetadata'); // ... until metadata restores the playhead
  assert.equal(video.currentTime, 12.5);
  assert.equal(calls.viewTracking, 0, 'no new view is recorded');

  video.currentTime = 20;
  video.paused = true;
  engine.presenting = false;
  syncStereoSource();
  assert.equal(video.src, post.url);
  assert.equal(layout(), 'mono');
  assert.equal(video.plays, 1, 'stays paused');
  // The real element autoplays on a new src; pause() after the swap stops it.
  assert.equal(video.pauses, 1, 'a paused reel is re-paused so autoplay cannot restart it');
  video.fire('loadedmetadata');
  assert.equal(video.currentTime, 20);

  // Nothing to swap: same source, no reload.
  const before = calls.preload;
  syncStereoSource();
  assert.equal(calls.preload, before);
});

test('a swipe during the swap does not seek the next reel to the old playhead', () => {
  const post = { ...sbsPost, tunnel_url: '' };
  const { syncStereoSource, context, engine } = loadStereo([post]);
  const { video } = context;
  video.src = post.url;
  video.currentTime = 12.5;
  video.paused = false;

  engine.presenting = true;
  syncStereoSource();
  assert.equal(video.src, post.stereo_url);
  // The user swipes before the stereo file's metadata arrives.
  video.src = '/media/uploads/next-reel.mp4';
  video.currentTime = 0;
  video.fire('loadedmetadata');
  assert.equal(video.currentTime, 0, 'the next reel starts at its own beginning');
});

test('image posts re-show the current slide on a VR switch', () => {
  const post = { media_type: 'image', url: '/m/a-mono.png', stereo_url: '/m/a.png', stereo_layout: 'sbs' };
  const { syncStereoSource, context, calls } = loadStereo([post]);
  context.imagePostSlides = [post, post];
  context.imageSlideIndex = 1;
  vm.runInContext('imagePostSlides = this.imagePostSlides; imageSlideIndex = 1;', context);
  syncStereoSource();
  assert.deepEqual(calls.slides, [1]);
  assert.equal(calls.notify, 1);
});

test('the filename/folder SBS heuristic is gone from the player', () => {
  assert.ok(!/\(sbs\|3d\)/.test(html), 'no filename regex');
  assert.ok(!html.includes('WebXRVR.setStereo(isSbs)'));
});

test('an image-post VR switch re-warms the next item for the new state', () => {
  const post = { media_type: 'image', url: '/m/a-mono.png', stereo_url: '/m/a.png', stereo_layout: 'sbs' };
  const { syncStereoSource, calls } = loadStereo([post, sbsPost]);
  syncStereoSource();
  assert.equal(calls.preload, 1);
});

test('a mono reel re-warms the next reel on a VR switch unless its opening is prefetched', () => {
  const mono = { media_type: 'video', url: '/media/uploads/a.mp4' };
  const { syncStereoSource, context, engine, calls } = loadStereo([mono, sbsPost]);
  context.video.src = mono.url;
  // The next reel's VR variant is not fetched yet; the source itself does not change.
  engine.presenting = true;
  syncStereoSource();
  assert.equal(context.video.src, mono.url);
  assert.equal(calls.preload, 1);
  // The next reel's VR (stereo) variant is already prefetched: no re-warm.
  context.prefetched.add(sbsPost.stereo_url);
  syncStereoSource();
  assert.equal(calls.preload, 1);
  // Leaving VR: the warmed stereo variant is stale for 2D.
  engine.presenting = false;
  syncStereoSource();
  assert.equal(calls.preload, 2);
});

test('a VR switch re-warms when only the reel two ahead changes file', () => {
  const mono = { media_type: 'video', url: '/media/uploads/a.mp4' };
  const flat = { media_type: 'video', url: '/media/uploads/b.mp4' };
  const { syncStereoSource, context, engine, calls } = loadStereo([mono, flat, sbsPost]);
  context.video.src = mono.url;
  context.prefetched.add(flat.url);
  engine.presenting = true;
  syncStereoSource();
  assert.equal(calls.preload, 1, 'the SBS post two ahead now plays its stereo file');
  context.prefetched.add(sbsPost.stereo_url);
  syncStereoSource();
  assert.equal(calls.preload, 1);
});

test('VR entry swaps the source once, from the onEnterVR callback only', () => {
  const entry = html.slice(html.indexOf("showFlash('ENTERING IMMERSIVE VR')") - 400, html.indexOf("showFlash('ENTERING IMMERSIVE VR')") + 200);
  assert.ok(!entry.includes('syncStereoSource()'), 'no second swap after enterVR resolves');
  assert.match(html, /onEnterVR: \(\) => \{\s*syncStereoSource\(\);/);
});

test('a stereo failure retries once, then stays on 2D with a notice', () => {
  const item = { ...sbsPost };
  const { syncStereoSource, handleStereoFailure, layout, context, calls } = loadStereo([item], { presenting: true });
  context.video.currentTime = 7;
  syncStereoSource();
  assert.equal(context.video.getAttribute('src'), '/media/uploads/clip.mp4');
  assert.equal(layout(), 'sbs');

  // First failure (say a transient 404): 2D now, stereo again after 5 s.
  // The failed element reports currentTime 0; the fallback keeps the playhead.
  context.video.currentTime = 0;
  assert.equal(handleStereoFailure(item), true);
  assert.equal(context.video.getAttribute('src'), '/media/uploads/clip-mono.mp4');
  context.video.duration = 30;
  context.video.fire('loadedmetadata');
  assert.equal(context.video.currentTime, 7);
  assert.equal(calls.timers.length, 1);
  assert.equal(calls.timers[0].ms, 5000);
  assert.deepEqual(calls.flashes, []);
  calls.timers[0].fn();
  assert.equal(context.video.getAttribute('src'), '/media/uploads/clip.mp4', 'retry loads stereo');

  // Second failure: stays 2D, no further retry, user is told.
  assert.equal(handleStereoFailure(item), true);
  assert.equal(context.video.getAttribute('src'), '/media/uploads/clip-mono.mp4');
  assert.equal(calls.timers.length, 1);
  assert.equal(calls.flashes.length, 1);
  assert.match(calls.flashes[0], /3D UNAVAILABLE/);
  // A 2D error is a real error, not another stereo fallback.
  assert.equal(handleStereoFailure(item), false);
});

test('the stereo retry is dropped once the user has left the post', () => {
  const item = { ...sbsPost };
  const other = { ...sbsPost, url: '/m/b-mono.mp4', stereo_url: '/m/b.mp4' };
  const { syncStereoSource, handleStereoFailure, clearStereoFailure, context, calls } = loadStereo([item, other], { presenting: true });
  syncStereoSource();
  handleStereoFailure(item);
  vm.runInContext('idx = 1;', context);
  clearStereoFailure(item);
  calls.timers[0].fn();
  assert.equal(item.stereoFailed, false);
  assert.equal(item.stereoFailures, 0);
  assert.notEqual(context.video.getAttribute('src'), '/media/uploads/clip.mp4');
});

test('leaving a post clears its 3D failure in loadVideo', () => {
  const load = html.slice(html.indexOf('function loadVideo('), html.indexOf('pruneBlobCache(idx);', html.indexOf('function loadVideo(')));
  assert.match(load, /clearStereoFailure\(videoData\[idx\]\)/);
});

test('entering VR keeps a paused reel paused', () => {
  const xr = readFileSync(join(here, '..', '..', 'ui', 'assets', 'webxr_vr.js'), 'utf-8');
  const entry = xr.slice(xr.indexOf("if (sceneMode === 'reels') {", xr.indexOf('Entered immersive session')), xr.indexOf('callbacks.onEnterVR()'));
  assert.ok(entry.includes('videoElement.muted = false'));
  assert.ok(!/videoElement\.play\(/.test(entry), 'no play() on entry');
});

// Viewer screen override (SCREEN in the VR dock).
const flatPost = { post_id: 'p-flat', media_type: 'video', url: '/media/uploads/flat.mp4', stereo_layout: 'mono', aspect: 0.5625 };

test('the screen picker starts at the post type, for video and photo posts, not static ones', () => {
  const sphere = { ...sbsPost, post_id: 'p-sphere', projection: 'equirect180', aspect: 1 };
  const image = { post_id: 'p-img', media_type: 'image', url: '/media/uploads/a.webp' };
  const still360 = { post_id: 'p-img360', media_type: 'image', url: '/media/uploads/b.jpg', projection: 'equirect360', stereo_layout: 'tb', stereo_url: '/media/uploads/b-tb.jpg' };
  const card = { post_id: 'p-static', media_type: 'static', url: '/media/uploads/c.png' };
  const { screenState, context } = loadStereo([flatPost, sphere, image, still360, card], { presenting: true });
  assert.deepEqual({ ...screenState() }, { projection: 'flat', stereo: 'mono', overridden: false });
  vm.runInContext('idx = 1;', context);
  assert.deepEqual({ ...screenState() }, { projection: 'equirect180', stereo: 'sbs', overridden: false });
  vm.runInContext('idx = 2;', context);
  assert.deepEqual({ ...screenState() }, { projection: 'flat', stereo: 'mono', overridden: false });
  vm.runInContext('idx = 3;', context);
  assert.deepEqual({ ...screenState() }, { projection: 'equirect360', stereo: 'tb', overridden: false });
  vm.runInContext('idx = 4;', context);
  assert.equal(screenState(), null);
});

// Photo posts: all slides share the post's projection and stereo layout.
const photoSlides = [
  { url: '/media/uploads/p1.jpg', display_url: '/media/uploads/p1-2d.webp', vr_url: '/media/uploads/p1-vr.webp', stereo_layout: 'mono' },
  { url: '/media/uploads/p2.jpg', display_url: '/media/uploads/p2-2d.webp', vr_url: '/media/uploads/p2-vr.webp', stereo_layout: 'mono' },
];

test('a 180/360 photo loads its original on the sphere in VR, and its 2D WebP in 2D', () => {
  const post = { post_id: 'p-pano', media_type: 'image', url: photoSlides[0].url, stereo_layout: 'mono', projection: 'equirect360', images: photoSlides };
  const { playbackFor, itemPlaybackUrl, engine } = loadStereo([post]);
  assert.deepEqual({ ...playbackFor(photoSlides[1], post) }, { url: photoSlides[1].display_url, layout: 'mono', crop: '' });
  engine.presenting = true;
  assert.deepEqual({ ...playbackFor(photoSlides[1], post) }, { url: photoSlides[1].url, layout: 'mono', crop: '' });
  assert.equal(itemPlaybackUrl(post), photoSlides[0].url, 'the preloader warms the same file');
  // A flat photo keeps its VR WebP.
  const flat = { ...post, projection: 'flat' };
  assert.equal(playbackFor(photoSlides[1], flat).url, photoSlides[1].vr_url);
  // A stereo 360 photo keeps its full stereo file, each eye its half.
  const tbSlide = { url: '/media/uploads/t-left.jpg', stereo_url: '/media/uploads/t.jpg', stereo_layout: 'tb', vr_url: '/media/uploads/t-left-vr.webp' };
  const tbPost = { ...post, stereo_layout: 'tb', stereo_url: tbSlide.stereo_url, images: [tbSlide] };
  assert.deepEqual({ ...playbackFor(tbSlide, tbPost) }, { url: tbSlide.stereo_url, layout: 'tb', crop: '' });
});

test('a 360 photo stays off the spatial (sbsd) path, and a failed 3D one shows its left-eye rendition', () => {
  const slide = { url: '/media/uploads/m.jpg', vr_url: '/media/uploads/m-vr.webp', display_url: '/media/uploads/m-2d.webp', depth_url: '/media/uploads/m-depth.webp', stereo_layout: 'mono' };
  const pano = { post_id: 'p-depth', media_type: 'image', url: slide.url, stereo_layout: 'mono', projection: 'equirect360', images: [slide] };
  const { playbackFor, spatialState, context } = loadStereo([pano], { presenting: true });
  vm.runInContext('spatialEnabled = true;', context);
  assert.deepEqual({ ...playbackFor(slide, pano) }, { url: slide.url, layout: 'mono', crop: '' });
  assert.equal(spatialState().available, false);
  // The same photo posted flat keeps its spatial view.
  const flat = { ...pano, projection: 'flat' };
  assert.equal(playbackFor(slide, flat).layout, 'sbsd');
  // A 3D 360 photo whose stereo file failed: the left eye, not the 2D WebP.
  const tbSlide = { url: '/media/uploads/t-left.jpg', stereo_url: '/media/uploads/t.jpg', stereo_layout: 'tb', display_url: '/media/uploads/t-left-2d.webp', vr_url: '/media/uploads/t-left-vr.webp' };
  const tbPost = { post_id: 'p-tbf', media_type: 'image', url: tbSlide.url, stereo_url: tbSlide.stereo_url, stereo_layout: 'tb', projection: 'equirect360', images: [tbSlide], stereoFailed: true };
  assert.deepEqual({ ...playbackFor(tbSlide, tbPost) }, { url: tbSlide.url, layout: 'mono', crop: '' });
});

test('every slide of a photo post goes to the engine with its projection and the post key', () => {
  const post = { post_id: 'p-pano', media_type: 'image', url: photoSlides[0].url, stereo_layout: 'mono', projection: 'equirect180', images: photoSlides };
  const other = { post_id: 'p-next', media_type: 'image', url: '/media/uploads/n.jpg', stereo_layout: 'mono', projection: 'equirect180' };
  const { applyEntryStereo, playbackFor, engine } = loadStereo([post, other], { presenting: true });
  for (const slide of photoSlides) applyEntryStereo(playbackFor(slide, post), post);
  applyEntryStereo(playbackFor(other, other), other);
  assert.deepEqual(engine.projections, ['equirect180', 'equirect180', 'equirect180']);
  assert.deepEqual(engine.projectionKeys, ['p-pano', 'p-pano', 'p-next']);
  assert.deepEqual(engine.layouts, ['mono', 'mono', 'mono']);
  // A video sends no key: each new source of it faces the head, as before.
  const video = { ...sbsPost, post_id: 'p-vid', projection: 'equirect360' };
  applyEntryStereo(playbackFor(video, video), video);
  assert.equal(engine.projectionKeys[3], undefined);
});

test('a screen override on a photo post applies to every slide, with the full-frame file', () => {
  const post = { post_id: 'p-photo', media_type: 'image', url: photoSlides[0].url, stereo_layout: 'mono', projection: 'flat', aspect: 2, images: photoSlides };
  const { setScreen, resetScreen, screenState, playbackFor, calls, context } = loadStereo([post], { presenting: true });
  context.slides = photoSlides;
  vm.runInContext('imagePostSlides = this.slides; imageSlideIndex = 1;', context);
  setScreen({ projection: 'equirect360', stereo: 'sbs' });
  assert.deepEqual({ ...screenState() }, { projection: 'equirect360', stereo: 'sbs', overridden: true });
  for (const slide of photoSlides) {
    assert.deepEqual({ ...playbackFor(slide, post) }, { url: slide.url, layout: 'sbs', crop: '', projection: 'equirect360' });
  }
  assert.deepEqual(calls.slides, [1], 'the current slide is shown again under the pick');
  resetScreen();
  assert.equal(screenState().overridden, false);
  assert.deepEqual({ ...playbackFor(photoSlides[0], post) }, { url: photoSlides[0].vr_url, layout: 'mono', crop: '' });
  // A 3D photo post plays its slides' full stereo files under any pick.
  const tbSlide = { url: '/media/uploads/t-left.jpg', stereo_url: '/media/uploads/t.jpg', stereo_layout: 'tb' };
  const tbPost = { post_id: 'p-tb', media_type: 'image', url: tbSlide.url, stereo_url: tbSlide.stereo_url, stereo_layout: 'tb', projection: 'equirect360', images: [tbSlide] };
  const tb = loadStereo([tbPost], { presenting: true });
  tb.setScreen({ projection: 'equirect180' });
  assert.deepEqual({ ...tb.playbackFor(tbSlide, tbPost) }, { url: tbSlide.stereo_url, layout: 'tb', crop: '', projection: 'equirect180' });
});

test('a screen override sets projection, stereo and a measured aspect on the same file', () => {
  const post = { ...flatPost };
  const { screenState, setScreen, playbackFor, context, engine, layout } = loadStereo([post]);
  engine.previewMono = true;
  context.video.src = post.url;
  setScreen({ projection: 'equirect360' });
  assert.equal(engine.projections.at(-1), 'equirect360');
  // The post's aspect no longer holds: 0 lets the engine measure the frame.
  assert.equal(engine.aspects.at(-1), 0);
  setScreen({ stereo: 'sbs' });
  assert.equal(layout(), 'sbs');
  assert.equal(engine.layouts.at(-1), 'sbs');
  assert.equal(engine.projections.at(-1), 'equirect360', 'the other half of the pick is kept');
  assert.equal(context.video.getAttribute('src'), post.url, 'a 2D post keeps its full-frame file');
  setScreen({ stereo: 'tb' });
  assert.deepEqual({ ...playbackFor(post, post) }, { url: post.url, layout: 'tb', crop: '', projection: 'equirect360' });
  assert.deepEqual({ ...screenState() }, { projection: 'equirect360', stereo: 'tb', overridden: true });
});

test('a screen override on a 3D post plays its full stereo file, even as 2D', () => {
  const post = { ...sbsPost, post_id: 'p-3d', aspect: 0.5625 };
  const { setScreen, playbackFor, context, engine, layout } = loadStereo([post]);
  // A one-view preview shows a 3D post's left-eye file by default ...
  engine.previewMono = true;
  assert.equal(playbackFor(post, post).url, post.url);
  context.video.src = post.url;
  // ... an override never does: 2D shows the whole side-by-side frame.
  setScreen({ stereo: 'mono' });
  assert.equal(context.video.getAttribute('src'), post.stereo_url);
  assert.equal(layout(), 'mono');
  assert.equal(engine.aspects.at(-1), 0);
  // Same in the headset.
  engine.previewMono = false;
  engine.presenting = true;
  assert.deepEqual({ ...playbackFor(post, post) }, { url: post.stereo_url, layout: 'mono', crop: '', projection: 'flat' });
  setScreen({ stereo: 'tb' });
  assert.equal(playbackFor(post, post).url, post.stereo_url);
});

test('the post half / full call goes to the engine; an override leaves it to the frame', () => {
  const post = { ...sbsPost, post_id: 'p-full', aspect: 0.889, stereo_half: false };
  const { applyEntryStereo, playbackFor, setScreen, context, engine } = loadStereo([post], { presenting: true });
  context.video.src = post.stereo_url;
  applyEntryStereo(playbackFor(post, post), post);
  assert.equal(engine.halves.at(-1), false);
  setScreen({ projection: 'equirect180' });
  assert.equal(engine.aspects.at(-1), 0);
  assert.equal(engine.halves.at(-1), null);
});

test('the post geometry labels go to the engine; an override drops them', () => {
  const post = { ...sbsPost, post_id: 'p-rl', projection: 'equirect180', geometry: { eye_order: 'rl' } };
  const plain = { ...sbsPost, post_id: 'p-plain', projection: 'equirect180' };
  const { applyEntryStereo, playbackFor, setScreen, context, engine } = loadStereo([post, plain], { presenting: true });
  context.video.src = post.stereo_url;
  applyEntryStereo(playbackFor(post, post), post);
  assert.deepEqual(engine.geometries.at(-1), { eye_order: 'rl' });
  setScreen({ projection: 'equirect360' });
  assert.equal(engine.geometries.at(-1), null);
  vm.runInContext('idx = 1;', context);
  applyEntryStereo(playbackFor(plain, plain), plain);
  assert.equal(engine.geometries.at(-1), null, 'a post without labels sends none');
});

test('the engine gets the eye window of the post\'s own frame, whatever plays', () => {
  const canon = { ...sbsPost, post_id: 'p-canon', projection: 'equirect180', width: 8192, height: 4320,
    geometry: { lens: { kind: 'fisheye', arrangement: 'sbs', fov: 190, circle: 0.979 } } };
  const stacked = { ...canon, post_id: 'p-tb', stereo_layout: 'tb', width: 4000, height: 4000 };
  const still = { ...canon, post_id: 'p-mono', stereo_layout: 'mono', stereo_url: null, width: 8192, height: 5464 };
  const sizeless = { ...canon, post_id: 'p-old', width: undefined, height: 0 };
  const { applyEntryStereo, playbackFor, context, engine } = loadStereo([canon, stacked, still, sizeless], { presenting: true });
  context.video.src = canon.stereo_url;
  applyEntryStereo(playbackFor(canon, canon), canon);
  assert.equal(engine.eyeWindows.at(-1), 4096 / 4320);
  // Its stereo file failed: the 2D copy plays (stretched to 1:1), the window is the post's.
  canon.stereoFailed = true;
  const fallback = playbackFor(canon, canon);
  assert.equal(fallback.layout, 'mono');
  applyEntryStereo(fallback, canon);
  assert.equal(engine.eyeWindows.at(-1), 4096 / 4320);
  applyEntryStereo(playbackFor(stacked, stacked), stacked);
  assert.equal(engine.eyeWindows.at(-1), 2);
  applyEntryStereo(playbackFor(still, still), still);
  assert.equal(engine.eyeWindows.at(-1), 8192 / 5464);
  applyEntryStereo(playbackFor(sizeless, sizeless), sizeless);
  assert.equal(engine.eyeWindows.at(-1), 0, 'no size: the labels stay neutral');
});

test('a screen override skips the spatial version', () => {
  const post = { ...flatPost, depth_url: '/media/uploads/flat-sbsd.mp4' };
  const { setScreen, spatialState, playbackFor, engine } = loadStereo([post], { presenting: true });
  assert.equal(playbackFor(post, post).layout, 'sbsd');
  assert.equal(spatialState().available, true);
  setScreen({ projection: 'equirect180' });
  assert.deepEqual({ ...playbackFor(post, post) }, { url: post.url, layout: 'mono', crop: '', projection: 'equirect180' });
  assert.equal(spatialState().available, false, 'the dock 3D button is off while overridden');
  assert.equal(engine.layouts.at(-1), 'mono');
});

test('DEFAULT, or picking the post type again, restores the post screen', () => {
  const post = { ...sbsPost, post_id: 'p-3d', projection: 'equirect180', aspect: 1 };
  const { setScreen, resetScreen, screenState, context, engine, layout } = loadStereo([post], { presenting: true });
  context.video.src = post.stereo_url;
  setScreen({ projection: 'flat', stereo: 'tb' });
  assert.equal(screenState().overridden, true);
  resetScreen();
  assert.deepEqual({ ...screenState() }, { projection: 'equirect180', stereo: 'sbs', overridden: false });
  assert.equal(layout(), 'sbs');
  assert.equal(engine.projections.at(-1), 'equirect180');
  assert.equal(engine.aspects.at(-1), 1, 'the post aspect applies again');
  assert.equal(context.video.getAttribute('src'), post.stereo_url);

  setScreen({ stereo: 'mono' });
  assert.equal(screenState().overridden, true);
  setScreen({ stereo: 'sbs' });
  assert.equal(screenState().overridden, false, 'the post own type drops the override');
});

test('each post keeps its own screen override, and none applies outside VR', () => {
  const a = { ...flatPost };
  const b = { ...flatPost, post_id: 'p-other', url: '/media/uploads/other.mp4' };
  const { setScreen, screenState, playbackFor, context, engine } = loadStereo([a, b], { presenting: true });
  setScreen({ projection: 'equirect360', stereo: 'sbs' });
  vm.runInContext('idx = 1;', context);
  assert.deepEqual({ ...screenState() }, { projection: 'flat', stereo: 'mono', overridden: false });
  vm.runInContext('idx = 0;', context);
  assert.deepEqual({ ...screenState() }, { projection: 'equirect360', stereo: 'sbs', overridden: true });
  // The 2D player shows the post as uploaded.
  engine.presenting = false;
  assert.deepEqual({ ...playbackFor(a, a) }, { url: a.url, layout: 'mono', crop: '' });
});

test('a failing stereo file under a screen override falls back to the post type', () => {
  const post = { ...sbsPost, post_id: 'p-3d' };
  const { setScreen, handleStereoFailure, screenState, context, layout } = loadStereo([post], { presenting: true });
  setScreen({ stereo: 'mono' });
  assert.equal(context.video.getAttribute('src'), post.stereo_url);
  assert.equal(handleStereoFailure(post), true, 'handled though the layout is 2D');
  assert.equal(context.video.getAttribute('src'), post.url);
  assert.equal(layout(), 'mono');
  assert.equal(screenState().overridden, false);
  // A 2D post under an override plays its own file: a failure is a real error.
  const flat = { ...flatPost };
  const other = loadStereo([flat], { presenting: true });
  other.setScreen({ stereo: 'sbs' });
  assert.equal(other.handleStereoFailure(flat), false);
});

test('reels page 3D testing filter sends media=stereo to the list and the player', () => {
  const page = readFileSync(join(here, '..', 'src', 'pages', 'ReelsPage.jsx'), 'utf-8');
  assert.match(page, /useState\(searchParams\.get\('media'\) === 'stereo'\)/);
  assert.match(page, /media: only3d \? 'stereo' : undefined/);
  assert.match(page, /\.\.\.\(only3d \? \{ media: 'stereo' \} : \{\}\)/);
  assert.match(page, /nextParams\.set\('media', 'stereo'\)/);
  assert.match(page, /variant=\{only3d \? 'primary' : 'secondary'\}[\s\S]{0,120}aria-pressed=\{only3d\}/);
});
