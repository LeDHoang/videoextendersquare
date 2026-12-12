/* In-VR QR scan decoder, run as a Worker by vr_qr_scan.js: jsQR off the main
 * thread, so a 35-90 ms decode on a Quest never holds up a VR frame.
 *
 * Posts { ready } once jsQR has loaded. Then, per message:
 *   in:  { id, bitmap }  the aim square as a transferred ImageBitmap
 *   out: { id, text }    the code's text, or null
 */
'use strict';
/* global jsQR */
try {
  importScripts('/api/reels/player-script/jsqr.min.js');
  self.postMessage({ ready: typeof jsQR === 'function' });
} catch (e) {
  self.postMessage({ ready: false });
}

let canvas = null;
let ctx = null;

self.onmessage = (event) => {
  const msg = event.data || {};
  const bitmap = msg.bitmap;
  let text = null;
  try {
    const w = bitmap.width;
    const h = bitmap.height;
    if (!canvas || canvas.width !== w || canvas.height !== h) {
      canvas = new OffscreenCanvas(w, h);
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    }
    ctx.drawImage(bitmap, 0, 0);
    const img = ctx.getImageData(0, 0, w, h);
    const code = jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
    text = code ? code.data : null;
  } catch (e) {
    text = null;
  }
  if (bitmap && bitmap.close) bitmap.close();
  self.postMessage({ id: msg.id, text });
};
