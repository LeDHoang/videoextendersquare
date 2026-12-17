# Media pipeline rethink: original + two small copies, geometry in the player

Status: design approved 2026-12-05. Decisions 1, 2, 4, 5 and 6 were made by the user; the rest are marked "my call". Implementation plans follow, one per rollout step (§6).

## Context

### Why now
- On SIT, the 360 lens-pair join used about 2 GB and pushed SIT to its 3 GiB cap.
- With no swap, the host thrashed: load 34 and memory stall at 80%.
- Both raw .insv uploads failed with "Something went wrong on our side".
- Measured costs:
  - X5 stitch: 5.4 GB.
  - X5 2-track join at full size: OOM-killed at 6 GB.
  - Shrink-only copy of the Q360: 3.3 GB with x265.
- SIT and prod share one VPS: 7.6 GB, 4 CPUs, no swap.

### What the user wants
Simplicity. Show every format correctly, move what can be moved to the viewer's or uploader's side, and keep uploading and viewing fast, with good quality and latency, for a wide audience: phones, desktop and Quest.

### Today
- **Encodes per upload.** One video upload runs 2 to 5 full-length re-encodes in the app process. Stereo 8K takes 4; dual-fisheye and lens pairs take 5. Sources: `server/stage_convert.py`, `server/fisheye.py`, `server/media.py`, `server/routers/uploads.py`.
- **Lost data.** Originals are deleted after a conversion. Detection results go only into the HTTP reply. Fisheye fov, circle size and level are baked into the pixels.
- **The player** (`ui/assets/webxr_vr.js`, `ui/assets/reels.html`):
  - It already draws flat / 180 / 360 × mono / SBS / TB.
  - It lacks fisheye, cubemap, eye swap, pitch/roll levelling and pixel aspect.
  - It plays the original by default and preloads the next 2 reels as whole files.
  - A failed HEVC decode is a dead end for users.
- **Delivery** already goes through Cloudflare R2 and the CDN.
- **Prod:** 263 posts from 14 accounts, mostly seed data, with no user 360 or fisheye video. A backfill is cheap.

## Goals

1. Each video gets **exactly one encode job**. It decodes once and writes a headset copy, a 2D copy and a poster. **No ffmpeg encode runs in the app or app-read process.**
2. The job **cannot stall the app or prod.** It runs in its own container with a hard memory limit.
3. **Correct display, with geometry from labels rather than pixels**, for:
   - flat / 180 / 360 × mono / SBS / TB;
   - half-width SBS/TB;
   - right-eye-first files;
   - non-square pixels;
   - tilted 360 (Insta360 gravity, GPano pose);
   - single-file fisheye: VR180 dual circle SBS (Canon) or TB (Q360), a single circle, and back-to-back 360 in one track (Theta, Gear 360);
   - YouTube EAC cubemap;
   - MV-HEVC.
4. **Fast viewing everywhere:**
   - phones and desktop get the 2D copy;
   - headsets get the original when they can decode it and the link is fast enough, else the headset copy;
   - any decode error falls back automatically;
   - only the start of the next reels is prefetched.
5. **Fast, light uploads:**
   - the request path never encodes (remux only);
   - detection labels are saved with the upload;
   - raw files with two lens videos are refused with clear export guidance.

## Non-goals

- HLS or adaptive streaming.
- Encoding on the uploader's device (WebCodecs). A possible later add-on.
- WebXR Media Layers.
- Captions, extend/upscale and MAKE 3D jobs, and photo WebP renditions. All stay as they are.
- Upload size caps.

## Anti-goals (a failure even if it works)

- Any encode left in the app process on the upload, publish or playback path. That includes a fallback "just this once" path. The render and caption paths are out of scope (see §2).
- A copy that changes geometry, so its labels no longer describe it. Allowed exceptions:
  - the 2D copy is one eye, so its layout becomes mono;
  - MV-HEVC views become SBS;
  - copies have square pixels.
- Any job that can push the shared host into memory pressure.
- Existing posts that break or lose playback during the switch.

## Constraints

