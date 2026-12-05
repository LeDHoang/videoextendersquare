# Worker Copies and Labels (Rollout Steps 2 + 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Uploads and publishes run no encodes; one capped worker job per video writes a headset copy, a 2D copy, a grid clip and a poster; geometry comes from labels; raw two-lens files are refused; existing videos are backfilled.

**Architecture:** A new `media-worker` compose service (same image, `SX_ROLE=media-worker`) claims posts whose `copies_state` is `pending` (Postgres lease, `FOR UPDATE SKIP LOCKED`) and runs one ffmpeg command per post. The copies use today's sibling names (`-2k.mp4`, `-mono.mp4`, `-explore.mp4`, `-poster.jpg`), so the existing serving code mostly carries on. The upload path keeps only remuxes. Detection results become labels (`posts.geometry`, step 1), stored with the staged upload and applied at publish. The player picks the original or the headset copy per device and falls back on any media error.

**Tech Stack:** FastAPI, SQLAlchemy + Alembic (`migrations/versions/`), Postgres 16, ffmpeg 7.1 (x264), Docker Compose, vanilla JS player (`ui/assets/reels.html`), React upload UI (`web/src`).

**Spec:** `docs/superpowers/specs/2026-12-05-media-pipeline-rethink-design.md` (§1 labels, §2 upload/publish, §3 worker, §4 source choice, §5 backfill; rollout steps 2 and 3). Step 1 (labels + player geometry) is merged: `server/social/geometry.py`, `ui/assets/vr_lens.js`.

## Global Constraints

- No ffmpeg encode in the `app` or `app-read` process on the upload, publish or playback path, including a "just this once" fallback. Render (extend/upscale/MAKE 3D) and caption paths are out of scope and stay as they are.
- Copies are H.264 High, yuv420p, `+faststart`, AAC.
- Headset copy: at most 2048² px per eye (`server/media.py` `vr2k_size`), long side at most 4096, even sizes, square pixels, geometry unchanged, x264 `-maxrate 12M -bufsize 24M`.
- 2D copy: one eye (the left, per the effective eye order), mono, about 1080p, x264 `-maxrate 3M -bufsize 6M`.
- A copy never changes geometry. The only exceptions: the 2D copy is one eye (mono), MV-HEVC views become SBS, and copies have square pixels.
- Worker limits: prod `mem_limit: 2g`, `cpus: 2`; SIT override `mem_limit: 1280m`, `oom_score_adj: 1000`.
- New video posts stay `processing` (owner-only) until their copies and poster exist. The owner sees "Getting ready…". After 3 failed tries the post is `failed`, and the owner sees "Couldn't prepare this video. Upload it again."
- New posts are claimed before backfill posts. Existing posts stay live during the backfill, and their labels stay neutral.
- Raw two-lens files are detected two ways, both needing no decode: (a) a picked or uploaded pair named `<name>_00_<n>.insv` + `<name>_10_<n>.insv` (the `LENS_FILE` pattern in `server/stage_convert.py` and `web/src/components/upload/mediaItems.js`); (b) one `.insv` whose ffprobe lists two video tracks of the same size (`stage_convert._video_tracks`).
- Refusal text, used verbatim on server and client: "This is a raw camera file with one video per lens. Export it as a 360° MP4 from the camera's own app or editing software, then upload that file."
- Python tests in a worktree: `PYTHON_DOTENV_DISABLED=1`. Web tests: `node --test web/tests/*.test.js` (about 150 s) and `npx vitest run` in `web/`.
- Never push `main`. A push to `dev` deploys SIT; check that no user uploads are in flight first.

## Review Focus

1. A `pixel_aspect` post playing its square-pixel headset copy must show the same screen shape as with the original, with no double stretch (test in Task 6).
2. A worker killed mid-job (OOM, deploy) retries the job, counts the attempt, and leaves no `.part` files or posts stuck in `processing` (test in Task 3).
3. A detected fisheye or EAC upload that the uploader posts as flat: the stage's lens label is dropped silently and publish succeeds (test in Task 4).
4. A rotated phone video (rotation metadata) gets upright copies sized from display dimensions (test in Task 1).
5. A post deleted while its job runs stays deleted, and the worker records nothing on it (test in Task 3).

---

### Task 1: One-pass copy command

