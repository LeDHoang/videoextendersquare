/* In-headset QR scan (window.VRQrScan): the headset's front camera through
 * getUserMedia, a downscaled frame a few times a second, a QR decoder, and
 * the check that a code is an ECHO reel or pack link.
 *
 * Decoder: the browser's BarcodeDetector when it reads QR codes, else jsQR
 * (vendored as jsqr.min.js, fetched the first time a scan starts).
 * Docs: docs/vr-qr-scan-plan.md.
 */
(function (root) {
  'use strict';

  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const JSQR_URL = '/api/reels/player-script/jsqr.min.js';
  // Frames decoded per second; the viewfinder frame's long side (px).
  const RATE = 5;
  const SAMPLE_PX = 640;
  // Decoded: the centre square under the viewfinder's aim square (AIM of the
  // frame's short side) at camera resolution, up to DECODE_PX a side. A code
  // across the room is a few hundred camera pixels; shrunk with the whole
  // frame it had too few pixels per module to read.
  const AIM = 0.75;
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

  // → async (canvas, ctx) => text | null.
  async function loadDecoder(env) {
    const BD = env.BarcodeDetector;
    if (BD) {
      try {
        const formats = BD.getSupportedFormats ? await BD.getSupportedFormats() : ['qr_code'];
        if (formats.indexOf('qr_code') >= 0) {
          const detector = new BD({ formats: ['qr_code'] });
          return async (canvas) => {
            const codes = await detector.detect(canvas);
            return codes && codes.length ? codes[0].rawValue : null;
          };
        }
      } catch (e) { /* fall through to jsQR */ }
    }
    if (typeof env.jsQR !== 'function') {
      if (!jsqrLoading) jsqrLoading = loadScript(env, JSQR_URL).catch((err) => { jsqrLoading = null; throw err; });
      await jsqrLoading;
    }
    const jsQR = env.jsQR;
    if (typeof jsQR !== 'function') throw new Error('decoder missing');
    return async (canvas, ctx) => {
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
      return code ? code.data : null;
    };
  }

  // One camera session. opts:
  //   origin        page origin a link must match
  //   onFrame(c)    a new downscaled frame is in canvas c (redraw the viewfinder)
  //   onLink(link, text)  a code that is an ECHO reel / pack link
  //   onOther(text) a code that is not one
  //   env           globals (tests)
  // start() → Promise<true>, or rejects with { code } (see errorCode).
  function createScanner(opts) {
    const o = opts || {};
    const env = o.env || root;
    let stream = null;
    let video = null;
    let canvas = null;
    let ctx = null;
    let crop = null;
    let cropCtx = null;
    let decode = null;
    const stats = { decodes: 0, lastMs: 0, maxMs: 0, lastText: '' };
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
      canvas = canvas || env.document.createElement('canvas');
      ctx = ctx || canvas.getContext('2d');
      crop = crop || env.document.createElement('canvas');
      cropCtx = cropCtx || crop.getContext('2d', { willReadFrequently: true });
      timer = env.setInterval(sample, 1000 / RATE);
      return true;
    }

    async function sample() {
      if (busy || !video || !(video.videoWidth > 0) || video.readyState < 2) return;
      const mine = run;
      const k = Math.min(1, SAMPLE_PX / Math.max(video.videoWidth, video.videoHeight));
      const w = Math.round(video.videoWidth * k);
      const h = Math.round(video.videoHeight * k);
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      ctx.drawImage(video, 0, 0, w, h);
      if (o.onFrame) { try { o.onFrame(canvas); } catch (e) {} }
      const side = Math.round(Math.min(video.videoWidth, video.videoHeight) * AIM);
      const out = Math.min(side, DECODE_PX);
      if (crop.width !== out) { crop.width = out; crop.height = out; }
      cropCtx.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, out, out);
      busy = true;
      let text = null;
      const t0 = Date.now();
      try { text = await decode(crop, cropCtx); } catch (e) { text = null; }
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
      // The last downscaled frame (a canvas), or null before the first.
      frame() { return canvas && canvas.width ? canvas : null; },
      // Decode count and timing (ms), and the last code read: for on-device checks.
      stats() { return Object.assign({}, stats); },
      // For tests: run one sample now.
      _sample: sample,
    };
  }

  const api = { parseLink, errorCode, canScan, createScanner, loadDecoder, RATE, SAMPLE_PX };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.VRQrScan = api;
})(typeof window !== 'undefined' ? window : globalThis);
