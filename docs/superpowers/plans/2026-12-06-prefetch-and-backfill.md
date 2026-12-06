# Prefetch, Generator Cleanup and Backfill Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish rollout step 4 of the media pipeline rethink: the player fetches only the opening bytes of the next two reels, the old generators nothing calls are deleted, and the backfill of existing prod posts is ready to run and watch after promotion.

**Architecture:** Part A ships on `dev` now. The player's hidden `<video preload="auto">` warm-up is replaced by `Range` fetches of the first 2 MiB of the next two reels; the bytes land in the browser's HTTP cache, which the `<video>` reuses, and each fetch feeds the link meter. Generators with no live caller are deleted. The backfill itself already exists (migration `20261206_0033` marks every live video `pending`, the worker drains new posts first); this plan adds path tests for legacy layouts, a read-only preflight script and the runbook. Part B removes the legacy `-preview.mp4` readers on a held branch, merged to `dev` only after prod's backfill has drained, because prod's posts play through those readers until their copies exist.

**Tech Stack:** Vanilla JS in `ui/assets/reels.html` (tests: `node --test web/tests/*.test.js`, vm-extracted marker blocks), Python 3.12 / FastAPI / SQLAlchemy (pytest), ffmpeg, Cloudflare R2.

**Spec:** `docs/superpowers/specs/2026-12-05-media-pipeline-rethink-design.md` (§4 Prefetch, §5 Existing posts, §6 step 4).

## Global Constraints

- Prefetch: "For the next 2 reels, fetch only the opening bytes of the file the device will play (Range), not whole blobs. The link meter is fed from these fetches." (spec §4)
- "Old fields (`-mono`, `-preview`, `-2k`) are still served until the backfill finishes. After that, the old generators and fallbacks are removed." (spec §5)
- Anti-goal: "Existing posts that break or lose playback during the switch."
- Anti-goal: "Any encode left in the app process on the upload, publish or playback path."
- Every reel switch cancels pending warm-ups (existing invariant, `web/tests/reels-preload.test.js`).
- New player code inside the `// <reels-preload>` markers so the node tests can drive it.
- Worktree tests: `PYTHON_DOTENV_DISABLED=1 .venv/bin/python -m pytest -q -n auto tests` and `cd web && npm test`.
- No prod change without the user's yes; promotion to `main` is the user's call.

## Measured before planning (Quest 3, SIT CDN)

- `Range: bytes=0-2097151` on `sit-media.echomultiverse.com` returns 206 with CORS allowed and `cache-control: public, max-age=86400`.
- After that fetch, a fresh `<video>` of the same URL loaded with `fromDiskCache: true` and played in 72 ms; the same kind of file with no prefetch took 1014 ms.
- Time to first byte of a CDN miss was about 3.2 s; the body took about 0.65 s. The meter must time from first byte.
- Prod: 103 live videos, 50.9 min in all, longest 180 s; 34 outside `uploads/` (9 under `FAL Playground test 4K/`, 3 at the output root).

## Review Focus

1. A server or CDN that ignores `Range` and answers 200 with the whole file: the prefetch must stop, not download the reel. (Task 1 test `a 200 answer is cancelled, not read`.)
2. Entering or leaving VR changes which file the next reel plays (2D copy, master, headset copy): the next reel must be prefetched again for the new file. (Task 1 test `a changed next-reel file is prefetched again`.)
3. Flicking through reels quickly: no pile-up of background transfers. (Task 1 test `a switch aborts prefetches still in flight`.)
4. A 2D viewer on a measured slow link must keep the 3 Mbps 2D copy, not take the ~12 Mbps headset copy, now that the meter is fed for everyone. (Task 2.)
5. A backfill post at the output root or in a folder with spaces must get its copies, stored at keys beside its master. (Task 3.)

---

## Part A — on `dev` now

### Task 1: Prefetch the opening bytes of the next two reels

**Files:**
- Modify: `ui/assets/reels.html` (`// <reels-preload>` block ~6639-6710; `preloadVideo` element ~2369, `clearPreloadVideo` ~3749-3760 and its callers; the re-warm check ~4154; `noteSwitchStart` ~6745)
- Test: `web/tests/reels-preload.test.js`