**Files:**
- Create: `server/media_copies.py`
- Modify: `server/social/geometry.py` (add `effective_eye_order`)
- Test: `tests/test_media_copies.py`, `tests/test_post_geometry.py`

**Interfaces:**
- Consumes: `server.media` helpers `vr2k_path`, `mono_sibling_path`, `explore_preview_path`, `explore_poster_path`, `vr2k_size`, `left_eye_crop`, `_tile_filter` (size rules only), `_silent_audio_args`; `server.mvhevc.FILTER`.
- Produces:
  - `effective_eye_order(geometry: dict | None, projection: str, layout: str) -> Literal["lr", "rl"]`. Mirrors `VRLens.labels().eyeOrder`: the label's `eye_order` (default `"lr"`), inverted when `lens.kind == "fisheye"` and `lens.arrangement == "sbs"`.
  - `CopySource` (dataclass): `src: Path, width: int, height: int` (display size, rotation applied), `sar: Fraction, duration: float, has_audio: bool, layout: str, projection: str, half: bool | None, geometry: dict | None, mvhevc: bool`.
  - `copy_paths(src: Path) -> dict[str, Path]` with keys `headset` (`-2k.mp4`), `flat` (`-mono.mp4`), `grid` (`-explore.mp4`), `poster` (`-poster.jpg`).
  - `copies_command(s: CopySource, parts: dict[str, Path]) -> list[str]`: one ffmpeg invocation with `-threads 2` on input and encoders and `-filter_threads 1`. The filter is `split=3`: headset, 2D, and the grid clip plus poster taken from the 2D branch. It writes to the given `.part` paths.

- [ ] **Step 1: Write the failing tests** in `tests/test_media_copies.py`. Each test builds a `CopySource` and asserts on the joined command string.
  - `test_sbs_8k_headset_is_4096x2048_and_2d_is_left_half_1080`: 7680×3840 sbs → `scale=4096:2048`; 2D chain has `crop=iw/2:ih:0:0` and height 1080; `-maxrate 12M` and `-maxrate 3M` present; `libx264`, `-profile:v high`, `+faststart`.
  - `test_q360_tb_headset_is_2048x4096`: 3840×7680 tb → `scale=2048:4096`.
  - `test_rl_eye_order_takes_right_half_for_2d`: `geometry={"eye_order": "rl"}`, sbs → crop x offset `iw/2`.
  - `test_fisheye_sbs_inverts_eye_for_2d`: `geometry={"lens": {"kind": "fisheye", "arrangement": "sbs"}}`, no `eye_order` → 2D takes the right circle (offset `iw/2`).
  - `test_mono_360_keeps_whole_frame`: b2b or EAC mono → no crop; headset `scale` keeps the aspect.
  - `test_non_square_pixels_scale_to_display_width`: 1440×1080 with `sar=4/3` → headset and 2D sizes computed from 1920×1080, plus `setsar=1`.
  - `test_rotated_phone_video_uses_display_dims`: `width=1080, height=1920` (display) → portrait sizes; no `transpose` in the filter (ffmpeg autorotates).
  - `test_no_audio_adds_silent_track`: `has_audio=False` → the `_silent_audio_args` input is present and AAC is mapped to headset and 2D outputs.
  - `test_mvhevc_stacks_views_sbs`: `mvhevc=True` → `mvhevc.FILTER` feeds the split, and the headset output is SBS-sized.
  - `test_grid_and_poster_come_from_2d_branch`: grid output muted, height 720; poster `-frames:v 1`.
  - In `tests/test_post_geometry.py`, add `test_effective_eye_order`: `None` → `"lr"`; `{"eye_order":"rl"}` → `"rl"`; fisheye sbs → `"rl"`; fisheye sbs + `rl` → `"lr"`; fisheye tb → `"lr"`.

- [ ] **Step 2: Run the tests to verify they fail**
  Run: `PYTHON_DOTENV_DISABLED=1 pytest tests/test_media_copies.py tests/test_post_geometry.py -q`
  Expected: FAIL (module missing).

- [ ] **Step 3: Implement** `effective_eye_order`, `CopySource`, `copy_paths` and `copies_command`.
  - Headset size: `vr2k_size` on the display size, then scale both sides down so the long side is at most 4096; even sizes.
  - 2D size: the eye's shown shape, short side 1080 (never upscale).
  - `half`: the 2D eye is stretched to its full shape, as `left_eye_crop` / `make_left_eye_rendition` do today.

