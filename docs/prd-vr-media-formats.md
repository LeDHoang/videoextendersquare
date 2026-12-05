# PRD: Every VR media format in, shown right everywhere

Status: built on `check/vr-both` (2026-12-04); see Status below for what is checked and what is not.

## Goal

An uploader can post any common photo or video, whatever its projection and
stereo layout. The app:

1. accepts it,
2. detects its format as well as the file allows, and pre-selects it in the
   VIEW / 3D picker,
3. offers Extend when the result would still be correct (flat 2D only),
4. offers Upscale for every format, keeping its projection and stereo layout,
5. stores it with the right `projection`, `stereo_layout`, size and
   renditions, and
6. shows it correctly in the 2D web player and in VR, where the viewer can
   still override the view (SCREEN: FLAT / 180° / 360° × 2D / SBS / TB).

## Terms

- **Projection** (`Post.projection`): `flat`, `equirect180` (VR180, half
  sphere), `equirect360` (full sphere).
- **Stereo layout** (`Post.stereo_layout`): `mono`, `sbs` (left eye left),
  `tb` (left eye top).
- **Full / half stereo**: a full SBS frame is two eyes at their own aspect
  (2 × 16:9 = 32:9); a half (squeezed) SBS frame packs two eyes into the
  width of one (16:9 frame, eyes shown stretched back to 16:9). The player
  derives the eye shape from `eye_aspect` (any shape is allowed). The frame
  rule calls a 16:9 / 9:16 flat SBS / TB frame half and any other frame full;
  `Post.stereo_half` (nullable) records the uploader's call when it differs.
- **Inverted**: right eye first (RL / cross-eyed, e.g. `.jps`).

## Format matrix

| # | Input | Typical source | Detect | Store as | Extend | Upscale |
|---|-------|----------------|--------|----------|--------|---------|
| 1 | Flat 2D video / photo | phone, camera | default | flat · mono | yes | yes |
| 2 | Full SBS / TB (2:1, 32:9, 1:2, 9:32) | 3D cameras, AI 3D | metadata (`st3d`, `stereo_mode`), content pass | flat · sbs/tb | no (2D pick only) | yes, layout kept |
| 3 | Half SBS / TB (16:9 frame, or any frame marked HALF) | 3D movies, side-by-side TV files, scope (2.4:1) 3D | metadata; **content pass on wide video frames, SBS then TB (new)**; EYES: FULL / HALF pick for other frames | flat · sbs/tb · `stereo_half` | no | yes, layout kept |
| 4 | Apple spatial video (MV-HEVC) | iPhone 15 Pro+, Vision Pro | container (done) | flat · sbs (left \| right copy) or 2D original | 2D pick: yes, from the original | yes |
| 5 | 360 mono equirect (2:1) | Insta360, Ricoh Theta, YouTube | spherical side data / GPano XMP (photos, new) | equirect360 · mono | no | yes |
| 6 | 360 stereo TB (1:1) / SBS (4:1) | Insta360 Pro, Kandao | spherical + st3d metadata; 1:1 / 4:1 shape suggests | equirect360 · tb/sbs | no | yes, layout kept (new) |
| 7 | VR180 SBS (2:1) / TB | Canon, Lenovo Mirage, Calf | spherical (half equirect) + st3d | equirect180 · sbs/tb | no | yes, layout kept (new) |
| 8 | VR180 mono / photo | VR180 photo apps | GPano XMP half-width crop (new) | equirect180 · mono | no | yes |
| 9 | Dual fisheye 180 video **or photo (new)**: circles side by side, or **stacked top over bottom (new)** | Canon RF dual fisheye, QooCam EGO; "Q360" camera (3840×7680) | **two round, frame-filling image circles on flat black in a stereo pair (new)**, pre-ticked; else the uploader ticks DUAL FISHEYE | converted to equirect180 · sbs (side by side) or · tb (stacked); a photo as it is posted | no | yes, then converted (**video new, 2026-12-05**) |
| 19 | Single-circle fisheye video or photo (**new**) | circular fisheye lens (e.g. 8 mm) on any camera | one round image circle on flat black, filling the middle of a 2D frame of any shape, pre-ticked | converted to equirect180 · mono (lens taken as 180°, circle size measured) | no | yes, then converted (**video new**) |
| 20 | Back-to-back 360° fisheye video or photo (**new**) | dual-lens 360° cameras' raw files: Ricoh Theta dual-fisheye, Insta360 `.insv` / `.insp`, Samsung Gear 360 | two round image circles on flat black, side by side or stacked, whose middles do **not** match (different scenes), pre-ticked on 360° 2D; a Theta S file's circles sit at the top of their halves | converted to equirect360 · mono (each lens's field of view fitted per file, else 190°; circle size measured; the seam blended; Theta S turned upright). Real files proven: MADV360 photo, Gear 360 video, Theta S video, Insta360 ONE X2 photo, Insta360 ONE RS 1-Inch 360 video (a `_00_` + `_10_` lens pair, joined when picked together). An `.insv` holding each lens as its own track is joined side by side first (**new**). An Insta360 ONE X2 / ONE RS file converts level from its own gravity reading (**new**) | no | yes, then converted (**video new**) |
| 10 | EAC 360 video | YouTube 360 downloads ("mesh" formats) | the YouTube mesh (MP4 `ytmp`, WebM ProjectionType 3) lies on a cube (**new**) | re-encoded at stage to equirect360 (layout kept) | no | yes |
| 16 | YouTube VR180 "mesh" video | YouTube VR180 downloads | the mesh maps the frame as half equirect (**new**) | equirect180 · sbs, no re-encode | no | yes |
| 11 | MPO stereo photo | Fujifilm W3, Nintendo 3DS, some phones | file type (**new**) | flat · sbs (two frames joined) | no | yes |
| 12 | JPS stereo photo | stereo JPEG, cross-eyed | extension (**new**) | flat · sbs (halves swapped to LR) | no | yes |
| 13 | HEIC / HEIF photo, Apple spatial photo | iPhone, Vision Pro | file type; a spatial photo by its HEIF stereo pair group (`grpl` › `ster`), whether the primary is one eye or a separate 2D photo (iPhone camera) (**new**) | flat · mono; a spatial photo flat · sbs (both eyes, left first) | flat mono: yes | yes |
| 14 | Inverted (RL / BT) metadata video | MKV `StereoMode` right_left / bottom_top | metadata says inverted | re-encoded at stage, eyes swapped to LR / TB | no | yes |
| 17 | Windows Media video (`.wmv`), stereo or not | 3dtv.at stereo clips, older 3D players | the ASF `StereoscopicLayout` attribute: SideBySideRF / SideBySideLF, OverUnderRT / OverUnderLT (**new**) | re-encoded at stage to an H.264 MP4, eyes swapped to LR / TB when the right eye is first | flat mono: yes | yes |
| 18 | Video of non-square pixels (sample aspect ratio ≠ 1) | DV / HDV camcorders (e.g. 1440×480 holding two 16:9 eyes) | ffprobe `sample_aspect_ratio` (**new**) | re-encoded at stage to square pixels at the shape it is shown (wide pixels widen the frame, tall ones heighten it), with any swap / cubemap fix in the same pass | as its shape | yes |
| 15 | Google VR photo (`.vr.jpg`: VR180, Cardboard Camera) | Lenovo Mirage, VR180 apps | JPEG whose XMP keeps the right eye (`GImage:Data`, extended XMP) (**new**) | left \| right JPEG, GPano kept: equirect180 · sbs for VR180 | no | yes |

Out of scope for this pass: partial / cylindrical panoramas (shown flat), a
plain cubemap (`cbmp`: spherical, no player path, the uploader is told),
3D audio. (An Insta360 recording split into one file per lens is joined
when both files are picked together, see R2.) (A 360° or 180° photo shot tilted is leveled at
stage, see below.)

## Requirements

### R1 Accept
- Upload accepts `.png .jpg .jpeg .webp .heic .heif .mpo .jps .insp` and
  `.mp4 .mov .avi .webm .mkv .wmv .insv`. The file picker lists every type except HEIC:
  naming HEIC there stops iOS Safari from handing over a JPEG. A dropped
  HEIC is still converted.
- Formats the browser cannot show (HEIC, MPO, JPS) are converted at stage
  time to a JPEG the rest of the pipeline uses; the stage response describes
  the converted file, like the Apple spatial video copy. MKV and WMV become
  an MP4: the video stream is copied when the browser plays its codec
  (H.264, HEVC, VP9, AV1), else re-encoded to H.264.

### R2 Detect
- Video: container metadata first (projection, stereo, inverted), then the
  content pass on 2:1, 32:9, 1:2, 9:32 **and other frames 0.95–4.8 wide
  (half SBS, then half TB on the same frames) or 0.4–0.95 wide (full TB of
  eyes of another shape, e.g. 16:9 eyes in an 8:9 frame)**. A stereo
  layout the container declares wins whatever the frame's shape, on a
  360° / 180° file too (YouTube serves stereo 360 as TB frames such as
  3072×2160).
- Photo: GPano XMP names 360 or 180; MPO and JPS are SBS (JPS may be TB).
  An MPO pair whose far scene sits more than 3% of the width apart (camera
  eyes stored uncropped, as the 3DS does) is cropped so the far scene
  lands just behind the screen, not beyond it (eyes would diverge);
  the content pass runs on 2:1 / 32:9 / 1:2 / 9:32 photos and, **whole
  and in three bands that must all hold detail and match, on other photos
  0.4–4.8 wide (SBS, then TB)**;
  HEIC is read as one image, except an Apple spatial photo: its two eyes
  (named by the HEIF stereo pair group) become a left | right JPEG, turned
  like the primary image is shown. A smaller thumbnail is ignored.
- **Dual fisheye (video, new)**: when the content pass finds a stereo pair
  with no spherical metadata, each eye is checked for one fisheye image
  circle on 2 of 3 sampled frames, sampled at the eye's own shape: flat
  black corners, at least three sides lit, and a rim that is round
  (16 rays, spread ≤ 8 % of the radius after the four shortest) and fills
  the eye (radius 0.9–1.1 of half its shorter side). When that rim is not
  round, it is traced again 40 levels above black, past a dim lens bezel
  ring (**new**, Insta360 ONE X2 raw). The stage response
  says `fisheye: true`; the picker starts on 180° with the conversion
  ticked, which the uploader can untick. Photos take the same test
  (**new**).
- **Single-circle fisheye (video and photo, new)**: a 2D upload (no stereo
  found, no spherical metadata) whose middle square, as wide as the
  frame's shorter side, passes the same circle test (a lens flare past the
  rim may lengthen one ray: the longest is not judged either). Stage
  response `fisheye: true`; the picker starts on 180° 2D with the
  conversion ticked. The server measures the circle again at publish and
  refuses (422) a frame with none. Two circles of different scenes (a
  back-to-back 360° camera) are neither kind.
