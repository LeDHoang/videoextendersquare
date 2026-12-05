# Quest checks for `check/vr-both`

Everything below was first checked in the desktop browser and the desktop
VR preview (`WebXRVR.startPreview`). Run these on a Quest (3 / 3S) in the
Quest Browser before merging. Each line says what to look for; tick it
when it holds.

**Quest 3S pass, 2026-12-05 (ICT).** Driven over USB: `adb reverse`,
Chrome DevTools (CDP) on the Quest Browser, a real immersive session
entered with a trusted click on Enter VR, the renderer state read from
the page and the eye buffers captured with `screencap`. Posts were made
from the Quest's own `/upload`. The headset was not worn, so a tick means
the right projection, eye layout and shape reached the headset and the
captured view looks right (upright, no circles, straight lines). Depth
feel, eye comfort, seams behind the viewer and ray hits still need a
person in the headset; those parts are marked *wearer*. `[~]` means
partly checked.

Setup: a local server with this branch, the headset on the same network
or over USB (`adb reverse tcp:8000 tcp:8000`), signed in as a test user.
Post each file below from `/upload`, open it in `/reels`, then **Enter VR**.

## 1. Real files: detection and eye order

Depth must look right (near things in front, no eye swap).

- [x] Real camera JPS (Bill-Costa `JPS/ti1-0720-hd.jps`): SBS on a 0.725 screen.
      Quest: staged SBS from the file's own stereo metadata, FULL, a 0.725 screen.
      *Wearer*: depth.
- [x] Depth chart (`MPO/depth-bw-0960x1080.mpo`): near squares in front,
      far behind; "LEFT" seen by the left eye.
      Quest: first posted as HALF, so the 0.889 screen showed each eye
      letterboxed at 16:9. Fixed in `5967ac0c` (an MPO or HEIC pair is two
      whole photos, so FULL). Re-posted: FULL, 0.889 screen filled, squares
      square, "LEFT" in the left eye. *Wearer*: depth.
- [x] iPhone spatial photo (steren/stereo-img `examples/iphone-spatial.HEIC`):
      SBS on a 1.333 screen.
      Quest: a real iPhone spatial HEIC (wakufactory `IMG_4541.HEIC`) staged as
      SBS SUGGESTED FULL, posted as SBS 5376×2016, flat SBS on a 1.333 screen.
      The steren `iphone-spatial.HEIC` too: FULL, 1.333. *Wearer*: depth.
- [x] Lenovo VR180 photo (steren/stereo-img `examples/vr180-lenovo-mirage.vr.jpg`):
      180° dome, each eye its own view.
      Quest: staged 180° SBS from its VR180 metadata, on the dome. The
      steren `vr180-lenovo-pitch-roll` photo is levelled. *Wearer*: depth.
- [x] YouTube stereo 360 (`XZ_WeTGCU9o`, yt-dlp format 302 or 315): sphere,
      each eye its own half.
      Quest: staged 360° TB from the file's spherical metadata, equirect360 TB,
      preview 1280×1440.
- [x] YouTube EAC 360 (`aosVhmSJy9o`, format 399): sphere with straight walls
      (converted from cubemap at stage).
      Quest: staged as 360° 2D, plays as an equirect360 sphere, room walls and
      floor tiles straight.
- [x] YouTube VR180 mesh (`SVCsxwbjddk`, format 303): 180° dome in 3D.
      Quest: the full format-303 file stages 180° SBS, equirect180 SBS,
      preview 3840×1080. A clip cut with yt-dlp `--download-sections` loses
      the mesh box and stages flat: use the whole file.
- [x] Right-eye-first WMV (3dtv.at "Skydiving", `SideBySideRF`): eyes swapped
      at stage, so depth is right; 16:9 eyes, not squeezed.
      Quest: the first 6 s of the real 480p WMV (1440×480, 32:27 pixels, its
      ASF tags kept; the 125 MB zip downloads at ~9 KB/s) staged SBS FULL
      from its metadata and posted as 1704×480. The stored left eye matches
      the source's right half (4.4 vs 6.2), so the eyes were swapped.
      Played in the headset: not done (privacy lock, see the end). A 64×32
      right-left MKV stages as 2D, as it should.
