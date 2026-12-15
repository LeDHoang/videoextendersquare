import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../ui/assets/vr_qr_scan.js', import.meta.url), 'utf8');

function loadScan() {
  const window = { URL };
  vm.runInNewContext(source, { window, URL, Promise, Date, Math });
  return window.VRQrScan;
}

const ORIGIN = 'https://sit.echomultiverse.com';
const POST = 'd5252f6b-5632-49e4-a87f-218a2f913797';
const PACK = '0b6c2a4e-1f3d-4c5b-9a8e-7d6f5e4c3b2a';

test('parseLink takes reel and pack links of this site only', () => {
  const { parseLink } = loadScan();
  assert.deepEqual({ ...parseLink(`${ORIGIN}/reels?post=${POST}`, ORIGIN) }, { kind: 'reel', id: POST });
  assert.deepEqual({ ...parseLink(` ${ORIGIN}/reels/?post=${POST.toUpperCase()}&codec=all `, ORIGIN) }, { kind: 'reel', id: POST });
  assert.deepEqual({ ...parseLink(`${ORIGIN}/reels/${POST}`, ORIGIN) }, { kind: 'reel', id: POST });
  assert.deepEqual({ ...parseLink(`${ORIGIN}/packs/${PACK}`, ORIGIN) }, { kind: 'pack', id: PACK });
  for (const text of [
    `https://evil.test/reels?post=${POST}`,
    `http://sit.echomultiverse.com/reels?post=${POST}`,
    `${ORIGIN}/reels?post=not-a-uuid`,
    `${ORIGIN}/reels`,
    `${ORIGIN}/reels/not-a-uuid`,
    `https://evil.test/reels/${POST}`,
    `${ORIGIN}/profile/bob`,
    `${ORIGIN}/packs/${PACK}/edit`,
    `javascript:alert(1)`,
    'hello world',
    '',
  ]) assert.equal(parseLink(text, ORIGIN), null, text);
  assert.equal(parseLink(`${ORIGIN}/reels?post=${POST}`, ''), null);
});

test('errorCode maps getUserMedia failures', () => {
  const { errorCode } = loadScan();
  assert.equal(errorCode({ name: 'NotAllowedError' }), 'denied');
  assert.equal(errorCode({ name: 'NotFoundError' }), 'no-camera');
  assert.equal(errorCode({ code: 'unsupported' }), 'unsupported');
  assert.equal(errorCode(new Error('x')), 'failed');
});

function fakeEnv({ deny, decoded = [] } = {}) {
  const tracks = [{ stopped: false, stop() { this.stopped = true; } }];
  const intervals = [];
  const crops = [];
  const env = {
    navigator: {
      mediaDevices: {
        getUserMedia: async (constraints) => {
          env.constraints = constraints;
          if (deny) throw Object.assign(new Error('no'), { name: deny });
          return { getTracks: () => tracks };
        },
      },
    },
    document: {
      createElement(tag) {
        if (tag === 'video') {
          return { videoWidth: 1280, videoHeight: 960, readyState: 4, setAttribute() {}, play: async () => {}, pause() {} };
        }
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage: (...args) => crops.push(args.slice(1)),
            getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(4), width: w, height: h }),
          }),
        };
      },
    },
    jsQR: () => {
      const next = decoded.shift();
      return next ? { data: next } : null;
    },
    setInterval: (fn) => { intervals.push(fn); return intervals.length; },
    clearInterval: (id) => { intervals[id - 1] = null; },
  };
  return { env, tracks, intervals, crops };
}

test('a scan reads the back camera, reports an ECHO link once, and stops its tracks', async () => {
  const { createScanner } = loadScan();
  const { env, tracks, intervals, crops } = fakeEnv({ decoded: [`${ORIGIN}/reels?post=${POST}`, `${ORIGIN}/reels?post=${POST}`, 'https://evil.test/'] });
  const links = [];
  const other = [];
  const scanner = createScanner({ env, origin: ORIGIN, onLink: (l) => links.push(l), onOther: (t) => other.push(t) });
  assert.equal(await scanner.start(), true);
  assert.equal(env.constraints.video.facingMode.ideal, "environment");
  assert.equal(intervals.length, 1);
  await scanner._sample();
  await scanner._sample(); // the same code again: not reported twice
  await scanner._sample();
  assert.deepEqual(links.map((l) => ({ ...l })), [{ kind: 'reel', id: POST }]);
  assert.deepEqual(other, ['https://evil.test/']);
  // The aim square (0.9 of the 960 px short side), centred, scaled to at most 800 px.
  assert.deepEqual(crops[0], [208, 48, 864, 864, 0, 0, 800, 800]);
  assert.equal(scanner.stats().mode, 'main');
  // The viewfinder draws the camera video itself.
  assert.equal(scanner.frame().videoWidth, 1280);
  scanner.stop();
  assert.equal(scanner.frame(), null);
  assert.equal(tracks[0].stopped, true);
  assert.equal(intervals[0], null);
});

test('a denied camera rejects with its code', async () => {
  const { createScanner } = loadScan();
  const { env } = fakeEnv({ deny: 'NotAllowedError' });
  await assert.rejects(createScanner({ env, origin: ORIGIN }).start(), (err) => err.code === 'denied');
});

test('no camera API: unsupported, and canScan is false', async () => {
  const { createScanner, canScan } = loadScan();
  const env = { navigator: {} };
  assert.equal(canScan(env), false);
  await assert.rejects(createScanner({ env, origin: ORIGIN }).start(), (err) => err.code === 'unsupported');
});