- **Host:** prod and SIT share 7.6 GB and 4 CPUs, with no swap. The SIT slice is capped at 3 GiB (`deploy/sit/echosit-slice.conf`).
- **Cloudflare:** cuts a request whose body is still arriving after about 125 s, and drops a reply that takes more than about 100 s. Already handled by chunked uploads and 202 + poll.
- **The app** is one writer process holding in-memory staging. The worker may rely only on Postgres, the shared `output`/`data` volumes, and R2 (`server/media_store.py`).
- **Copies are H.264** (High, yuv420p, faststart, AAC) so they play everywhere: Firefox, older Android and Quest. The Quest H.264 decoder tops out at about 4096 px wide.
- **The Quest browser** decodes up to 8K HEVC (Meta "browser video" docs). Phones generally don't.

## Approaches considered

### Serving (decision 1)
| Approach | Verdict |
|---|---|
| **Original + small copies** | **Picked.** The fewest encodes that still serve phones, slow links and browsers without HEVC. |
| Original only | Phones and slow links fail on 8K, HEVC or very high bitrates. |
| HLS ladder | Best start time, but the most encoding. Cloudflare Stream tops out at 1080p, too low for VR. |
| Copy made on the uploader's device | Browser support gaps; a server fallback is needed anyway. Kept for later. |

### Where the job runs (decision 5)
| Approach | Verdict |
|---|---|
| **Worker container with its own memory limit** | **Picked.** A kernel-enforced limit; jobs survive deploys; no extra cost. |
| App process + memory watchdog | Still shares memory with the app; work is lost on deploy. |
| Off-box worker | Extra cost, plus file transfer and ops work. |

### Other decisions
- **Raw two-lens files (decision 2):** refuse them and ask for an export from the Insta360 app or Studio. A join would need 2–6 GB, or would give headsets only the small copy.
- **Copy sizes (decision 4):** two sizes from one pass, a headset copy and a 2D copy.
- **Original not decodable on a headset (decision 3, my call):** the headset gets the headset copy. No extra encode.
- **New video posts are hidden until ready (decision 6, user).** **Changed 2026-12-17 (owner):** a video whose original every browser plays goes live at publish and plays that original until its copies exist (`original_stands_in` in `server/routers/uploads.py`: H.264 in MP4 or MOV, flat 2D with no geometry labels, at most 4096×2304 and 20 Mbps). If its copies fail it stays live on the original. Every other video keeps the rule below.
  - They reuse today's owner-only `processing` status (`server/routers/uploads.py:1382-1385`, `server/social/services.py:1121`). The owner sees "Getting ready…".
  - New posts are claimed ahead of the backfill.
  - After 3 failed tries the post is marked failed. The owner sees "Couldn't prepare this video" and can upload again.
  - Existing posts stay live during the backfill, because they already have playable renditions.

## Design (decided how)

### 1. Labels: saved with the upload and the post
- **New post data:**
  - `eye_order`: left-first or right-first;
  - `pixel_aspect`;
  - `tilt`: pitch and roll in degrees;
  - `lens`: none, fisheye or EAC. For fisheye: fov, plus circle centre and radius per circle as a fraction of the frame, and whether it is single, dual-stereo or back-to-back 360.
  - Existing: `projection`, `stereo_layout`, `stereo_half`.
- **Detection fills them at upload** and stores them on the stage entry, not only in the reply. It reuses:
  - `pipeline/stereo_detect.py` (layout, inverted/swapped, spherical, cubemap);
  - `server/fisheye.py` `frame_circle`, `fit_fov`, `circles_on_top`;
  - `server/insta360.py` `gravity_up` / `level_angles`;
  - `server/stage_convert.py` `_tilt` / `_gpano` for photos.
- **The upload dialog** keeps today's choices (view, 3D, eyes) and sends the labels with the publish.
  - The fisheye toggle stays, but only as a label: Lens Normal / Fisheye.
  - A new Eye order control: left first / right first.
- **Editing after posting.** The post-edit endpoint (`server/routers/social.py:421-432`) also accepts lens, eye order, and a tilt reset.
  - These edits are labels only, so there is no re-encode. The 2D copy is one eye, and either eye looks nearly the same.
  - A layout change (mono / SBS / TB) re-queues the copies.
- **Detection memory.** Detection decodes frames in the app; the Q360 frame grab took 1.08 GB. It decodes single-threaded and is measured. If its peak stays above about 400 MB, detection moves to the worker as a priority job (my call).