**Interfaces:**
- Consumes: `noteDownload(url, bytes, ms)` and `blobFor(index, url)` (reels-stereo block), `playbackUrlFor(entry, item)`, `itemPlaybackUrl(item)`.
- Produces (inside `reels-preload`): `PREFETCH_AHEAD = 2`, `PREFETCH_BYTES = 2 * 1024 * 1024`, `prefetchOpening(url): Promise<void>`, `abortPrefetches(): void`, `wasPrefetched(url): boolean`; `preloadNext(currentIndex)` keeps its name and timing rules.

- [ ] **Step 1: Write the failing tests.** Extend `loadPreload` with a fake `fetch` (records `{url, range, signal}`; resolves a `{status, url, arrayBuffer(), body:{cancel()}}` response), `AbortController`, `performance.now()` from a scripted clock, and a `noteDownload` spy. Replace the `preloadVideo.src` assertions of the existing tests with fetch-call assertions, keeping their timing intent. New tests:

```js
test('the next two video reels prefetch their first 2 MiB once the active reel plays', ...);
// fetch urls == ['/media/b.mp4', '/media/c.mp4'], each range == 'bytes=0-2097151'
test('a prefetch feeds the link meter from first byte to last', ...);
// clock: 0 at request, 3000 at headers, 3500 at body end -> noteDownload('/media/b.mp4', 2097152, 500)
test('a 200 answer is cancelled, not read', ...);
// status 200 -> body.cancel() called, arrayBuffer not called, no noteDownload
test('a switch aborts prefetches still in flight', ...);
// preloadNext(0) playing -> preloadNext(1) -> both earlier signals .aborted === true
test('a reel already prefetched or cached as a blob is not fetched again', ...);
test('a failed or aborted prefetch is ignored', ...);
// fetch rejects (TypeError / AbortError) -> no throw, no noteDownload, url not marked prefetched
test('a changed next-reel file is prefetched again', ...);
// playbackUrlFor returns '/media/b-2k.mp4' after the first warm -> warming again fetches it
```

- [ ] **Step 2: Run** `cd web && node --test tests/reels-preload.test.js`. Expected: the new tests FAIL (`fetch` never called).

- [ ] **Step 3: Implement in the `reels-preload` block.** `warmNext(currentIndex)` walks offsets 1..`PREFETCH_AHEAD`: an unavailable or static item is skipped; an image item keeps today's image warm-up and only at offset 1; a video item calls `prefetchOpening(playbackUrlFor(item, item))` unless `blobFor(i, url)` or `wasPrefetched(url)`. `prefetchOpening` sends `Range: bytes=0-(PREFETCH_BYTES-1)` with an `AbortController` signal kept in a set; on a non-206 answer it calls `res.body.cancel()` and returns; on 206 it reads `arrayBuffer()`, calls `noteDownload(res.url || url, byteLength, end - headersAt)`, and adds the URL to the prefetched set. Every error is swallowed. `preloadNext` calls `abortPrefetches()` where it called `clearPreloadVideo()`. Remove the hidden `#preloadVideo` element, `preloadVideo`, `clearPreloadVideo` and their callers; `noteSwitchStart`'s cache flag becomes `src.startsWith('blob:') || wasPrefetched(src)`; the re-warm check at ~4154 compares against `wasPrefetched(blobFor(idx + 1, nextPlay) || nextPlay)`. The CACHE button (`preloadAllVideos`, whole blobs) stays: it is a user action, not the automatic preload.

- [ ] **Step 4: Run** `cd web && node --test tests/*.test.js`. Expected: all pass.

- [ ] **Step 5: Commit** `feat(player): prefetch the first 2 MiB of the next two reels and feed the link meter`.

### Task 2: 2D viewers keep the 2D copy on a slow link

**Files:**
- Modify: `ui/assets/reels.html` (`wantsVr2kIn2d`, reels-stereo block ~3088)
- Test: `web/tests/reels-stereo.test.js`

