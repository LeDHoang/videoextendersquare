# Quest checks on production, 2026-12-14

Production `https://echomultiverse.com` at `04f0daf`, 22:54–23:40 ICT (UTC+7). Driven
over USB with adb and Chrome DevTools (CDP); the owner wore the headset for the hands-on
part from 23:08 ICT. Evidence files are in `quest/`.

**Summary:** the smoke test, pose notice, QR scan and the enforced CSP pass. Of the eight
VR fixes from `024716f`, seven pass and one fails: the Earth full-globe drag still turns
on both axes. The owner and the checks found eight more bugs and asked for four UI changes (below).

## Device and build

- Headset: Meta Quest 3S (`adb`: `model:Quest_3S device:panther`).
- Horizon OS: `ro.build.version.incremental` 4183210024500610, `ro.ovr.os.api.version` 160,
  `ro.vros.build.version` 210, Android 14 (`UP1A.231005.007.A1`).
- Quest Browser 157.0.0.22.15.1116689667 (Chrome/157.0.8103.38). Its user agent says
  "Quest 3" on the 3S.
- Served player scripts match `04f0daf` byte for byte (SHA-256 of `webxr_vr.js`,
  `vr_qr_scan.js`, `vr_shell.js`, `vr_shell_canvas.js`). The player logs
  `v8.31-20261120-vr-screen-aspect`: `VR_VERSION` was not bumped after 2026-11-20; the
  code is current.
- Document headers (15:56 UTC): enforced `Content-Security-Policy` (not report-only, no
  `worker-src`, so workers fall back to `script-src`), and
  `Permissions-Policy: camera=(self), microphone=(), geolocation=(), xr-spatial-tracking=(self)`.

## Grading

- **pass (headset)**: the owner saw or did it in the headset.
- **pass (state)**: shown by page state read over CDP and/or a headset screenshot
  (`adb exec-out screencap`, both eye buffers). No human judgment.
- **fail**: with steps to reproduce under Bugs.
- **not checked**: says why.

Where a step was triggered through a page hook rather than a controller press, the row
says so. Before 23:08 the headset sat on a desk (camera height 0.5 m), so screenshots
from then show only what was straight ahead.

## 1. Smoke test

| Check | Result | Evidence |
|---|---|---|
| Site opens in Quest Browser, `/reels` | pass (state) | `01-2d-reels.jpg` 22:54 (cropped to the browser panel) |
| 2D video reel plays | pass (state) | 1080×1080 reel, `currentTime` 3.02 → 6.2 s in 3 s, 190 frames decoded |
| VR pose notice shows on first ENTER VR | pass (state) | `02-pose-notice.jpg` 22:58. `echo_vr_pose_notice_v1` was already `1` on this headset from earlier testing; removed first |
| CANCEL closes it; no session; key stays unset | pass (state) | `hidden:true, key:null, presenting:false` |
| CONTINUE TO VR enters VR and sets the key | pass (state) | 22:58:05 `echo:vr-enter`, `presenting:true`, key `1`; `03-vr-entered.jpg` |
| Notice not shown again on the next entry | pass (state) | 23:08 re-entry: notice hidden, presenting |
| Video plays in VR | pass (state) + pass (headset) | 5 s reel looping with 0 dropped frames; owner watched reels 23:08–23:30 |
| Exit VR | pass (state) | 23:08:10 `WebXRVR.exitVR()` (hook) → session ended by page code, `/reels` in 2D (`10-after-exit-2d.jpg`) |

ENTER VR and the notice buttons were clicked through CDP (`element.click()` with a user
gesture), not with a controller.

At 23:29:38 VR dropped to 2D on its own: Bug 6. The owner did not exit and re-entered at
23:29:45.

## 2. VR feedback fixes deployed 2026-11-29 (`024716f`)

The task said nine. `docs/todolist.md` lists seven VR items marked "not checked on a
Quest", and `610ac002` (dock pill for the guide) is from the same batch: eight. The other
three of the ten done items (SEND IN ECHO x2, Explore infinite scroll) are 2D.

