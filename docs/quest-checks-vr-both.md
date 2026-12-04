# Quest checks for `check/vr-both` (deferred)

Everything below was checked in the desktop browser and the desktop VR
preview (`WebXRVR.startPreview`), not in a headset. Run these on a Quest
(3 / 3S) in the Quest Browser before merging. Each line says what to
look for; tick it when it holds.

Setup: a local server with this branch, the headset on the same network
or over USB (`adb reverse tcp:8000 tcp:8000`), signed in as a test user.
Post each file below from `/upload`, open it in `/reels`, then **Enter VR**.

## 1. Real files: detection and eye order

Depth must look right (near things in front, no eye swap).

- [ ] Real camera JPS (Bill-Costa `JPS/ti1-0720-hd.jps`): SBS on a 0.725 screen.
- [ ] Depth chart (`MPO/depth-bw-0960x1080.mpo`): near squares in front,
      far behind; "LEFT" seen by the left eye.
- [ ] iPhone spatial photo (steren/stereo-img `examples/iphone-spatial.HEIC`):
      SBS on a 1.333 screen.
- [ ] Lenovo VR180 photo (steren/stereo-img `examples/vr180-lenovo-mirage.vr.jpg`):
      180° dome, each eye its own view.
- [ ] YouTube stereo 360 (`XZ_WeTGCU9o`, yt-dlp format 302 or 315): sphere,
      each eye its own half.
- [ ] YouTube EAC 360 (`aosVhmSJy9o`, format 399): sphere with straight walls
      (converted from cubemap at stage).
- [ ] YouTube VR180 mesh (`SVCsxwbjddk`, format 303): 180° dome in 3D.
- [ ] Right-eye-first WMV (3dtv.at "Skydiving", `SideBySideRF`): eyes swapped
      at stage, so depth is right; 16:9 eyes, not squeezed.
- [ ] Camcorder file with non-square pixels (DV / HDV, e.g. 1440×480 SBS):
      shown at its display shape (16:9 eyes), not 3:2.
- [ ] Tilted 360° photo (GPano roll / pitch set): horizon level in VR.
- [ ] Dual-fisheye video, posted with the dual-fisheye box ticked: once live,
      a 180° SBS dome, no circles.
- [ ] Stacked dual-fisheye video (`input/allformattest/Q360_19691231_205402_000001.MP4`,
      3840×7680): staged as 180° TB with the box pre-ticked; once live, a
      180° TB dome, no circles. Near people in front, far wall behind (top
      circle is the left eye), and far things fuse without strain: the two
      lenses sit about 2° apart in yaw, which the conversion does not undo.
      The lens field of view is assumed 190°: straight walls should look
      straight, not bowed.
- [ ] Single-circle fisheye photo (`input/allformattest/images.jpg`), posted
      with "one fisheye circle" ticked: a 180° dome, no circle or black
      surround, fence rails straight. A 180° lens is assumed: check the
      scale looks natural, neither magnified nor shrunk.
- [ ] A single-circle fisheye video (e.g. a short clip made from
      `images.jpg`): once live, a 180° dome, as the photo.
- [ ] A dual-fisheye photo, posted with the box ticked: a 180° 3D dome.
- [ ] A back-to-back 360° camera file (real Theta / Insta360 / Gear 360
      raw photo and video; `.insp` / `.insv` too), staged with "Raw 360°
      camera file" pre-ticked: once live, a full 360° sphere, no circles.
      Check the two lenses' join (seam, doubled near things), that the
      floor is down and nothing is mirrored, and that 190° per lens looks
      right. Real MADV360, Gear 360 and Theta S files were checked on the
      desktop; the Theta S one is turned upright (its lenses lie on their
      side), so check that its sky is up.

## 2. Every layout × view, shape on the VR screen

One photo and one video each. Flat screens must have the eye's shape;
180° a dome, 360° a full sphere, no seam at the back.

- [ ] Flat 2D (16:9, 9:16, 1:1)
- [ ] Flat SBS FULL (e.g. 2:1) and SBS HALF (16:9 frame, eyes stretched back to 16:9)
- [ ] Flat TB FULL (e.g. 1:2 → 16:9 eyes) and TB HALF (16:9 frame)
- [ ] 180° mono, 180° SBS (1:1 eyes), 180° TB
- [ ] 360° mono, 360° SBS (2:1 eyes), 360° TB
- [ ] A multi-photo 360° post: facing kept across slides, next slide shows
      without a long load; a new post faces the viewer.
- [ ] 180° / 360° photos load sharp (the original, up to 8192 px wide).

## 3. Cloud AI (fal) upscale results

Each was run on real fal and checked in the desktop preview (PRD,
"Cloud AI upscale for 3D"). Re-run one per row, or reuse posts, and look in
the headset: eyes not swapped, no seam or black bars on the sphere.

- [ ] SBS photo (flat), HALF-SBS video (flat, 16:9)
- [ ] TB photo (flat), TB video (flat)
- [ ] 360° TB photo, 360° SBS photo
- [ ] VR180 SBS video
- [ ] 360° mono video, 180° mono video (whole-frame upscale; fal pads the
      frame and the pad is cropped back off: check the poles)

## 4. VR viewer mode picker (screen override)

- [ ] `SCREEN` button on flat posts; on 3D / 180° / 360° posts the chip
      (`3D SBS`, `360° 3D`, …) is the button. Feed: videos and photos;
      packs: videos only.
- [ ] Picker opens over the transport (transport hidden while open) and
      closes on a new post.
- [ ] Row 1 `FLAT` / `180°` / `360°` and row 2 `2D` / `SBS` / `TB` each apply.
- [ ] `DEFAULT` clears the override (muted when nothing is overridden).
- [ ] Override is per post, for this visit only; a reload forgets it.
- [ ] While an override is on, the spatial 3D button is off and the full
      stereo file plays.
- [ ] Pointer / hand rays hit every tile; nothing clips behind the dock.

## 5. 2D ↔ VR edges

- [ ] Entering VR ends LOOK AROUND, and a photo's dwell timer runs again.
- [ ] Profile → edit a post's `VR VIEW` from FLAT to 180°, `SAVE POST`: it
      plays on the dome in VR.
- [ ] A post opened by link straight after posting plays in VR (the reels
      race fix, `ffd90b6a`).

## 6. Performance

- [ ] 4096-wide HEVC stereo preview and the 2k VR rendition play without
      stutter.
- [ ] An 8192×2048 360° SBS photo loads without a crash or a blank sphere.