**Interfaces:**
- Produces: `wantsVr2kIn2d(entry, item)` returns false whenever `entry.display_url` is set.

- [ ] **Step 1: Write the failing test** `a 2D viewer on a slow link keeps the 2D copy, not the headset copy`: `loadStereo([], { hevc: true })`, three `noteDownload` samples of 10e6 bytes in 8000 ms (10 Mbps), `copied()` post → `playbackFor(post, post).url === post.display_url`; a post without `display_url` (legacy) still gets `vr2k_url`.
- [ ] **Step 2: Run** `cd web && node --test tests/reels-stereo.test.js`. Expected: FAIL (`/media/m-2k.mp4` returned).
- [ ] **Step 3: Implement:** add `!entry.display_url &&` to `wantsVr2kIn2d`; update its comment.
- [ ] **Step 4: Run** the node suite. Expected: PASS.
- [ ] **Step 5: Commit** `fix(player): a slow 2D link keeps the 2D copy`.

### Task 3: Backfill copies for legacy post paths

**Files:**
- Test: `tests/test_media_worker.py`
- Modify (only if a test fails): `server/media_worker.py`, `server/media_copies.py`, `server/media_store.py`

**Interfaces:**
- Consumes: `media_worker.run_once`, the `env` fixture, `media_store._upload` stub pattern of `test_seed_post_copies_reach_r2`.

- [ ] **Step 1: Write the tests** `test_root_level_post_gets_copies` (`media_path="clip.mp4"`, file at `output/clip.mp4`) and `test_folder_with_spaces_gets_copies` (`media_path="FAL Playground test 4K/clip.mp4"`). Each: R2 enabled with a recording `_upload`, `run_once(NOW) == "p1"`, stored keys `== sorted(f"{prefix}{name}" for name in COPIES)` with prefix `""` and `"FAL Playground test 4K/"`, `copies_state == "ready"`, and `{f"{prefix}{name}" for name in COPIES} <= set(post.media_files)`.
- [ ] **Step 2: Run** `PYTHON_DOTENV_DISABLED=1 .venv/bin/python -m pytest -q tests/test_media_worker.py`. Expected: PASS shows the worker already handles them; FAIL shows the defect to fix (systematic-debugging, then rerun).
- [ ] **Step 3: Commit** `test(worker): backfill copies for root-level and spaced folder posts` (plus the fix if one was needed).

### Task 4: Backfill preflight and runbook

**Files:**
- Create: `scripts/backfill_preflight.py`
- Test: `tests/test_backfill_preflight.py`
- Modify: `docs/sit-runbook.md` (media worker section ~281), `tests/test_sit_config.py`

**Interfaces:**
- Produces: `preflight(db, output_dir: Path, stored: Callable[[str], bool]) -> dict` with keys `videos`, `minutes`, `outside_uploads`, `pending`, `failed`, `unreachable` (list of `{"id", "media_path"}`); `main()` prints it and exits 1 when `unreachable` is non-empty. A master is reachable when `output_dir / media_path` is a file or `stored(media_path)` is true. `stored` in `main()` is an R2 `head_object` through `media_store.client()`, false when R2 is off. Read-only: no writes to the DB, disk or R2.

- [ ] **Step 1: Write the failing tests** `test_counts_live_videos_and_minutes`, `test_master_on_disk_or_in_r2_is_reachable`, `test_missing_master_is_listed` (sqlite session like `tests/test_media_worker.py::env`; deleted posts and images are not counted).
- [ ] **Step 2: Run** `PYTHON_DOTENV_DISABLED=1 .venv/bin/python -m pytest -q tests/test_backfill_preflight.py`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the script (load with `importlib` in the test like `tests/test_batch_vr2k.py` did).
- [ ] **Step 4: Runbook.** Add "Backfill after promotion" to `docs/sit-runbook.md`: run the preflight before promotion and fix or note unreachable masters; the progress query `SELECT copies_state, count(*) FROM posts WHERE media_type='video' AND deleted_at IS NULL GROUP BY 1;`; expected length (51 min of video at 2-11 s of work per second of video: about 2 to 9 hours); a published post whose copies fail stays published on its old files (`copies_state='failed'`); fix M1, the requeue SQL also turns a `failed` status back to `processing`: `UPDATE posts SET copies_state='pending', copies_attempts=0, copies_claimed_at=NULL, status=CASE WHEN status='failed' THEN 'processing' ELSE status END WHERE id='<id>';`; Part B merges only when `pending` is 0. Test `test_runbook_covers_the_backfill` asserts the runbook names `scripts/backfill_preflight.py` and the `CASE WHEN status='failed'` requeue.
- [ ] **Step 5: Run** both test files. Expected: PASS. **Commit** `feat(backfill): read-only preflight and runbook for the prod backfill`.

