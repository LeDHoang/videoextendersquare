import QRCode from 'qrcode';
import echoGlass from '../components/icons/svg/echo-glass.svg?raw';

// The ECHO QR ("GLASS"): bevelled modules and eyes cut like the Echo Glass
// mark, red eye cores, the mark in a 7-module window in the middle. Error
// correction M covers the window; a denser level made the code harder to
// read across a room (docs/superpowers/specs/2026-12-13-echo-qr-glass-and-scan-screen-design.md).
const INK = '#101214';
const RED = '#c2250e';
const PAPER = '#f4f1ea';
const QUIET = 4;
const HOLE = 7;
const MARK = 'data:image/svg+xml;base64,' + btoa(echoGlass);

// A square with its corners cut by c: the bevel of the Echo Glass mark.
function bevel(x, y, s, c) {
  const r = (v) => Math.round(v * 1000) / 1000;
  return `M${r(x + c)} ${r(y)}H${r(x + s - c)}L${r(x + s)} ${r(y + c)}V${r(y + s - c)}L${r(x + s - c)} ${r(y + s)}H${r(x + c)}L${r(x)} ${r(y + s - c)}V${r(y + c)}Z`;
}

export function echoQrSvg(text) {
  const qr = QRCode.create(String(text), { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const S = n + QUIET * 2;
  const finder = (x, y) => (x < 7 && y < 7) || (x >= n - 7 && y < 7) || (x < 7 && y >= n - 7);
  const h0 = (n - HOLE) / 2;
  const inHole = (x, y) => x >= h0 && x < h0 + HOLE && y >= h0 && y < h0 + HOLE;
  let modules = '';
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!qr.modules.get(y, x) || finder(x, y) || inHole(x, y)) continue;
      // A light cut (0.14 of a 0.92 module): deeper cuts (0.2+) stopped jsQR
      // reading some links at 700 px and up. The eyes and the mark carry the
      // full Glass bevel.
      modules += bevel(x + QUIET + 0.04, y + QUIET + 0.04, 0.92, 0.14);
    }
  }
  let eyes = '';
  for (const [fx, fy] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    const X = fx + QUIET;
    const Y = fy + QUIET;
    eyes += `<path d="${bevel(X, Y, 7, 1.6)} ${bevel(X + 1, Y + 1, 5, 1)}" fill="${INK}" fill-rule="evenodd"/>`;
    eyes += `<path d="${bevel(X + 2, Y + 2, 3, 0.8)}" fill="${RED}"/>`;
  }
  const a = h0 + QUIET;
  const k = HOLE / 9;
  const mark = `<path d="${bevel(a + 0.4 * k, a + 0.4 * k, 8.2 * k, 1.8 * k)}" fill="${INK}"/>`
    + `<image href="${MARK}" x="${a + 1.2 * k}" y="${a + 1.2 * k}" width="${6.6 * k}" height="${6.6 * k}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}" shape-rendering="geometricPrecision">`
    + `<rect width="${S}" height="${S}" fill="${PAPER}"/><path d="${modules}" fill="${INK}"/>${eyes}${mark}</svg>`;
}

export const svgDataUrl = (svg) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);

// The same code as a size x size PNG (DOWNLOAD PNG).
export function echoQrPng(text, size = 1024) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      canvas.getContext('2d').drawImage(img, 0, 0, size, size);
      resolve(canvas.toDataURL('image/png'));
    };
    img.onerror = () => reject(new Error('Could not draw the ECHO QR.'));
    img.src = svgDataUrl(echoQrSvg(text));
  });
}
