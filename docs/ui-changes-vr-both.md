# User-visible changes on `check/vr-both`

What a user sees differently from `main`, grouped by screen, with review
steps at the end. Tags: **[NEW]** new, **[CHG]** changed, **[DEL]** removed.
The reels and VR players live in `ui/assets/` (`reels.html`,
`webxr_vr.js`, `vr_ui_canvas.js`); the upload and profile pages in `web/src`.

## Latest additions (this pass)

- **[NEW] Cloud AI upscale for 3D (SBS / TB).** The Cloud AI quality card is
  shown for 3D files again, and a Cloud AI pick is kept when a 3D file is
  opened. Each eye is upscaled by its own fal call, the eyes are joined back
  in their layout and checked to still match. The price shown is one eye's
  price twice. If the eyes drift apart, the job fails and the hold is
  released. (`OptionsPanel.jsx`, `UploadPage.jsx`, `useRenderFunding.js`,
  `pipeline/stereo_eyes.py`)
- **[NEW] `.wmv` accepted.** The picker lists it. It is converted to an MP4
  when staged, and a stereo WMV tagged right-eye-first (`SideBySideRF`,
  `OverUnderRT`) has its eyes swapped. The unsupported-type error now ends
  "…MP4/MOV/AVI/WEBM/MKV/WMV."
- **[NEW] Tilted 360° / 180° photos are leveled** at stage from their GPano
  pose (roll / pitch). The user sees a level preview; nothing to pick.
- **[NEW] YouTube 360 and VR180 downloads are recognised.** Their "mesh"
  projection used to look flat. Now a YouTube 360 (cubemap) is converted to
  360° equirectangular at stage, and a YouTube VR180 opens as 180° SBS.
  Both show "VR view detected from the file's spherical metadata."
- **[NEW] Camcorder video of non-square pixels** (DV / HDV, e.g. 1440×480
  holding two 16:9 eyes) is stored at the shape it is shown. Before, its
  eyes, 2D view and VR screen came out squeezed (16:9 shown as 3:2).
- **[CHG] Conversion error** for MKV and WMV: "This MKV could not be read. Export
  it as MP4 and try again." (WMV reads "This WMV …"). A broken 360° photo:
  "This 360° photo could not be read."
- **[CHG] Plain cubemap (`cbmp`) videos** are no longer sent through the
  YouTube cubemap conversion (it scrambled them). They are marked spherical
  with no player path, and the uploader is told.

## 1. Upload page (`/upload`)

### File picker and intake
- [CHG] The picker accepts `.mpo .jps .mkv .wmv` as well. HEIC / HEIF is not
  in the picker list (so an iPhone hands over a JPEG), but a dragged-in HEIC
  is taken.
- [NEW] Converted files (HEIC, MPO, JPS, MKV, WMV, right-eye-first and
  cubemap videos, tilted 360° photos) are shown from the server's converted
  copy, as preview and tile thumbnail.
- [NEW] A failed conversion shows "Could not add <file>: <msg>", with one of:
  - "This HEIC photo could not be read. Export it as JPEG and try again."
  - "This VR photo could not be read."
  - "This .<ext> photo could not be read."
  - "This 360° photo could not be read."
  - "This MKV could not be read. Export it as MP4 and try again." (same for WMV)
  - "This video could not be converted. Export it as a left-eye-first,
    equirectangular MP4 and try again."
- [NEW] An Apple spatial video is staged as a full-width SBS copy; the stage
  plays it as uploaded (one eye). Extend, upscale and the quote use the
  original one-eye frame.

### VR view step (file dialog, "VR view")
- Sits above Original / Extend, for any file not yet posted, not rendering,
  and not a MAKE 3D result.
- [CHG] **VIEW** row (`FLAT` / `180°` / `360°`): was video-only in the post
  form; now also photos and multi-image posts (one pick for every image).
- [NEW] **3D** row (`2D` / `SBS` / `TB`). The suggested layout carries a
  `SUGGESTED` tag. A 360° frame suggests SBS at 4:1, TB when square; other
  frames SBS at 2:1 / 32:9, TB at 1:2 / 9:32. 9:8 and 8:9 are never suggested.
- [NEW] **EYES** row (`FULL` / `HALF`), only for FLAT + SBS / TB; HALF by
  default on 16:9 and 9:16 frames, with a note explaining each.
- [NEW] View notes: FLAT 2D "Shown on a screen in VR."; 180° / 360° "Wraps
  around the viewer in VR …"; 3D "… one picture per eye …. 2D views show the
  left eye."
- [NEW] Greyed options say why: "SBS gives each eye W×H px. 3D needs at least
  64×64.", "Only a file posted as it is or upscaled can be 3D.", "This upscale
  keeps its 3D layout." Arrow keys skip them.
- [CHG] Detection notes: "Detected from the file's stereo metadata.",
  "Detected: the two halves show the same scene from two eyes.", "…(a
  split-screen copy), so it starts in 2D."; [NEW] "Its left and right edges
  meet like a 360° panorama, so it starts in 2D. Pick 360° under VIEW if it
  is one."; [NEW] "VR view detected from the file's spherical metadata."
- [NEW] Photo spheres and VR180 stills preselect their VIEW.
- [NEW] Extend note: "SBS and TB keep the frame: no Extend, and an upscale
  keeps both eyes."
- [NEW] Dual-fisheye toggle "Raw dual-fisheye file (two circles, straight from
  the camera)", only for a video set to 180° + SBS. Any later VR-view change
  clears it.
- [DEL] The old stereo block (the `3D SIDE-BY-SIDE DETECTED` / `IS THIS 3D…?`
  accent, the `STEREOSCOPIC 3D` toggle, the SIDE-BY-SIDE / TOP-BOTTOM picker).
