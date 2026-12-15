/* In-headset QR scan (window.VRQrScan): the headset's front camera through
 * getUserMedia, the aim square decoded a few times a second, and the check
 * that a code is an ECHO reel or pack link.
 *
 * Decoder: the browser's BarcodeDetector when it reads QR codes; else jsQR in
 * a Worker (vr_qr_worker.js), so a 35-90 ms decode on a Quest never holds up
 * a VR frame; else jsQR on the main thread (vendored as jsqr.min.js, fetched
 * the first time a scan starts).
 * Docs: docs/vr-qr-scan-plan.md.
 */
(function (root) {
  'use strict';

  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const JSQR_URL = '/api/reels/player-script/jsqr.min.js';
  const WORKER_URL = '/api/reels/player-script/vr_qr_worker.js';
  // A worker that has not loaded jsQR by then is dropped for the main thread.
  const WORKER_READY_MS = 5000;
  // Frames decoded per second.
  const RATE = 5;
  // Decoded: the centre square under the viewfinder's aim square (AIM of the
  // frame's short side; the brackets drawn are 0.84 of it) at camera
  // resolution, up to DECODE_PX a side. A code across the room is a few
  // hundred camera pixels; shrunk with the whole frame it had too few pixels
  // per module to read.
  const AIM = 0.9;
  const DECODE_PX = 800;
  // The same code seen again within this window is not reported twice.
  const REPEAT_MS = 3000;

  // text → { kind: 'reel' | 'pack', id } for a link to this site
  // (/reels/<uuid>, the older /reels?post=<uuid>, or /packs/<uuid>), else null. Nothing else is trusted:
  // the caller only ever acts on the id.
  function parseLink(text, origin) {
    let url;
    try { url = new URL(String(text || '').trim()); } catch (e) { return null; }
    if (!origin || url.origin !== origin) return null;
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '/reels') {
      const id = url.searchParams.get('post') || '';
      return UUID.test(id) ? { kind: 'reel', id: id.toLowerCase() } : null;
    }
    const m = /^\/(reels|packs)\/([^/]+)$/.exec(path);
    if (!m || !UUID.test(m[2])) return null;
    return { kind: m[1] === 'reels' ? 'reel' : 'pack', id: m[2].toLowerCase() };
  }

  // getUserMedia failure → 'denied' | 'no-camera' | 'unsupported' | 'failed'
  // (start() also rejects with 'decoder' when no QR decoder loads).
  function errorCode(error) {
    const name = error && error.name;
    if (error && error.code === 'unsupported') return 'unsupported';
    if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied';
    if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NotReadableError') return 'no-camera';
    return 'failed';
  }

  function canScan(env) {
    const e = env || root;
    const media = e.navigator && e.navigator.mediaDevices;
    return !!(media && typeof media.getUserMedia === 'function');
  }

  // 'granted' | 'denied' | 'prompt', or null when the browser cannot say.
  async function cameraState(env) {
    const perms = env.navigator && env.navigator.permissions;
    if (!perms || typeof perms.query !== 'function') return null;
    try { return (await perms.query({ name: 'camera' })).state || null; } catch (e) { return null; }
  }

  let jsqrLoading = null;
  function loadScript(env, src) {
    return new Promise((resolve, reject) => {
      const doc = env.document;
      const el = doc.createElement('script');
      el.src = src;
      el.async = true;
      el.onload = () => resolve();
      el.onerror = () => reject(new Error('decoder failed to load'));
      (doc.head || doc.body || doc.documentElement).appendChild(el);
    });
  }

  // A main-thread crop of the aim square: (video, sx, sy, side, out) → canvas.
  function cropper(env) {
    let canvas = null;
    let ctx = null;
    return (video, sx, sy, side, out) => {
      if (!canvas) {
        canvas = env.document.createElement('canvas');
        ctx = canvas.getContext('2d', { willReadFrequently: true });
      }
      if (canvas.width !== out) { canvas.width = out; canvas.height = out; }
      ctx.drawImage(video, sx, sy, side, side, 0, 0, out, out);
      return { canvas, ctx };
    };
  }

  // jsQR in a Worker: the crop goes over as a transferred ImageBitmap, and
  // the readback and decode run off the main thread. One per page, kept.
  let workerLoading = null;
  function loadWorkerDecoder(env) {
    if (workerLoading) return workerLoading;
    workerLoading = new Promise((resolve, reject) => {
      let worker;
      try { worker = new env.Worker(WORKER_URL); } catch (e) { reject(e); return; }
      const fail = (err) => {
        env.clearTimeout(timer);
        try { worker.terminate(); } catch (e) {}
        reject(err);
      };
      const timer = env.setTimeout(() => fail(new Error('decoder worker timed out')), WORKER_READY_MS);
      worker.onerror = () => fail(new Error('decoder worker failed'));
      worker.onmessage = (event) => {
        if (!event.data || !event.data.ready) { fail(new Error('decoder worker has no jsQR')); return; }
        env.clearTimeout(timer);
        const pending = new Map();
        let seq = 0;
        worker.onmessage = (m) => {
          const done = pending.get(m.data && m.data.id);
          if (!done) return;
          pending.delete(m.data.id);
          done(m.data.text || null);
        };
        // A worker that dies later answers nothing: settle what is waiting.
        worker.onerror = () => { pending.forEach((done) => done(null)); pending.clear(); };
        const decode = async (video, sx, sy, side, out) => {
          const bitmap = await env.createImageBitmap(video, sx, sy, side, side, { resizeWidth: out, resizeHeight: out });
          seq += 1;
          const id = seq;
          return new Promise((done) => {
            pending.set(id, done);
            worker.postMessage({ id, bitmap }, [bitmap]);
          });
        };
        decode.mode = 'worker';
        resolve(decode);
      };
    }).catch((err) => { workerLoading = null; throw err; });
    return workerLoading;
  }

  // → async (video, sx, sy, side, out) => text | null, decoding the square
  // (sx, sy, side) of the video scaled to out px; .mode names the decoder.
  async function loadDecoder(env) {
    const BD = env.BarcodeDetector;
    if (BD) {
      try {
        const formats = BD.getSupportedFormats ? await BD.getSupportedFormats() : ['qr_code'];
        if (formats.indexOf('qr_code') >= 0) {
          const detector = new BD({ formats: ['qr_code'] });
          const crop = cropper(env);
          const decode = async (video, sx, sy, side, out) => {
            const codes = await detector.detect(crop(video, sx, sy, side, out).canvas);
            return codes && codes.length ? codes[0].rawValue : null;
          };
          decode.mode = 'barcode';
          return decode;
        }
      } catch (e) { /* fall through to jsQR */ }
    }
    if (env.Worker && env.createImageBitmap && env.OffscreenCanvas) {
      try { return await loadWorkerDecoder(env); } catch (e) { /* fall through to the main thread */ }
    }
    if (typeof env.jsQR !== 'function') {
      if (!jsqrLoading) jsqrLoading = loadScript(env, JSQR_URL).catch((err) => { jsqrLoading = null; throw err; });
      await jsqrLoading;
    }
    const jsQR = env.jsQR;
    if (typeof jsQR !== 'function') throw new Error('decoder missing');
    const crop = cropper(env);
    const decode = async (video, sx, sy, side, out) => {
      const { canvas, ctx } = crop(video, sx, sy, side, out);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
      return code ? code.data : null;
    };
    decode.mode = 'main';
    return decode;
  }

  // One camera session. opts:
  //   origin        page origin a link must match
  //   onLink(link, text)  a code that is an ECHO reel / pack link
  //   onOther(text) a code that is not one
  //   askFirst      reject with { code: 'ask' } while the camera is not granted yet
  //   env           globals (tests)
  // start() → Promise<true>, or rejects with { code } (see errorCode).
  function createScanner(opts) {
    const o = opts || {};
    const env = o.env || root;
    let stream = null;
    let video = null;
    let decode = null;
    const stats = { mode: '', decodes: 0, lastMs: 0, maxMs: 0, lastText: '' };
    let timer = 0;
    let busy = false;
    let run = 0;
    let last = { text: '', at: 0 };

    function stopTracks(s) {
      if (!s || !s.getTracks) return;
      s.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
    }

    function stop() {
      run += 1;
      if (timer) { env.clearInterval(timer); timer = 0; }
      stopTracks(stream);
      stream = null;
      if (video) {
        try { video.pause(); } catch (e) {}
        try { video.srcObject = null; } catch (e) {}
      }
      video = null;
      busy = false;
    }

    async function start() {
      stop();
      const mine = run;
      if (!canScan(env)) throw { code: 'unsupported' };
      // Quest Browser leaves VR to show its camera prompt (Quest bug 6): with
      // askFirst, a camera not granted yet rejects with 'ask' and the caller
      // warns before a second press asks the browser.
      if (o.askFirst && await cameraState(env) === 'prompt') throw { code: 'ask' };
      if (mine !== run) return false;
      let s;
      try {
        s = await env.navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } },
        });
      } catch (error) {
        throw { code: errorCode(error), error };
      }
      if (mine !== run) { stopTracks(s); return false; }
      stream = s;
      try {
        decode = decode || await loadDecoder(env);
        stats.mode = decode.mode || '';
      } catch (error) {
        if (mine === run) stop();
        throw { code: 'decoder', error };
      }
      try {
        const v = env.document.createElement('video');
        v.muted = true;
        v.playsInline = true;
        v.setAttribute('playsinline', '');
        v.srcObject = s;
        video = v;
        await v.play();
      } catch (error) {
        if (mine === run) stop();
        throw { code: 'failed', error };
      }
      if (mine !== run) return false;
      timer = env.setInterval(sample, 1000 / RATE);
      return true;
    }

    async function sample() {
      if (busy || !video || !(video.videoWidth > 0) || video.readyState < 2) return;
      const mine = run;
      const side = Math.round(Math.min(video.videoWidth, video.videoHeight) * AIM);
      const out = Math.min(side, DECODE_PX);
      const sx = Math.round((video.videoWidth - side) / 2);
      const sy = Math.round((video.videoHeight - side) / 2);
      busy = true;
      let text = null;
      const t0 = Date.now();
      try { text = await decode(video, sx, sy, side, out); } catch (e) { text = null; }
      stats.decodes += 1;
      stats.lastMs = Date.now() - t0;
      stats.maxMs = Math.max(stats.maxMs, stats.lastMs);
      if (text) stats.lastText = text;
      busy = false;
      if (mine !== run || !text) return;
      const now = Date.now();
      if (text === last.text && now - last.at < REPEAT_MS) return;
      last = { text, at: now };
      const link = parseLink(text, o.origin);
      if (link) { if (o.onLink) o.onLink(link, text); } else if (o.onOther) o.onOther(text);
    }

    return {
      start,
      stop,
      // The camera <video> once it shows a frame (the viewfinder draws it), else null.
      frame() { return video && video.videoWidth > 0 && video.readyState >= 2 ? video : null; },
      // Decoder, decode count and timing (ms; with a worker, the wait for its
      // answer), and the last code read: for on-device checks.
      stats() { return Object.assign({}, stats); },
      // For tests: run one sample now.
      _sample: sample,
    };
  }

  const api = { parseLink, errorCode, canScan, createScanner, loadDecoder, RATE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.VRQrScan = api;
})(typeof window !== 'undefined' ? window : globalThis);
