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

function fakeVideo() {
  const listeners = {};
  return {
    paused: true,
    readyState: 0,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    fire(type) { (listeners[type] || []).slice().forEach((fn) => fn()); },
    count(type) { return (listeners[type] || []).length; },
  };
}

const MiB2 = 2 * 1024 * 1024;
const flush = () => new Promise((resolve) => setImmediate(resolve));

// A fetch double: records each request and answers 206 with the asked bytes,
// moving the scripted clock to `headersAt` on the answer and `endAt` once the
// body is read. `respond(call)` overrides the answer.
function fakeFetch(clock, respond) {
  const fetches = [];
  const fetch = (url, opts = {}) => {
    const headers = opts.headers || {};
    const call = { url, range: headers.Range || headers.range, signal: opts.signal, cancelled: false, read: false };
    fetches.push(call);
    if (respond) return respond(call);
    return Promise.resolve().then(() => {
      clock.now = clock.headersAt;
      return {
        status: 206,
        url,
        arrayBuffer() { call.read = true; clock.now = clock.endAt; return Promise.resolve(new ArrayBuffer(MiB2)); },
        body: { cancel() { call.cancelled = true; return Promise.resolve(); } },
      };
    });
  };
  return { fetch, fetches };
}

// Runs the real preload scheduler from reels.html against fakes.
function loadPreload(items, { blobs = {}, blobFor = () => null, respond, playbackUrlFor = (item) => item.url } = {}) {
  const timers = new Map();
  let nextTimer = 1;
  const clock = { now: 0, headersAt: 0, endAt: 0 };
  const net = fakeFetch(clock, respond);
  const calls = { warmedImages: [], blobAsks: [], prefetched: [], notes: [] };
  const context = {
    console,
    video: fakeVideo(),
    videoData: items,
    idx: 0,
    isImageItem: (item) => !!item && item.media_type === 'image',
    playbackUrlFor,
    itemPlaybackUrl: (item) => item.url,
    blobFor,
    noteDownload: (url, bytes, ms) => calls.notes.push([url, bytes, ms]),
    showsOriginalInVr: (item) => !!item.sphereInVr,
    sphereBlobUrl(url) { calls.blobAsks.push(url); return blobs[url] || ''; },
    vrImagePrefetch: (url) => calls.prefetched.push(url),
    Image: function Image() { calls.warmedImages.push(this); },
    fetch: net.fetch,
    AbortController,
    URL,
    DataView,
    location: { href: 'https://echo.test/reels' },
    performance: { now: () => clock.now },
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  vm.createContext(context);
  vm.runInContext(`${block('reels-preload')}\nthis.api = { preloadNext, wasPrefetched, unwarmedVideoUrls, startsWarm };`, context);
  const runTimers = () => {
    const due = [...timers.values()];
    timers.clear();
    due.forEach((t) => t.fn());
  };
  const urls = () => net.fetches.map((f) => f.url);
  return { ...context.api, context, calls, timers, runTimers, clock, fetches: net.fetches, urls };
}

const items = [
  { media_type: 'video', url: '/media/a.mp4' },
  { media_type: 'video', url: '/media/b.mp4' },
  { media_type: 'video', url: '/media/c.mp4' },
];

function playing(context) {
  context.video.paused = false;
  context.video.readyState = 4;
}

test('the next reel is warmed once the active reel starts playing', () => {
  const { preloadNext, context, urls, timers } = loadPreload(items);
  preloadNext(0);
  assert.deepEqual(urls(), [], 'nothing starts while the active reel is still loading');
  playing(context);
  context.video.fire('playing');
  assert.equal(urls()[0], '/media/b.mp4');
  assert.equal(timers.size, 0, 'the fallback timer is cancelled');
  assert.equal(context.video.count('playing'), 0, 'the playing listener is removed');
});

test('the next reel is warmed after the fallback delay when playback never starts', () => {
  const { preloadNext, urls, timers, runTimers } = loadPreload(items);
  preloadNext(0);
  assert.equal([...timers.values()][0].ms, 1500);
  runTimers();
  assert.equal(urls()[0], '/media/b.mp4');
});

test('a reel that is already playing warms the next one immediately', () => {
  const { preloadNext, context, urls } = loadPreload(items);
  playing(context);
  preloadNext(0);
  assert.equal(urls()[0], '/media/b.mp4');
});

test('a rapid second switch cancels the pending warm-up', () => {
  const { preloadNext, context, urls, timers, runTimers } = loadPreload(items);
  preloadNext(0);
  context.idx = 1;
  preloadNext(1);
  assert.equal(timers.size, 1, 'only the latest warm-up is pending');
  assert.equal(context.video.count('playing'), 1);
  runTimers();
  assert.deepEqual(urls(), ['/media/c.mp4'], 'the cancelled warm-up never fetched');
});

test('a warm-up scheduled for a reel the user already left does nothing', () => {
  const { preloadNext, context, urls, runTimers } = loadPreload(items);
  preloadNext(0);
  context.idx = 2;
  runTimers();
  assert.deepEqual(urls(), []);
});

test('an image next item warms the browser cache instead of fetching video bytes', () => {
  const withImage = [items[0], { media_type: 'image', url: '/media/still.jpg' }];
  const { preloadNext, urls, calls, runTimers } = loadPreload(withImage);
  preloadNext(0);
  runTimers();
  assert.deepEqual(urls(), []);
  assert.equal(calls.warmedImages.length, 1);
  assert.equal(calls.warmedImages[0].src, '/media/still.jpg');
});

test('an image two reels ahead is not warmed', () => {
  const withImage = [items[0], items[1], { media_type: 'image', url: '/media/still.jpg' }];
  const { preloadNext, urls, calls, runTimers } = loadPreload(withImage);
  preloadNext(0);
  runTimers();
  assert.deepEqual(urls(), ['/media/b.mp4']);
  assert.equal(calls.warmedImages.length, 0);
});

test('an image post warms the next reel immediately', () => {
  const withImage = [{ media_type: 'image', url: '/media/still.jpg' }, items[1]];
  const { preloadNext, urls, timers } = loadPreload(withImage);
  preloadNext(0);
  assert.deepEqual(urls(), ['/media/b.mp4'], 'no wait for a playing event an image never fires');
  assert.equal(timers.size, 0);
});

test('the next two video reels prefetch their first 2 MiB once the active reel plays', async () => {
  const four = [...items, { media_type: 'video', url: '/media/d.mp4' }];
  const { preloadNext, context, fetches } = loadPreload(four);
  preloadNext(0);
  playing(context);
  context.video.fire('playing');
  await flush();
  assert.deepEqual(fetches.map((f) => f.url), ['/media/b.mp4', '/media/c.mp4']);
  fetches.forEach((f) => assert.equal(f.range, 'bytes=0-2097151'));
});

test('the second prefetch starts only once the first has finished', async () => {
  // Two at once would each measure part of the link.
  let finish;
  const answer = (url) => ({ status: 206, url, arrayBuffer: () => Promise.resolve(new ArrayBuffer(16)), body: { cancel() {} } });
  const respond = (call) => (call.url === '/media/b.mp4'
    ? new Promise((resolve) => { finish = () => resolve(answer(call.url)); })
    : Promise.resolve(answer(call.url)));
  const { preloadNext, context, urls } = loadPreload(items, { respond });
  playing(context);
  preloadNext(0);
  await flush();
  assert.deepEqual(urls(), ['/media/b.mp4']);
  finish();
  await flush();
  assert.deepEqual(urls(), ['/media/b.mp4', '/media/c.mp4']);
});

test('a prefetch feeds the link meter from first byte to last', async () => {
  const { preloadNext, context, calls, clock } = loadPreload(items.slice(0, 2));
  clock.headersAt = 3000;
  clock.endAt = 3500;
  playing(context);
  preloadNext(0);
  await flush();
  assert.deepEqual(calls.notes, [['/media/b.mp4', MiB2, 500]]);
});

test('a prefetch answered from the disk cache does not feed the link meter', async () => {
  // A reload within the CDN max-age reads the opening from disk in a few ms.
  const { preloadNext, context, calls, clock, wasPrefetched } = loadPreload(items.slice(0, 2));
  clock.headersAt = 2;
  clock.endAt = 6;
  playing(context);
  preloadNext(0);
  await flush();
  assert.deepEqual(calls.notes, []);
  assert.equal(wasPrefetched('/media/b.mp4'), true);
});

test('a 200 answer is cancelled, not read', async () => {
  let read = false;
  const call = { cancelled: false };
  const respond = () => Promise.resolve({
    status: 200,
    url: '/media/b.mp4',
    arrayBuffer() { read = true; return Promise.resolve(new ArrayBuffer(10)); },
    body: { cancel() { call.cancelled = true; return Promise.resolve(); } },
  });
  const { preloadNext, context, calls, wasPrefetched } = loadPreload(items.slice(0, 2), { respond });
  playing(context);
  preloadNext(0);
  await flush();
  assert.equal(call.cancelled, true);
  assert.equal(read, false);
  assert.deepEqual(calls.notes, []);
  assert.equal(wasPrefetched('/media/b.mp4'), false);
});

test('a switch aborts prefetches still in flight', async () => {
  const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' });
  const respond = (call) => new Promise((_resolve, reject) => {
    call.signal.addEventListener('abort', () => reject(aborted));
  });
  const four = [...items, { media_type: 'video', url: '/media/d.mp4' }];
  const { preloadNext, context, fetches, urls } = loadPreload(four, { respond });
  playing(context);
  preloadNext(0);
  assert.deepEqual(urls(), ['/media/b.mp4']);
  context.idx = 1;
  preloadNext(1);
  assert.equal(fetches[0].signal.aborted, true);
  await flush();
  // The left reel's queue stops: c is fetched once, by the new warm-up only.
  assert.deepEqual(urls(), ['/media/b.mp4', '/media/c.mp4']);
});

test('a reel already prefetched or cached as a blob is not fetched again', async () => {
  const blobFor = (i, url) => (url === '/media/b.mp4' ? 'blob:b' : null);
  const { preloadNext, context, urls } = loadPreload(items, { blobFor });
  playing(context);
  preloadNext(0);
  await flush();
  assert.deepEqual(urls(), ['/media/c.mp4'], 'the blob-cached reel is skipped');
  preloadNext(0);
  await flush();
  assert.deepEqual(urls(), ['/media/c.mp4'], 'the prefetched reel is not fetched twice');
});

test('a failed or aborted prefetch is ignored', async () => {
  let n = 0;
  const respond = () => {
    n += 1;
    const err = n === 1 ? new TypeError('Failed to fetch') : Object.assign(new Error('aborted'), { name: 'AbortError' });
    return Promise.reject(err);
  };
  const { preloadNext, context, calls, wasPrefetched } = loadPreload(items, { respond });
  playing(context);
  preloadNext(0);
  await flush();
  assert.deepEqual(calls.notes, []);
  assert.equal(wasPrefetched('/media/b.mp4'), false);
  assert.equal(wasPrefetched('/media/c.mp4'), false);
});

test('a changed next-reel file is prefetched again', async () => {
  const urlFor = { '/media/b.mp4': '/media/b.mp4' };
  const playbackUrlFor = (item) => urlFor[item.url] || item.url;
  const { preloadNext, context, urls } = loadPreload(items.slice(0, 2), { playbackUrlFor });
  playing(context);
  preloadNext(0);
  await flush();
  urlFor['/media/b.mp4'] = '/media/b-2k.mp4';
  preloadNext(0);
  await flush();
  assert.deepEqual(urls(), ['/media/b.mp4', '/media/b-2k.mp4']);
});

test('a next 360 photo in VR downloads its original once, for the <img> and the bitmap', () => {
  const pano = { media_type: 'image', url: '/media/pano.jpg', sphereInVr: true };
  const { preloadNext, calls, runTimers } = loadPreload([items[0], pano], { blobs: { '/media/pano.jpg': 'blob:pano' } });
  preloadNext(0);
  runTimers();
  assert.equal(calls.warmedImages.length, 0, 'no non-CORS <img> load of the file');
  assert.ok(calls.blobAsks.every((url) => url === '/media/pano.jpg') && calls.blobAsks.length >= 1);
  assert.deepEqual(calls.prefetched, ['blob:pano']);
});

test('a host that ignores Range is not asked again', async () => {
  // A 200 means the whole file was on its way; asking again only repeats the cancel.
  const respond = (call) => Promise.resolve({
    status: call.url.startsWith('https://other.test/') ? 206 : 200,
    url: call.url,
    arrayBuffer() { return Promise.resolve(new ArrayBuffer(16)); },
    body: { cancel() { return Promise.resolve(); } },
  });
  const mixed = [...items, { media_type: 'video', url: 'https://other.test/d.mp4' }];
  const { preloadNext, context, urls } = loadPreload(mixed, { respond });
  playing(context);
  preloadNext(0);
  await flush();
  assert.deepEqual(urls(), ['/media/b.mp4'], 'c is on the same host: skipped');
  context.idx = 2;
  preloadNext(2);
  await flush();
  assert.deepEqual(urls(), ['/media/b.mp4', 'https://other.test/d.mp4'], 'another host is still asked');
});

test('unwarmedVideoUrls lists each of the next two reels whose opening is not fetched', async () => {
  const urlFor = {};
  const playbackUrlFor = (item) => urlFor[item.url] || item.url;
  const { preloadNext, context, unwarmedVideoUrls } = loadPreload(items, { playbackUrlFor });
  assert.deepEqual(Array.from(unwarmedVideoUrls(0)), ['/media/b.mp4', '/media/c.mp4']);
  playing(context);
  preloadNext(0);
  await flush();
  assert.deepEqual(Array.from(unwarmedVideoUrls(0)), []);
  // Entering VR changes the file of the reel two ahead only.
  urlFor['/media/c.mp4'] = '/media/c-2k.mp4';
  assert.deepEqual(Array.from(unwarmedVideoUrls(0)), ['/media/c-2k.mp4']);
});

function mp4Boxes(...types) {
  // Top-level boxes of 64 bytes each, in order.
  const buf = new ArrayBuffer(64 * types.length);
  const view = new DataView(buf);
  types.forEach((type, i) => {
    view.setUint32(i * 64, 64);
    for (let c = 0; c < 4; c++) view.setUint8(i * 64 + 4 + c, type.charCodeAt(c));
  });
  return buf;
}

test('a prefetch counts as a warm start only when its opening holds the moov box', async () => {
  // A file with its index (moov) at the end still needs a second request
  // before the first frame, so its switch is not a cache hit.
  const layouts = { '/media/b.mp4': ['ftyp', 'moov', 'mdat'], '/media/c.mp4': ['ftyp', 'mdat', 'moov'] };
  const respond = (call) => Promise.resolve({
    status: 206,
    url: call.url,
    arrayBuffer() { return Promise.resolve(mp4Boxes(...layouts[call.url])); },
    body: { cancel() { return Promise.resolve(); } },
  });
  const { preloadNext, context, startsWarm, wasPrefetched } = loadPreload(items, { respond });
  playing(context);
  preloadNext(0);
  await flush();
  assert.equal(wasPrefetched('/media/c.mp4'), true);
  assert.equal(startsWarm('/media/b.mp4'), true);
  assert.equal(startsWarm('/media/c.mp4'), false);
  assert.equal(startsWarm('/media/never.mp4'), false);
});