- **Back-to-back 360° fisheye (video and photo, new)**: a 2D upload (no
  stereo found, no spherical metadata), wider or taller than square, whose
  two halves each pass the circle test and whose circles' middles (the
  inner 60% of each circle's square) match below 0.25, over shifts wide
  enough for a 3D pair up to ~22° apart. Measured: synthetic back-to-back
  frames 0.08-0.13 (circles filling, smaller than or clipped by their half;
  2:1 and 16:9), the real Q360 VR180 pair 0.78, synthetic 3D pairs 6-30 px
  apart on a 256 px eye 0.92-0.98, 40 px (~30°) 0.35; too little
  detail to compare is not a mismatch, so a dark 3D pair is never taken
  for one. Stage response `fisheye360: true`; the picker starts on 360° 2D
  with "Raw 360° camera file" ticked. On 360° 2D the uploader can tick it
  by hand for any wide or tall frame the stage missed (a real camera may
  differ from the synthetic files it was tuned on); publish (`fisheye:
  true`, `equirect360`, mono) checks only that shape, as for a
  dual-fisheye pair. The conversion measures the first circle,
  crops both, and joins them with ffmpeg's v360 `dfisheye` input at 190°
  per lens into a 2:1 equirect (video eye up to 2880, so 5760×2880;
  photo up to 4096, 8192×4096); the first circle (left, or top) faces
  the viewer, as in a real MADV360 camera's own stitch (ffmpeg's input
  puts the right circle ahead, so the two are swapped before the join).
  A video posts hidden and converts in
  the background (restart-safe: the boot requeue reads equirect360 + mono
  as this kind), then gets the assets of any 2D video. `.insp` / `.insv`
  are taken as the JPEG / MP4 they are; an `.insv` with two video tracks
  of one size (one per lens, as some Insta360 models record) is joined
  side by side, first track left, each track's rotation applied, so the
  back-to-back check sees both circles (**new, 2026-12-05**: before, only
  the first track was kept and one lens posted). Checked on a two-track
  file cut from the real Gear 360 clip (two 1920×1920 tracks): it stages
  as 3840×1920 and is found back-to-back. No real two-track Insta360 file
  was tried. An Insta360 ONE X2 `.insp` photo converts level (**new,
  2026-12-05**): its trailer holds about a second of accelerometer
  samples round the shutter; their mean (1 g, up) turns the 360° picture
  so up is up (ffmpeg v360 pitch / roll after the join, `server/insta360.py`).
  An upscaled `.insp` keeps the reading on its job (`insta360_up`), since
  the upscale drops the trailer. Other Insta360 models are not levelled:
  each mounts its IMU its own way, and only the ONE X2's axes were matched
  on a real photo. A reading off 1 g by over 0.2 g (camera moving) is not
  used.
- An Insta360 recording kept as one file per lens (`<name>_00_<n>.insv`
  and `<name>_10_<n>.insv`, as the ONE RS 1-Inch 360 and other high-
  resolution modes record) uploads as one when both are picked together
  (**new, 2026-12-05**): the page sends them in one request (`file` +
  `pair`), the server joins them side by side, `_00_` left, into one MP4
  of two circles (H.264 CRF 18, ending with the shorter file: a real pair
  differs by a frame; sound and the camera trailer from `_00_`), then
  stages it like any video, so it is found back-to-back and pre-ticked on
  360° 2D. Files of two recordings, or two of one lens, are refused (400).
  One lens file picked alone stages as a single circle (180° 2D).
- An Insta360 video converts level too (**new, 2026-12-05**): staging
  keeps the camera trailer on the converted MP4 (as the camera's own file
  carries it; players read past it), an upscale job copies it onto its
  result, and the 360° conversion turns the whole video by the mean
  reading. The ONE RS's IMU uses 20-byte samples (u16 about 0x8000, 1024
  to the g, ~1 kHz) and its own axes (`insta360.CAMERA_AXES`). A video
  is levelled as a whole: a camera turned during the shot keeps the tilt
  of each moment against that mean. The check adds 0.4-1 s to staging a wide or
  tall flat video (3840×1080 clips, three sampled frames), about what the
  single-circle check costs.
- **Ricoh Theta S layout (new)**: a Theta S file (16:9, 1920×1080 or
  1280×720) holds each circle in the top square of its half over a black
  band, the lenses lying on their side. When a half's centred square holds
  no circle, the top square over a flat black band is tried (back-to-back
  check only; the single and VR180 checks are unchanged). Both circles
  must sit the same way. Such a pair is cropped from the top and turned a
  quarter turn (v360 roll -90) at conversion. Content cannot tell which
  way is up (a brighter-top rule picked the sideways turn on all four
  Theta frames tried), so the turn comes from this layout alone.
- The 2:1 panorama guard skips mostly black edge columns: side-by-side
  fisheye circles touch the frame's sides at a few rows only, which read
  as a meeting 360° seam before (**new**: such a pair was ruled
  "panorama", so a Canon-style file was never pre-ticked).
