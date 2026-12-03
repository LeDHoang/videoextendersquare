# PRD: Every VR media format in, shown right everywhere

Status: in progress on `check/vr-both` (2026-12-04).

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
  derives the eye shape from `eye_aspect` (any shape is allowed).
- **Inverted**: right eye first (RL / cross-eyed, e.g. `.jps`).

## Format matrix

| # | Input | Typical source | Detect | Store as | Extend | Upscale |
|---|-------|----------------|--------|----------|--------|---------|
| 1 | Flat 2D video / photo | phone, camera | default | flat · mono | yes | yes |
| 2 | Full SBS / TB (2:1, 32:9, 1:2, 9:32) | 3D cameras, AI 3D | metadata (`st3d`, `stereo_mode`), content pass | flat · sbs/tb | no (2D pick only) | yes, layout kept |
| 3 | Half SBS / TB (16:9 frame) | 3D movies, side-by-side TV files | metadata; **content pass on 16:9 frames (new)** | flat · sbs/tb | no | yes, layout kept |
| 4 | Apple spatial video (MV-HEVC) | iPhone 15 Pro+, Vision Pro | container (done) | flat · sbs (left \| right copy) or 2D original | 2D pick: yes, from the original | yes |
| 5 | 360 mono equirect (2:1) | Insta360, Ricoh Theta, YouTube | spherical side data / GPano XMP (photos, new) | equirect360 · mono | no | yes |
| 6 | 360 stereo TB (1:1) / SBS (4:1) | Insta360 Pro, Kandao | spherical + st3d metadata; 1:1 / 4:1 shape suggests | equirect360 · tb/sbs | no | yes, layout kept (new) |
| 7 | VR180 SBS (2:1) / TB | Canon, Lenovo Mirage, Calf | spherical (half equirect) + st3d | equirect180 · sbs/tb | no | yes, layout kept (new) |
| 8 | VR180 mono / photo | VR180 photo apps | GPano XMP half-width crop (new) | equirect180 · mono | no | yes |
| 9 | Dual fisheye 180 SBS video | Canon RF dual fisheye, QooCam EGO | user ticks DUAL FISHEYE | converted to equirect180 · sbs | no | after conversion |
| 10 | EAC / cubemap 360 video | YouTube 360 downloads | spherical side data `cubemap` | **converted to equirect360 (new)** | no | yes |
| 11 | MPO stereo photo | Fujifilm W3, Nintendo 3DS, some phones | file type (**new**) | flat · sbs (two frames joined) | no | yes |
| 12 | JPS stereo photo | stereo JPEG, cross-eyed | extension (**new**) | flat · sbs (halves swapped to LR) | no | yes |
| 13 | HEIC / HEIF photo, Apple spatial photo | iPhone | file type (**new**) | flat · mono, or flat · sbs for a 2-image spatial photo | flat mono: yes | yes |
| 14 | Inverted (RL) metadata video | rare | metadata says inverted | not detected: posts as picked (known gap) | — | — |

Out of scope for this pass: Google VR180 photos that hide the right eye in
extended XMP (`GImage:Data`), partial / cylindrical panoramas (shown flat),
fisheye stills, 3D audio.

## Requirements

### R1 Accept
- Upload accepts `.png .jpg .jpeg .webp .heic .heif .mpo .jps` and
  `.mp4 .mov .avi .webm .mkv`.
- Formats the browser cannot show (HEIC, MPO, JPS) are converted at stage
  time to a JPEG the rest of the pipeline uses; the stage response describes
  the converted file, like the Apple spatial video copy.

### R2 Detect
- Video: container metadata first (projection, stereo, inverted), then the
  content pass on 2:1, 32:9, 1:2, 9:32 **and 16:9 / 9:16 (half stereo)**.
- Photo: GPano XMP names 360 or 180; MPO and two-image HEIC are SBS.
- The picker pre-selects what was detected and says how ("from the file's
  metadata" / "the two halves show one scene from two eyes").

### R3 Extend
- Offered only for flat mono (including the 2D pick of a stereo or spatial
  upload, made from one eye). Hidden for 180° / 360° and for SBS / TB posts,
  with a note saying why.

### R4 Upscale
- Offered for every projection and stereo layout.
- A stereo upload is upscaled as one frame, so both eyes keep their place;
  the job result carries `stereo_layout` and `projection`, and the post keeps
  them.
- Output size: the master rule on the eye (short side 2048, long side
  ≤ 4096), so a pair never exceeds what the headset decodes (≤ 8192 wide).

### R5 Store
- `Post.projection`, `Post.stereo_layout`, `width`, `height`, `aspect`
  (eye-adjusted) and renditions (left-eye 2D, posters, previews) are right for
  every row of the matrix, for as-is posts and for made (upscaled /
  converted) posts.

### R6 Show
- 2D web player: a stereo post shows its left eye at the eye's shape; a 180°
  / 360° post can be **looked around by drag / swipe (new)**, starting at the
  front, instead of only showing the flat panorama frame.
- VR: flat posts on the screen, 180° on the half sphere, 360° on the full
  sphere, each eye mapped for SBS / TB. SCREEN lets the viewer override both
  rows per post; RESET goes back to the stored view.

## Acceptance

Each matrix row is checked by an automated test (server and/or web) and, for
rows 1–8 and 11–13, by a live upload in the browser; VR rows by the Quest
pass. `make test` green.
