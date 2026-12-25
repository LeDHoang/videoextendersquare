---
name: repo-map
description: Map of the ECHO repo - which file a feature starts in and how a request flows across processes (upload and publish, render jobs, Extend+, the Reels/VR player, media copies, billing, social). Use before searching for where something happens, before a change that spans server, web and workers, or when a grep finds several candidates.
---

# ECHO repo map

Where things start, and how work moves between files and processes. Read the module docstring at each entry point next: most files open with a docstring that explains their part.
Every path here is checked by `tests/test_repo_map.py`. When you move or rename one, fix this file in the same change.

## Processes

One image, four roles (`compose.yaml`, `deploy/entrypoint.sh`):

| Role | Runs | Owns |
|---|---|---|
| `app` (writer) | `server/app.py` | jobs (`server/jobs.py`), staged uploads (`server/upload_work.py`), timers in `_cleanup_loop` |
| `app-read` (`SX_ROLE=reader`) | `server/app.py` | GET routes in `READ_PATHS` (`server/read_routes.py`); `deploy/Caddyfile` must list the same paths, checked by `tests/test_read_service.py` |
| `media-worker` | `server/media_worker.py` | video copies (`-2k` headset, `-mono`, `-explore`, poster): queue `server/copy_queue.py`, one ffmpeg pass `copies_command` in `server/media_copies.py`, file names in `server/media.py` |
| `gpu-dispatcher` | `server/extend_plus/dispatcher.py` | Extend+ jobs on Modal |

Shared: PostgreSQL (`server/social/database.py`, models `server/social/models.py`, migrations `migrations/versions/`) and the `output/` volume. Published media lives in R2: `server/media_store.py`, design in `docs/storage-design.md`.

## Flows

**Upload and publish.** `web/src/pages/UploadPage.jsx` sends large files in parts (`server/routers/upload_parts.py`, `server/upload_parts.py`), then `POST /api/video/upload` or `/api/image/upload` (`server/routers/video.py`, `server/routers/image.py`). Slow work (lens join, 360 conversion) runs in `server/upload_work.py`; the page polls `GET /api/video/upload/{stage_id}`. Publish is `POST /api/uploads/publish` in `server/routers/uploads.py`. A video post gets `copies_state="pending"`. If its original can play everywhere (`original_stands_in`: small flat mono H.264), it goes live at once and plays the original; otherwise it waits as `status="processing"`. The media worker then builds the copies and publishes a waiting post. The copies queue is for video posts only.

**Render jobs (outpaint, upscale, Make 3D).** `web/src/pages/VideoPage.jsx` / `ImagePage.jsx` (admin-only routes in `web/src/App.jsx`) call `POST /api/{video,image}/process`. The router submits to `job_manager` (`server/jobs.py`, a thread pool), which runs `pipeline/video_worker.py:process_video` or `pipeline/image_worker.py:process_image` (fal.ai calls). Progress streams over SSE (`server/sse.py`, `/jobs/{id}/stream`). Make 3D: `server/routers/stereo_convert.py`, then `pipeline/spatial_worker.py`. Model IDs and prices: `core/models.py`, credit prices `core/pricing.py`, live fal prices `server/fal_prices.py`.

**Extend+ (4K 180° on a rented GPU).** `server/routers/extend_plus.py` holds credits and queues a row (`server/extend_plus/jobs.py`, model `ExtendPlusJob`). The dispatcher claims, submits through `server/extend_plus/backends/modal.py`, polls, then `server/extend_plus/settle.py` delivers and charges (`billing.capture_stage`) or releases the hold. GPU-side code: `scripts/vr-outpaint/modal/vrop_modal.py` and `scripts/vr-outpaint/worker/handler.py`. Background: `docs/extend-plus-gpu-inference.md`.

**Reels and VR player.** React mounts it (`web/src/components/ui/ReelsPlayer.jsx`) but does not draw it. `server/routers/reels.py` fills the template `ui/assets/reels.html` with feed data and the scripts in `PLAYER_SCRIPTS`, and serves it at `/api/reels/player-inline`. WebXR: `ui/assets/webxr_vr.js` (13k lines: controller input starts at `processXRInput`, whose comment lists the button mapping; screen grab is `isGrabbing` / `grabRelPos`), in-VR panels `ui/assets/vr_ui_canvas.js`, `ui/assets/vr_shell.js`, `ui/assets/vr_shell_canvas.js`. Feed order: `server/social/recommendations/` (`service.py` sessions and cursors, `ranking.py` scores).

**Credits and payments.** `server/routers/billing.py`, `server/billing/service.py` (ledger, holds, capture), `server/billing/stripe_service.py`. Flags `SX_CREDITS_ENABLED`, `SX_STRIPE_ENABLED`: read `AGENTS.md` and `.clinerules` before touching them.

## Where else

| Topic | Start at |
|---|---|
| App start, middleware, router list | `server/app.py` |
| Env flags, production checks | `server/settings.py`, `server/features.py`, `server/routers/config.py` |
| Auth, sign-up, sessions, CSRF | `server/social/auth.py`, `server/routers/social.py` |
| Change email, signed-in devices, Terms notice, age check | `server/routers/account_security.py`, `docs/account-security.md` |
| Posts, profiles, follows, comments | `server/routers/social.py`, `server/social/services.py` |
| Packs | `server/routers/packs.py`, `web/src/pages/PackPage.jsx` |
| Messages (encrypted at rest) | `server/routers/messages.py`, `server/social/message_crypto.py` |
| Moderation, staff, notices | `server/routers/admin.py`, `server/social/safety.py`, `server/social/staff.py`, `server/social/notices.py` |
| Map and places | `server/routers/map_tiles.py`, `server/social/geo.py` |
| Stereo, fisheye, 360 sources | `pipeline/stereo_detect.py`, `pipeline/stereo_eyes.py`, `server/fisheye.py`, `server/insta360.py`, `server/mvhevc.py` |
| SEO pages, sitemap | `server/seo/` |
| Limits, abuse, kill switch | `server/quotas.py`, `server/storage_quota.py`, `server/trust.py`, `server/kill_switch.py` |
| Account deletion, file deletion queue, retention, data export | `server/routers/account_safety.py`, `server/file_deletions.py`, `server/upload_log.py`, `server/account_export.py`, `server/routers/account_data.py` |
| Logs, metrics, alerts | `server/observability.py`, `server/metrics.py` |
| Frontend routes | `web/src/App.jsx`; API wrapper `web/src/api/client.js` |
| Phone app (Expo): screens, session, flows, how to run | `mobile/README.md`, `mobile/src/features/`, `mobile/src/session/`, `mobile/e2e/`; push `server/social/push.py`; app links `server/asset_links.py`; version gate `server/routers/config.py` |
| Word filter, blocked words | `server/word_filter.py`, `server/blocked_words.py` |
| Deploy, prod and SIT | `deploy/`, `docs/deploy-runbook.md`, `docs/sit-runbook.md` |
| Plans, open work | `docs/README.md`, `docs/todolist.md`, `docs/to-beta.md` |

## Tests

Backend `tests/test_<topic>.py`; frontend tests next to the file (`web/src/**/*.test.jsx`) and in `web/tests/`. To find the test for a module, `rg -l <module_name> tests web/tests`.
