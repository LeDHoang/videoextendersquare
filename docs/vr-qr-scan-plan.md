# Scan a reel's QR code from inside VR

Goal: in VR, the viewer points the headset at the SHARE REEL QR code on
another screen (phone, laptop) and that reel starts playing in the headset,
without leaving the immersive session.

Status (2026-12-12): built on `feat/share-posted-qr-scan` and run on a
Quest 3S (Quest Browser 157, `immersive-vr`): a SHARE REEL code on a laptop
played that reel without leaving VR, and a SHARE REEL PACK code opened the
pack page in the VR panel. Decisions: `camera=(self)` for the whole site; a
QR tile in the shell panel header, left of the close tile; reel and pack codes
both in v1.

Other headsets: the code uses only web standards (`getUserMedia` with
`facingMode: environment`, then `BarcodeDetector` or jsQR), so any headset
browser that gives a page its world-facing camera works without extra code.
Only Quest 3/3S is documented by Meta; others need a device test.

## What the platform gives us (checked 2026-12-12)

- Meta's IWSDK guide "Chapter 13: Camera Access"
  (https://developers.meta.com/vr/documentation/iwsdk/guides/13-camera-access/)
  reads the headset cameras through the browser `navigator.mediaDevices`
  API (`getUserMedia`), and states it works "including ... immersive XR
  sessions". IWSDK is a wrapper; plain `getUserMedia` is the real route, so we
  do not need IWSDK.
- Camera access is on Quest 3 and Quest 3S only, Horizon OS v74 or later
  (Passthrough Camera API overview, native/android). That page is about
  native apps; for Quest Browser it is assumed until the probe.
- The IWSDK example runs an `ar` world; our player is `immersive-vr`.
  The probe must test `immersive-vr`. Quest 2 and Quest Pro
  have no RGB passthrough camera for apps: they get a clear "not available"
  message, not a broken button.
- The camera frame is 1280×960 (1280×1280 from v83) and covers less than
  the passthrough view. A QR code needs to be close and centred.

## What is built

- `server/security_headers.py`: `Permissions-Policy: camera=(self)` (was
  `camera=()`, which blocked the camera on every page).
- `ui/assets/vr_qr_scan.js` (`window.VRQrScan`):
  - `parseLink(text, origin)`: only `<origin>/reels/<uuid>` (the share
    link since c9cb8425), the older `<origin>/reels?post=<uuid>`, and
    `<origin>/packs/<uuid>` count. Nothing scanned is ever navigated to;
    only the id is used.
  - `createScanner()`: `getUserMedia` with `facingMode: environment`; 5 times
    a second (a timer, off the render loop) it decodes the centre square
    (0.9 of the frame's short side, the drawn aim square is 0.84 of the box)
    at camera resolution, up to 800 px. Decoders: `BarcodeDetector` when it
    reads QR; else jsQR in a Worker (`vr_qr_worker.js`, the crop sent as a
    transferred `ImageBitmap`); else jsQR on the main thread. The same code is
    not reported twice within 3 s. `WebXRVR.shell.scanStats()` gives the
    decoder, decode count and timing for on-device checks.
  - Errors: `denied`, `no-camera`, `unsupported`, `failed`, `decoder`.
- `ui/assets/vr_shell_canvas.js`: a QR tile in the shell panel header, left
  of the close tile, shown only where `getUserMedia` exists; the `scan`
  section draws the viewfinder box, an aim square, a note line and a status
  line. In VR the box is left transparent (`scanHole`) and
  `webxr_vr.js` shows the camera `<video>` as a `VideoTexture` on its own
  mesh behind it, so the viewfinder runs at camera rate with no panel redraw.
- `ui/assets/vr_shell.js`: the `scan` route. A reel code is checked with
  `/api/posts/<id>` (a 404 or a post still getting ready shows "THIS REEL
  IS NOT AVAILABLE" and keeps scanning), then played in the session through
  `playFeed`. A pack code replaces the viewfinder with the shell's pack
  page. The camera runs only while the scan route is on top: back, close,
  playing, opening a pack and VR exit (which closes the shell) all stop it.
  There is no timeout.
- `server/routers/reels.py`: `vr_qr_scan.js` is a player script;
  `jsqr.min.js` may be fetched on demand from `/api/reels/player-script/`.

Checked: unit tests (`web/tests/vr-qr-scan.test.js`, shell state and canvas
tests); in desktop Chromium, a generated SHARE REEL code fed through a
`captureStream()` camera decoded to the right reel id in 2.2 s and the
track stopped after.

## Found on the headset (Quest 3S, 2026-12-12)

- The first camera grant prompts inside VR; no 2D grant step is needed.
  Later scans start the camera with no prompt.
- The back camera opens at 1280×960, 30 fps.
- Quest Browser 157 has `BarcodeDetector` but `getSupportedFormats()` is
  empty, so jsQR does the decoding: 35–90 ms a decode on the main thread, 5
  times a second.
- A code is matched against the page origin, and share links use
  `SX_PUBLIC_URL`. Where that is not the host people browse (a local
  backend pointed at another port, or sit vs another host), every code reads
  as "NOT AN ECHO REEL OR PACK CODE".

- Performance (10 s of scanning at 90 Hz, 11.1 ms a frame):

  | | frames | p95 gap | worst gap | dropped | panel uploads/s |
  |---|---|---|---|---|---|
  | jsQR on the main thread, panel redrawn per camera frame | 668 | 65 ms | 101 ms | 77 | 8.6 |
  | jsQR in a worker, panel redrawn per camera frame | 887 | 13.1 ms | 55 ms | 15 | 9.3 |
  | jsQR in a worker, camera on its own mesh (now) | 895 | 12.4 ms | 44 ms | 4 | 0.5 |

  A run with the panel redraw skipped but the uploads kept dropped 1 frame:
  the cost was redrawing the 2048x1152 panel, not uploading it. jsQR takes
  50-135 ms per decode in the worker, off the frame loop.

- Desktop review: `/reels/immersive-preview` has a SCAN QR button on the 3D
  scene, and the FLAT PANELS workbench has a SCAN QR shell page; both use
  this computer's webcam through the same scanner.
- Open and camera start, Quest 3S: opening SCAN costs one full panel paint
  (one 22 ms frame), and the camera starting costs one 33-44 ms frame. The
  panel's hole is cut on that first paint and the viewfinder mesh starts
  with a black map, so the first camera frame adds no second paint or shader
  compile. With the camera running, frame times match idle; stopping the
  camera texture uploads changes nothing measurable.

## Still to do

- Other headsets: untested.

## Decisions (2026-12-12)

1. `camera=(self)` for the whole site: yes.
2. The QR tile sits in the shell panel header, left of the close tile.
3. Pack codes are in v1.