- **Dual-fisheye pair the content pass misses (video and photo, new,
  2026-12-05)**: a flat upload with no pair found and no spherical
  metadata, wider or taller than square, whose two halves each hold an
  image circle in their centred square and whose circles' middles match at
  0.5 or better (`fisheye_pair_stereo`, `DUAL_FISHEYE_MATCH`), is a 3D pair:
  stereo `{detected: true, method: "fisheye"}`, then `fisheye: true`.
  The real Canon R5 + RF 5.2 mm still (8192×5464, 3:2, black above and
  below each circle) scores 0.73 here but 0.675 in the content pass (under
  0.72), so it used to stage flat 2D with Extend preselected. Back-to-back
  circles match below 0.25 and are not touched.
- **360° from the picture (video and photo, new, 2026-12-05)**: when no
  metadata names a view (projection method null) and no fisheye was found,
  an eye that is 2:1 (the whole frame when no pair was found; each eye of a
  square TB or 4:1 SBS pair) whose left and right edges meet
  (`_wraps_around`, the panorama guard's test) starts on 360°: projection
  `{"projection": "equirect360", "method": "content"}`
  (`content_projection`). The picker says "Its left and right edges meet
  like a 360° panorama, so it starts on 360° [3D]. Pick FLAT under VIEW if
  it is not one." This covers a panorama whose GPano XMP was dropped
  (resized, re-saved) and 3D 360° stills shared without metadata (steren
  `walrus-360.top-bottom.jpg`). Real files: walrus, a resized MADV360
  stitch and a metadata-stripped Gear 360 clip start on 360°; the YouTube
  EAC 360 and Gear 360 clips would too. A synthetic 8K test chart with
  unrelated edges stays flat.
- **180° is not read from the picture.** Its edges are two sides of the
  view, so the wrap test does not apply. The other cue tried, how much
  rows near the top and bottom are stretched sideways (horizontal against
  vertical detail 4% and 10% from each edge), did not separate real VR180
  frames (YouTube VR180, Lenovo, Q360) from flat 3D and 2D clips (dark or
  letterboxed ones score like poles): no threshold was safe. A VR180 file
  that lost its metadata (a clip cut with yt-dlp `--download-sections`,
  which drops the mesh box) is staged as 3D SBS with 1:1 eyes; the
  uploader picks 180°.
- The picker pre-selects what was detected and says how ("from the file's
  metadata" / "the two halves show one scene from two eyes" / "two fisheye
  circles straight from the camera" / "edges meet like a 360° panorama").

### R3 Extend
- Offered only for flat mono (including the 2D pick of a stereo or spatial
  upload, made from one eye). Hidden for 180° / 360° and for SBS / TB posts,
  with a note saying why.

### R4 Upscale
- Offered for every projection and stereo layout, Cloud AI included, a
  raw fisheye file too: the upscaled circles are converted, a photo as the
  post is published, a video in the background after it (**new,
  2026-12-05**: a fisheye video used to post only as uploaded; publish now
  takes its upscale job and hands the upscaled file to the conversion, so
  the post comes out at the upscaled size, e.g. a 1024×512 dual-fisheye
  clip converts to 1000×500 as uploaded, 2004×1002 upscaled 2×).
- The Studio engine (VapourSynth znedi3 + Spline36, videos) resizes the
  whole frame to the per-eye master like Fast, so SBS / TB eyes and a
  sphere's edges stay in place (**new**: tested with real vspipe runs).
- Cloud AI on an SBS / TB file runs one fal call per eye (left first, same
  model and arguments), joins the eyes back in their layout at the master
  size, and checks they still match (`pipeline/stereo_eyes.py`: 64×64 grey
  copies of each eye against the source, and the two eyes against each
  other, mean drift ≤ 20 levels). A mismatch fails the job and releases
  the hold, like a failed fal call. The quote names the layout and prices
  one eye twice (`details.eyes = 2`); an Apple spatial file is priced on
  its left | right copy. A quote made without the layout cannot fund a 3D
  job (409).
- The other engines upscale a stereo upload as one frame, so both eyes keep their place;
  the job result carries `stereo_layout` and `projection`, and the post keeps
  them.
- Output size: the master rule on the eye (short side 2048, long side
  ≤ 4096), so a pair never exceeds what the headset decodes (≤ 8192 wide).

### R5 Store
- `Post.projection`, `Post.stereo_layout`, `Post.stereo_half` (flat SBS /
  TB only, NULL = frame rule), `width`, `height`, `aspect`
  (eye-adjusted) and renditions (left-eye 2D, posters, previews) are right for
  every row of the matrix, for as-is posts and for made (upscaled /
  converted) posts.

### R6 Show
- 2D web player: a stereo post shows its left eye at the eye's shape; a 180°
  / 360° post shows its flat panorama frame, with LOOK AROUND (opt-in): the
  frame on a sphere the viewer drags (mouse or touch) and zooms (wheel). The
  view stays inside a 180° frame. While it is on, a photo holds its dwell and
  a clip replays instead of moving on; it turns off on the next post.
- The uploader (VR view picker, upload and profile edit) can mark a flat 3D
  post's eyes FULL or HALF; the 2D rendition, posters and VR screen follow.
- VR: flat posts on the screen, 180° on the half sphere, 360° on the full
  sphere, each eye mapped for SBS / TB. SCREEN lets the viewer override both
  rows per post (an override uses the frame rule for half / full); RESET goes
  back to the stored view, half flag included.

## Acceptance

Each matrix row is checked by an automated test (server and/or web), VR
rows by the Quest pass, `make test` green. Status lists which rows were
also uploaded live.

## Status (2026-12-04)

### Done and checked
- `user_renders.projection` (migration 0031): an upscale job records the
  180° / 360° view it keeps, so its result shows in that view on any device.
- Rows 1–8, 11–13 by automated tests (server and web), `make test` green.
- **The two `input/allformattest` files, end to end (2026-12-04, desktop
  browser and desktop VR preview):**
  - `Q360_19691231_205402_000001.MP4` (HEVC 10-bit 3840×7680, no spherical
    metadata): two fisheye circles stacked top over bottom, ~3920 px each,
    so the frame clips their sides. Before: staged as flat 3D TB (the
    circles posted as they are), and the dual-fisheye conversion took only
    side-by-side circles. Now: staged as 180° TB with the conversion
    pre-ticked and the note "two fisheye circles"; Extend and upscale not
    offered while ticked; posted, converted in 137 s to `equirect180 · tb`
    2880×5760 HEVC with its audio; the link opens right away; 2D shows
    the `3D TOP-BOTTOM` / `VR 180°` chips (its 2D copy was then cut as
    if SBS, half of both eyes: fixed since, see below); the VR preview shows the 180° dome in TB from the full file;
    every viewer-mode override (FLAT, 180°, 360° × 2D, SBS, TB) applies and
    DEFAULT returns to 180° TB; VR VIEW edits save.
  - Eye order: measured on the remapped eyes (each about its own fitted
    circle centre), near things sit 3–5 px further right in the top eye
    than far things at the same spots (720 px eyes), so the top circle is
    the left eye. All points also share a ~8 px offset (about 2° of yaw
    between the lenses, crossed), which the conversion keeps. The lens
    field of view is not known (the camera could not be identified): 190°
    is assumed, and the 3840 px crop is mapped as 186.09° of it.
  - `images.jpg` (547×365, one fisheye circle on black, an 8 mm-style
    lens with flare): shown raw on the 180° dome the circle bows straight
    fence rails; remapped as a 180° lens they come out straight, and the
    rim meets the dome's edge (170° leaves a black band, 200° cuts the
    rim off). Now staged as 180° 2D with "one fisheye circle" pre-ticked
    and upscale still offered; upscaled (Fast) then converted at publish
    to a 2048×2048 `equirect180 · mono` JPEG; the VR preview shows the
    dome with straight rails. A 2 s video of it: pre-ticked, upscale
    hidden, converted in the background to 730×730 HEVC `equirect180 ·
    mono`, `VR 180°` chip, dome in the VR preview.
  - Fisheye detection sweep (2026-12-04): 1968 project images, only
    `images.jpg` flagged; 225 local videos, none flagged (single or
    dual); the Q360 file still flagged as stacked dual. Re-run after the
    panorama-edge and Canon-still changes (old vs new detector, same
    files): stereo verdicts unchanged (226 videos, 87 stereo; 1968 images,
    1 stereo), fisheye flags unchanged (Q360 and `images.jpg` only).
  - Back-to-back 360° fisheye (2026-12-05): the same sweep flags none of
    the 226 local videos or 1968 images (Quest recordings and the Q360
    pair included). Live through the site with synthetic files: an
    `.insp` photo detected, pre-ticked on 360° 2D, upscaled (Fast, 4096×2048)
    and posted as `equirect360 · mono` 4096×2048; an `.insv` video posted,
    converted in the background to 1920×960 HEVC `equirect360 · mono` with
    poster and explore assets. Both show a 360° sphere, no circles, in the
    VR preview (`VR 360°` chip).
  - Back-to-back, real camera files (2026-12-05), each detected (stereo
    not found), converted and checked against the camera's own result where
    one exists:
    - MADV360 (Xiaomi Mi Sphere) photos, two Wikimedia Commons sheets
      (CC BY-SA 4.0) holding the raw dual-fisheye frame and the camera's own
      stitch: inner-circle mismatch 0.18, radii 0.99-1.0. Against the
      camera's stitch the lens field of view fits best at 190-195° (gap
      14.7 at 190 and 195; 16.7 at 185, 16.0 at 200). The camera puts its
      first (left) circle ahead; ffmpeg put the second ahead, so the circles
      are now swapped before the join (gap 7.9 at no turn, was best only
      at a half turn). Live through the site: detected, pre-ticked,
      upscaled (Fast) and posted as `equirect360 · mono` 4084×2042; VR
      preview `equirect360`. Seams and a doubled door show at the two
      joins, as expected without calibration.
    - Samsung Gear 360 video (3840×1920 HEVC, fisheyestitcher sample):
      upright, the first lens ahead, joins nearly continuous. Live: posted,
      converted in the background (~23 s for 5 s) to 3840×1920 HEVC with
      poster, preview, 2k and explore assets; plays in the VR preview as
      `equirect360`.
    - Ricoh Theta S video (1280×720 H.264, first 8 s of a defisheye
      sample): missed before the Theta S layout above (the centred square
      held no circle); now detected (mismatch 0.09-0.15), converted upright
      with continuous joins. Live: posted, converted to 1232×616 HEVC,
      plays in the VR preview as `equirect360`.
    - A photo of a monitor showing a Theta S feed (Commons) is not taken
      for one. The local sweep (226 videos, 1968 images) still flags none
      after the Theta S layout.
  - A converted fisheye video's 2D assets now follow its converted frame:
    left eye of a TB or SBS pair, the whole frame of a single circle
    (**fix**: they were always cut as SBS, so a stacked or single-circle
    post got a half-frame 2D copy and no poster). Tested on real encodes:
    the stacked post's 2D copy is the square top eye; the single-circle
    post has a poster and no left-eye copy.
  - A Canon-shaped dual still (3:2, tall eyes) is found: each eye's middle
    square is tested (**fix**: its black above and below the circle failed
    the lit-sides test).
  - Publish checks a single circle with the stage's own vote (two of three
    video frames), so a clip dark at its middle is not refused after being
    pre-ticked. A ticked fisheye photo cannot join a multi-photo post (it
    would post its raw circle as 180°).
  - Studio engine: real vspipe upscales of a 180° TB clip (from the Q360
    file) to 2048×4096 and of a 360° clip (from the YouTube EAC sample) to
    4096×2048; the eyes stay top/bottom and the sphere seam stays closed
    (edge columns differ 1.2 before, 1.3 after). Live through the site:
    the TB clip, auto-detected TB, posted 180° with Studio; DB
    `equirect180 · tb` 2048×4096, a 2048×2048 left-eye 2D copy, poster,
    preview and explore assets; the VR preview shows a TB dome.
  - Dual-fisheye detection over the local videos (226 files, 87 found
    stereo by the content pass): only the Q360 file. An earlier
    corner-only rule also took 11 Quest headset recordings (lens-shaped
    eyes) and a letterboxed clip, hence the round-rim and fill tests.
