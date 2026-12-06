# Extend+ (4K 180° from a short clip): design and full plan

Status: draft for approval, 2026-12-06. Code references are to `origin/dev @ 084e7528`.
GPU numbers come from `docs/vr-outpaint-inference-runpod.md` (branch `180videooutpaint`).

## 1. Short answers to the questions asked

| Question | Answer |
|---|---|
| Can the Extend+ code be generalized before we pick a GPU platform? | Yes. Everything except one adapter file per platform and the worker image's thin entry shim is platform-neutral. We build and test the whole loop against a fake backend first, then add the first real platform. |
| How do we keep it from hurting normal users? | Extend+ does not use the in-memory JobManager or its video slot. It runs as durable DB rows driven by a separate small `gpu-dispatcher` container. Heavy work (render, 4K encode, preview encode) happens on the GPU box. The VPS only moves one source file to R2 and probes the results. |
| How do videos get to and from the GPU? | Through R2 with presigned URLs. The dispatcher uploads the source to a private prefix and gives the worker a presigned GET. It gives one presigned PUT per output file. The worker never gets R2 keys or our API keys. After the dispatcher checks the results, it copies them to the normal public result prefix. |
| Can we switch platforms later (dedicated GPU, cheaper provider)? | Yes. One `GpuBackend` interface (`submit` / `status` / `cancel`). One worker contract (JSON in, JSON out, files over presigned URLs). One worker image with a shim per platform. One model bundle in our R2 that any platform can load or cache (section 5.12). Switching means one new adapter plus config values, with no change to billing, UI, the DB or the worker image. |
| Can jobs queue, and are errors handled on both sides? | Yes. A DB queue with a lease (the `copy_queue` pattern), a global running cap and a per-user cap. Polling is the source of truth and survives app deploys and dispatcher restarts. Section 6 lists each failure, who detects it, what happens and what happens to the user's credits. |

## 2. Intent

A paying user uploads a flat clip of up to 15 s and gets back a 4K (3840²) mono 180° "environment" video built around it, paid with credits. The model is LTX-2.5 22B distilled + IC-LoRA `360vroutpaint_v2_step07000`, run through ComfyUI. It needs an H100-class GPU for about 7.5 minutes per 15 s clip. That is too heavy and too slow for the current fal-style request path.

### Goals
- Paid Extend+ for clips of 15 s or less, mono 180° 2D output, 3840² HEVC master plus a 2048² H.264 preview.
- No impact on normal users: no shared job slots, no VPS CPU spikes, no lost jobs on deploy.
- Money is always correct: a user is charged only for a result we delivered, and every hold is either captured or released.
- The GPU platform can be swapped by config.
- Jobs survive app deploys, dispatcher restarts and provider hiccups.

### Non-goals (this version)
- Stereo 3D output, 360° output, clips longer than 15 s.
- A user-chosen quality preset: one preset only (the speed preset with 4K save).
- Auto-failover between platforms; one active backend at a time.
- Per-second pricing (see open decision D1).
- A webhook from the worker; polling only (webhook is a later speed-up, section 6.6).

### Anti-goals (failure even if it "works")
- Normal video jobs wait behind an Extend+ job.
- A deploy loses a paid job, or leaves credits held for days.
- A user is charged for a job that failed, or gets a result we never validated.
- A leaked URL lets someone overwrite a public result.

## 3. Constraints found in the code

From the three code surveys (job lifecycle, billing/pricing/UI, storage/deploy):

1. **JobManager is in memory** (`server/jobs.py`). Production runs `SX_VIDEO_WORKERS=1`. Shutdown drains for 15 s, and CI deploys on every push to `main`. An 8–20 min job inside it would block every normal video job, and a deploy would kill it.
2. **Capture happens when a stage finishes, not when the job succeeds.** `video_worker` sends `"completed"` right after the fal result, and `finalize_job_failure` leaves captured stages alone (`service.py:881`). After a restart, `reconcile_pending_requests` captures a fal-completed stage even if we never delivered the result (`runtime.py:134-137`). Extend+ must capture only after delivery.
3. **Reconcile is fal-only.** It calls `fal_client...get_handle(stage.model_id, stage.fal_request_id)` for every `submitted` stage with a request id (`runtime.py:110-131`). An Extend+ stage with a remote id would hit fal, fail, and stay `submitted` forever.
4. **The reaper would release live Extend+ holds.** It acts on billings in `reserved`/`submitted` older than `SX_BILLING_RESERVED_TTL_MIN` (30 min, `runtime.py:151-207`). Queue wait plus a 7.5–20 min run is longer than that.
5. **`/mine` marks a "working" row failed when JobManager doesn't know the job** (`server/routers/uploads.py:817-819`). A durable Extend+ job must be checked against its own table.
6. **Pricing gates do not fit Extend+.** `quote_video` picks a branch by model-id substring (`"luma"`, `"reframe"`), and outpaint is priced only when `needs_extend(w, h, target)` is true with `target_aspect` in `("1:1","16:9","9:16")`. `video_parameters` drops unknown keys. A catalog entry with `fal_unit` loses `credit_enabled` when the fal price sync cannot find it (`core/models.py:338`). `price_job` accepts only kinds `video`/`image` (`service.py:381-409`), and so does the quote route (`routers/billing.py:119`).
7. **Storage.** There is no presigned PUT helper. The only presign is a GET on the private log bucket (`upload_log.file_url`), and SIT has no log bucket. Staged uploads live only in the app container's `/tmp`. The `output` volume is shared by `app` and `media-worker`. The public bucket is world-readable, and results go under `jobs/<keyed_hash>/` (`server/output.py:58`).
8. **VPS size.** `app` has 3 cpu / 6 GB, `media-worker` 2 cpu / 2 GB, `postgres` 1.5 cpu. The media worker builds post copies (2048² headset, 1080 flat, 720 grid) from any master, including a 3840² HEVC one.
9. **Uploads.** Max 95 MB (`SX_MAX_VIDEO_UPLOAD_MB`), sent as 16 MiB parts because Cloudflare cuts long request bodies.
10. **Model limits.** 24 fps, up to 361 frames (8k+1), source assumed 90° horizontal FOV. A fixed text prompt, so the text encode is cached. H.264 at 3840² needs level 6.0, which hardware decoders show as green blocks; the 4K save must be HEVC `hvc1` (fixed in `vrop_fast.py`, commit `433c8744`).