- [ ] **Step 4: Run the tests to verify they pass** (same command; PASS).

- [ ] **Step 5: Commit** `feat(media): one-pass copy command for the media worker`

### Task 2: Copy state, claim and backfill

**Files:**
- Modify: `server/social/models.py` (`Post`)
- Create: `migrations/versions/20261206_0033_post_copies.py`
- Modify: `EXPECTED_SCHEMA_REVISION` (same place step 1 bumped it)
- Create: `server/copy_queue.py`
- Test: `tests/test_copy_queue.py`, `tests/test_migration_post_copies.py`

**Interfaces:**
- Produces:
  - `Post.copies_state: str | None` (`"pending" | "ready" | "failed"`), `Post.copies_attempts: int` (default 0), `Post.copies_claimed_at: datetime | None`.
  - `MAX_ATTEMPTS = 3`, `LEASE_S = 7200`.
  - `claim_next(db, now: datetime) -> Post | None`: picks a row with `copies_state == "pending"`, `deleted_at IS NULL`, `media_type == "video"`, and `copies_claimed_at` NULL or older than `LEASE_S`. Order: `status == "processing"` first, then `created_at` newest. Uses `with_for_update(skip_locked=True)`. It sets `copies_claimed_at = now` and increments `copies_attempts`. A row already at `MAX_ATTEMPTS` is failed via `fail()` and skipped. The caller commits.
  - `finish(db, post: Post) -> None`: `copies_state = "ready"`, `copies_claimed_at = None`; a `processing` post becomes `published`.
  - `release(db, post: Post) -> None`: clears the claim and keeps the state `pending`. When `copies_attempts >= MAX_ATTEMPTS` it calls `fail()` instead.
  - `fail(db, post: Post) -> None`: `copies_state = "failed"`; a `processing` post becomes `failed`; a published (backfill) post stays published.
  - `release_stale_claims(db) -> int`: clears every claim. The worker calls it at start; there is one worker.

- [ ] **Step 1: Write the failing tests**
  - `test_new_processing_post_is_claimed_before_backfill`
  - `test_claim_sets_lease_and_counts_attempt`
  - `test_expired_lease_is_claimed_again`
  - `test_third_failed_release_fails_processing_post` (status `failed`, state `failed`)
  - `test_failed_backfill_post_stays_published`
  - `test_deleted_post_is_never_claimed`
  - `test_finish_publishes_processing_post`
  - In `test_migration_post_copies.py`: `test_upgrade_marks_live_videos_pending`. After upgrade, live published and processing video posts have state `pending` and attempts 0; images and deleted posts have NULL. Downgrade drops the columns.

- [ ] **Step 2: Run the tests to verify they fail.** Run: `PYTHON_DOTENV_DISABLED=1 pytest tests/test_copy_queue.py tests/test_migration_post_copies.py -q`

- [ ] **Step 3: Implement** the columns, the migration (add the columns, then one `UPDATE … SET copies_state='pending' WHERE media_type='video' AND deleted_at IS NULL AND status IN ('published','processing')`), the schema revision bump and `server/copy_queue.py`.

