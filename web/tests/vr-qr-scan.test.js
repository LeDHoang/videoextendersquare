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
            drawImage() {},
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
  return { env, tracks, intervals };
}

test('a scan reads the back camera, reports an ECHO link once, and stops its tracks', async () => {
  const { createScanner } = loadScan();
  const { env, tracks, intervals } = fakeEnv({ decoded: [`${ORIGIN}/reels?post=${POST}`, `${ORIGIN}/reels?post=${POST}`, 'https://evil.test/'] });
  const links = [];
  const other = [];
  const frames = [];
  const scanner = createScanner({ env, origin: ORIGIN, onLink: (l) => links.push(l), onOther: (t) => other.push(t), onFrame: (c) => frames.push(c) });
  assert.equal(await scanner.start(), true);
  assert.equal(env.constraints.video.facingMode.ideal, "environment");
  assert.equal(intervals.length, 1);
  await scanner._sample();
  await scanner._sample(); // the same code again: not reported twice
  await scanner._sample();
  assert.deepEqual(links.map((l) => ({ ...l })), [{ kind: 'reel', id: POST }]);
  assert.deepEqual(other, ['https://evil.test/']);
  assert.equal(frames.length, 3);
  assert.equal(scanner.frame().width, 640);
  assert.equal(scanner.frame().height, 480);
  scanner.stop();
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