test('stopping while the camera prompt is open releases the stream when it arrives', async () => {
  const { createScanner } = loadScan();
  const { env, tracks } = fakeEnv();
  const scanner = createScanner({ env, origin: ORIGIN });
  const started = scanner.start();
  scanner.stop();
  assert.equal(await started, false);
  assert.equal(tracks[0].stopped, true);
});

test('no decoder: the scan rejects with its own code and frees the camera', async () => {
  const { createScanner } = loadScan();
  const { env, tracks } = fakeEnv();
  delete env.jsQR;
  env.document.head = { appendChild: (el) => setTimeout(() => el.onerror(), 0) };
  await assert.rejects(createScanner({ env, origin: ORIGIN }).start(), (err) => err.code === 'decoder');
  assert.equal(tracks[0].stopped, true);
});

// A Worker that loads jsQR (ready) or not, answers decodes with `texts`,
// and records what it was sent.
function fakeWorkerEnv({ ready = true, texts = [] } = {}) {
  const { env, tracks, intervals, crops } = fakeEnv();
  const sent = [];
  const bitmaps = [];
  let terminated = false;
  env.jsQR = () => { throw new Error('jsQR ran on the main thread'); };
  env.setTimeout = setTimeout;
  env.clearTimeout = clearTimeout;
  env.OffscreenCanvas = function OffscreenCanvas() {};
  env.createImageBitmap = async (...args) => { const b = { args }; bitmaps.push(b); return b; };
  env.Worker = function Worker(url) {
    this.url = url;
    this.terminate = () => { terminated = true; };
    this.postMessage = (msg, transfer) => {
      sent.push({ msg, transfer });
      setTimeout(() => this.onmessage({ data: { id: msg.id, text: texts.shift() || null } }), 0);
    };
    setTimeout(() => this.onmessage({ data: { ready } }), 0);
  };
  return { env, tracks, intervals, crops, sent, bitmaps, isTerminated: () => terminated };
}

test('with a Worker, the aim square is decoded off the main thread', async () => {
  const { createScanner } = loadScan();
  const { env, sent, bitmaps, crops } = fakeWorkerEnv({ texts: [null, `${ORIGIN}/packs/${PACK}`] });
  const links = [];
  const scanner = createScanner({ env, origin: ORIGIN, onLink: (l) => links.push(l) });
  assert.equal(await scanner.start(), true);
  assert.equal(scanner.stats().mode, 'worker');
  await scanner._sample();
  await scanner._sample();
  assert.deepEqual(links.map((l) => ({ ...l })), [{ kind: 'pack', id: PACK }]);
  // The crop is a bitmap of the aim square, handed over (transferred), not copied.
  const [video, ...rect] = bitmaps[0].args;
  assert.equal(video.videoWidth, 1280);
  assert.deepEqual(rect.slice(0, 4), [208, 48, 864, 864]);
  assert.equal(rect[4].resizeWidth, 800);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].msg.bitmap, bitmaps[0]);
  assert.equal(sent[0].transfer.length, 1);
  assert.equal(sent[0].transfer[0], bitmaps[0]);
  // No main-thread crop or readback.
  assert.equal(crops.length, 0);
  scanner.stop();
});

test('a worker that cannot load jsQR is dropped for the main thread', async () => {
  const { createScanner } = loadScan();
  const { env, isTerminated } = fakeWorkerEnv({ ready: false });
  env.jsQR = () => ({ data: `${ORIGIN}/reels/${POST}` });
  const links = [];
  const scanner = createScanner({ env, origin: ORIGIN, onLink: (l) => links.push(l) });
  assert.equal(await scanner.start(), true);
  assert.equal(scanner.stats().mode, 'main');
  assert.equal(isTerminated(), true);
  await scanner._sample();
  assert.deepEqual(links.map((l) => ({ ...l })), [{ kind: 'reel', id: POST }]);
  scanner.stop();
});

// Quest bug 6: Quest Browser leaves VR to show the camera prompt, so in VR a
// scan whose camera is not granted yet warns first instead of calling getUserMedia.
test('askFirst: a camera still at "prompt" rejects with ask and never calls getUserMedia', async () => {
  const { createScanner } = loadScan();
  const { env } = fakeEnv();
  let asked = 0;
  const gum = env.navigator.mediaDevices.getUserMedia;
  env.navigator.mediaDevices.getUserMedia = (c) => { asked += 1; return gum(c); };
  env.navigator.permissions = { query: async ({ name }) => ({ state: name === 'camera' ? 'prompt' : 'denied' }) };
  await assert.rejects(createScanner({ env, origin: ORIGIN, askFirst: true }).start(), (err) => err.code === 'ask');
  assert.equal(asked, 0);
  // Without askFirst (the second, deliberate press) the browser is asked.
  assert.equal(await createScanner({ env, origin: ORIGIN }).start(), true);
  assert.equal(asked, 1);
});

test('askFirst: a granted camera, or no Permissions API, starts at once', async () => {
  const { createScanner } = loadScan();
  const { env } = fakeEnv();
  env.navigator.permissions = { query: async () => ({ state: 'granted' }) };
  assert.equal(await createScanner({ env, origin: ORIGIN, askFirst: true }).start(), true);
  const bare = fakeEnv().env;
  assert.equal(await createScanner({ env: bare, origin: ORIGIN, askFirst: true }).start(), true);
});