## 4. Approaches considered

| | A. Another model inside `/api/video/process` | **B. Separate durable job path (recommended)** | C. Our model as a fal custom app, called through the fal path |
|---|---|---|---|
| How | New `VIDEO_OUTPAINT` entry; `video_worker` calls the GPU | New `extend_plus_jobs` table, `gpu-dispatcher` container, `GpuBackend` adapters | Deploy the worker on fal; reuse the fal submit/poll/reconcile code |
| Normal users | An 8–20 min job holds the only video slot | Untouched | Holds the only video slot |
| Deploys | Job killed after 15 s drain | Job keeps running; polling resumes | Job killed; reconcile may capture an undelivered result |
| Platform switch | Hard | One adapter | Locked to fal (H100 ≈ $0.56/clip vs Vast ≈ $0.22–0.39) |
| Work | Smallest at first, then fixes everywhere | Most new code, all of it isolated | Medium, plus fal app hosting |

B is the only option that meets the goals. C can still become one backend under B later if fal turns out cheapest.

## 5. Architecture

```
browser ──upload parts──▶ app (/tmp staged) ──submit──▶ app: quote check, reserve credits,
                                                         copy source to output volume,
                                                         insert extend_plus_jobs row (queued)
                                                                   │
                         gpu-dispatcher (own container, loop) ◀────┘ claims rows (lease)
                            1. upload source to R2 private prefix
                            2. mint presigned GET (source) + PUT (outputs)
                            3. backend.submit(payload) ─────────▶ GPU platform ──▶ worker image
                            4. poll backend.status every 15 s                 GET source, render,
                            5. on success: HEAD + ffprobe outputs  ◀── PUT ── encode, PUT outputs
                            6. copy to public jobs/<hash>/, mark UserRender kept/ready
                            7. capture credits  (failure: release credits, clean up)
browser ◀── GET /api/extend-plus/jobs/{id} every 5 s (phase, queue position, ETA)
        ◀── /mine and the 180° player read the kept result like any other render
```

### 5.1 Data model (one migration)

New table `extend_plus_jobs`:

| Column | Notes |
|---|---|
| `id` String(32) PK | Same id as the `UserRender` row and the billing `job_id` |
| `user_id` | FK users |
| `status` String(16) | `queued`, `preparing`, `submitting`, `submitted`, `running`, `finalizing`, `complete`, `failed`, `cancelled`. `submitting` is written (and committed) before the provider call, so a crash during the call is visible at restart |
| `phase` String(32), `progress` Float | Shown in the UI |
| `backend` String(24) | e.g. `fake`, `runpod`, `vast`, `dedicated`; fixed at dispatch |
| `remote_id` String(160), nullable, indexed | Provider job id of the current attempt; a retry replaces it |
| `attempts` Int | Dispatch attempts, max 2. Each attempt writes under its own R2 prefix (`.../a<n>/`), so a late upload from attempt 1 cannot overwrite attempt 2 |
| `claimed_at`, `heartbeat_at` | Dispatcher lease |
| `expires_at` | Max time in our own queue (default 60 min after submit); past it the job fails and the hold is released, even while dispatch is paused |
| `queued_deadline_at`, `run_deadline_at` | Provider-side timeouts, set at dispatch (section 6.2) |
| `cancel_requested` Bool | Set by the cancel route; acted on by the dispatcher |
| `params` JSON | Trim start/duration, preset, source fps/frames/size |
| `source_rel` | Path on the shared `output` volume until uploaded |
| `source_key`, `result_prefix` | R2 keys |
| `result` JSON | Worker report: sizes, sha256, timings, GPU name, worker version |
| `gpu_seconds`, `provider_cost_microusd` | Actual cost, for margin tracking (the user price is the quote) |
| `error_code`, `error_detail` | Error detail capped at 500 chars |
| `created_at`, `updated_at`, `started_at`, `finished_at` | |