### 2. Upload and publish: no encodes
**Removed:**
- swap / cubemap / pixel-aspect re-encodes (`fix_video` and its filters);
- `join_lens_pair` and the 2-track .insv hstack;
- photo `_leveled`;
- `fisheye.convert` / `fisheye.convert_image`;
- the MV-HEVC `stage_as_sbs` at upload, which moves into the job.

**Refused with an export message:**
- Insta360 `_00_`/`_10_` pairs;
- .insv files with 2 video tracks.

**Kept (cheap):**
- MKV / MOV remux by stream copy;
- `make_faststart`;
- `add_silent_audio`;
- HEIC / MPO / JPS photo opening;
- photo posters and WebPs.

A non-browser codec (VC-1, WMV, MPEG-2) is staged as it is; only the job makes it playable.

**At publish:**
- the original goes to R2 as the master, never re-encoded;
- the post is created as `processing`, hidden until its copies and poster exist;
- the upload/publish path stops calling `make_vr2k_rendition`, `make_left_eye_rendition`, `make_web_preview`, `make_explore_preview` and the on-demand explore-preview route.

**Kept for other paths (my call).** The functions themselves stay for the paths that still need them:
- the upscale/extend H.264 preview (`server/routers/video.py:588-593`), `/api/uploads/mine`, `compare.py`, and the admin proxy;
- stereo photo 2D (`_make_left_eye_still`);
- the 3D upscale of a spatial video (`stage_as_sbs`, run at that job's start);
- the extend / upscale / MAKE 3D inputs: their render job normalises its own input (swap, square pixels, codec) at its start with the kept `fix_video` helpers.

**Captions** start from the new flow as they do today (`_captions_pool`).

Moving these render and caption paths into the worker is a follow-up, not part of this work.

### 3. Worker container
- **Service.** A `media-worker` service in `compose.yaml`:
  - same `echo-app` image, `SX_ROLE=media-worker`;
  - `data` and `output` volumes, read-write;
  - prod: `mem_limit: 2g`, `cpus: 2`;
  - SIT override in `deploy/compose.sit.yaml`: `mem_limit` about 1.25g, `oom_score_adj: 1000`. It sits inside SIT's existing 3G slice, so SIT as a whole still can't grow.
  - **Host budget:** SIT slice 3 GB + prod worker 2 GB + prod's measured use (about 1.5 GB) fits the 7.6 GB host.
  - The existing in-app render and caption spikes are not new risk, but they are not fixed either: follow-up.
  - `deploy/entrypoint.sh` gets a `media-worker` branch that runs the worker loop and no web server.
- **Queue = post state**, as `posts.media_files` does today. The worker claims a post whose copies are pending, with a lease (`FOR UPDATE SKIP LOCKED` + `claimed_at`). Then:
  - after 3 attempts the post is marked "copies failed";
  - an expired lease is picked up again after a restart.
- **The job is one ffmpeg run:**
  - decode once, with the decoder's threads limited;
  - `split` into:
    - **headset copy:** at most 2048² pixels per eye, long side at most 4096, even sizes. This is today's `vr2k_size` rule (`server/media.py:479-488`) with the long-side cap of `server/media.py:47`. So the Q360 becomes 2048×4096 and 8K SBS becomes 4096×2048. Geometry unchanged, square pixels, x264 ~12 Mbps cap.
    - **2D copy:** for stereo, the left eye picked per `eye_order`, mono, about 1080p, x264 ~3 Mbps cap;
    - **poster:** one frame.
  - MV-HEVC: both views are stacked SBS in the headset copy.
  - The outputs go to R2 and are recorded in `posts.media_files`, with their size and bitrate.
  - The post then switches from `processing` to `published`.
- **Claim order:** new posts first, backfill last.
- **If a job is killed** for memory, it is retried. After 3 tries the post is marked failed, and the owner is told to upload again. The app is unaffected.

### 4. Player
Files: `ui/assets/webxr_vr.js`, `ui/assets/reels.html`, `ui/assets/vr_ui_canvas.js`.

- **Geometry from labels through mesh UVs, as DeoVR does with its fisheye meshes (my call).** Each eye mesh's UVs are computed for:
  - equirect (as today);
  - fisheye (equidistant model, fov, circle per eye);
  - back-to-back 360: two lens meshes, alpha-blended across the overlap so there is no hard seam;
  - EAC cubemap.
- **Other labels:**
  - eye swap: exchange the eye offsets;
  - tilt: rotate the eye meshes by pitch and roll;
  - pixel aspect: scale flat screens.
- The same mesh builder serves the 2D LOOK AROUND canvas. Plain 2D shows the 2D copy's frame as it is.
- **Source choice** (`playbackFor`):
  - headset, original decodable (codec and size checked with `canPlayType` / `mediaCapabilities`), and measured link ≥ about 1.5× the original's bitrate: the original;
  - else the headset copy;
  - 2D: the 2D copy;
  - any media error: the next candidate, automatically. This replaces the HEVC dead-end message.
- **Prefetch.** For the next 2 reels, fetch only the opening bytes of the file the device will play (Range), not whole blobs. The link meter is fed from these fetches.

### 5. Existing posts
- **Backfill.** Mark every published video post "copies pending"; the worker builds copies from the current master.
- Labels stay neutral for these posts, because their geometry is already baked.
- Old fields (`-mono`, `-preview`, `-2k`) are still served until the backfill finishes. After that, the old generators and fallbacks are removed (my call).

### 6. Rollout order (my call)
Each step ships green on SIT before the next.

1. Player geometry from labels, plus label storage. The server still bakes, so labels stay neutral.
2. Worker container and copies, plus the new source choice and fallback.
3. Stop the server-side geometry encodes, refuse two-lens raw files, and backfill.
4. Prefetch changes; remove the old generators.

## Left to the builder
- Exact encoder flags and bitrates, tuned so the job's measured peak stays under the limit with a margin.
- Mesh density and the blend math.
- Label storage shape (columns or JSON) and the Alembic migration.
- Lease timing, and polling versus `LISTEN/NOTIFY`.
- The prefetch mechanism and the exact link threshold.
- Grid clip: whether the grid plays the 2D copy or a third tiny output.
- Copy file names and keys in `media_files`.

## Critical files
- **Server:**
  - `server/routers/video.py`, `server/routers/image.py`, `server/routers/uploads.py` (publish, derived pool);
  - `server/stage_convert.py`, `server/fisheye.py`, `server/media.py`, `server/mvhevc.py`;
  - `server/social/models.py` + Alembic;
  - `server/social/services.py:587-616` and `server/routers/reels.py:1578-1646` (URLs served);
  - new `server/media_worker.py`.
- **Deploy:** `compose.yaml`, `deploy/compose.sit.yaml`, `deploy/entrypoint.sh`, `docs/sit-runbook.md`.
- **Player:** `ui/assets/webxr_vr.js` (eye meshes about line 7660-8045), `ui/assets/reels.html` (`playbackFor` about line 3099, link meter about 3021, preload about 7014, error message about 6907).
- **Upload UI:** `web/src/components/upload/mediaItems.js` (pairing, which now refuses), `MediaDialog.jsx` (the fisheye toggle goes), `VrViewPicker.jsx`.

## Verification
- **Unit tests** (`make test`, with `PYTHON_DOTENV_DISABLED=1` in worktrees):
  - the job's command builder for each format: flat, SBS, TB, half, swapped, fisheye 180 SBS/TB, back-to-back 360, EAC, MV-HEVC, VC-1, no audio;
  - label extraction;
  - two-lens refusal messages;
  - lease, claim and retry;
  - the source-choice logic.
- **Memory:** run the job in the prod image under `docker run --memory <limit>` on the samples (Q360 3840×7680, 8K SBS, 5.7K 360, MV-HEVC, X2 photo). Peak RSS must stay under the limit with a margin; record the times.
- **SIT live:**
  - upload the sample set; each upload replies fast, and app memory stays flat while the worker builds the copies;
  - Quest via adb/CDP: every format renders right from the original and from the copy (geometry, eye order, tilt);
  - phone and desktop 2D;
  - a browser without HEVC falls back automatically;
  - the new post stays hidden ("Getting ready…" for the owner only) and appears once its copies exist;
  - shrink the worker limit to force an OOM: the app is unaffected, and after 3 tries the owner sees "Couldn't prepare this video".
