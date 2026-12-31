import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { englishT } from './player-i18n.js';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', '..', 'ui', 'assets', 'reels.html'), 'utf-8');

function block(name) {
  const match = html.match(new RegExp(`// <${name}>\\n([\\s\\S]*?)// </${name}>`));
  assert.ok(match, `${name} markers present`);
  return match[1];
}

function fakeElement() {
  const element = {
    hidden: false,
    style: {
      setProperty(name, value) { this[name] = String(value); },
      removeProperty(name) { delete this[name]; },
    },
    children: [],
    attributes: {},
    classList: {
      values: new Set(),
      add(name) { this.values.add(name); },
      remove(name) { this.values.delete(name); },
      toggle(name, on) { if (on) this.values.add(name); else this.values.delete(name); },
      contains(name) { return this.values.has(name); },
    },
    get childElementCount() { return this.children.length; },
    get firstChild() { return this.children[0]; },
    set innerHTML(_value) { this.children = []; },
    appendChild(child) { this.children.push(child); return child; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
  };
  return element;
}

// Runs the real slideshow engine from reels.html against a manual clock.
function loadPlayer(items, { autoNext = true, presenting = false, blobs = {}, drawerOpen = false } = {}) {
  let now = 0;
  let timerId = 0;
  const timers = new Map();
  const calls = { next: [], finished: [], started: 0, kept: [], blobAsks: [], prefetched: [], warmed: [] };
  // The VR original downloads (reels-vr-image-bitmap): blobs[url] is the
  // blob URL once in, '' while pending; waiters run on resolveBlob(url).
  const waiters = {};
  const image = fakeElement();
  Object.defineProperty(image, 'src', {
    get() { return this.getAttribute('src') || ''; },
    set(value) { this.setAttribute('src', value); },
  });
  image.getBoundingClientRect = () => ({ left: 0, right: 300 });
  const backdrop = fakeElement();
  const wrap = fakeElement();
  wrap.getBoundingClientRect = () => ({ left: 0, right: 300 });
  const elements = { slideBar: fakeElement(), slidePrevBtn: fakeElement(), slideNextBtn: fakeElement() };
  const context = {
    syncLookAround: () => {},
    console,
    Math,
    Number,
    Array,
    String,
    performance: { now: () => now },
    setTimeout(fn, ms) { timerId += 1; timers.set(timerId, { fn, at: now + ms }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    Image: function Image() { calls.warmed.push(this); },
    WebXRVR: presenting ? { isPresenting: () => true } : undefined,
    sphereBlobsKeep: (urls) => calls.kept.push([...urls]),
    sphereBlobUrl(url, onReady) {
      calls.blobAsks.push(url);
      if (!blobs[url] && onReady) (waiters[url] ||= []).push(onReady);
      return blobs[url] || '';
    },
    vrImagePrefetch: (url) => calls.prefetched.push(url),
    document: {
      getElementById: (id) => elements[id] || null,
      createElement: () => fakeElement(),
    },
    window: {},
    videoData: items,
    idx: 0,
    isAutoNext: autoNext,
    blobUrlMap: {},
    blobSourceMap: {},
    reelsImage: image,
    reelsBackdrop: backdrop,
    frame: fakeElement(),
    videoWrap: wrap,
    isImageItem: (item) => !!item && item.media_type === 'image',
    resolveItemUrl: (item) => item.url,
    formatTime: (seconds) => String(Math.floor(seconds)),
    updatePlayBtnUI: () => {},
    finishViewTracking: (reason) => calls.finished.push(reason),
    startViewTracking: () => { calls.started += 1; },
    nextVideo: (reason) => calls.next.push(reason),
    drawerBlocksPlayer: () => drawerOpen,
  };
  context.__t = englishT;
  vm.createContext(context);
  vm.runInContext(`${block('reels-stereo')}\n${block('reels-2d-fit')}\n${block('reels-image-state')}\n${block('reels-image-slides')}
    this.player = {
      start(item) { resetImagePost(item); showImageSlide(0); armImageTimer(); },
      pause: clearImageTimer,
      resume: armImageTimer,
      step: stepImageSlide,
      tap: handleSlideTap,
      slide: () => imageSlideIndex,
      elapsed: imageElapsedNow,
      running: () => !!imageTimer,
    };`, context);

  const advance = (ms) => {
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = until;
  };
  const resolveBlob = (url, blobUrl) => {
    blobs[url] = blobUrl;
    (waiters[url] || []).splice(0).forEach((fn) => fn());
  };
  if (!presenting) delete context.WebXRVR;
  return { player: context.player, advance, calls, image, backdrop, resolveBlob };
}

const post = (count, extra = {}) => ({
  media_type: 'image',
  title: 'City',
  url: '/media/a0.png',
  images: Array.from({ length: count }, (_, i) => ({ url: `/media/a${i}.png` })),
  ...extra,
});

test('a 3-image post splits the 15s dwell evenly, then auto-advances', () => {
  const { player, advance, calls, image } = loadPlayer([post(3)]);
  player.start(post(3));
  assert.equal(player.slide(), 0);
  assert.equal(image.src, '/media/a0.png');
  advance(4999);
  assert.equal(player.slide(), 0);
  advance(1);
  assert.equal(player.slide(), 1);
  assert.equal(image.src, '/media/a1.png');
  advance(5000);
  assert.equal(player.slide(), 2);
  assert.deepEqual(calls.next, []);
  advance(5000);
  assert.deepEqual(calls.next, ['autoplay']);
  assert.deepEqual(calls.finished, ['complete']);
});

test('an open comments drawer holds the post at the end instead of moving on', () => {
  const { player, advance, calls } = loadPlayer([post(3)], { drawerOpen: true });
  player.start(post(3));
  advance(15000);
  assert.deepEqual(calls.next, []);
  assert.deepEqual(calls.finished, ['complete']);
  // It loops from the first image, as LOOP does.
  assert.equal(player.slide(), 0);
});

test('a single-image post holds 15s and has no slides to step', () => {
  const { player, advance, calls } = loadPlayer([post(1)]);
  player.start(post(1));
  assert.equal(player.step(1), false);
  advance(14999);
  assert.deepEqual(calls.next, []);
  advance(1);
  assert.deepEqual(calls.next, ['autoplay']);
});

test('pausing keeps the post where it was; resuming continues the dwell', () => {
  const { player, advance, calls } = loadPlayer([post(3)]);
  player.start(post(3));
  advance(7000);
  player.pause();
  assert.equal(player.running(), false);
  advance(60000);
  assert.equal(player.slide(), 1);
  assert.deepEqual(calls.next, []);
  player.resume();
  advance(7999);
  assert.deepEqual(calls.next, []);
  advance(1);
  assert.deepEqual(calls.next, ['autoplay']);
});

test('manual steps jump to that image\'s share of the dwell and wrap around', () => {
  const { player, advance, calls } = loadPlayer([post(3)]);
  player.start(post(3));
  advance(1000);
  assert.equal(player.step(1), true);
  assert.equal(player.slide(), 1);
  assert.equal(player.elapsed(), 5000);
  player.step(1);
  player.step(1);
  assert.equal(player.slide(), 0, 'right on the last image cycles to the first');
  player.step(-1);
  assert.equal(player.slide(), 2, 'left on the first image cycles to the last');
  advance(5000);
  assert.deepEqual(calls.next, ['autoplay'], 'the post still ends once the last image had its time');
});

test('tapping the left/right third of the image steps; the middle falls through to play/pause', () => {
  const { player } = loadPlayer([post(4)]);
  player.start(post(4));
  assert.equal(player.tap(250), true);
  assert.equal(player.slide(), 1);
  assert.equal(player.tap(20), true);
  assert.equal(player.slide(), 0);
  assert.equal(player.tap(150), false);
  assert.equal(player.slide(), 0);
});

test('a post\'s own dwell_ms overrides the 15s default; LOOP replays from the first image', () => {
  const { player, advance, calls } = loadPlayer([post(2, { dwell_ms: 6000 })], { autoNext: false });
  player.start(post(2, { dwell_ms: 6000 }));
  advance(3000);
  assert.equal(player.slide(), 1);
  advance(3000);
  assert.deepEqual(calls.next, []);
  assert.equal(calls.started, 1);
  assert.equal(player.slide(), 0);
  assert.equal(player.running(), true);
});

test('each slide carries its own shape and blurs the image on screen into the backdrop', () => {
  const mixed = post(2);
  mixed.images[0].aspect = 16 / 9;
  const { player, image, backdrop } = loadPlayer([mixed]);
  player.start(mixed);
  assert.equal(image.style['--sx-media-ar'], String(16 / 9));
  assert.equal(backdrop.style['--sx-backdrop'], 'url("/media/a0.png")');
  player.step(1);
  assert.equal(image.style['--sx-media-ar'], undefined);
  assert.equal(backdrop.style['--sx-backdrop'], 'url("/media/a1.png")');
});

test('a 360 photo in VR shows each slide from its one blob download and prefetches the next slide', () => {
  const slides = [{ url: '/m/p1.jpg', vr_url: '/m/p1-vr.webp' }, { url: '/m/p2.jpg', vr_url: '/m/p2-vr.webp' }];
  const item = { media_type: 'image', url: '/m/p1.jpg', projection: 'equirect360', images: slides };
  const { player, calls, image, backdrop, resolveBlob } = loadPlayer([item], { presenting: true });
  player.start(item);
  // Nothing loads the file itself: the <img> waits for the blob.
  assert.equal(image.getAttribute('src'), null);
  assert.equal(calls.warmed.length, 0, 'no <img> warmer for the next slide');
  assert.deepEqual(calls.kept.at(-1), ['/m/p1.jpg', '/m/p2.jpg', '']);
  resolveBlob('/m/p1.jpg', 'blob:p1');
  assert.equal(image.getAttribute('src'), 'blob:p1');
  assert.match(backdrop.style['--sx-backdrop'], /blob:p1/);
  resolveBlob('/m/p2.jpg', 'blob:p2');
  assert.deepEqual([...new Set(calls.prefetched)], ['blob:p2'], 'the next slide is decoded ahead');
  player.step(1);
  assert.equal(image.getAttribute('src'), 'blob:p2');
  assert.deepEqual(calls.kept.at(-1), ['/m/p2.jpg', '', '']);
});

test('a flat photo, or any photo in 2D, keeps its WebP and the <img> warmer', () => {
  const slides = [{ url: '/m/f1.jpg', vr_url: '/m/f1-vr.webp' }, { url: '/m/f2.jpg', vr_url: '/m/f2-vr.webp' }];
  const flat = { media_type: 'image', url: '/m/f1.jpg', images: slides };
  const vr = loadPlayer([flat], { presenting: true });
  vr.player.start(flat);
  assert.equal(vr.image.getAttribute('src'), '/m/f1-vr.webp');
  assert.deepEqual(vr.calls.blobAsks, []);
  assert.equal(vr.calls.warmed[0].src, '/m/f2-vr.webp');
  const pano = { ...flat, projection: 'equirect360' };
  const flatView = loadPlayer([pano]);
  flatView.player.start(pano);
  assert.deepEqual(flatView.calls.blobAsks, []);
  assert.equal(flatView.image.getAttribute('src'), '/m/f1.jpg');
});