- [x] Camcorder file with non-square pixels (DV / HDV, e.g. 1440×480 SBS):
      shown at its display shape (16:9 eyes), not 3:2.
      Quest: a generated 1440×480 SAR 32:27 SBS clip is stored 1706×480,
      SBS FULL, a 1.778 screen.
- [~] Tilted 360° photo (GPano roll / pitch set): horizon level in VR.
      Quest: only the Lenovo VR180 pitch-roll photo (above) was checked; no
      tilted 360° photo was posted.
- [x] Dual-fisheye video, posted with the dual-fisheye box ticked: once live,
      a 180° SBS dome, no circles.
      Quest: a 4096×2732 video made from the real Canon R5 still stages 180°
      SBS with the box pre-ticked and converts to 4008×2004 equirect180 SBS,
      no circles, upright (frame checked on disk). The Canon still itself
      was not auto-detected at first (flat 2D, Extend preselected); fixed
      (PRD R2, `fisheye_pair_stereo`): it now stages 180° SBS with the box
      pre-ticked from the Quest and posts as 8020×4010 equirect180 SBS.
      Played in the headset: the hand-picked still earlier (a dome, no
      circles, upright); the new posts not (privacy lock). *Wearer*: depth.
- [x] 360° files without metadata (new): a 2:1 picture per eye whose edges
      meet starts on 360°, with a note saying why.
      Quest: steren `walrus-360.top-bottom.jpg` starts on 360° TB; a resized
      MADV360 stitch with no XMP and a Gear 360 clip with its metadata
      stripped start on 360° 2D. Each posted as equirect360. Played in the
      headset: not done (privacy lock).
- [x] Stacked dual-fisheye video (`input/allformattest/Q360_19691231_205402_000001.MP4`,
      3840×7680): staged as 180° TB with the box pre-ticked; once live, a
      180° TB dome, no circles. Near people in front, far wall behind (top
      circle is the left eye), and far things fuse without strain: the two
      lenses sit about 2° apart in yaw, which the conversion does not undo.
      The lens field of view is assumed 190°: straight walls should look
      straight, not bowed.
      Quest: posted from the Quest, staged 180° TB with the box pre-ticked
      ("two fisheye circles straight from the camera"), live as 2880×5760
      equirect180 TB, a dome with no circles, upright, 0 dropped frames.
      *Wearer*: depth and fusion.
- [x] Single-circle fisheye photo (`input/allformattest/images.jpg`), posted
      with "one fisheye circle" ticked: a 180° dome, no circle or black
      surround, fence rails straight. A 180° lens is assumed: check the
      scale looks natural, neither magnified nor shrunk.
      Quest: detected and ticked at stage, a 180° dome, no circle, rails
      straight. *Wearer*: scale.
- [x] A single-circle fisheye video (e.g. a short clip made from
      `images.jpg`): once live, a 180° dome, as the photo.
      Quest: a clip made from `images.jpg`, a 180° dome.
- [x] A dual-fisheye photo, posted with the box ticked: a 180° 3D dome.
      Quest: a stacked Q360 photo 3840×7680, staged 180° TB with the box
      pre-ticked, on the dome. The Canon R5 still (above) by hand.
