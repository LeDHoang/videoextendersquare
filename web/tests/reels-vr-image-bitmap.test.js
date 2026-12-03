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

// Runs the real vrImageSource from reels.html with fetch and
// createImageBitmap under the test's control.
function load({ fetchFails = false, size = { width: 1080, height: 1080 }, engine = undefined, header = null, resizeFails = false } = {}) {
  const fetched = [];
  const fetchInits = [];
  const bitmaps = [];
  const resizes = [];
  const context = {
    Error,
    WebXRVR: engine,
    fetch(url, init) {
      fetched.push(url);
      fetchInits.push(init);
      if (fetchFails) return Promise.resolve({ ok: false, status: 404 });
      const blob = { url };
      // A file whose first bytes the test gives (an image header).
      if (header) blob.slice = () => ({ arrayBuffer: () => Promise.resolve(header) });
      return Promise.resolve({ ok: true, blob: () => Promise.resolve(blob) });
    },
    createImageBitmap(src, options) {
      if (options) resizes.push({ from: src, options });
      // resizeFails: the browser refuses to resize a file while decoding it.
      if (options && resizeFails && !src.close) return Promise.reject(new Error('resize unsupported'));
      const bitmap = {
        url: src.url, closed: false, close() { this.closed = true; },
        width: options ? options.resizeWidth : size.width,
        height: options ? options.resizeHeight : size.height,
      };
      bitmaps.push(bitmap);
      return Promise.resolve(bitmap);
    },
  };
  if (engine === undefined) delete context.WebXRVR;
  const revoked = [];
  let blobId = 0;
  context.URL = {
    createObjectURL: () => `blob:${++blobId}`,
    revokeObjectURL: (url) => revoked.push(url),
  };
  vm.createContext(context);
  vm.runInContext(`${block('reels-vr-image-bitmap')}
    this.vrImageSource = vrImageSource;
    this.vrImagePrefetch = vrImagePrefetch;
    this.sphereBlobUrl = sphereBlobUrl;
    this.sphereBlobsKeep = sphereBlobsKeep;
    this.imageHeaderSize = imageHeaderSize;
    this.ahead = () => vrImageAhead.map((entry) => entry.url);`, context);
  return { ...context, vrImageSource: context.vrImageSource, fetched, fetchInits, bitmaps, resizes, revoked };
}

const image = (src) => ({ complete: true, naturalWidth: 1080, getAttribute: () => src });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('an image slide reaches VR as an off-thread bitmap; the last frame holds meanwhile', async () => {
  const { vrImageSource, fetched } = load();
  const img = image('/media/a.png');
  const pending = vrImageSource(img);
  assert.equal(pending.element, img);
  assert.equal(pending.ready, false);
  await settle();
  const ready = vrImageSource(img);
  assert.equal(ready.ready, true);
  assert.equal(ready.element.url, '/media/a.png');
  assert.deepEqual(fetched, ['/media/a.png'], 'one fetch per slide, not per frame');
});

test('the bitmap fetch skips the HTTP cache the non-CORS <img> filled', () => {
  const { vrImageSource, fetchInits } = load();
  vrImageSource(image('https://media.example/a.png'));
  assert.equal(fetchInits[0].cache, 'reload');
});

test('a slide change swaps the bitmap and frees the old one', async () => {
  const { vrImageSource, bitmaps } = load();
  vrImageSource(image('/media/a.png'));
  await settle();
  vrImageSource(image('/media/b.png'));
  assert.equal(bitmaps[0].closed, true);
  await settle();
  assert.equal(vrImageSource(image('/media/b.png')).element.url, '/media/b.png');
});

test('a bitmap that lands after the slide moved on is dropped', async () => {
  const { vrImageSource, bitmaps } = load();
  vrImageSource(image('/media/a.png'));
  vrImageSource(image('/media/b.png'));
  await settle();
  assert.equal(bitmaps.find((b) => b.url === '/media/a.png').closed, true);
  assert.equal(vrImageSource(image('/media/b.png')).element.url, '/media/b.png');
});