### Task 5: Delete the generators nothing calls

**Files:**
- Delete: `scripts/batch_vr2k.py`, `tests/test_batch_vr2k.py`
- Modify: `server/media.py` (delete `make_vr2k_rendition`, `make_explore_preview`, `missing_derived_assets`, `has_web_preview`), `server/routers/uploads.py` (delete `_derived_step`), `scripts/batch_stereo_mono.py` (photos only: drop the video branch of `missing_assets`/`build` and select image posts), `scripts/README.md`, and the tests that call the deleted functions: `tests/test_publish_background.py` (~320-340), `tests/test_rendition_sizes.py` (~133), `tests/test_media_store.py` (~288), `tests/test_graceful_shutdown.py` (~178), `tests/test_reels_entries.py` (~93).

- [ ] **Step 1: Confirm no live caller:** `grep -rn "make_vr2k_rendition\|make_explore_preview\|missing_derived_assets\|has_web_preview\|_derived_step\|batch_vr2k" server scripts pipeline core` lists only the definitions and the two batch scripts.
- [ ] **Step 2: Delete** them; trim the tests that only exercised them; a test that used one as a stand-in for "some encode" takes another kept function.
- [ ] **Step 3: Run** the same grep (Expected: no hits) and the full Python suite (Expected: green).
- [ ] **Step 4: Commit** `refactor(media): delete old generators nothing calls`.

---

## Part B — held branch `feat/drop-legacy-readers`, merged to `dev` after prod drains

Gate: prod shows `pending = 0` in the progress query and every `failed` post was looked at. Until then this branch is not pushed to `dev` (anything on `dev` ships in the next promotion).

### Task 6: Remove the `-preview.mp4` readers and their generator route

**Files:**
- Modify: `server/routers/reels.py` (H.264-mode `-preview.mp4` preference ~1658-1663; `POST /proxy` ~3044-3080 and `MAX_PROXY_PATHS`), `server/media.py` (`stereo_paths` proxy pick, `_proxy_within_cap`, `_proxy_side_cache`, and `STEREO_PROXY_LONG_SIDE` if then unused)
- Test: `tests/test_reels_entries.py`, plus the tests that pinned the removed behaviour.

- [ ] **Step 1: Write the failing tests** `test_h264_mode_plays_the_2d_copy_over_a_legacy_preview` (an HEVC mono post recording both `-preview.mp4` and `-mono.mp4` → `url` ends `-mono.mp4`) and `test_stereo_url_is_the_original_even_with_a_legacy_preview` (a 3D post recording `-preview.mp4` → `stereo_url` is the original).
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Remove** the readers and the `/proxy` route; update or delete the tests that pinned them.
- [ ] **Step 4: Run** the full Python and web suites. Expected: green.
- [ ] **Step 5: Commit** `refactor(reels): drop the legacy -preview readers after the backfill`. Do not push to `dev` before the gate.

---

## Verification (after Part A is on SIT)

- Quest via CDP: after a switch, the next two reels show 206 `Fetch` requests for `bytes=0-2097151`; the switch to the next reel loads with `fromDiskCache: true`; `vrLinkMbps()` is non-zero after three reels.
- SIT backfill rehearsal: requeue every SIT video (`copies_state='pending'`), watch the drain, check the feed in `codec=hevc` and `codec=h264` before and after, and run `scripts/backfill_preflight.py` in the SIT app container.
