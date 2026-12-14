# Production check 2026-12-14: SSE past 100 s, 4K publish timing

Production `https://echomultiverse.com`, release `04f0daf`, account `test22`, measured from Vietnam through Cloudflare's SIN edge (`cf-ray …-SIN`), the Tunnel and Caddy to the OVH VPS in Oregon. Times are ICT (UTC+7). The UTC times from logs are given in brackets where they are quoted.

The `app` container started at 22:45:47 (15:45:47 UTC). `proxy` and `cloudflared` started on 2026-12-10 03:00 (2026-12-09 20:00 UTC). All three had `RestartCount` 0 before the SSE hold, after the hold and after the publish, so no restart falls inside either measurement.

## Result

| Item | Target | Measured | Verdict |
|---|---|---|---|
| Messages SSE stays open | past 100 s through the Tunnel | **1373 s and still open** (91 keep-alives, max gap 15.19 s); 5-min hold: 361 s, 24 keep-alives | **Pass** |
| Job progress SSE | past 100 s | code check only: one data frame every 0.5 s, so never idle | Pass (code) |
| Publish response | under the 100 s Cloudflare limit | **4.21 s** in the browser, 3948 ms in the server log | **Pass** |
| Upload requests | each under 100 s | 19 part PUTs of 7.8 to 34.1 s each; staging 4.74 s | **Pass** |
| Derived files | all present; record when they land | all 4 on R2 **102.9 s** after the worker claimed the post; playable 113 s after the click on Post | Pass (timed) |

## 1. SSE past 100 s

### What keeps the streams alive (code)

- `/api/messages/events` (`server/routers/messages.py:1017-1023`): the stream polls once a second. After 15 idle polls it sends the comment `: keep-alive`, about every 15 s. After `SX_SSE_MAX_MIN` minutes (30 on production) it sends `event: reconnect` and closes (`:1002-1004`). Response headers: `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no` (`:1028-1035`).
- Job progress streams (`server/sse.py`, used by `server/routers/video.py:757` and `server/routers/image.py:419`): a full `data:` frame every 0.5 s, plus a `: keep-alive` comment every 20 ticks. The stream is never idle, and it ends when the job reaches a terminal state.
- Caddy (`deploy/Caddyfile`) sets no read timeout on `reverse_proxy app:8000`.
- Production `.env`: `SX_SSE_MAX_MIN=30`, `SX_SSE_MAX_CONN=8`.

Cloudflare's 100 s limit counts time without bytes. A 15 s ping keeps it far away.

### Live hold

**How it was held.** The test used `fetch('/api/messages/events?after=999999999')` with a stream reader. It ran in the signed-in page in the Claude built-in browser and logged `Date.now()` for every chunk. This replaces curl, so the session cookie never left the browser. `fetch` sees the `:` comment lines, which `EventSource` hides. The high `after` cursor means only keep-alives arrive, the worst case for idleness.

**Response.**

| Header | Value |
|---|---|
| Status | 200 |
| `content-type` | `text/event-stream; charset=utf-8` |
| `content-encoding` | none |
| `cache-control` | `no-cache, no-transform` |
| `x-accel-buffering` | `no` |
| `cf-cache-status` | `DYNAMIC` |
| `cf-ray` | `a69e9a4c7dc321d3-SIN` |
| `via` | `1.1 Caddy` |
| `x-request-id` | `482eeba3f60f4bd9956285228ed5a98f` |

**Timeline.**

| Time (ICT) | Event |
|---|---|
| 23:32:07.041 | Stream opened (16:32:07 UTC) |
| 23:32:21.428 | First `: keep-alive`, after 14.4 s |
| 23:38:08.319 | 24th keep-alive. Open 361 s, no drop. Gaps 15.045 to 15.102 s |
| 23:54:59.695 | 91st keep-alive. Open 1373 s, max gap 15.187 s. The 4K upload and publish below ran in the same tab during this time |

The keep-alive times up to the 5-min mark: 16:32:21.428, :36.473, :51.571, 16:33:06.649 … 16:38:08.319 UTC, one every 15.0–15.1 s.

**Result: pass.** The stream outlived the 100 s idle cut by more than 13×. It is kept alive by the app's 15 s `: keep-alive` comment, which Cloudflare passes through unbuffered.

The earlier `stream … canceled by remote with error code 0` lines in the `cloudflared` log (15:52–15:56 UTC) are browser-side closes. They come from page loads and sign-outs in the shared browser, and each lasted under a second. They are not idle cuts.

## 2. 4K publish on production