test('a failed fetch falls back to drawing the <img>', async () => {
  const { vrImageSource } = load({ fetchFails: true });
  const img = image('/media/a.png');
  vrImageSource(img);
  await settle();
  const source = vrImageSource(img);
  assert.equal(source.element, img);
  assert.equal(source.ready, true);
});

test('a photo over the engine still budget is scaled down once, and the full-size bitmap freed', async () => {
  const engine = { stillTextureSize: (w, h) => (w * h > 8192 * 4096 ? [8192, 4096] : [w, h]) };
  const big = load({ size: { width: 12000, height: 6000 }, engine });
  const img = image('/media/pano.jpg');
  big.vrImageSource(img);
  await settle();
  const source = big.vrImageSource(img);
  assert.equal(big.resizes.length, 1);
  assert.deepEqual({ ...big.resizes[0].options }, { resizeWidth: 8192, resizeHeight: 4096, resizeQuality: 'high' });
  assert.equal(big.resizes[0].from.closed, true);
  assert.equal(source.element.width, 8192);
  assert.equal(source.element.closed, false);
  // One within the budget is kept as decoded.
  const small = load({ size: { width: 4096, height: 2048 }, engine });
  small.vrImageSource(image('/media/vr.webp'));
  await settle();
  assert.equal(small.resizes.length, 0);
  assert.equal(small.vrImageSource(image('/media/vr.webp')).element.width, 4096);
});

// The first bytes of a PNG / JPEG / WebP of w x h.
function pngHeader(w, h) {
  const b = new DataView(new ArrayBuffer(24));
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].forEach((v, i) => b.setUint8(i, v));
  b.setUint32(16, w);
  b.setUint32(20, h);
  return b.buffer;
}
function jpegHeader(w, h, orientation = 0) {
  const bytes = [0xff, 0xd8];
  if (orientation) {
    // APP1 "Exif\0\0", big-endian TIFF, IFD0 with one entry: 0x0112.
    const tiff = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0, 0, 0];
    const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
    bytes.push(0xff, 0xe1, 0, body.length + 2, ...body);
  }
  bytes.push(0xff, 0xe0, 0, 4, 0, 0); // an APP0 to skip
  bytes.push(0xff, 0xc2, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  return new Uint8Array(bytes).buffer;
}
function webpHeader(kind, w, h) {
  const b = new DataView(new ArrayBuffer(30));
  b.setUint32(0, 0x52494646);
  b.setUint32(8, 0x57454250);
  if (kind === 'VP8X') {
    b.setUint32(12, 0x56503858);
    b.setUint8(24, (w - 1) & 255); b.setUint8(25, ((w - 1) >> 8) & 255); b.setUint8(26, (w - 1) >> 16);
    b.setUint8(27, (h - 1) & 255); b.setUint8(28, ((h - 1) >> 8) & 255); b.setUint8(29, (h - 1) >> 16);
  } else if (kind === 'VP8') {
    b.setUint32(12, 0x56503820);
    b.setUint16(26, w, true);
    b.setUint16(28, h, true);
  } else {
    b.setUint32(12, 0x5650384c);
    b.setUint8(20, 0x2f);
    b.setUint32(21, ((w - 1) | ((h - 1) << 14)) >>> 0, true);
  }
  return b.buffer;
}

test('image headers give the frame size; a quarter-turned JPEG gives none', async () => {
  const { imageHeaderSize } = load();
  const size = async (header) => {
    const result = await imageHeaderSize({ slice: () => ({ arrayBuffer: () => Promise.resolve(header) }) });
    return result && [...result];
  };
  assert.deepEqual(await size(pngHeader(16384, 8192)), [16384, 8192]);
  assert.deepEqual(await size(jpegHeader(12000, 6000)), [12000, 6000]);
  assert.deepEqual(await size(jpegHeader(12000, 6000, 1)), [12000, 6000]);
  assert.equal(await size(jpegHeader(12000, 6000, 6)), null);
  assert.deepEqual(await size(webpHeader('VP8X', 16383, 8192)), [16383, 8192]);
  assert.deepEqual(await size(webpHeader('VP8', 8000, 4000)), [8000, 4000]);
  assert.deepEqual(await size(webpHeader('VP8L', 9000, 4500)), [9000, 4500]);
  assert.equal(await size(new ArrayBuffer(8)), null);
  assert.equal(await imageHeaderSize({ url: 'no-slice' }), null);
});