- Live on the local rig (browser + Quest 3S):
  - MKV (Owl3D, 1152×694 full SBS of a 576×694 eye): staged as MP4,
    detected SBS by content, posted; DB `flat · sbs`, eye aspect 0.83; VR
    shows SBS on a 0.83 screen.
  - Half SBS (1920×1080): detected SBS by content, posted; eye aspect 16:9;
    VR shows SBS on a 16:9 screen, one eye per view.
  - MPO: 2560×1200 SBS from metadata. HEIC: converted to JPEG; tiles and
    the stage survive a reload (drawn from the server copy).
  - Apple spatial photo (built file, right eye primary): staged as
    3D SBS 512×192 from metadata, EYES FULL; posted `flat · sbs`; the
    stereo file is left (blue) | right (red), the 2D views the left eye;
    Quest screen 1.333, SBS. A single-image HEIC with a smaller
    thumbnail, refused before, now converts as one photo.
  - VR SCREEN: 2D / SBS / TB and FLAT / 180° / 360° overrides apply; RESET
    returns to the stored view.
  - `stereo_half` (migration 0030): a 1920×800 half SBS posted as HALF has
    API aspect 2.4, a 1920×800 2D rendition and 2.4 posters, Quest screen
    2.4; SCREEN TB gives 4.8 (frame rule), RESET 2.4. A 16:9 pair posted
    as FULL: aspect 0.889, 960×1080 2D rendition, Quest screen 0.889.
    The VR proxy still drew each eye at 16:9 inside that screen
    (letterboxed) until `5967ac0c`: the uploader's FULL / HALF call now
    reaches the VR engine (`setSourceHalf`), and an MPO or Apple spatial
    pair (`WHOLE_EYE_EXTS`) is staged FULL even in a 16:9 frame.
  - Right-eye-first MKV (`owl_rl.mkv`, StereoMode right_left): detected SBS
    from metadata, stored left eye first (left-eye diff 2.6 against the LR
    original vs 7.0 for the right eye), Quest screen 0.83.
  - LOOK AROUND (browser, desktop and 375×812): 360 photo, 360 TB photo
    (top eye; the bottom eye of the test file was colour-inverted), 180 SBS
    photo (left eye only, stops at the frame edge), 180 clip. Centred on the
    middle of the frame, not mirrored; hidden on flat posts. Touch swipes
    (dispatched TouchEvents) on the canvas do not move the feed, and do once
    it is off; before the `touchend` fix the same swipe skipped a post. On
    the Quest: entering VR ends look mode and the photo's dwell runs again.
  - EYES in the upload UI: a staged 1920×800 SBS shows FULL (frame rule);
    picking HALF redraws the stage at 1920×800 and the publish body carries
    `stereo_half: true`. Profile edit HALF to FULL sends `auto`, stores NULL,
    rebuilds the 2D rendition at 960×800 (aspect 1.2). A Fast upscale of a
    HALF file posts 4916×2048 with the flag kept (aspect 2.4).
  - Upscale list (`/api/uploads/mine`): a 360 TB photo upscaled in the UI
    lists `equirect360 · tb`; with this browser's upload list cleared (a
    second device), the tile opens as 360° TB and posts as `equirect360 · tb`.
- Cloud AI for 3D (tests with a fake fal client, no real fal call): image
  and video, SBS and TB, run one call per eye, left first, and post the
  eyes back in place at the master size; an eye brightened or negated by
  the "upscaler" fails the job and releases the hold; the 3D quote is one
  eye's price twice, and a flat quote is refused for a 3D job. The upload
  page keeps a Cloud AI pick when a 3D file is opened and sends the layout
  in the quote and the job.