Change to `cloud_generation_stages`: add `provider` String(16) NOT NULL default `"fal"`. Extend+ stages use `"gpu"`. On the credits path the stages are built from the quote snapshot, not from `stage_specs` (`service.py:521-632`), so `quote_extend_plus` puts `provider: "gpu"` in its stage dict and `create_billing_job` copies it onto the row (default `"fal"` when absent).

`fal_request_id` is write-once and unique, so a retry could not store a second provider id there. For Extend+ the stage's `fal_request_id` holds our own job id, set once at dispatch, and the provider id lives on the job row (`remote_id`). The column keeps its name; a rename touches too much for no gain.

Migration `20261207_0034_extend_plus_jobs.py` (batch ops) and bump `EXPECTED_SCHEMA_REVISION` (`server/social/database.py:14`). Use the next free number when this is written.

### 5.2 Job service (`server/extend_plus/jobs.py`)
Pure DB functions, each committed by the caller:
- `create(...)` and `claim_next(db, now)`. The claim uses `with_for_update(skip_locked=True)` as `copy_queue.claim_next` does, and respects the global running cap `SX_EXTEND_PLUS_MAX_RUNNING` (default 1; set to the endpoint's max workers).
- `transition(db, job, to, **fields)`. It rejects illegal moves; terminal states are final.
- `queue_position(db, job)`.
- `release_stale_leases(db)`, run at dispatcher start.

### 5.3 Backend interface (`server/extend_plus/backends/`)

```python
class RemoteState(Enum): QUEUED, RUNNING, SUCCEEDED, FAILED, CANCELLED, UNKNOWN

@dataclass
class RemoteStatus:
    state: RemoteState
    output: dict | None = None      # the worker's JSON report when SUCCEEDED / FAILED
    error: str | None = None        # provider-level error text
    progress: float | None = None

class GpuBackend(Protocol):
    name: str
    def submit(self, job_id: str, payload: dict) -> str: ...   # returns remote_id
    def status(self, remote_id: str) -> RemoteStatus: ...
    def cancel(self, remote_id: str) -> None: ...                # best effort, idempotent
    def set_min_workers(self, n: int) -> None: ...                # optional; warm workers (section 5.12)
```

- `fake.py` is used by tests and the SIT dry run. It copies a fixture 180° clip to the PUT URLs and can be told to fail in each way section 6 lists.
- `runpod.py`, `vast.py`, `dedicated.py` follow, one per platform. Only the one chosen in Phase 3 gets built now.
- The active backend comes from `SX_EXTEND_PLUS_BACKEND`. A job keeps the backend it was dispatched on, so a config switch never strands running jobs.

### 5.4 Worker contract (version 1)

Input (the same JSON on every platform):
```json
{
  "contract": 1,
  "job_id": "…",
  "preset": "speed_4k",
  "source": {"url": "<presigned GET>", "trim_start": 0.0, "trim_duration": 15.0},
  "outputs": {
    "master":  {"put_url": "<presigned PUT>", "content_type": "video/mp4"},
    "preview": {"put_url": "<presigned PUT>", "content_type": "video/mp4"},
    "poster":  {"put_url": "<presigned PUT>", "content_type": "image/jpeg"}
  },
  "deadline_s": 1800
}
```

Output:
```json
{"ok": true, "worker_version": "…", "gpu": "H100 80GB HBM3",
 "files": {"master": {"bytes": 0, "sha256": "…", "width": 3840, "height": 3840, "frames": 361, "codec": "hevc"},
           "preview": {"…": "…"}, "poster": {"…": "…"}},
 "timings": {"download": 0, "load": 0, "render": 0, "encode": 0, "upload": 0}}
```
or `{"ok": false, "error_code": "SOURCE_UNREADABLE", "retryable": false, "detail": "…"}`.

Worker error codes: `SOURCE_UNREADABLE`, `SOURCE_TOO_LONG`, `MODEL_LOAD`, `OOM`, `RENDER_FAILED`, `ENCODE_FAILED`, `UPLOAD_FAILED`, `DEADLINE`.

The worker does all the heavy work:
- Download the source and normalise it: trim, 24 fps, frame count rounded down to 8k+1 (at most 361), scale to the model's input.
- Render with `h1536s2_15s` (2K pass plus 4K save).
- Encode the master as HEVC `hvc1` (`_video_codec`), the preview as 2048² H.264 (decodes everywhere, same size as the headset copy) and a JPEG poster.
- Audio: `SourcePasteSave.save` pipes raw frames into ffmpeg (`-i -`), so its output has no audio. The worker muxes the trimmed source audio (AAC, stream copy where possible) into the master and the preview in a second ffmpeg pass with `-c:v copy`. A source with no audio gives a silent result; that is not an error.
- PUT the master last. Report sizes, sha256 and whether audio is present.

### 5.5 Worker image (`scripts/vr-outpaint/worker/`)
- One Dockerfile: ComfyUI v0.44.0, the node packs, `vrop_fast.py`, the runner, the cached text encode and `handler.py` (the contract above, also runnable as a CLI for testing on a plain pod).
- Weights are not in the code image by default. `ensure_models()` loads a model bundle from the first source that has it (section 5.12).
- Shims, a few lines each: `runpod.serverless.start(handler)`, a Vast pyworker route, and a plain HTTP server for a dedicated box.
- Pin the image by digest; the digest goes into `worker_version`.

### 5.6 Storage
New helpers in `server/media_store.py`:
- `presign_get(bucket, key, ttl)`, `presign_put(bucket, key, ttl, content_type)`, `head(bucket, key)`, `copy(src_bucket, src_key, dst_key)`, `delete_prefix(bucket, prefix)`.
- Private bucket: `SX_GPU_BUCKET`. Recommended: a new private bucket, also created for SIT. Keys: `extend-plus/<job_id>/source.mp4`, and per attempt `extend-plus/<job_id>/a<n>/` with `master.mp4`, `preview.mp4` and `poster.jpg`.
- R2 lifecycle rule on the bucket: delete after 7 days.
- Presigned URLs are minted at dispatch, not at submit, with TTL = `run_deadline_at` - now. URLs are never logged: query strings are redacted in every log line.
- Results go to the public bucket only after validation, under the existing `jobs/<keyed_hash>/` prefix (`output._r2_prefix`) and with the same `job.json` (`kind: "video"`, `files: {path, preview}`). `job_manager.get_job` falls back to `output.restore` for ids it does not hold (`server/jobs.py:227-235`), so `/api/video/jobs/{id}` and `/api/video/jobs/{id}/download` work for a kept Extend+ result. The `UserRender` row uses kind `video`. The copy is a server-side CopyObject; if R2 refuses a cross-bucket copy, the dispatcher streams the ~10–60 MB files instead.

### 5.7 Dispatcher (`server/extend_plus/dispatcher.py`, compose service `gpu-dispatcher`)
- Same image, `SX_ROLE=gpu-dispatcher`, 0.5 cpu / 512 MB. It shares the `data` and `output` volumes, like `media-worker`. Its entry point mirrors `media_worker.main`: SIGTERM stops it cleanly, and stale leases are released at start.
- Each 5 s tick does three things:
  1. **Dispatch.** Claim a `queued` job while running < cap and dispatch is not paused. Upload the source (`preparing`). Mint URLs for attempt n. Commit `submitting` (attempts += 1) and mark the billing stage `submitted` with our job id. Call `backend.submit`. Commit `submitted` with `remote_id`.
  2. **Poll.** Every `submitted`/`running` job whose last poll is ≥ 15 s old gets `backend.status`.
  3. **Enforce.** Handle cancel requests, `expires_at` for queued jobs (applies while paused too), both provider deadlines and stale `finalizing` jobs.
- Pause: dispatch pauses on a provider auth error or when the daily spend ceiling is reached. While paused, the submit route refuses new jobs with 503 `EXTEND_PLUS_PAUSED`, so no new credits are held.
- Settlement goes through one function, `settle(job_id, outcome)`. It is idempotent and called from the poll, the cancel path and start-up recovery. Success: validate, then copy, then `UserRender` ready/kept, then `capture_stage` + `finalize_job_success`. Failure: `fail_stage` + `finalize_job_failure`, `delete_prefix`, then `UserRender` failed.
- Validation: HEAD each file (exists, 0 < size ≤ 300 MB), then `ffprobe` the master and preview over their presigned GET URLs. Checks: dimensions 3840²/2048², codec hevc/h264, duration within 0.2 s of the expected frames / 24, and an audio stream present when the source had one. Then a JPEG check on the poster.
- Sentry is set up in this container. The media worker has none today.

### 5.8 API
- **`POST /api/extend-plus/jobs`.** Body: `stage_id`, `quote_id`, `trim_start`, `trim_duration`.
  - Order: auth/CSRF, then `kill_switch.require_open(paid=True)`, then the flag check, then caps.
  - Caps: per user 1 active + 2 queued, plus a global queue length limit `SX_EXTEND_PLUS_MAX_QUEUED`, default 10. When the queue is full: 429 `EXTEND_PLUS_BUSY`.
  - Then `create_billing_job(kind="extend_plus", ...)`; the stage gets `provider: "gpu"` from the quote snapshot (section 5.1).
  - Then copy the staged file to `output/extend_plus/<id>/source.mp4`, call `render_index.started(role="extend_plus", projection="equirect180")` and insert the job row.
  - Any failure after the reserve releases the hold (`finalize_job_failure("enqueue_failed")`), as `video.py:685-696` does.
- **`GET /api/extend-plus/jobs/{id}`** (owner only). Returns status, phase, progress, queue position, an ETA, error code and a user message.
- **`POST /api/extend-plus/jobs/{id}/cancel`.** Sets `cancel_requested`; the dispatcher does the rest.
- **`/mine`** (`uploads.py:817`): a `working` row with `role == "extend_plus"` is live while its job row is not terminal. This is a one-line check against the table instead of `job_manager.is_live`.
- The existing video status and download routes serve a kept Extend+ result through `output.restore` (section 5.6).

### 5.9 Pricing and billing
- New catalog `VIDEO_EXTEND_PLUS` in `core/models.py` with one entry:
  - Model `echo/extend-plus-180-4k`, `pricing_kind: "per_clip"`, `credit_enabled: True`.
  - No `fal_unit`, so the fal price sync leaves it alone.
  - `pricing_source` points to the benchmark doc.
- `price_job` and the quote route (`routers/billing.py:93-119, 202-206`) accept kind `extend_plus`. A new `extend_plus_parameters` whitelist (trim only) feeds `parameter_hash`. `quote_extend_plus` returns one stage. `stage_fingerprint` is reused as is.
- Price = `credits_for_cost(provider cost per clip)`, using the existing 1.35 markup and $0.01 per credit.
  - The provider cost per clip is set in Phase 3 from measured warm run + cold start share + storage.
  - Placeholder until then: RunPod Serverless H100 $0.74 for a 15 s clip, which is 100 credits.
- The hold lives as long as the job:
  - `reap_stale_reservations` skips a billing with a `provider != "fal"` stage only while a non-terminal `extend_plus_jobs` row exists for it. If the app died between the reserve and the job-row insert, there is no row, so the reaper releases the hold after its normal TTL.
  - `reconcile_pending_requests` filters `provider == "fal"`.
  - Otherwise the dispatcher's timeouts (`expires_at`, `queued_deadline_at`, `run_deadline_at`) are the only timeouts for Extend+ holds.
- Capture happens only in `settle` after validation and the public copy. Nothing captures on "provider says done".

### 5.10 Frontend
- **Entry point.** A new "EXTEND+ · 4K 180°" card in the mode step (`OptionsPanel.jsx` `ModeChoice`). It is shown only for flat mono sources (not `isSpherical`, not stereo) when the flag is on for this user. The trim cap is 15 s (`TRIM_MAX_SECONDS`).
- **Quote and pay.** The same `useCreditQuotes` / `CloudFundingPanel` flow with kind `extend_plus`. Credits only: no BYOK, since there is no fal key for our GPU. The quote line shows "about 8–12 min after it starts".
- **Progress.** A row in the render list polls `GET /api/extend-plus/jobs/{id}` every 5 s. It shows: "In queue · #2 · about 15 min", "Starting GPU", "Generating 180°", "Saving 4K", then done. A Cancel button is shown until `finalizing`.
- **Errors** map through `billingErrors.js`: add `EXTEND_PLUS_BUSY`, `EXTEND_PLUS_PAUSED` and the worker error codes, written in plain words.
- **Result.** The Library shows it with `projection: equirect180`, so the existing 180° player opens it. Today the 4K master would never reach a viewer: `_render_item` (`uploads.py:755-767`) serves `preview_name` before `file_name`, and posts get the 2048² headset copy. Three player fixes are needed (from `docs/vr-outpaint-inference-runpod.md`):
  1. `canPlayHevc` probes `hvc1.1.6.L150` (level 5.0). Add an `L180` (level 6.0) probe and use it for masters above 4096×2304.
  2. `masterPlayable` (`ui/assets/reels.html`) treats any H.264 master as playable. It must also accept an HEVC master when the `L180` probe says yes, and refuse an H.264 master above level 5.2.
  3. The Library item carries both URLs (`media_url` = preview, plus a new `master_url`), and the player picks the master when it is playable and the link is fast enough, as it already does for posts.
  The browser on a laptop plays the 2048² preview; the Quest plays the 4K master; download always gives the master.

### 5.11 Gating
- `SX_EXTEND_PLUS_ENABLED` turns it off everywhere.
- The `app_settings` key `extend_plus_access` takes the values `admin`, `allowlist` or `all`, and `/api/config` exposes it as a flag for the current user.
- The kill switch already covers paid work.

### 5.12 Model files and cold start (same on every platform)

The worker needs about 28 GB of serving files per GPU class: the fp8-merged 22B transformer, the video VAE and the cached text encode. The bf16 sources (67 GB) and the 12B text encoder are never on a serving worker. The fp8 merge is specific to the GPU model, so there is one bundle per GPU class (`h100`, `pro6000`, `l40s`). A worker never merges at boot, which saves 71–161 s per cold start.

**Code and weights are separate.** The image holds code only: ComfyUI, node packs, `vrop_fast.py`, `handler.py`, about 12–15 GB with torch. Weights come from a model bundle. A code fix is an image rebuild; a new LoRA is a new bundle. Neither forces the other.

**One source of truth: a model bundle in our R2.**
- A private bucket `vrop-models`, separate from the user-data bucket. Layout: `bundles/<version>/<gpu_class>/` plus `manifest.json` (file list, sizes, sha256).
- R2 has no egress fee, so every platform pulls from it at no cost on our side.
- Storage: about 3 × 28 GB ≈ 84 GB, about $1.30/month.
- Workers read it with a read-only R2 token scoped to this bucket only, set as a platform secret. That token cannot read user files.
- `scripts/vr-outpaint/worker/publish_bundle.py` builds a bundle on a GPU pod of that class (merge, cache the text encode, hash, upload).

**One loader in the worker: `ensure_models()`.** It runs before the first job and tries sources in the order set by `VROP_MODEL_SOURCES`, for example `local,copy:/runpod-volume/vrop,r2`:
1. `local`: the bundle is already on local disk and its manifest matches (baked image, a resumed Vast worker, a dedicated box). No copy.
2. `copy:<path>`: a platform cache (network volume or similar). Copy to local NVMe first, then load. Never load straight off the mount: our global-volume run stalled on mmap reads.
3. `r2`: download the bundle in parallel ranged reads, check sha256, then write the manifest last so a cut-off download is never taken as complete.

It also writes back to a writable `copy:` cache when it had to fall back to R2, so the first worker seeds the volume. It logs the source and seconds for each step; the worker report carries them as `timings.model_source` and `timings.model_load`.

**Per platform, only config changes:**

| Platform | Where the bundle sits | `VROP_MODEL_SOURCES` | Cold start levers |
|---|---|---|---|
| RunPod Serverless | network volume in each data center the endpoint uses (one per DC; they do not sync); or baked into the image | `local,copy:/runpod-volume/vrop,r2` | FlashBoot on (free, keeps weights in VRAM on a paused container, best effort); idle timeout; min workers |
| Vast Serverless | worker's own disk (no shared volume); kept while the worker is Inactive | `local,r2` | keep Inactive workers (disk only, about $20/month each at 100 GB); min workers |
| Dedicated box | local disk, downloaded once | `local,r2` | always warm |
| Modal / Cerebrium / others | their volume | `local,copy:<their mount>,r2` | their own min workers |

A fat image (weights baked in) is the same Dockerfile with `--build-arg BUNDLE=<version>/<gpu_class>`. It can be used on any platform where image pulls beat the bundle download.

**Keeping a worker warm (busy hours), also platform-neutral.**
- `GpuBackend` gets one optional method, `set_min_workers(n)`. RunPod and Vast map it to their endpoint's minimum workers; the fake and dedicated backends do nothing.
- The dispatcher applies `SX_EXTEND_PLUS_WARM` (for example `19:00-23:00=1`, ICT) once a minute. Default off.
- Cost while warm: the GPU's hourly price. For example RunPod H100 flex at $5.89/h for 4 h a day is about $700/month. Only turn it on once traffic justifies it.

**Not measured yet**; Phase 3 measures them on the chosen platform:
- Load from local NVMe into VRAM.
- Copy from a network volume to local disk. RunPod measured about 600 MB/s for a 3 GB model, so roughly 50 s for 28 GB if it scales.
- R2 download speed to a fresh host.
- Image pull time with and without baked weights. RunPod notes a 30 GB image can take up to 10 min on a host that has not cached it.

## 6. Error handling

### 6.1 Our side
| Failure | Detected by | Action | User sees | Credits |
|---|---|---|---|---|
| Quote stale or fingerprint mismatch | submit | 409, as today | "Price changed, check again" | none held |
| Insufficient credits or daily cap | submit | 402 / 429, as today | existing messages | none held |
| Queue full | submit | 429 `EXTEND_PLUS_BUSY` | "Extend+ is busy, try in a few minutes" | none held |
| Copy to output volume fails | submit | 503 | "Try again" | released |
| App dies between the reserve and the job-row insert | reaper: billing with a `gpu` stage but no job row | released after the normal reaper TTL (30 min) | the render row shows failed (`/mine` finds no live job) | released |
| App deploy or restart | — | nothing; jobs are DB rows | progress continues | held |
| Dispatcher restart mid-job | start-up | release stale leases, resume polling by `remote_id` | short pause | held |
| Crash during the provider call, before `remote_id` was saved | start-up: job in `submitting` | if this attempt's master already exists in R2, validate it; else start the next attempt under a new prefix (accept a rare duplicate GPU run; the user is never charged twice) | short pause | held |
| R2 source upload fails | dispatch | retry 3× with backoff, then fail | "Something went wrong, credits returned" | released |
| Provider API 5xx or timeout on status | poll | keep polling with backoff until `run_deadline_at` | no change | held |
| Provider auth error (401/403) | submit or poll | Sentry alert, pause dispatch; submit refuses new jobs (503 `EXTEND_PLUS_PAUSED`); queued jobs fail at `expires_at` | "Waiting for GPU", then "credits returned" | held, then released |
| Validation fails (missing file, wrong size or codec, ffprobe error) | settle | retry the run once if attempts < 2, else fail | "Could not finish, credits returned" | released |
| Public copy fails | settle | retry next tick; after 10 min fail | — | held, then released |
| DB unavailable | every step | log, sleep, retry; nothing is half-written (one transaction per step) | stale progress | held |

### 6.2 GPU side
| Failure | Detected by | Action | Credits |
|---|---|---|---|
| Worker returns `ok:false, retryable:true` (`MODEL_LOAD`, `OOM`, `UPLOAD_FAILED`) | poll | resubmit once | held, then released if it fails again |
| Worker returns `ok:false, retryable:false` (`SOURCE_UNREADABLE`, `SOURCE_TOO_LONG`) | poll | fail now | released |
| Worker crash, preemption, provider `FAILED` with no report | poll | treat as retryable once | as above |
| Stuck in provider queue (no capacity) | `queued_deadline_at` (default 30 min after dispatch while still `QUEUED`) | cancel the remote job, fail with `NO_CAPACITY` | released |
| Hang while running | `run_deadline_at` (default 40 min after dispatch); the provider's own execution timeout is also set to 30 min so billing stops even if we are down | cancel, fail with `TIMEOUT` | released |
| Worker uploads after we cancelled | — | `delete_prefix` on cancel and fail; the bucket lifecycle rule removes leftovers | — |
| Partial upload | validation (size, ffprobe) | same as validation failure | — |

### 6.3 Cancel
- **Before dispatch:** the job becomes `cancelled` and the hold is released.
- **After dispatch:** `backend.cancel`, then `cancelled`, then release. This is the recommended beta policy, so we eat at most one GPU run per cancel (see D3).
- **During `finalizing`:** cancel is refused, because the result is about to land.

### 6.4 Money invariants (tested)
1. Every Extend+ billing ends `complete` (captured) or released, within `run_deadline_at` + 10 min.
2. Capture happens only after the public result files exist and passed validation.
3. A job is captured at most once, using the existing ledger idempotency keys.
4. Fal reconcile and the reaper never touch Extend+ stages.

### 6.5 Monitoring
- Sentry in the dispatcher.
- `evaluate_alerts` gets four new metrics: oldest queued job age, failures per hour, holds older than the deadline, and daily GPU spend (sum of `provider_cost_microusd`).
- A daily spend ceiling `SX_EXTEND_PLUS_DAILY_USD` pauses dispatch when reached.

### 6.6 Later: webhook
The worker can POST its report to `/api/extend-plus/callback/{id}` with an HMAC header (`keyed_hash`). That only wakes the dispatcher sooner; polling stays the source of truth. It is skipped for now, because it adds an inbound endpoint for a ~15 s gain on an 8 min job.

## 7. Load and latency

- **VPS:** the app copies ≤95 MB inside the container per submit. The dispatcher's uploads and ffprobes are light network work. The media worker runs only if the user later publishes the result as a post; then it decodes a 3840² HEVC file on 2 cpu. Measure this on SIT and raise `TIMEOUT_PER_SECOND` or downscale first if needed.
- **Throughput:** one warm H100 worker does about 7–8 clips/hour (451 s per 15 s clip). `SX_EXTEND_PLUS_MAX_RUNNING` should equal the endpoint's max workers.
- **User wait:** queue time + cold start + about 7.5 min (H100; ~11 min on PRO 6000) + about 30 s transfer and validation.

**Not measured yet** (Phase 3 measures these; do not extrapolate):
- Serverless cold start with the 28 GB bundle, from each model source (section 5.12).
- Time for 5 s and 10 s clips.
- RunPod Serverless itself (only pods were benchmarked).
- Vast worker boot with an R2 bundle download.
- ffprobe over a presigned URL from the VPS.

## 8. Plan

Each phase ends with a check. Phases 1 and 2 can run in parallel; nothing in Phase 1 needs a GPU.

### Phase 0: decisions (user, before Phase 3)
D1–D6 in section 10. Phase 1 can start with the recommended defaults.

### Phase 1: platform-neutral core (no GPU, no UI)
Branch from `dev`.
1. Migration `extend_plus_jobs` plus `cloud_generation_stages.provider`; bump `EXPECTED_SCHEMA_REVISION`; migration test. **Check:** `alembic upgrade head` / `downgrade -1` on SQLite and on the SIT Postgres copy.
2. `server/extend_plus/jobs.py`: state machine, claim with lease and caps, queue position. **Check:** unit tests for every legal and illegal transition, cap behaviour and stale lease release.
3. `media_store` helpers (`presign_get`, `presign_put`, `head`, `copy`, `delete_prefix`) and `SX_GPU_BUCKET`. **Check:** tests with the fake client (`media_store.set_client`), plus one run against local SeaweedFS.
4. `GpuBackend` interface and `FakeBackend` with failure injection. **Check:** tests for each RemoteState.
5. Billing changes:
   - `provider` on stages.
   - The reaper skips non-fal billings; reconcile filters `provider == "fal"`.
   - `extend_plus` kind in `price_job` and the quote route, the `VIDEO_EXTEND_PLUS` catalog and the `extend_plus_parameters` whitelist.

   **Check:** new tests in `test_billing.py` for the four money invariants. Existing billing, pricing and `test_pricing_docs` tests pass (add a docs page for the catalog entry if `test_pricing_docs` needs one).
6. Dispatcher with `settle`, validation and deadlines, plus the compose service. **Check:** loop tests with FakeBackend for each row of section 6. One test kills the dispatcher between every step and restarts it, and each job still ends captured or released.
7. API routes, the `/mine` live check and the feature flag. **Check:** route tests (owner-only, caps, 409/402/429, cancel in each state).
8. `make test` green.

### Phase 2: worker image (needs a GPU pod for the check only)
1. `handler.py` implements contract v1 on top of `vrop_fast.py` and the runner: download, normalise, render `h1536s2_15s`, encode master/preview/poster, PUT, report.
2. Dockerfile (code only, optional `BUNDLE` build arg), per-platform shims, `ensure_models()` with its three sources, and `publish_bundle.py`. Publish the `h100` bundle to the `vrop-models` R2 bucket.
3. CLI test mode: `python handler.py job.json` with local file URLs.
4. **Check:** on one RunPod H100 pod with the existing `vrop-bench-ne1` volume, run 5 s, 10 s and 15 s clips (one portrait, one landscape, one with no audio) through the CLI against real R2 presigned URLs. Outputs pass the Phase 1 validator, audio is present where the source had it, the master plays without green blocks, and timings are recorded. Terminate the pod afterwards.

### Phase 3: first real backend and pricing
1. Pick the platform (D6). Recommended: RunPod Serverless first, because the account, volumes and setup scripts already exist. Vast is the cheaper second backend once the adapter pattern is proven.
2. Write that backend's adapter and deploy the endpoint: max workers = cap, idle timeout chosen from the cold start, execution timeout 30 min.
3. **Measure:** warm 5/10/15 s times and the real cost per clip from the provider bill. Measure cold start, from job submit to render start, for each model source: network volume copy, R2 download, baked image. Run each on a host that has not seen the image. Keep the fastest as the platform's `VROP_MODEL_SOURCES`, and set the idle timeout from the numbers.
4. Set the catalog price (D1) and `run_deadline_at` from the measurements. Write the numbers into `docs/vr-outpaint-inference-runpod.md`.
5. **Check:** the dispatcher on a laptop against the real endpoint finishes 3 clips end to end, and one is cancelled mid-run with the remote job confirmed cancelled.

### Phase 4: frontend
1. Mode card, quote, submit, progress row, cancel, error messages, Library item with `master_url`.
2. Player fixes from section 5.10: `L180` HEVC probe, `masterPlayable` for HEVC and high-level H.264, master/preview choice in the Library player.
3. **Check:** vitest for the new components and hooks, then a browser run on local staging with FakeBackend (fixture result plays in the 180° player; the laptop browser picks the preview).

### Phase 5: SIT end to end
1. Create the SIT GPU bucket and lifecycle rule, the dispatcher service and the env values. Use the fake backend first.
2. **Fake backend chaos run:** deploy `dev` mid-job, restart the dispatcher mid-job, and inject every failure. Every hold ends captured or released (query the ledger).
3. Switch SIT to the real backend and run 5 real clips from the UI. Check the results on the Quest (HEVC master plays, preview plays in the browser). Watch media-worker load while publishing one result as a post.
4. **Check:** a short SIT report with timings, costs, the invariant query output and screenshots.

### Phase 6: production beta
1. Deploy with `extend_plus_access = admin`. Run 3 clips.
2. Open to an allowlist (D4), and watch alerts and the margin (actual cost vs quoted) for a week.
3. Go to `all` when the failure rate is under 5% and no hold has passed its deadline.

### Phase 7: later
Webhook, second backend (Vast or a dedicated box), per-second pricing, automatic failover to a second backend on `NO_CAPACITY`.

## 9. Testing summary
- **Backend:** pytest on SQLite (`with_for_update` is a no-op there; Postgres-only behaviour is checked on SIT). Covers the state machine, billing invariants, dispatcher with FakeBackend failure injection, routes and the migration.
- **Worker:** CLI runs on a GPU pod. The contract is checked by the same validator the dispatcher uses.
- **Web:** vitest and node tests, as today.
- **Live:** local staging with FakeBackend, then SIT with fake and real backends, then the Quest.
- `make test` before each merge.

## 10. Open decisions

| # | Decision | Recommendation |
|---|---|---|
| D1 | Price: flat per clip or per second | Flat per clip (≤15 s) at the measured 15 s cost × 1.35 for the beta. The quote fixes the price, so a platform switch changes our margin, not the user's price. |
| D2 | Daily credit cap: the `new` tier's 100 credits is about one clip, and `restricted` (50) can't buy one | Leave caps as they are for the beta (allowlisted users are `trusted`: 3000). Revisit before `all`. |
| D3 | Refund on failure or cancel after the GPU started | Full refund on any failure and on cancel before `finalizing`. We eat the GPU cost (≤ ~$0.74) during the beta and track how often. |
| D4 | Beta gating | Admin, then an allowlist, then all (section 5.11). |
| D5 | Retention: source and private files at the provider and in R2; results | Private bucket: 7-day lifecycle. Results: same 30 days as other renders. Add a line to the privacy text that the clip is processed by a GPU provider. |
| D6 | First platform | RunPod Serverless (existing setup), Vast second. Revisit with the Phase 3 numbers. |

## 11. Risks
- **Cold start may be long** (28 GB bundle). This hurts the wait and the cost per clip when traffic is low. Section 5.12 keeps the bundle cached per platform and never merges at boot. Phase 3 measures each source. `SX_EXTEND_PLUS_WARM` keeps one worker warm in busy hours if needed.
- **Provider capacity:** H100 stock varies by region, and `NO_CAPACITY` failures refund but annoy users. A second backend is the fix (Phase 7).
- **Licensing:** the ComfyUI node packs are not cleared for commercial use yet. The user is contacting the authors, and launch depends on it.
- **HEVC playback:** some desktop browsers can't play the master. The preview covers in-browser playback; the Quest check is in Phase 5.
- **Margin drift:** provider price changes don't reach quotes. The actual-cost metric and alert catch drift.