test('an oversized photo decodes straight to the still budget; a refused resize decodes whole, then scales', async () => {
  const engine = { stillTextureSize: (w, h) => (w > 8192 ? [8192, Math.round(h * 8192 / w)] : [w, h]) };
  const direct = load({ engine, header: pngHeader(16384, 8192), size: { width: 16384, height: 8192 } });
  direct.vrImageSource(image('/media/16k.png'));
  await settle(); await settle();
  assert.equal(direct.resizes.length, 1);
  assert.equal(direct.resizes[0].from.url, '/media/16k.png', 'resized from the file, not a full-size bitmap');
  assert.deepEqual({ ...direct.resizes[0].options }, { resizeWidth: 8192, resizeHeight: 4096, resizeQuality: 'high' });
  assert.equal(direct.vrImageSource(image('/media/16k.png')).element.width, 8192);
  assert.equal(direct.bitmaps.length, 1, 'never decoded whole');

  const fallback = load({ engine, header: pngHeader(16384, 8192), size: { width: 16384, height: 8192 }, resizeFails: true });
  fallback.vrImageSource(image('/media/16k.png'));
  await settle(); await settle(); await settle();
  assert.equal(fallback.vrImageSource(image('/media/16k.png')).element.width, 8192);

  const small = load({ engine, header: pngHeader(4096, 2048), size: { width: 4096, height: 2048 } });
  small.vrImageSource(image('/media/4k.png'));
  await settle(); await settle();
  assert.equal(small.resizes.length, 0);
});

test('a VR original downloads once into a blob URL; waiters run when it is in; the rest is revoked', async () => {
  const vr = load();
  const ready = [];
  assert.equal(vr.sphereBlobUrl('/media/pano.jpg', () => ready.push(1)), '');
  assert.equal(vr.sphereBlobUrl('/media/pano.jpg', () => ready.push(2)), '');
  await settle(); await settle();
  assert.deepEqual(ready, [1, 2]);
  assert.equal(vr.sphereBlobUrl('/media/pano.jpg'), 'blob:1');
  vr.sphereBlobUrl('/media/next.jpg');
  await settle(); await settle();
  assert.deepEqual(vr.fetched, ['/media/pano.jpg', '/media/next.jpg'], 'one fetch per file');
  vr.sphereBlobsKeep(['/media/next.jpg']);
  assert.deepEqual(vr.revoked, ['blob:1']);
  assert.equal(vr.sphereBlobUrl('/media/next.jpg'), 'blob:2');
  // A failed download hands back the file's own URL (the old path).
  const failing = load({ fetchFails: true });
  failing.sphereBlobUrl('/media/gone.jpg');
  await settle(); await settle();
  assert.equal(failing.sphereBlobUrl('/media/gone.jpg'), '/media/gone.jpg');
});

test('two bitmaps are prefetched ahead (next slide, next reel); a third drops the oldest', async () => {
  const vr = load();
  vr.vrImagePrefetch('blob:slide-2');
  vr.vrImagePrefetch('blob:next-reel');
  assert.deepEqual([...vr.ahead()], ['blob:slide-2', 'blob:next-reel']);
  await settle();
  vr.vrImageSource(image('blob:slide-2'));
  assert.deepEqual([...vr.ahead()], ['blob:next-reel'], 'the shown slide moves out of the queue');
  vr.vrImagePrefetch('blob:a');
  vr.vrImagePrefetch('blob:b');
  assert.deepEqual([...vr.ahead()], ['blob:a', 'blob:b']);
  assert.equal(vr.fetched.length, 4);
});