| Fix | Result | Evidence |
|---|---|---|
| `e08c210` guide 15% further right | pass (state) | guide centre x 4.172 = (2 + 0.628 + 1) × 1.15; comments centre x −3.864 = −(2 + 0.864 + 1). Owner: no problem reported |
| `c24d348` compact pop-up comment | pass (headset) | `09-popup-comment.jpg` (Tron lightbike reel, two short lines, no top/bottom padding); owner: fine |
| `15e482b` dock 15% wider | pass (state) | live `dockWidth` 0.943. Owner now asks for 10% smaller (C3) |
| `5adee2d` play twice before auto-next | pass (state) | with no input, a 15 s reel stayed 30.7 s (16:04:45.0 → 16:05:15.7 UTC) and 5 s reels 10.0 s, then advanced (`reel-change` in `quest/xr-events.jsonl`); a 0.5 s sample saw the wrap 14.54 → 0.45 s |
| `7570ac5` Earth full-globe drag on one axis | **fail** (headset) | owner: a diagonal grab-drag still turns both axes. Bug 1 |
| `f388254` Explore tile picked in Earth plays the reel | pass (state) | `05-earth-explore-open.jpg` → `06-earth-explore-played.jpg`: Earth hidden, shell closed, reel playing. Tile picked through `activateShellHit({action:'play',arg:1})` |
| `079eeef` dome on an eye-centred sphere | pass (headset) | curvature mode `dome`; owner: comfortable |
| `610ac002` dock pill toggles the guide | pass (state) | `executeControl('guide')` → guide visible |

## 3. Quest check of the VR UI panel changes (2026-10-24 list)

| Check | Result | Evidence |
|---|---|---|
| 2× panels | pass (state) for sizes; font changes asked | textures: dock 1600×520, comments 1120×1840, guide 880×2248, Earth preview 1024×1432, all mipmapped. Owner: comments-panel text and the guide's smallest text should be 10% bigger (C1, C2); no other problem reported. Frame pacing: **fail** with the comments panel open (Bug 9) |
| Earth view redesign | **fail** (headset) for the buttons | `04-earth.jpg`: label card, zones and tiles render. GLOBE RESET, OPEN FEED, ZOOM OUT and NORTH UP do not respond (Bug 3). Zoom (grip + stick) works and the card and scale bar read fine at each zoom band (owner) |
| Fitted dock | pass (headset) | owner: no problem reported |
| Dock resize | not checked | sizes from `VRUICanvas.controlsCanvasSize`: video, image and static card 800×260; Earth 800×156. The list's 800×370 / 800×304 are from before later dock changes: today the dock changes height only between reels and Earth. Owner will check the reels ↔ Earth switch later |
| Dock aim | pass (headset) for the reels dock; **fail** for the Earth dock | reels dock: owner says the edge buttons land, locked and unlocked after grip-drag. Earth dock: Bug 3. Image-reel dock: owner reports no problem. Pack dock: never shown in VR (Bug 8). Static-card dock: not checked (part of pack playback) |
| Controller guide redesign | pass (headset), with a font change asked | guide canvas 440×1124. B shows and hides it with the dock while playing; not while paused (Bug 2). No clipping or overlap in unlocked mode (owner) |

## 4. In-headset QR scan