**Clip.** `echo-4k-95mb-test.mp4`: 94,273,392 B, 3840×3840 HEVC (`hvc1`), 29.97 fps, 18.4 s, about 41 Mbit/s, faststart. It is `input/1:1/12492094_1080_1080_30fps_studio.mp4` joined to itself with a stream copy.

**Path.** The clip went through Upload Studio on `/upload`: Original, No upscale, Flat, 2D, and Private post ticked. The file was picked in the file dialog by the owner. Browser times come from the Resource Timing API. Server times come from `sx.access` and `sx.media_worker` in `docker compose -p echo logs app media-worker`, read only.

| Step | Start (ICT) | End (ICT) | Duration |
|---|---|---|---|
| `POST /api/uploads/parts` (open) | 23:41:50.494 | 23:41:50.881 | 0.39 s |
| 19 × `PUT /api/uploads/parts/d7a65401…` | 23:41:50.883 | 23:50:31.915 | **521.0 s**: about 1.45 Mbit/s, the owner's uplink. Adaptive parts of 1.0 to 7.3 MB, 7.8 to 34.1 s each |
| `POST /api/video/upload` (stage + probe) | 23:50:31.921 | 23:50:36.665 | **4.74 s** (server 4477 ms) |
| **Upload total** | 23:41:50.494 | 23:50:36.665 | **526.2 s** |
| `POST /api/uploads/publish` (click on Post) | 23:51:42.150 | 23:51:46.364 | **4.21 s** (server 3948 ms), HTTP 200 |
| Original on R2 (`last-modified`) | | 23:51:45 | 94,291,484 B. It is larger than the clip because of the faststart remux and the added silent audio track |
| Post row `created_at` | | 23:51:45.862 | `status: processing`, `url: null` |
| Media worker ffmpeg (`-threads 2`) | about 23:51:51 | 23:53:34.148 | **102.9 s** (`Built the copies of post f8d133ef-… in 102.9 s`) |
| `-2k.mp4`, the headset copy | | 23:53:31 | 21,913,960 B |
| `-mono.mp4`, the flat H.264 copy | | 23:53:32 | 6,335,471 B |
| `-explore.mp4`, the grid clip | | 23:53:33 | 1,616,192 B |
| `-poster.jpg` | | 23:53:33 | 41,845 B |
| Post plays | | 23:53:35.4 at the latest | `GET /api/posts/f8d133ef-…` returned `url`, `poster_url` and `preview_url`. The page polled every 2 s, so this is the first poll after 23:53:34 |

Post `f8d133ef-e55a-4c64-937a-50d09db8f17b`, private. The R2 objects are under `media.echomultiverse.com/uploads/echo-4k-95mb-test-20261214-165142-7c3404*`. The landing times are the R2 `last-modified` headers.

**Key spans.**

| Span | Duration |
|---|---|
| Click on Post to publish response | 4.2 s |
| Publish response to every derived file on R2 | 107.8 s |
| Click on Post to playable | about 113 s |

**Result: pass.** The publish request takes 4.2 s, far under the 100 s Cloudflare limit, because the encodes now run in the media worker. Every upload request is also under 100 s.

**Compared with earlier runs.**

- 2026-10-20, local, inline encodes: 107 s publish (the blocker).
- 2026-10-21, local, background job: publish 2.3 s. Poster at 4.5 s, explore at 43.6 s, web preview at 221.2 s. The clip was 94.9 MB, 30 s, 3840×2160 HEVC.
- Production today: 4.2 s publish. All four copies landed together 102.9 s after the worker claimed the post. This is about half the 2026-10-21 local time for the slowest copy, on a shorter but squarer clip (18.4 s, 3840×3840).
- The 2026-11-09 production run (post `96ed4274-…`) recorded no timings.

**Caveat on the copies.** The post is not playable until its copies land, about 1 min 50 s after publish for this clip. The worker writes all four files in one pass and stores them at the end, so the poster does not arrive early as it did in the 2026-10-21 local run. The owner sees `processing` for the whole time.

**Load at the time.** The load-test session was listed as idle at 23:31, before the upload began; it was not checked again during the run. The VPS load average was 1.27 at 23:54:32. Other users' view and event requests were in the log at the same time.

## Cleanup

- 23:55:11.676: the test post was deleted (`DELETE /api/posts/f8d133ef-…` → 200 `{"ok":true}`, then GET → 404), as the owner approved. Deletion only hides the post.
- The five R2 objects above (about 124 MB) are still served at their URLs. This is the known open item "Soft-deleted posts' media is never purged" in `docs/to-beta.md`. They were not removed by hand.
- The 1373 s figure comes from the same messages stream, read again at 23:54:59, after the publish.

## Nothing to fix

SSE did not drop, and the publish is far below 100 s. No production config was changed.
