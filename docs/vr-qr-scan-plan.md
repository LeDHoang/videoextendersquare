# Scan a reel's QR code from inside VR

Goal: in VR, the viewer points the headset at the SHARE REEL QR code on
another screen (phone, laptop) and that reel starts playing in the headset,
without leaving the immersive session.

Status (2026-12-12): built on `feat/share-posted-qr-scan`, not yet run on a
headset. Decisions: `camera=(self)` for the whole site; a QR tile in the
shell panel header, left of the close tile; reel and pack codes both in v1.
Still open: vendoring `ui/assets/jsqr.min.js` (needed where the browser has
no `BarcodeDetector`), and the step 0 probe on a Quest 3/3S.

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
    a second (a timer, off the render loop) it draws a 640 px frame for the
    viewfinder and decodes the centre square under the aim square at camera
    resolution (up to 800 px), with `BarcodeDetector` or jsQR. The crop reads
    codes about 20% smaller than decoding the 640 px frame did (simulated
    1280×960 camera: 130 px code vs 160 px). The same code is not reported
    twice within 3 s. `WebXRVR.shell.scanStats()` gives decode count and
    timing for on-device checks.
  - Errors: `denied`, `no-camera`, `unsupported`, `failed`, `decoder`.
- `ui/assets/vr_shell_canvas.js`: a QR tile in the shell panel header, left
  of the close tile, shown only where `getUserMedia` exists; the `scan`
  section draws the camera frame, an aim square, a note line and a status
  line.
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

## Still to do

1. Vendor `ui/assets/jsqr.min.js` (jsqr 1.4.0, Apache-2.0, keep its
   licence). Without it a browser with no `BarcodeDetector` shows "THE QR
   READER COULD NOT LOAD". Rerun the pipeline check with `BarcodeDetector`
   removed.
2. Probe on a Quest 3/3S, in an `immersive-vr` session:
   - Serve over `adb reverse` so the headset and the code's link share the
     `localhost` origin. On sit, confirm `SX_PUBLIC_URL` is the host people
     browse, or codes will not match.
   - Log the raw `getUserMedia` error in the console.
   - Watch whether the first camera grant prompts inside VR. If it hangs on
     "STARTING THE CAMERA…", add a 2D grant step (a SCAN item in the 2D
     player) before entering VR.
   - Scan a real SHARE REEL and SHARE PACK code from the laptop; capture a
     headset screenshot.

## Decisions (2026-12-12)

1. `camera=(self)` for the whole site: yes.
2. The QR tile sits in the shell panel header, left of the close tile.
3. Pack codes are in v1.