**pass (headset).** The owner opened EXPLORE, pressed the QR tile and allowed the camera,
then pointed the headset at a SHARE REEL QR on a laptop (reel `f839a1cc-…`, "Miami is
officially a simulation"):

- 23:29:57 scan route `starting`; 23:29:58 `scanning`, decoder `worker` (jsQR in the
  Worker, so the enforced CSP does not block it), 80–101 ms a decode, worst 175 ms.
- 23:30:02 read `https://echomultiverse.com/reels/f839a1cc-a02f-4b86-996e-7786fcf0ddb1`,
  status `checking`; 23:30:03 the shell closed and the reel played in VR.
- Log: `quest/qr-scan-state.log`.

## 5. Enforced CSP on the VR path

**pass.** 22:54–23:40 ICT:

- No `securitypolicyviolation` event in the page (`window.__cspw` empty) and no CSP
  console or log entry, covering: VR entry, video and image reels, the 180° reel sphere,
  Earth view with tiles, the Explore shell panel, pop-up comments and the QR scan (camera
  plus Worker).
- Production logs since 15:45 UTC: 0 `csp violation` lines in `app` and `app-read`,
  0 `/api/csp-report` requests in `proxy`. No positive control was run, so this only
  backs up the page-side evidence and the QR decoder running in the Worker. (`app` had
  restarted about 15:55 UTC; its earlier lines are gone, but that is before the test.)
- Other console output: `THREE.WebGLRenderer: KHR_parallel_shader_compile extension not
  supported.` (warning, on each VR entry) and one 404 at 23:22:30 for
  `/api/reels/map-tiles/labels/5/26/18.png` (see Observations).
- Log: `quest/console-filtered.jsonl` (DevTools `PerformanceIssue` and form-label issues
  removed).

## Bugs

1. **Earth full-globe grab-drag turns on both axes** (fix `7570ac5` does not hold on the
   Quest). Enter VR, press EARTH in the nav, stay at full-globe zoom, hold the trigger
   on the globe and drag diagonally. Expected: the globe turns either horizontally or
   vertically for that drag. Seen: it turns on both. Cause not found: the per-drag axis
   lock is in `updateEarthDrag` (`ui/assets/webxr_vr.js`, from about line 11767); a
   synthetic drag through the page hooks was confounded by spin and fling.
2. **B does not hide the dock while a reel is paused.** In VR on a video reel, pause it,
   then press B. Expected: dock and guide hide, as they do while playing. Seen: they
   stay. Cause: the XR frame loop calls `showControls()` on every frame while the reel is
   paused (`ui/assets/webxr_vr.js:12942`, the desktop preview loop the same at `:9728`;
   commented "upstream parity"), so a hide is undone on the next frame.
3. **Earth dock buttons do not respond.** In Earth, point at GLOBE RESET, OPEN FEED, ZOOM
   OUT or NORTH UP and press the trigger. Seen: nothing happens, or the press seems to
   go through the button to whatever is behind it. Diagnosis so far (23:45 ICT, zoom 1,
   no place selected): the dock's canvas hit-map is right (each button centre on the
   800×156 canvas resolves to `earth_open_feed`, `earth_zoom_out`, `earth_reset`,
   `earth_north_up` through `controlIndexFromUV`). At that zoom OPEN FEED is off by
   design (`earthDockStatus().canOpenFeed` false) and ZOOM OUT has nothing to undo, but
   GLOBE RESET and NORTH UP should act. So the fault is more likely in the controller ray
   reaching the Earth dock (something in front taking the hit) than in the actions.
   Not confirmed whether the owner also meant RESET ROTATION on the Earth label card.
4. **Earth thumbstick turns on both axes at once.** In Earth, push the right thumbstick
   diagonally. The globe turns on both axes (by design today: `rotateEarth` with both
   stick axes, about line 12135, "both axes at once"). The owner wants one axis at a time,
   like the grab-drag.
5. **Explore panel scrolls in chunks.** In VR, open EXPLORE in the nav and scroll down.
   Seen: the grid jumps in steps instead of scrolling smoothly.
6. **VR session dropped to 2D on its own** (once, 23:29:38 ICT; the owner did not press
   exit or the Meta button). Before it: on the Doja Cat dance test reel, a trigger press
   paused it at 7.5/10.5 s, then two more trigger presses on the paused reel; the
   session ended 229 ms (page clock) after the last one. The page did not call
   `XRSession.end()` or `WebXRVR.exitVR()` (both hooked; the 23:08 exit by page code was
   caught by the same hooks), so the browser or the system ended it. Headset log: at
   23:29:38.77 `InterstitialController setXrSessionState: for null`, then
   `Duplicate finish request for ... com.oculus.browser/.WebVRActivity` and a switch to
   `com.oculus.vrshell` home. No crash or error in the page console. What the last press
   hit is not known. Not reproduced. Evidence: `quest/xr-events.jsonl` (UTC,
   16:29:34–39).

7. **VR Explore and search never show Reel Packs.** In VR, open EXPLORE in the nav, or
   search. Seen: reel tiles only, while production has a public pack ("CYBERPUNK SPATIAL
   MASTERS" in `/api/packs`) and the 2D Explore page lists it. Cause in code: the VR
   shell's `explore` and `search` sources (`ui/assets/vr_shell.js`, `sourceFor`, about
   line 179) query only `/api/reels`; the 2D page (`web/src/pages/ExplorePage.jsx`, about
   line 145) also fetches `/api/packs` and slots packs into the grid.