- [ ] **Step 4: Run the tests to verify they pass.** Then run `PYTHON_DOTENV_DISABLED=1 make test-py` (or the repo's pytest target) to catch schema-revision fallout.

- [ ] **Step 5: Commit** `feat(media): copy state on posts, lease claim, backfill marks live videos pending`

### Task 3: Worker loop and container

**Files:**
- Create: `server/media_worker.py`
- Modify: `compose.yaml` (new `media-worker` service), `deploy/compose.sit.yaml`, `deploy/entrypoint.sh`, `docs/sit-runbook.md` (one paragraph: what the worker is, how to read its logs, how to requeue a post)
- Test: `tests/test_media_worker.py`

**Interfaces:**
- Consumes: Task 1 `CopySource`, `copy_paths`, `copies_command`; Task 2 `claim_next`, `finish`, `release`, `release_stale_claims`; `media_store.fetch_local`, `media_store.commit`, `media_store.drop_local`; `services.rerecord_media_files`; `mvhevc.spatial_probe`.
- Produces:
  - `run_once(now: datetime | None = None) -> str | None`: returns the post id it worked on, or None when idle.
  - `main() -> None`: calls `release_stale_claims`, then loops `run_once` and sleeps 5 s when idle. It exits cleanly on SIGTERM and lets a running job finish within the stop grace.
- One job:
  1. Claim and commit.
  2. Re-read the row; skip it if it is deleted.
  3. Fetch the master locally if it lives only in R2.
  4. Probe it into a `CopySource`.
  5. Run `copies_command` with `subprocess.run(timeout=6600)` into `.part` files.
  6. On success: `media_store.commit` each part, `rerecord_media_files`, then `finish` — unless the post was deleted meanwhile, in which case delete the parts and the committed copies.
  7. On any failure: delete the parts and `release`.
  8. Drop the local master and copies when R2 is enabled.

- [ ] **Step 1: Write the failing tests.** They use real ffmpeg on a 2 s `testsrc2` clip in `tmp_path`, as `tests/test_fisheye.py` does, and the DB fixture `tests/test_publish_background.py` uses.
  - `test_run_once_writes_four_copies_and_publishes`: files exist, `media_files` lists them, status `published`, state `ready`.
  - `test_failed_ffmpeg_releases_and_leaves_no_part_files` (patch `copies_command` to a failing command).
  - `test_three_failures_fail_the_post`
  - `test_deleted_during_job_is_not_recorded`: mark the post deleted from inside the patched command; afterwards no `media_files` entry and no copy files.
  - `test_r2_only_master_is_fetched` (patch `media_store.fetch_local`; assert it was called when the local file is missing)
  - `test_stale_claims_released_at_start`

- [ ] **Step 2: Run the tests to verify they fail.** Run: `PYTHON_DOTENV_DISABLED=1 pytest tests/test_media_worker.py -q`

- [ ] **Step 3: Implement** `server/media_worker.py` (`python -m server.media_worker` runs `main()`). Then the deploy files:
  - **Compose:** add `media-worker` next to `app-read`: `image: echo-app:latest`, `init: true`, same `env_file`/`DATABASE_URL`, `SX_ROLE: media-worker`, volumes `data` and `output` read-write, `depends_on: app: service_healthy`, `cpus: 2`, `mem_limit: 2g`, `stop_grace_period: 60s`, default logging.
  - **SIT override:** `media-worker: {oom_score_adj: 1000, mem_limit: 1280m}`.
  - **Entrypoint:** a `media-worker` branch before the migration block runs `exec python -m server.media_worker`, with no uvicorn and no migrations.

- [ ] **Step 4: Run the tests to verify they pass.** Then `docker compose config -q` and `docker compose -f compose.yaml -f deploy/compose.sit.yaml config -q` (both exit 0).

- [ ] **Step 5: Commit** `feat(media): media-worker container builds copies off the app`

### Task 4: Upload and publish: labels instead of encodes; refuse raw lens files

**Files:**
- Modify:
  - `server/routers/video.py` (`_finish_upload`)
  - `server/stage_convert.py` (`convert_video`, `convert_still` leveling)
  - `server/routers/uploads.py` (`PublishRequest`, `_publish_upload`, `requeue_missing_derived`, fisheye queue)
  - `server/routers/image.py` (photo staging labels)
  - `server/upload_work.py` / `STAGED_UPLOADS` entry (carry labels)
- Create: `server/stage_labels.py`
- Test: `tests/test_stage_labels.py`; update `tests/test_stage_convert.py`, `tests/test_fisheye.py`, `tests/test_publish_background.py`, `tests/test_mvhevc.py`

**Interfaces:**
- Consumes: step 1 `normalize_geometry`, `check_geometry`, `GeometryError`; `pipeline.stereo_detect.probe_metadata`, `fisheye_verdict`; `fisheye.frame_circle`, `fit_fov`, `circles_on_top`; `insta360.gravity_up`, `level_angles`; `stage_convert.pixel_aspect`, `_tilt`.
- Produces:
  - `detect_labels(path: str, meta: dict, stereo: dict, projection: str, fisheye: bool, kind: str) -> dict`. Returns `{}` or a raw label dict:
    - `eye_order: "rl"` when `meta["swapped"]`;
    - `lens: {"kind": "eac"}` when `meta["cubemap"]`;
    - `pixel_aspect` when not 1;
    - a fisheye lens with `fov`, `circle`, `arrangement`, `top` when `fisheye`;
    - `tilt` from Insta360 gravity or GPano.
  - Stage meta and the `STAGED_UPLOADS` entry carry `geometry: dict` (the detected labels).
  - `PublishRequest.eye_order: Literal["lr", "rl"] | None = None`. The existing `fisheye: bool` now means "keep the detected lens label".
  - `REFUSE_LENS_FILES`: the refusal text from Global Constraints.
- Publish labels:
  1. Start from the stage labels.
  2. Drop `lens` unless `req.fisheye`, or the stage lens is EAC.
  3. Apply `req.eye_order` if given.
  4. Run `normalize_geometry`.
  5. Run `check_geometry` against the chosen projection and layout. If the result came only from detection, drop the failing part silently (the lens first, then tilt). If `req.fisheye` asked for the lens, answer 422 with the `GeometryError` message.

- [ ] **Step 1: Write the failing tests**
  - `test_swapped_file_gets_rl_label_and_is_not_reencoded` (staged path and size unchanged)
  - `test_cubemap_gets_eac_label_and_keeps_3x2_frame`
  - `test_non_square_pixels_get_pixel_aspect_label`
  - `test_fisheye_verdict_gets_lens_label_with_fov_and_circle`
  - `test_insv_gravity_becomes_tilt_label`
  - `test_tilted_gpano_photo_gets_tilt_label_not_leveled`
  - `test_lens_pair_upload_is_refused_with_export_message` (400, exact text)
  - `test_two_track_insv_is_refused_with_export_message`
  - `test_unplayable_codec_is_staged_as_is` (VC-1 sample; no re-encode)
  - `test_mvhevc_upload_proposes_sbs_without_an_sbs_copy` (the probe sets the stereo proposal; no `-sbs.mp4` written)
  - `test_publish_video_is_processing_and_queues_no_encode`: post `processing`, `copies_state` `pending`, `_derived_pool` untouched, captions still queued.
  - `test_publish_applies_stage_labels_and_eye_order_override`
  - `test_detected_lens_dropped_when_posted_flat` (Review Focus 3)
  - `test_requested_fisheye_that_does_not_fit_is_422`
  - `test_fisheye_photo_publish_stores_label_not_converted`
  - `test_video_layout_edit_requeues_copies_without_encoding`: the owner view edit (`server/routers/social.py`, today `queue_missing_derived(force=True)`) changes `stereo_layout`. Afterwards `copies_state` is `pending`, `copies_attempts` is 0 and no derived job is queued. A labels-only PATCH leaves `copies_state` alone.

- [ ] **Step 2: Run the tests to verify they fail.** Run: `PYTHON_DOTENV_DISABLED=1 pytest tests/test_stage_labels.py tests/test_stage_convert.py tests/test_publish_background.py -q`

- [ ] **Step 3: Implement**
  - **Removals:** in `_finish_upload`, remove the `join_lens_pair` call (refuse instead), `fix_video` (labels instead) and `mvhevc.stage_as_sbs` (probe only).
  - **`convert_video`:** remux only. Refuse a 2-track `.insv`. An unplayable codec keeps the staged file in its own container.
  - **Publish:**
    - Videos never call `_queue_derived_assets` or `_queue_fisheye`.
    - A new video post is `status="processing"`, `copies_state="pending"`.
    - Captions keep their current submission.
    - Photos: no `fisheye.convert_image`; the label is stored instead.
  - **`requeue_missing_derived`:** drop its video and fisheye branches; the worker owns videos.
  - **Video view edits:** they set `copies_state="pending"` and `copies_attempts=0` instead of calling `queue_missing_derived`.
  - Leave `fix_video`, `join_lens_pair`, `fisheye.convert*` and the `make_*` generators in place for the render paths and step 4; remove only their upload and publish calls.

- [ ] **Step 4: Run the tests to verify they pass**, then the whole Python suite.

- [ ] **Step 5: Commit** `feat(upload): labels instead of geometry encodes; refuse raw two-lens files`

### Task 5: Upload dialog and owner status

**Files:**
- Modify:
  - `web/src/components/upload/mediaItems.js` (`pairLensFiles` → refusal; `publishBody` sends `eye_order`)
  - `web/src/components/upload/MediaDialog.jsx` (Lens toggle copy; Eye order control)
  - `web/src/pages/UploadPage.jsx` (show the refusal)
  - `web/src/pages/ProfilePage.jsx:570-575` (status text)
- Test: `web/src/components/upload/mediaItems.test.js`, `web/src/components/upload/MediaDialog.test.jsx`, `web/src/pages/ProfilePage.test.jsx`

**Interfaces:**
- Consumes: stage meta `geometry` (Task 4); `PublishRequest.eye_order`, `fisheye`.
- Produces: `pairLensFiles(files) -> { pairs, refused: File[] }`. Every `_00_`/`_10_` `.insv` goes to `refused`, and nothing uploads.

- [ ] **Step 1: Write the failing tests**
  - `lens files are refused with the export message` (UploadPage shows the exact text; no `sendFile` call)
  - `publishBody sends eye_order only for stereo posts` (`'rl'` after toggling; omitted for mono)
  - `eye order starts from the detected label` (`meta.geometry.eye_order === 'rl'` → toggle starts on "Right first")
  - `fisheye toggle copy says shown, not converted`: replace the 3 strings at `MediaDialog.jsx:26-28`. "Posted as 180° 3D once converted." → "Shown as 180° 3D." "Posted as 180° once converted; the lens is taken as 180°." → "Shown as 180°." The 360 one → "Shown as 360°."
  - `processing post shows Getting ready…` and `failed post shows Couldn't prepare this video. Upload it again.`

- [ ] **Step 2: Run the tests to verify they fail.** Run (in `web/`): `npx vitest run src/components/upload src/pages/ProfilePage.test.jsx`

- [ ] **Step 3: Implement.**
  - The Eye order control is a two-option toggle ("Left first" / "Right first"), shown only when the chosen layout is `sbs` or `tb`.
  - It sits next to the existing 3D/eyes choice and uses the existing toggle component.
  - It has no effect on mono.

- [ ] **Step 4: Run the tests to verify they pass**, then the full `npx vitest run`.

- [ ] **Step 5: Commit** `feat(upload): eye order control, lens label copy, refuse lens pairs, ready/failed status`

### Task 6: Player source choice and fallback

**Files:**
- Modify:
  - `server/routers/reels.py:1575-1660` (entry fields: `master_mbps`, `master_codec`, mono `display_url`, h264 mode)
  - the feed builder in `server/social/services.py`, if it builds reel entries too
  - `server/media.py` `local_media_files` (record `codec: "mvhevc"` for multilayer masters via `mvhevc.spatial_probe`)
  - `ui/assets/reels.html` `<reels-stereo>` (`wantsVr2k`, `playbackFor`) and `<reels-stereo-sync>` (`handleVr2kFailure` → `handleSourceFailure`); the media error branch near line 6930
- Test: `web/tests/reels-stereo.test.js`, `tests/test_reels_entries.py` (create if absent; otherwise extend the existing reels entry test)

**Interfaces:**
- Produces:
  - Entry `master_mbps: float | None` (`size_bytes * 8 / duration / 1e6`, from `media_files` and the post duration).
  - Entry `master_codec: str | None` (`SM.video_codec`; `"mvhevc"` when multilayer).
  - Mono entry `display_url` = the `-mono.mp4` 2D copy when recorded.
  - h264 mode falls back to `-mono.mp4` when the master is not h264 and no `-preview.mp4` exists.
  - JS `masterPlayable(entry) -> boolean`: h264 → true; hevc → `canPlayHevc()`; av1/vp9 → `canPlayType`; mvhevc or unknown → false.
  - JS `wantsVr2k(entry, item)`: presenting, `vr2k_url` present, and any of:
    - `item.masterFailed`;
    - `!masterPlayable(entry)`;
    - link measured and `vrLinkMbps() < 1.5 * entry.master_mbps`;
    - `entry.master_mbps == null` and `linkIsSlow()` (today's rule).
  - JS `handleSourceFailure(item) -> boolean`: called on any media error. It returns true when it can move to the next source.
    - VR: master → headset copy (`item.masterFailed = true`).
    - 2D: `display_url`/`url` copy → master (`item.copyFailed = true`, `playbackFor` then skips the copy).
    - It returns false when nothing is left; only then is the existing error overlay shown. The "PLAYS EVERYWHERE" dead-end text goes when a copy exists.

- [ ] **Step 1: Write the failing tests**
  - JS (`web/tests/reels-stereo.test.js`, existing vm harness):
    - `headset plays master when decodable and link is 1.5x its bitrate`
    - `headset plays copy when link is under 1.5x master bitrate`
    - `headset plays copy when master codec is not decodable (mvhevc, vc1)`
    - `media error on master in VR moves to the headset copy`
    - `media error on the 2D copy moves to the master`
    - `no overlay while a fallback remains`
    - `pixel_aspect post on the square-pixel copy keeps the master's screen shape` (Review Focus 1: `resolveScreenAspect`/`intrinsicEyeAspect` give the same aspect for `videoWidth/videoHeight` of master 1440×1080 with `pixel_aspect` 1.333 and of copy 1920×1080. If the step-1 code multiplies the copy's intrinsic size by `pixel_aspect`, fix it to use the post's stored size.)
  - Python:
    - `test_entry_has_master_mbps_and_codec`
    - `test_mono_entry_display_url_is_2d_copy`
    - `test_h264_mode_falls_back_to_2d_copy`
    - `test_multilayer_master_codec_is_mvhevc`
    - `test_explore_preview_route_never_encodes_video`: `POST /api/reels/explore-preview` (`server/routers/reels.py:2810`) for a video with no `-explore.mp4` returns the existing "not ready" reply and starts no ffmpeg. The worker owns grid clips; image tiles keep today's behavior.

- [ ] **Step 2: Run the tests to verify they fail.** Run: `node --test web/tests/reels-stereo.test.js` and `PYTHON_DOTENV_DISABLED=1 pytest tests/test_reels_entries.py -q`

- [ ] **Step 3: Implement.** Keep `wantsVr2kIn2d` as it is (old HEVC `-2k` files until the backfill replaces them).

- [ ] **Step 4: Run the tests to verify they pass**, then the full web suite and the Python suite.

- [ ] **Step 5: Commit** `feat(player): pick master or headset copy per device, fall back on any media error`

### Task 7: Memory check and live SIT check

**Files:** none committed, except a results note appended to `docs/sit-runbook.md` (worker limits and the measured peaks).

- [ ] **Step 1: Memory under the limit.** Build the prod image. Run the worker command on each sample with `docker run --rm --memory 1280m --cpus 2`, reading the peak from the container's `memory.peak`. Samples:
  - Q360 3840×7680 TB;
  - 8K SBS;
  - 5.7K 360;
  - MV-HEVC;
  - a 4K mono phone clip.
  
  Expected: every run exits 0, with peak ≤ 1.0 GB (≥ 20% margin). Record the peaks and times in the runbook. If a sample goes over, lower the decoder/encoder threads in `copies_command` before moving on.
- [ ] **Step 2: Upload detection peak.** Measure the app's RSS while staging the Q360 sample (the frame grab was 1.08 GB before). If the peak is over 400 MB, report it to the user and stop: the spec moves detection into the worker in that case.
- [ ] **Step 3: Deploy.** Push `HEAD:dev` only when no SIT uploads are in flight. Wait for CI and the SIT deploy. Then `docker ps` (as `echosit`) shows `media-worker` running.
- [ ] **Step 4: Live checks on SIT.** Use the Quest over adb/CDP and the scratchpad scripts `qupload.cjs`, `qapi.cjs`, `qvr.cjs`, `qlook.cjs` from the step-1 check.
  1. Upload synthetic fisheye SBS, b2b 360, EAC, swapped SBS, squeezed, rotated phone and no-audio clips. Each reply comes back fast, and the app's memory stays flat while the worker runs.
  2. The owner sees "Getting ready…" until the copies land, then the post appears.
  3. In VR each post shows the right geometry from the original, and again with the copy forced (an `item.masterFailed` set by CDP).
  4. 2D plays the `-mono.mp4` copy.
  5. A `_00_`/`_10_` pair is refused with the exact text.
- [ ] **Step 5: OOM drill.** On SIT, set the worker `mem_limit` to 300m and restart only `media-worker`. Upload one clip. The app stays healthy; after 3 tries the owner sees "Couldn't prepare this video. Upload it again." Restore the limit.
- [ ] **Step 6: Backfill.** Watch `copies_state` drain to `ready` for the existing SIT videos. Spot-check one older post in VR and 2D.
- [ ] **Step 7: Clean up.** Delete the test posts; report results with screenshots.