- [~] A back-to-back 360° camera file (real Theta / Insta360 / Gear 360
      raw photo and video; `.insp` / `.insv` too), staged with "Raw 360°
      camera file" pre-ticked: once live, a full 360° sphere, no circles.
      Check the two lenses' join (seam, doubled near things), that the
      floor is down and nothing is mirrored, and that 190° per lens looks
      right. Real MADV360, Gear 360 and Theta S files were checked on the
      desktop; the Theta S one is turned upright (its lenses lie on their
      side), so check that its sky is up.
      Quest: real Theta S and Gear 360 videos and a real MADV360 photo play
      as an equirect360 sphere, no circles, upright (Theta S sky up). The
      MADV photo posted from the Quest is detected with the box pre-ticked.
      Gear 360 video: 175 frames decoded, 0 dropped.
      Real Insta360 ONE X2 raw photo (`IMG_20230514_112100_00_055.insp`,
      6080×3040, from immich issue #6681): first staged **flat 2D with
      Extend** (missed: a grey lens bezel rings one circle out to ~1.15 of
      its radius). Fixed (`FISHEYE_BEZEL`); from the Quest it now stages
      360° 2D with the box pre-ticked and posts as `equirect360 · mono`
      6056×3028, sky up, the car continuous across the joins. Its horizon
      was tilted as the camera was held; it now converts level from the
      camera's own gravity reading, staged or upscaled (checked in the
      desktop 360° viewer; PRD "Fourth round"; not re-viewed in the headset).
      A real Insta360 ONE RS 1-Inch 360 `.insv` lens pair (`_00_` + `_10_`),
      picked together: joined, detected, posted as `equirect360 · mono`
      5760×2880, upright and level from its gravity reading (desktop 360°
      viewer; PRD "Fifth round"). Viewed in the headset (3 s cut of the
      pair, uploaded together): `equirect360` / mono, playing, no render
      error, horizon level, trees and people upright (§9).
      An `.insv` holding one track per lens (made from the Gear 360 clip,
      two 1920×1920 tracks): joined, detected, posted as 3840×1920
      `equirect360`, on the sphere. A real one (Insta360 X5, two 3840×3840
      tracks): joined, detected, posted 5760×2880 `equirect360`, level
      (PRD "Sixth round").
      *Wearer*: the join behind the viewer.

## 2. Every layout × view, shape on the VR screen

One photo and one video each. Flat screens must have the eye's shape;
180° a dome, 360° a full sphere, no seam at the back.

- [~] Flat 2D (16:9, 9:16, 1:1)
      Quest: a 2D video plays flat; a 2D portrait photo plays as spatial 3D (`sbsd`).
      Not every aspect was posted.
- [x] Flat SBS FULL (e.g. 2:1) and SBS HALF (16:9 frame, eyes stretched back to 16:9)
      Quest: SBS FULL 4092-wide videos, HEVC and H.264, and the HEIC SBS photo.
      SBS HALF video: detected HALF, a 1.778 screen.
- [x] Flat TB FULL (e.g. 1:2 → 16:9 eyes) and TB HALF (16:9 frame)
      Quest: TB photo; TB videos 1920×3840 and HEVC 2048×4096. TB HALF video:
      detected HALF, a 1.778 screen.
- [x] 180° mono, 180° SBS (1:1 eyes), 180° TB
      Quest: 180° mono photo (fisheye) and video, 180° SBS photo and VR180 SBS
      video, 180° TB photo and video (Q360). Each on the dome.
- [~] 360° mono, 360° SBS (2:1 eyes), 360° TB
      Quest: 360° mono photo (8K) and videos (EAC, Gear, Theta). Posts, layout
      picked by hand: 360° SBS photo 8192×2048 and video 4096×1024, 360° TB
      photo 3072×3072 and video 2048×2048, each equirect360 with the right
      layout. *Wearer*: seam at the back.
- [~] A multi-photo 360° post: facing kept across slides, next slide shows
      without a long load; a new post faces the viewer.
      Quest: a two-photo 360° post moves to the next slide about every 7.5 s
      with no blank gap between slides. Facing kept: *wearer* (needs head turns).
- [~] 180° / 360° photos load sharp (the original, up to 8192 px wide).
      Quest: the 8192-wide 360° photos load with no render error. Sharpness:
      *wearer*.

## 3. Cloud AI (fal) upscale results

Each was run on real fal and checked in the desktop preview (PRD,
"Cloud AI upscale for 3D"). Re-run one per row, or reuse posts, and look in
the headset: eyes not swapped, no seam or black bars on the sphere.

Quest (2026-12-05, 10:48–11:17 ICT): all ten re-run on real fal through
the desktop upload page (Cloud AI, platform credits), posted, then entered
in VR on the Quest. Each presented with the stored projection and layout
and no render error; each stored 3D file has its eyes in place (each eye
nearest its own source eye, e.g. SBS photo 6.4 / 5.7 against 13.7 / 13.3
crossed), and the 360° / 180° mono videos have no black edges.

- [x] SBS photo (flat): 7280×2048, `flat · sbs`. HALF-SBS video (16:9):
      HALF detected, HEVC 4096×2304, plays as SBS at 1.778.