8. **A pack opened in VR plays as a plain reel feed, with no pack dock.** Open a pack in
   the VR shell (for example from a profile's packs strip) and pick an item. Seen: the
   normal reels dock; no pack title and position, no pack queue, SAVE PACK or SHARE PACK,
   no intro or completion card. Cause in code: the shell's `pack` route plays its items
   through `playFeed` → `playVrShellFeed` (`ui/assets/reels.html`, about line 7566),
   which loads them as an ordinary feed and never starts pack mode
   (`startPackPlayback`, about line 4943), so `isPackMode` stays false and the dock is
   never drawn in its pack layout.

9. **Frame rate drops from 90 to about 82 fps while the comments panel is open.** Quest
   3S at 90 Hz, 2026-12-15 00:04–00:08 ICT, head still (pose unchanged across runs),
   numbers from the browser's `VrApi` log line (one a second):

   | Run (30–60 s each) | Mean fps | Stale frames |
   |---|---|---|
   | dock, guide and comments panel shown | 83.0 (60 s) | 903 |
   | nothing shown | 89.3 | 104 |
   | dock, guide and comments panel shown, again | 82.1 | 492 |
   | nothing shown (dock auto-hid) | 89.1 | 174 |
   | comments panel only | 82.4 | 504 |

   The app's own frame time stays at 8.1–8.5 ms (budget 11.1 ms) in every run, so the
   cost is on the GPU or compositor side, most likely the 1120×1840 comments texture.
   Dock and guide alone were not isolated (the dock auto-hides while a reel plays).
   Measured with the USB cable connected: on a Quest 3S a charger raises the CPU and GPU
   clock ceilings, so on battery the drop may be larger.
   Steps: enter VR on any reel, open the comments panel and keep it open; read
   `adb logcat | grep VrApi` (FPS falls to 80–84/90). Logs: `quest/vrapi-*.log`.

## Changes the owner asked for

- C1: comments panel: all text about 10% bigger.
- C2: controller guide: the smallest text about 10% bigger.
- C3: dock: try about 10% smaller (it was made 15% bigger in `15e482b`).
- C4: shell nav bar: give it the same border radius as the dock.

## Follow-up tasks (for `docs/todolist.md`)

The owner asked for these as to-dos on 2026-12-15. For the main session to copy into
`docs/todolist.md` (this branch does not edit it); details and steps are in the Bugs and
Changes sections above.

- [ ] Quest check (owner, later): the dock switch reels → Earth → reels changes height
  (800×260 ↔ 800×156) with no flicker, black frame or stale texture.
- [ ] VR Earth: full-globe grab-drag must turn on one axis per drag (Bug 1; `7570ac5`
  did not fix it on the Quest).
- [ ] VR Earth: thumbstick turns on one axis at a time, like the grab-drag (Bug 4).
- [ ] VR Earth: GLOBE RESET, OPEN FEED, ZOOM OUT and NORTH UP do not respond to the
  trigger (Bug 3).
- [ ] VR: B must hide the dock and guide while a reel is paused too (Bug 2,
  `ui/assets/webxr_vr.js:12942`).
- [ ] VR Explore panel: smooth scrolling instead of chunks (Bug 5).
- [ ] VR Explore and search: show Reel Packs, as the 2D Explore page does (Bug 7).
- [ ] VR: a pack opened in VR plays in pack mode, with the pack dock, queue and
  intro/completion cards (Bug 8).
- [ ] VR: frame rate falls from 90 to about 82 fps with the comments panel open (Bug 9).
- [ ] VR: find why the session dropped to 2D on its own after trigger presses on a paused
  reel (Bug 6).
- [ ] VR comments panel: all text about 10% bigger (C1).
- [ ] VR controller guide: the smallest text about 10% bigger (C2).
- [ ] VR dock: try about 10% smaller (C3).
- [ ] VR shell nav bar: same border radius as the dock (C4).

## Observations

- The client requests the Earth `labels` tile layer, which is disabled on production by
  design (`server/routers/map_tiles.py`: "disabled → 404"). One 404 per such tile appears
  as a console error. Low priority: stop requesting it when the layer is off.
- The 2026-10-24 checklist's dock sizes (800×370 / 800×304) are stale; see section 3.
- The CDP port forward (`adb forward tcp:9222`) dropped three times during the session,
  once right after leaving VR; re-forwarding fixed it each time.

## Not checked

- The reels ↔ Earth dock resize for flicker (owner will check later).
- The reels ↔ Earth dock resize; the pack and static-card docks (unreachable, Bug 8).
