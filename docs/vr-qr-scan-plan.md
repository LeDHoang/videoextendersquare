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

## Blockers in our code

1. `server/security_headers.py` sends
   `Permissions-Policy: camera=(), ...`. That disables the camera for every
   page, so `getUserMedia` fails before any prompt. It must become
   `camera=(self)`. This is a security header change and needs an explicit
   yes.
2. No QR decoder ships today (`qrcode` in web/package.json only makes
   codes). `BarcodeDetector` is unlikely on Quest Browser (no Google Play
   Services); feature-detect it and fall back to a vendored decoder
   (jsQR, Apache-2.0) under `ui/assets/`, loaded lazily the first time SCAN
   opens, with the CSP nonce like the other `ui/assets` scripts.

## Steps

### 0. Device probe (go / no-go), before any product code

On a Quest 3/3S over USB, on the local dev server:

1. Allow `camera=(self)` locally only.
2. From a page button (2D), call `getUserMedia({ video: { facingMode:
   'environment' } })`, accept the prompt, stop the tracks.
3. Enter VR (`immersive-vr`, as the player does). Inside the session, call `getUserMedia` again and draw frames
   to a canvas. Log frame size and frames per second.
4. Run jsQR (and `BarcodeDetector` if it exists) on a code shown on a
   laptop at about 40 cm.

Repeat step 3 in an `immersive-ar` session for comparison.

Go if frames arrive inside the `immersive-vr` session and a code decodes. If frames only
arrive outside the session, the fallback is: SCAN exits VR, scans in 2D,
then the viewer re-enters VR on the reel (worse, but still useful).

### 1. Permission

- The browser prompt is 2D UI. Ask for it from a user click outside the
  session (a "SCAN QR" item in the 2D player's More menu does the first
  grant), or confirm in step 0 that Quest Browser shows it over the session.
- Remember nothing ourselves; the browser keeps the grant per site.

### 2. SCAN entry in VR

- Add `{ id: 'scan', label: 'SCAN', icon: ... }` to `NAV_ITEMS` in
  `ui/assets/vr_shell_canvas.js`. A seventh item narrows every nav tile
  (`DOCK_W` is computed from the count); check the tests that pin nav
  geometry and the label fit at the new width.
- Show SCAN only when `navigator.mediaDevices?.getUserMedia` exists. On a
  failed start, show "CAMERA NOT AVAILABLE ON THIS HEADSET" (or the
  permission message) and close.

### 3. Viewfinder panel

- The viewer cannot see the other screen while in VR (unless in
  passthrough), so show the camera feed on a panel in front of them:
  a `VideoTexture` on a plane, a square aim frame, a CANCEL button and a
  hint line ("Hold the QR code inside the square").
- Stop the camera tracks on success, CANCEL, a 60 s timeout, VR exit, and
  page hide.

### 4. Decode

- Off the render loop: about 5 times a second, draw a downscaled frame
  (about 640 px wide) to an offscreen canvas and decode it.
- Accept only our own links: parse the text as a URL, require the same
  origin as the page (or the configured public origin), path `/reels`, and
  a `post` value that matches the post id shape (UUID). Ignore anything
  else and keep scanning. Never navigate to scanned text.
- Pack links (`/packs/<id>` from SHARE PACK) are a follow-up; v1 only
  takes reels.

### 5. Play the reel in the session

- Resolve the post first: `shellRequest('/api/posts/<id>')`. On a 404
  (deleted, private to someone else, blocked) show "THIS REEL IS NOT
  AVAILABLE" and return to the viewfinder. Do not skip this:
  `playVrShellFeed` falls back to `replaceFeedForVr(feed)` on an empty page
  or an error, which would play the bare stub as-is.
- Then reuse the shell feed path: `callbacks.onShellPlayFeed({ videoData:
  [card], startIndex: 0, label: 'SCANNED' })` in `webxr_vr.js`.
  `playVrShellFeed` in `ui/assets/reels.html` loads `/reels?post=<id>`
  into the running player, so the session stays open.

### 6. Tests

- Unit: the link check (own origin, `/reels`, UUID; rejects other hosts,
  other paths, `javascript:` and junk).
- Unit: the scan controller stops tracks on every exit path (mock
  `getUserMedia`).
- Nav geometry tests for the seventh tile.
- Server: the `Permissions-Policy` test expects `camera=(self)`.
- On device: scan a real SHARE REEL code from the laptop, in VR, and see
  the reel play; capture a headset screenshot.

## Open questions for the owner

1. OK to change `Permissions-Policy` to `camera=(self)` for the whole site?
2. SCAN in the VR nav bar (seventh tile), or somewhere else?
3. Include pack QR codes in v1, or reels only?