- [x] TB photo (flat) 3640×4096, TB video (flat) 3640×4096, `flat · tb`.
- [x] 360° TB photo 4096×4096 `equirect360 · tb`; 360° SBS photo
      8192×2048 `equirect360 · sbs`.
- [x] VR180 SBS video: 4096×2048 `equirect180 · sbs`.
- [x] 360° mono video 4096×2048, 180° mono video 2048×2048: edges lit
      (no pad left), on the sphere / dome.
- [x] **New:** a raw stacked dual-fisheye video (Q360, 960×1920) with
      Cloud AI picked while "Raw dual-fisheye" stays ticked: upscaled, then
      converted, posted as `equirect180 · tb` 2048×4096 (as uploaded it
      would convert to about 940×1880). On the dome, no circles.

Cost: 10 runs, 96 credits quoted (about $0.68 at fal's estimates); four
of them ran twice, as a backend restart lost their unpublished job
records (no R2 here), so 130 credits in all (about $0.92).

## 4. VR viewer mode picker (screen override)

- [~] `SCREEN` button on flat posts; on 3D / 180° / 360° posts the chip
      (`3D SBS`, `360° 3D`, …) is the button. Feed: videos and photos;
      packs: videos only.
      Quest (2026-12-05): `SCREEN` seen on a flat video's dock and it opens
      the picker. The chip-as-button on 3D / 180° / 360° posts and packs: not
      checked.
- [~] Picker opens over the transport (transport hidden while open) and
      closes on a new post.
      Quest (2026-12-05): the open picker draws both rows in place of the
      transport, with the current pick outlined. Closing on a new post: not
      checked on the device (unit-tested).
- [x] Row 1 `FLAT` / `180°` / `360°` and row 2 `2D` / `SBS` / `TB` each apply.
      Quest: every tile applied on a flat video and on a 360° photo.
- [~] `DEFAULT` clears the override (muted when nothing is overridden).
      Quest: DEFAULT restores the post's own format. Muted look: *wearer*.
- [x] Override is per post, for this visit only; a reload forgets it.
      Quest: the next post is unaffected, going back keeps it, a reload forgets it.
- [x] While an override is on, the spatial 3D button is off and the full
      stereo file plays.
      Quest: under an override `sbsd` becomes `sbs`; DEFAULT brings spatial back.
- [x] Pointer / hand rays hit every tile; nothing clips behind the dock.
      Quest (*wearer*, 2026-12-05, X5 360° post): ray taps on 180°, 360°,
      SBS, FLAT, TB and 2D each took (headset state logged after each:
      180/mono, 360/mono, 360/sbs, flat/sbs, flat/tb, 180/tb, 180/sbs,
      180/mono), then back to 360/mono (DEFAULT or 360°: the same state on
      this post). Nothing clipped; all working fine (*wearer*).

## 5. 2D ↔ VR edges

- [x] Entering VR ends LOOK AROUND, and a photo's dwell timer runs again.
      Quest: LOOK AROUND on in 2D pauses the timer; entering VR turns it off and the timer runs.
- [x] Profile → edit a post's `VR VIEW` from FLAT to 180°, `SAVE POST`: it
      plays on the dome in VR.
      Quest: edited on the Quest (PATCH 200, equirect180), then on the dome in VR.
- [x] A post opened by link straight after posting plays in VR (the reels
      race fix, `ffd90b6a`).
      Quest: the MADV photo opened by link right after posting plays as equirect360.

## 6. Performance

- [x] 4096-wide HEVC stereo preview and the 2k VR rendition play without
      stutter.
      Quest: about 29 fps decoded, 0 dropped over 6 s for SBS HEVC 4092, Gear 360
      3054×1526, TB HEVC 2048×4096 and the Q360 180° TB preview.
- [x] An 8192×2048 360° SBS photo loads without a crash or a blank sphere.
      Quest: posted from the Quest, loads as equirect360 SBS, no crash, sphere drawn.

## 7. Second round, after the fixes (2026-12-05)

The new detection was checked from the Quest's own `/upload` (no hand
picks; see rows above). Viewing those posts in the headset could not be
done: after the Quest had slept, it showed its privacy lock ("Press the
power button to enable cameras and microphones"), which only a person
clears. Each post's API fields match a layout the Quest rendered earlier
in this pass. Still open: the fal rows (paid calls, not approved), the
SCREEN picker in the headset (hit areas unit-tested in
`web/tests/vr-screen-picker.test.js`), and a real Insta360 file.

After the lock was cleared, the headset viewed one post of each layout
(the second-round posts had been deleted, so existing posts of the same
layouts): 360° mono photo, 180° SBS video, 180° SBS photo, TB photo, TB
video and flat SBS video. Each entered VR with the right projection and
eye split and no render error. The picker was then driven in VR on a flat
video: 360°, 180°, FLAT + SBS and DEFAULT each re-projected the post live,
and DEFAULT restored it. On the 180° SBS video, FLAT + 2D showed the whole
side-by-side frame on the flat screen and DEFAULT put it back on the 180°
dome in 3D. Picks were sent through the dock's own control handler; a hand
ray on each tile is still a *wearer* check. Still open: the fal rows and a
real Insta360 file.

## 8. Third round (2026-12-05)

- The fal rows (§3): all ten re-run on real fal and viewed in the
  headset; eyes in place, no bars.
- New: a raw fisheye video can be upscaled; the upscaled circles convert
  (Q360 row in §3).
- New: a real Insta360 ONE X2 `.insp` was missed, fixed, and checked from
  the Quest; a two-track `.insv` (one track per lens) joins and posts (§1).
- Still open: a hand ray on each SCREEN tile, depth and comfort, the join
  behind the viewer (*wearer*); a real `.insv` video.

## 9. Fourth round (2026-12-05)

- A real Insta360 ONE RS 1-Inch 360 `.insv` lens pair (3 s cut, `_00_` with
  its camera trailer) uploaded as `file` + `pair`: detected as a 360°
  fisheye pair, posted `equirect360 · mono` 5760×2880. On the Quest it
  entered VR as `equirect360` / mono, playing, no render error; the park
  scene is level and upright.
- Picker on the same post, driven through the dock's control handler:
  360° kept `equirect360`/mono; SBS, 180°, TB, FLAT and 2D each switched
  the projection and eye split live; DEFAULT brought back
  `equirect360`/mono; closing the picker left no picker tile showing.
- Still open: tilt axes for Insta360 models other than the ONE X2, ONE RS
  and X5 (now §10).

## 10. Fifth round (2026-12-05): wearer checks

- [x] 360 photo: no visible seam behind the viewer (*wearer*).
- [x] Picker by controller ray on the 360 photo: SBS and TB taps took
      (headset state `equirect360/sbs`, then `/tb`); DEFAULT returns to
      360° 2D, the post's own layout (*wearer*).
- [x] 180° SBS video: clean (*wearer*).
- [x] TB video: fine (*wearer*).
- [x] Real single-file two-track `.insv` (Insta360 X5): joined, posted,
      level (desktop check of the published frame).
- Still open: tilt axes for Insta360 X3, X4, ONE R and GO (no real file).

## 11. Sixth round (2026-12-05): seam blend and fitted lens fov

- [x] Wearer on the first X5 post: hard seam, horizon step at the join
      (*wearer*); fixed by the seam blend and the per-file fov fit
      (PRD, seventh round).
- [x] Desktop check: X5, ONE RS, ONE X2 photo and video, Gear 360 and
      Theta S frames convert with no visible seam.
- [x] X5 post converted with the final code: seam looks good in the
      headset (*wearer*).

## 12. SIT (2026-12-05): deployed build, ONE X2 photo

- [x] `.insp` added on SIT: detected as two back-to-back circles, 360°
      and the conversion preselected.
- [x] First post failed: the conversion's 1.9 GB peak thrashed SIT's
      2.5 GB slice until the publish timed out (11 min). Fixed by
      converting one v360 per ffmpeg run (`53eeecb0`): 637 MB per run,
      20 s in the SIT container.
- [x] Reposted: published in 28 s as `equirect360` mono, 6056 x 3028;
      web look-around level with no join.
- [x] Quest on SIT (after Cloudflare Access sign-in): VR presents it as
      equirect360 mono; wraps around, level, no seam (*wearer*).