- WMV: VideoLAN's `Katana_720p.wmv` (CGI, tagged `StereoscopicLayout:
  SideBySideRF`; first 6 MB) reads as swapped SBS, converts to an H.264
  MP4 and is re-encoded with the eyes in LR order.
  A generated WMV (wmv2 + wmav2) picked in the upload UI staged as an MP4,
  played in the preview, and posted `flat · mono` 640×360.
- Real camera, right eye first: 3dtv.at's "Skydiving 480p" (two Sony HC5
  helmet cameras, VC-1 1440×480 with 32:27 pixels, `StereoscopicLayout:
  SideBySideRF`, 165 s, 125 MB) picked in the upload UI: detected SBS from
  the metadata, staged 1704×480 (two 852×480 eyes, 16:9), posted
  `flat · sbs` with aspect 1.775, and the desktop VR preview plays it as
  SBS. Eye order: the far ground (filmed from 4,500 m) sits 2–12 px behind
  the screen in the stored post (left eye's match left of the right eye's,
  in 42–78 of 78 blocks per frame), and in front of it read as uploaded, so
  the swap is right. Before the pixel fix this file was stored 1440×480
  (aspect 1.5) and its 2D left-eye view was 720×480, a 16:9 eye squeezed
  to 3:2.
- Deploy proxy: Caddy sets no response timeout, so the in-request
  re-encode of an inverted / cubemap video is not cut there.
- Inverted MKV (right_left / bottom_top) and cubemap 360: re-encoded at stage
  (tests on generated files; the cubemap path round-trips an equirect frame
  through ffmpeg's `eac` layout within 1.5 / 255).
- App image (local `echo-app` build): Debian 13.7, ffmpeg 7.1.5. Run inside
  it, ffmpeg 7.1.5 does **not** compose HEIC tile grids: it gives one tile,
  so every iPhone HEIC was refused ("could not be read") before this pass.
  The converter now puts the grid together itself from the tiles ffprobe
  lists, turned / flipped by the file's `irot` / `imir`. Checked in that
  image on built files: plain grid, grid turned 270°, mirrored grid,
  thumbnail, single image, and spatial pairs (single images and grids, both
  eye orders) all match ffmpeg 8's output (mean diff ≈ 4 / 255, JPEG noise).
- Real iPhone photos (23 HEIC files on this Mac, 4032×3024 and 5712×4284,
  48 / 45 tiles of 512, portrait ones turned by `irot` 270): the old
  converter refused 0/23 in the app image; this one converts 23/23 there
  and on ffmpeg 8, the two outputs within 0.71 / 255 of each other.
  Converted locally only; copies deleted after.
- Apple spatial photo written by ImageIO (two 2560×1440 grids of 512
  tiles, items 16 / 32, stereo pair group): staged 3D SBS 5120×1440 from
  metadata, each half within 0.9 / 255 of its own eye (12 to the other)
  on both ffmpeg versions; posted `flat · sbs`; Quest shows it SBS on a
  1.778 screen. A 1024×576 copy is a test fixture.
- Real YouTube stereo 360 (a public NASA Hubble 360 3D video, 6 s cut
  with yt-dlp, format 315 WebM VP9, 3072×2160, `st3d` top/bottom +
  equirect): before this pass the 3072×2160 frame did not fit the declared
  TB layout and the file stayed 2D; now staged `equirect360 · tb` from
  metadata, posted, 2D view 3054×1526 (one eye), and the Quest maps each
  eye's half of the sphere to the matching eye. YouTube served this file
  as equirect, not EAC.
- Real Nintendo 3DS MPOs (Pillow's test files): the eyes were stored with
  the far scene about 104 px apart, so they diverged; now cropped to
  1084×480 with the far scene 1% behind the screen (pair scores 0.86 /
  0.60). Uploaded in the UI: staged 3D SBS 1084×480 from metadata, posted
  `flat · sbs`, Quest shows it SBS on a 1.129 screen.
- Real camera MPO / JPS (Bill-Costa/3D-Test-Images: a Panasonic DMC-3D1
  photo as MPO and JPS, the same scene as a near / far depth chart marked
  LEFT / RIGHT, and a Fujifilm W3-size chart): every file converts to SBS
  left eye first ("LEFT" lands in the left half); each MPO output matches
  its JPS twin (mean diff 0.16 / 0.41, 7.7 / 10.1 with the eyes swapped),
  so the JPS right-first swap is right. Far scene 0.3–2.2% apart: no crop.
  The full-size JPS (3518×2427) uploaded in the UI: 3D SBS from metadata,
  posted `flat · sbs`, aspect 0.725 (the Quest had dropped off USB, so it
  was not viewed in the headset).
- Desktop split-eye VR preview (`WebXRVR.startPreview` with stereo on, the
  same source pick as the headset): the real JPS (720p copy) loads its
  1044×720 stereo file, texture `sbs`, flat screen 0.725, each eye its own
  view; the YouTube stereo 360 (720p, 3 s) loads its 1280×1440 stereo
  rendition, texture `tb`, `equirect360`, each eye its own half of the
  sphere. YouTube's flat 2D fallbacks of the same video (424×240,
  1176×660, no projection data) stay 2D.
- Real YouTube "mesh" downloads (yt-dlp, the formats tagged `mesh`): ffprobe
  only warns ("Unknown projection type: ytmp", "Unknown spherical metadata
  type 3"), so they used to post flat. The mesh is now read (deflated, its
  vertices decoded): a 360 video (`aosVhmSJy9o`, formats 399 MP4 AV1 and
  303 WebM VP9, 1920×1080) has every vertex on a cube, so it is EAC; a
  VR180 video (`SVCsxwbjddk`, 299 / 303) maps u = longitude / 180 + ½ and
  v = latitude / 180 + ½, so it is half equirect with `st3d` SBS. In the
  UI: the EAC MP4 staged 2160×1080 "360° from spherical metadata", posted
  `equirect360 · mono`, the split-eye preview shows the room as a sphere;
  the EAC WebM re-encodes to the same 2160×1080; the VR180 WebM staged
  3D SBS 180°, posted `equirect180 · sbs`, the preview loads its stereo
  rendition (texture `sbs`, `equirect180`) and the 2D view plays one eye.
  Tests build the boxes as YouTube writes them (ffprobe gives the same
  warning) and fail without the mesh reader.
- Tilted 360° photo (new): a plain JPEG whose GPano covers the whole
  sphere (or a 180° half) with PoseRoll / PosePitch of 1° or more is
  leveled at stage (ffmpeg v360, pose removed from the XMP), mono stays
  mono. A real 360° panorama tilted 25° roll / 20° pitch comes back
  within 4.4 / 3.8 mean of the level original (38.5 / 26.1 tilted);
  uploaded in the UI it staged and posted `equirect360 · mono`, the stored
  file level. A level panorama (or one under 1°) is not touched.
- Real iPhone 15 Pro spatial photo (wakufactory/stereo `IMG_4541.HEIC`,
  `ster` items 122 / 95, a separate 2D primary): 3D SBS 5376×2016.
- Real device files from steren/stereo-img (Apache-2.0):
  - iPhone spatial photo (`iphone-spatial.HEIC`): its primary is a separate
    5712×4284 2D photo and the `ster` group names two 2688×2016 grids, so
    the old converter kept it 2D. Now staged 3D SBS 5376×2016 from
    metadata (eyes by item id, each turned by its own `irot` / `imir`),
    posted `flat · sbs`, aspect 1.333; near ground sits 9 px apart, far
    buildings 7 px (left eye first). Same output in the app image
    (ffmpeg 7.1.5, mean diff 0.48). A 1.4 KB ImageIO fixture with that
    layout is a test (fails on the old code).
  - Vision Pro spatial photo: 3D SBS 5120×2560.
  - Lenovo Mirage VR180 photo (`.vr.jpg`): was posted with the left eye
    only. Now the right eye is read from the extended XMP (base64 without
    "=" padding), staged 3D SBS 6032×3016, 180° from GPano (which names no
    ProjectionType: the pixel fields decide), posted `equirect180 · sbs`.
  - Tilted VR180 photos (Lenovo `roll` 55°, `pitch` 47°): showed tilted.
    Now leveled at stage (ffmpeg v360 on both eyes, roll / pitch undone,
    the part the camera did not see black; pose removed from the XMP);
    7.7 s for a 6032×3016 pair; the split-eye preview shows the horizon
    level. Same output in the app image (mean diff 0.01).
  - Split-eye VR preview: the iPhone photo shows SBS on a 1.333 screen,
    the VR180 photo on the 180° dome, each eye its own view.
  - Panasonic GX8 half SBS (960×720) and a 4096×4096 360 TB still without
    GPano: the first stays 2D (score 0.66, the uploader picks SBS + HALF),
    the second is found TB by content (the uploader picks 360°).

### Detection numbers (`detect_stereo` end to end, video, this commit)
- 42/42 local stereo files found (13 eye shapes, vertical reels, 6 half SBS).
- Half TB: 6/6 found (the 6 half SBS clips re-stacked top / bottom at
  1920×1080); the half SBS clips still read as SBS.
- All 555 local clips with no stereo name (aspect 0.95–4.8), with the half
  TB pass: none read as TB. 16 read as SBS: 15 are real stereo (pairs,
  metadata, headset two-lens captures); the 16th, a dark 360° panorama with
  no metadata (score 0.729), now stays 2D: a 2:1 frame whose left and right
  edges meet (edge columns differ about as little as neighbouring ones) is
  one panorama, not two eyes (method `panorama`; the upload note says to
  pick 360° if it is one). The 42 stereo clips are all still found; black
  (fisheye-masked) edges decide nothing.
- Full TB in a tall frame of another eye shape (0.4–0.95): 24/24 found
  (local stereo clips restacked); 0 of 83 flat clips and 0 of 112 flat
  photos that tall taken for 3D. Three 1:2 restacks of square eyes (the
  older shape path) scored 0.42–0.60 and stayed 2D.
- 250 random clips with no stereo name (aspect 0.95–4.8): 5 flagged, all of
  them real stereo on inspection (SBS pairs, a headset two-lens capture, one
  metadata-declared). No flat clip was called 3D.
- Split screens of one clip at 16:9 (duplicate, regraded, blurred,
  time-offset, two different clips) stay 2D.
- Known limit: the same clip in both halves with one half shifted by a
  constant crop offset reads as 3D. The uploader can switch to 2D.
- Most positives come from one 2D-to-3D tool; camera-shot pairs are not yet
  proven.

### Not done / not verified
- Back-to-back 360° fisheye: seven real cameras proven (MADV360 photo,
  Gear 360 video, Theta S video, Insta360 ONE X2 `.insp` photo and `.insv`
  lens pair, Insta360 ONE RS 1-Inch 360 `.insv` lens pair, Insta360 X5
  single-file two-track `.insv`); no newer Theta (V, Z1, X) raw file.
  Only the Insta360 ONE X2's, ONE RS's and X5's gravity is read; other
  Insta360 models (X3, X4, ONE R, GO) keep the camera's tilt. A video is levelled
  by one mean turn, not per frame from the gyro stream. The ONE RS axes
  were matched on a 1-Inch 360 recording held near upright (upside down):
  its side axes rest on a ~2° tilt and the X2's handedness; a strongly
  tilted RS file would check them better.
  A camera that lays its circles out another way
  (turned, offset, or of different sizes) is missed or converted wrong;
  the uploader can untick the box. The lens fov is fitted and the seam
  blended (seventh round), but without the camera's calibration near
  things still double at the join; the camera maker's own stitched export
  (equirect 360°) stays the better upload.
- Stacked dual fisheye: one real file (the Q360 camera). Its 190° field of
  view is assumed, its ~2° lens yaw is kept, and circle size is a constant
  per layout (Canon 0.979 of half the width, stacked 1.021 of half the
  height), not measured per file. A fisheye pair whose eyes sit far apart
  may miss the content pass (the fixed black round each circle weighs
  against the match): it then stays flat 3D and the uploader picks 180°
  and ticks the box. Dual-fisheye photos: synthetic only, no camera still.
- Single-circle fisheye: one real photo. The lens is taken as 180° (most
  circular fisheyes); a 190°–220° lens shows a little magnified, with its
  outer ring cut off. A round picture on black that fills the frame's
  height (a circular crop, a round logo) also passes; the uploader
  unticks it. A circle off the middle of the frame is not found.
- Stereo photos of other shapes: 70 of 84 stereo stills found (frames of
  the local stereo clips); the rest stay 2D until the uploader picks SBS /
  TB. 0 of 1840 unique flat project photos were taken for 3D (2 flagged,
  both real stereo). Real camera stereo photos are not in the set.
  The 14 misses: 6 are 2:1 VR180 frames whose two fisheye-warped eyes
  score 0.39-0.61 (their videos are found by metadata, which a still loses);
  4 have a black or sky band with no detail; 3 have one band at 0.65-0.69;
  1 has no detail at all. Loosening the band rule would trade these for
  flat photos read as 3D, so the uploader picks SBS / TB for them.
- JPS files are not cropped like MPOs (the real ones tested were already
  aligned, far scene ≤ 2.2% apart).
- 360 XMP inside a HEIC is lost on conversion.
- Tilted 360° photos are leveled from GPano PoseRoll / PosePitch, but no
  real tilted 360° photo was found: checked on a real 360° panorama tilted
  with ffmpeg (roll 25°, pitch 20° each) and tagged with that pose. The
  sign is the one checked on the real tilted Lenovo VR180 photos. A pose
  with both roll and pitch is undone in ffmpeg's order, unproven on a real
  file. Video pose is not applied.
- Cloud AI upscale for 3D, real fal (platform credits, through the upload
  UI, then posted and viewed):
  - SBS photo 1280×360 (two 640×360 eyes), `fal-ai/clarity-upscaler`:
    quoted 8 credits ($0.055, both eyes); left then right fal call, eyes
    check passed; posted `flat · sbs` 7280×2048 (two 3640×2048 eyes,
    aspect 1.777). Each stored eye is closest to its own source eye (grey
    diff 3.6 / 3.3 vs 5.6 / 6.0 crossed). 2D shows the left eye
    (`-mono-2d.webp`, 1920×1080); the desktop VR preview shows the stereo
    PNG as SBS.
  - Half-SBS video, 2 s, 1280×720, `bytedance-upscaler`: quoted 8 credits
    ($0.058); both eyes upscaled, eyes check passed, HALF kept; posted
    `flat · sbs` HEVC 4096×2304 (aspect 1.778). Eyes in place (diff 1.8
    vs 5.7 / 6.4 crossed). 2D plays the 2880×1620 left eye; VR plays the
    4096×2304 stereo preview as SBS with the HALF eyes stretched to 16:9.
  - Fixed: a post opened by link straight after posting showed "Reel not
    available". Not tied to renditions or Cloud AI: the reels page asks
    `/api/reels` and `/api/reels/player-inline` at once, and the request
    that did not rescan read the cache from before the publish. The
    rescan now runs under a lock, so the other request waits for it
    (`tests/test_reels_scan_race.py`). Live: two fresh posts, parallel
    requests 200 / 200 / 200 (was 200 / 404 / 404); the link opens the
    new post.
  - Four more real runs, each uploaded, upscaled, posted, and checked in
    2D and the desktop VR preview (eyes "in place" = each result eye is
    nearer its own source eye than the other one):

    | Input | Detected / picked | Model, quote | Stored | 2D | VR |
    |---|---|---|---|---|---|
    | TB photo 640×720 | TB detected | clarity, 8 cr ($0.055) | `image · tb · flat` 3640×4096, eyes in place | left eye 1920×1080 | `tb · flat`, original PNG |
    | 360° TB photo 1024×1024 | TB detected, 360° picked | clarity, 18 cr ($0.126) | `image · tb · equirect360` 4096×4096 (2:1 eyes), eyes in place | left eye 1920×960, LOOK AROUND | `tb · equirect360`, original on the sphere |
    | VR180 SBS video 1024×512 | SBS detected, 180° picked | bytedance, 8 cr ($0.058) | `video · sbs · equirect180` HEVC 4096×2048 (1:1 eyes), eyes in place | left eye 2048×2048, LOOK AROUND | `sbs · equirect180`, 4096×2048 preview |
    | TB video 640×720 | TB detected | bytedance, 8 cr ($0.058) | `video · tb · flat` HEVC 3640×4096, eyes in place | left eye 2878×1620 | `tb · flat`, 3640×4096 preview |
    | 360° mono video 1024×512 | flat (no metadata), 360° picked | bytedance, 4 cr ($0.029) | `video · mono · equirect360` HEVC 4096×2048; fal's 32 px pad cropped back, no bars | whole frame, LOOK AROUND | `mono · equirect360` |
    | 180° mono video 512×512 | flat, 180° picked | bytedance, 4 cr ($0.029) | `video · mono · equirect180` HEVC 2048×2048, no bars | whole frame, LOOK AROUND | `mono · equirect180` |
    | 360° SBS photo 2048×512 | SBS detected, 360° picked | clarity, 18 cr ($0.126) | `image · sbs · equirect360` 8192×2048 (2:1 eyes), eyes in place | left eye 1920×960, LOOK AROUND | `sbs · equirect360`, original on the sphere |

    Each post opened by link straight after posting (200 / 200). No
    Extend card was offered for any of them.
  The eyes limit (20 levels) is set from synthetic drifts plus the seven
  real 3D passes.
  The billing stage keeps only one eye's fal request id. If one eye
  fails, the user is refunded but the platform has already paid fal for
  the other.
- VR plays the stereo preview rendition (≤ 4096 wide), not the 3D master.
- Half SBS in a frame that is not 16:9 / 9:16 is still read as full until
  the uploader picks HALF: the frame alone cannot tell the two apart.
- Inverted and cubemap files are re-encoded inside the upload request
  (1 h cap): a long 4K file keeps the upload waiting for minutes, and a CDN
  in front of Caddy with its own limit (e.g. 100 s) would cut it. A sweep of
  900 local videos found no real RL file, so RL is tested on generated
  files only; EAC is tested on real YouTube downloads (above).
- LOOK AROUND on a phone was checked in a 375×812 browser with dispatched
  touch events, not on a real phone.
- Plain cubemap (`cbmp`): the one public file (VideoLAN
  `motherboard-cube-v2-metadata.mp4`, layout 0) does not follow the spec's
  face order (its bottom row is three upright side faces), so it is left
  unsupported rather than guessed. It used to be sent through the EAC
  re-encode, which scrambled it.

### Quest 3S pass (2026-12-05)
Driven over USB (adb, Chrome DevTools on the Quest Browser, a real
immersive session, eye buffers captured with `screencap`); posts made from
the Quest's own `/upload`; the headset was not worn. Results per row are in
[quest-checks-vr-both.md](quest-checks-vr-both.md). In short:
- Real files: Bill-Costa JPS and MPO, steren iPhone spatial HEIC, Lenovo
  VR180 (and its pitch-roll photo, levelled), YouTube stereo 360 (TB),
  VR180 mesh (SBS) and EAC 360, Q360 stacked dual-fisheye photo and video,
  fisheye photo and video, Theta S / Gear 360 / MADV360 back-to-back files,
  a DV 1440×480 SAR 32:27 SBS clip (stored 1706×480, 1.778 screen): each
  staged and played with the right projection, layout and screen shape.
- Every layout as a post: flat SBS / TB FULL and HALF (HALF detected on
  16:9 frames), 180° mono / SBS / TB, 360° mono / SBS / TB (360° stereo
  picked by hand), an 8192×2048 360° SBS photo, and a two-photo 360° post
  (slides swap with no blank gap).
- Found and fixed: an MPO depth chart in a 16:9 frame was posted HALF and
  its eyes drawn letterboxed in VR (`5967ac0c`, see `stereo_half` above).
- Not run: the fal upscale re-runs (credits), the 3dtv.at right-eye-first
  WMV, the SCREEN picker visuals and ray hits (the dock is out of the
  captured view), and everything that needs a wearer: depth, comfort, the
  seam behind the viewer, sharpness, facing kept across slides. No real
  Insta360 file was at hand.

Gaps the pass found, and what became of them (2026-12-05, second round):
- A real Canon R5 dual-fisheye still was not auto-detected (it staged flat
  2D with Extend preselected). **Fixed** (`fisheye_pair_stereo`, R2):
  posted from the Quest with no hand pick, it stages 180° SBS with "Raw
  dual-fisheye" ticked and posts as an 8020×4010 equirect180 SBS photo; a
  video made from it (4096×2732) also posts as 4008×2004 equirect180 SBS,
  no circles, upright.
- A 360° TB photo with no metadata (steren `walrus`) staged as flat TB.
  **Fixed** (`content_projection`, R2): from the Quest it starts on 360°
  TB with the new note and posts as equirect360 TB 4096×4096.
- A 360° photo or video whose metadata was dropped staged flat. **Fixed**
  the same way: a resized MADV360 stitch (2048×1024, `-map_metadata -1`)
  and a stripped Gear 360 clip (1920×960) start on 360° from the Quest and
  post as equirect360 mono.
- A YouTube VR180 clip cut with yt-dlp loses its mesh box. **Not
  detectable** from the picture (R2, "180° is not read from the
  picture"); the uploader picks 180°.
- The real 3dtv.at "Skydiving" WMV (`SideBySideRF`, 1440×480, 32:27
  pixels): the server sends the 125 MB zip at about 9 KB/s, so the first
  3.4 MB were decoded into a 6 s clip that keeps the file's ASF tags.
  From the Quest it stages SBS FULL "from the file's stereo metadata" and
  posts as 1704×480 (16:9 eyes, square pixels). After the file's 5 s title
  card (`StereoscopicSkip`), the stored left eye matches the source's
  right half (mean difference 4.4 against 6.2 for its left half), so the
  eyes were swapped as they should be.
- Viewing these new posts in the headset was not done: once the Quest had
  slept, it showed its privacy lock ("Press the power button to enable
  cameras and microphones"), which only a person may clear. Each post's API
  fields (projection, layout, size) match a shape the Quest already
  rendered earlier in this pass (equirect180 SBS photo and video,
  equirect360 TB photo, equirect360 mono photo and video, flat SBS FULL).
- Still not run then: the fal upscale re-runs, the SCREEN picker in the
  headset, a real Insta360 file. All three were done in the third round
  below, except aiming the real ray at the picker (a wearer's check).

### Third round (2026-12-05)
Details per row in [quest-checks-vr-both.md](quest-checks-vr-both.md) §1,
§3, §4 and §8.
- SCREEN picker in the headset: driven through the dock's control handler
  on a flat video and a 180° SBS video; every pick re-projected the post
  live and DEFAULT restored it. The hand ray on each tile is a wearer's
  check.
- Cloud AI (fal) upscale, all ten layouts re-run on real fal (about
  $0.92 of fal calls, user approved) and viewed in the headset: SBS and
  TB photos and videos (FULL and HALF), 360° TB and SBS photos, VR180 SBS
  video, 360° and 180° mono videos, and a raw dual-fisheye video. Each
  presents with its stored projection and layout, eyes in place, no
  bars.
- Fisheye video upscale (R4): a raw fisheye video now takes an upscale;
  the upscaled circles convert (real fal: a 960×1920 Q360 clip posts at
  2048×4096 `equirect180 · tb`).
- Real Insta360 ONE X2 raw photo (`.insp`, 6080×3040): it was missed
  (staged flat 2D with Extend): a grey lens bezel ringing one circle out
  to ~1.15 of its radius made the rim read as not round. The rim is now
  traced again at `FISHEYE_BEZEL` (40 levels above black) when the first
  trace fails. From the Quest it stages 360° 2D, pre-ticked, and posts as
  `equirect360 · mono` 6056×3028, sky up. Its horizon keeps the camera's
  tilt: Insta360's gyro data (in the file's trailer) is not read. A sweep
  of the 1,969 project photos finds the same single fisheye hit before
  and after the change: no new false hits.
- Two-track `.insv` (R2): checked on a file made from the Gear 360 clip;
  no real `.insv` was found.

### Fourth round (2026-12-05)
- Insta360 ONE X2 photo levelled from its own gravity (R2). The trailer
  record 0x300 of the real `.insp` holds 700 samples, mean 1.004 g, about
  40° off upright. Of the 48 signed axis orders, one (up = −x, z, −y in
  the picture's right, up, ahead) set the walls, the pole and the far
  house straight; the next best left them ~15° over. The ffmpeg v360
  rotation was matched to a numpy turn of the same picture (mean grey
  difference 2.7, interpolation). Through the app: staged and posted as
  `equirect360 · mono` 6056×3028, horizon on the middle line across the
  width; staged, upscaled (local Fast) and posted from the job: the same
  picture (mean difference 0.10, 44 from the unlevelled one). It plays
  upright in the 360° viewer. Tests: `tests/test_insta360.py` (trailer
  read, unknown model / moving / cut-off trailer refused, the turn puts
  *up* at the top, convert_image and the upscaled path turn the same);
  flipping the pitch sign or the axis order fails them.
- Re-review of the four earlier commits: the code holds; one docstring
  reworded.

### Fifth round (2026-12-05): a real Insta360 `.insv`
- Real ONE RS 1-Inch 360 recording from a public camera sample folder:
  `VID_20220625_140410_00_008.insv` and `_10_008.insv` (343 + 340 MB,
  each one 3072×3072 lens circle, H.264 24 fps, 1126 / 1127 frames; the
  trailer only in `_00_`). Before: no way to post it as 360°; each file
  alone staged as one circle.
- Picked together on the Upload page, both went up in one request and
  staged as one item in 240 s (the join 145 s; 741 MB, 6144×3072):
  detected back-to-back, 360° 2D pre-ticked, upscale offered. Posted
  as-is: converted in the background in about 9 min to `equirect360 ·
  mono` 5760×2880 HEVC, 46.9 s, published, and it plays in the 360°
  viewer. The camera was upside down (1 g along its −x axis): unlevelled,
  the picture was upside down; levelled by its trailer it is upright,
  trunks vertical, horizon flat. The join between the lenses shows a seam
  (no calibration), as for the other back-to-back cameras.
- Tests: `tests/test_insta360.py` (packed samples, trailer carried once,
  pair joined in either order and refused across recordings, the upload
  endpoint stages a pair back-to-back and leaves nothing behind on a
  refusal, a levelled video conversion matches the plain one turned);
  web: the page pairs `_00_` / `_10_` picks and sends them as `file` +
  `pair`. Python 1897 passed, 24 skipped; web 828 passed.
- Upscale of a real `.insv` (R4): a 3 s cut of the same pair (each lens
  copied as is, the real `_00_` trailer kept) staged as one 6144×3072
  back-to-back item, upscaled (local Fast, `upscale_only`), and posted from
  the job: the job's result carried the camera trailer (gravity read back
  the same), and the post published as `equirect360 · mono` 5760×2880,
  upright and level. Test: `test_an_insta360_video_upscale_keeps_the_camera_trailer`
  (fails with the trailer copy removed).
- Headset: a 3 s cut of the RS pair, uploaded as a pair and posted
  `equirect360 · mono` 5760×2880, played on the Quest as `equirect360` /
  mono with no render error, level and upright. The viewer-mode picker on
  that post switched 360° / SBS / 180° / TB / FLAT / 2D live, and DEFAULT
  restored `equirect360` / mono (quest-checks §9).

## Sixth round (2026-12-05): X5 single file, X2 video, wearer checks

- A real Insta360 X5 `.insv` (VID_20250416_143628_00_005.insv, a public
  review sample: two 3840×3840 HEVC tracks, one per lens, 25 fps, 24.4 s)
  in a 4 s cut with its trailer: staged as one 7680×3840 back-to-back
  video, detected as 360° fisheye, posted `equirect360 · mono` 5760×2880.
- The X5 trailer is version 3: records sit apart, so the walk back from
  the end stops after three; record 0 indexes every record as (id, size,
  offset). `insta360._records` now reads the index too; the X5's IMU is
  the ONE RS's 20-byte layout at about 1 kHz. Its axes, `(z, -x, y)`,
  were picked by eye on the real file (the other order of the same
  handedness doubled the ~20° tilt); the post converts with pitch -10.3°,
  roll 18.5°, horizon on the middle line. The ride leans in its bends, so
  a frame in a bend stays tilted by the lean (one mean turn per video).
  Test: `test_the_x5_gravity_is_read_through_its_record_index` (fails
  without the index).
- A real ONE X2 `.insv` lens pair (VID_20201031_094049, 2880×2880 per lens,
  a public sample): the trailer gives the photo's 56-byte samples; the
  photo axes level the video (camera about 50° off; columns and people
  upright once levelled).
- Wearer checks on the Quest (the user in the headset): the 360 photo has
  no visible seam behind the viewer; picker taps by controller ray
  register (SBS, TB seen in the headset state) and DEFAULT returns to the
  post's own layout (360° 2D); the 180° SBS video looks clean; the TB
  video looks fine.

## Seventh round (2026-12-05): seam blend and a fitted lens fov

- The wearer saw a hard seam on the X5 post, with a step in the horizon,
  off the 180° mark where expected. Two causes, both general to
  back-to-back cameras, not to the X5:
  - The two lenses were joined edge to edge (`dfisheye`). Each lens is now
    remapped on its own (`v360 fisheye → equirect`, the second turned
    `yaw=180`) and the two are blended by a fixed one-frame mask over
    `SEAM_BLEND` = 4° either side of the seam (`maskedmerge`, yuv444p).
    Test: `test_back_to_back_lenses_blend_across_the_seam` (fails with no
    blend).
  - The lens field of view was a fixed 190° over the measured circle. A
    circle clipped by its frame (X5, ONE RS, X2 video, Gear 360: measured
    1.04-1.07 of the half) then got about 178° across its crop: under 180°,
    so neither lens reached the seam. Real lenses fit at 188-198° across
    the crop, and differ by camera and mode (the same ONE X2 fits 197°
    for a photo, 189° for a video).
- `fisheye.fit_fov` now fits the fov per file, on the frame already read
  for the circle: for each of 184-208° it samples both lenses on a ring
  2° either side of the seam, and keeps the fov where they agree best.
  Only the closer three quarters of the differences count, so near
  objects that double there by parallax do not pull the fit; pixels dark
  at any fov are left out. No clear interior best (a flat or dark frame):
  190° across the crop. About 0.1-0.3 s a frame. Real fits: X5 194-196
  (three frames), ONE X2 photo 197, ONE X2 video 189, ONE RS 190, Gear 360
  193, Theta S 194. Each agreed within 1° with a sweep through the app's
  own ffmpeg graph; all six convert with no visible seam on the desktop.
  No per-model table: an X5-only fov tried first was dropped for this.
  The X5's factory calibration (trailer record 0x101, Mei model) was
  read but did not beat the fitted equidistant lens.
- Tests: `test_the_lens_fov_of_a_back_to_back_pair_is_fitted` (188° and
  197° lenses found within 1°), `test_no_lens_fov_is_fitted_on_a_blank_frame`,
  `test_a_back_to_back_fov_spans_the_crop_of_a_clipped_circle`. Each fails
  under a mutation (unmirrored second lens, fit ignored, gate removed,
  clipped rescale restored).
- Near things across the seam (the X5 rider's mirrors) still double:
  parallax between lenses 3 cm apart, which no lens model removes.