- [CHG] Group error: "Images in one post need the same VR view." (was "3D and
  flat images cannot share a post.")

### Extend and upscale
- [CHG] A 3D file, like a 180° / 360° file, shows only the Original card (no
  Extend): post as it is, or upscale whole. Before, 3D files could not be
  upscaled at all.
- [CHG] Quality: every engine is offered for 3D, Cloud AI included (see
  "Latest additions"). An earlier version of this branch hid Cloud AI for
  3D; that is gone.
- [NEW] The upscale size label for 3D is worked out per eye, then doubled. A
  180° / 360° upscale keeps its view on other devices.
- [CHG] The stage label `LEFT EYE · 2D VIEW (W×H)` shows the eye at its
  displayed shape (HALF stretched, 180° 1:1, 360° 2:1).

### After posting
- [NEW] A dual-fisheye post shows `CONVERTING` and "Converting — your profile
  lists it until it goes live." The View button waits until it is live.

### Server errors on publish or Make
- [NEW] "This upscale is 3D <layout>; publish it in that layout."
- [CHG] "Only videos and photos can be published as 180° or 360°."
- [NEW] "A 3D upload keeps its shape: Extend would break its eyes. Upscale it
  instead."
- [NEW] "Could not read the frame size of this 3D file."
- "3D stereo frames need at least 64x64 per eye."
- [NEW] Dual-fisheye messages, e.g. "A dual-fisheye frame holds two image
  circles side by side; got WxH."
- [DEL] "3D SBS needs a 2:1, 32:9 or 9:8 frame …": any shape with at least
  64×64 per eye is accepted now.
- [DEL] "Cloud AI upscale is not available for 3D yet."

## 2. Profile and post edit (`/profile/:username`)
- [NEW] `VR VIEW` field in the edit dialog (same VIEW / 3D / EYES picker).
  `SAVE POST` sends only what changed; a view change rebuilds the 2D view.
- [NEW] Save errors show inside the dialog.
- [NEW] "A dual-fisheye post keeps 180° side-by-side until it is published."
- [NEW] Owner-only "Not published yet" list above the grid (not on Saved or
  packs): `CONVERTING` or `CONVERSION FAILED` rows, with `DELETE` ("Delete this
  post? This cannot be undone.").

## 3. Reels 2D player (`/reels`)
- [NEW] `LOOK AROUND` button (top-left) on 180° / 360° posts in 2D: drag to
  turn, wheel to zoom; 180° stays inside the half sphere. Off on every new
  post, never in VR. Pauses a photo's timer; a video replays instead of
  advancing.
- [CHG] The 2D left-eye view, explore previews and posters are cut at the
  eye's displayed shape, and rebuilt after a view edit.

## 4. VR mode (`/reels`, in VR or the desktop VR preview)
- [NEW] Screen override in the dock header: `SCREEN` on flat posts; on 3D /
  180° / 360° posts the existing chip (`3D SBS`, `360° 3D`, …) is the button.
  Feed: videos and photos; packs: videos only.
- [NEW] The picker opens over the transport (hidden while open; closes on a
  new post). Row 1 `FLAT` / `180°` / `360°`, row 2 `2D` / `SBS` / `TB`, plus a
  **`DEFAULT`** tile that clears the override (the label reads DEFAULT, not
  RESET; muted when nothing is overridden).
- [NEW] The override is per post, for this visit only, never saved. While it
  is on, the spatial 3D button is off and the full stereo file plays.
- [NEW] 180° / 360° photos are shown on the sphere, from the original (up to
  8192 px), with the next slide and reel prefetched. Slides of one post keep
  their facing; a new post faces the viewer.
- [CHG] The VR screen shape follows the eye: HALF eyes stretched, stereo 180°
  eye 1:1, stereo 360° eye 2:1.

## Review steps

1. `/upload`: add a 360° photo sphere. Expect VIEW `360°`, 3D `2D`, "VR view
   detected from the file's spherical metadata.", only the Original card.
2. Add a plain 2:1 panorama with no metadata. Expect 2D with the "left and
   right edges meet" note.
3. Add a 16:9 half-SBS video. Expect `SBS` + `SUGGESTED`, EYES `HALF`. Switch
   to `FULL`; the `LEFT EYE · 2D VIEW` label changes.
4. Add an SBS image under 128 px wide. Expect SBS / TB greyed with the 64×64
   note.
5. Pick Cloud AI on a flat file, then open a 3D file. Expect Cloud AI stays
   picked, the price is about twice one eye's, and Extend is not offered.
6. Upload a dual-fisheye video, set 180° + SBS, tick the dual-fisheye box,
   post. Expect `CONVERTING`, then a `CONVERTING` row with `DELETE` on your
   profile; other users do not see it until it is live.
7. Upload a dragged `.heic`, an `.mpo`, an `.mkv` and a `.wmv`. Each shows a
   preview; a broken file gives an "Export it as …" message.
8. Upload a YouTube 360 or VR180 download. Expect `360°` (converted from
   cubemap) or `180°` + `SBS`, from metadata.
9. Profile: edit a post's `VR VIEW` from FLAT to 180°, `SAVE POST`. It plays
   on the sphere in VR; the grid thumbnail is rebuilt.
10. `/reels`, a 180° / 360° post in 2D: `LOOK AROUND` appears, drag turns,
    wheel zooms, a video loops, the mode is off on the next post.
11. VR: tap `SCREEN` (or the chip), pick `360°` + `TB`. The screen changes,
    the transport hides; `DEFAULT` restores it; a reload forgets it.
12. VR: a multi-photo 360° post keeps its facing across slides and the next
    slide shows without a long load.
