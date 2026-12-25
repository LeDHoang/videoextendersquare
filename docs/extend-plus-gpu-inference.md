# Extend+ GPU inference: how it works

Status 2026-12-07, branch `extend-plus`. This is the overview. The full design is
[the spec](superpowers/specs/2026-12-06-extend-plus-design.md). The task list is
[the plan](superpowers/plans/2026-12-06-extend-plus.md). The model speed numbers are in
[vr-outpaint-inference-runpod.md](vr-outpaint-inference-runpod.md).

Extend+ is the paid product:

- **In:** a flat mono clip of 1 to 15 s.
- **Out:** a 3840×3840 HEVC mono 180° video, made on a rented GPU.
- **Price:** a start-up part plus a part per second of clip, paid in credits only (§7).

## 1. What is real today

| Part | State |
|---|---|
| Job table, queue, dispatcher, settle, validation, billing, API, web UI | Built and tested (`make test` green on ec669c74) |
| `FakeBackend` (no GPU) | Built. Makes real 3840² HEVC and 2048² H.264 test-pattern files, so the whole path runs on a laptop |
| Worker on Modal (`scripts/vr-outpaint/modal/vrop_modal.py`) | Deployed as `vrop-extend-plus` (H100, or an H200 at the H100 price). Weights come from Hugging Face into the `vrop-weights` volume |
| Real backend (`backends/modal.py`, `ModalBackend`) | Run end to end against the deployed app from a laptop: live progress, delivery, cost record |
| RunPod worker image and R2 model bundle | Not used by the Modal path. Dockerfile and `publish_bundle.py` stay for a RunPod backend |

Going live needs the SIT checks in section 10.

## 2. The big picture

```
 browser                         our VPS (docker compose)                          rented GPU
 ───────                         ────────────────────────                          ──────────
 POST /api/extend-plus/jobs ──▶  app: hold credits, copy source to
                                 output/extend_plus/<id>/source.mp4,
                                 insert extend_plus_jobs row (queued)
                                          │
                                          ▼
                                 gpu-dispatcher (own container, tick 5 s)
                                   1. enforce  deadlines, cancels, crash leftovers
                                   2. poll     provider status every 5 s 
                                   3. dispatch claim queued job, upload source
                                               to private SX_GPU_BUCKET, presign
                                               GET + PUTs, backend.submit() ───────▶  worker (handler.run_job)
                                                                                     download source (GET)
                                                                                     normalise + render
                                                                                     PUT poster, preview,
                                          ◀──── backend.status() = SUCCEEDED ─────  master last
                                   validate outputs (ffprobe on presigned GETs)
                                   settle: copy to public jobs/<id>/, capture
                                   credits, job → complete
 GET /api/extend-plus/jobs/{id} ◀─ (polled every 5 s: phase, queue position, ETA)
 Library plays master (HEVC) or preview (H.264)
```

Three rules hold the design together:

1. **The database is the queue.** Every step commits before the next outside call. A restart
   resumes from the `extend_plus_jobs` rows. Nothing is kept only in memory.
2. **The GPU only ever sees presigned URLs.** It gets no bucket keys and no database access. It
   can read one source file and write three output files under one attempt prefix, until the
   URLs expire.
3. **Nothing is delivered or charged before it is checked.** The dispatcher validates the files
   itself. It never trusts the worker's report.

## 3. The job, step by step

### 3.1 Submit (API, `server/routers/extend_plus.py`)

`POST /api/extend-plus/jobs` checks these in order:

1. Access: `extend_plus_access` is `admin`, `allowlist` or `all`. Admins always pass.
2. The kill switch.
3. The pause flag. A pause gives `503 EXTEND_PLUS_PAUSED`.
4. The dispatcher's heartbeat (`app_settings["extend_plus_heartbeat"]`, written each tick). Over
   5 min old, or none: `503 EXTEND_PLUS_OFFLINE`.
5. The staged clip: flat mono, 1–15 s. A file cut short counts at the length its packets hold.
6. The limits:
   - At most 3 open jobs per user, else `429 EXTEND_PLUS_USER_LIMIT`.
   - At most `SX_EXTEND_PLUS_MAX_QUEUED` (default 10) open jobs in total, else
     `429 EXTEND_PLUS_BUSY`.

It then holds the credits (`create_billing_job`, kind `extend_plus`, credits only). It copies
the source to `output/extend_plus/<id>/source.mp4` and inserts the row as `queued`. The reply is
`202 {job_id}`. If anything after the hold fails, the hold is released and the reply is
`503 JOB_ENQUEUE_FAILED`.

### 3.2 States (`server/extend_plus/jobs.py`)

```
queued ─▶ preparing ─▶ submitting ─▶ submitted ─▶ running ─▶ finalizing ─▶ complete
   │          │             │  ▲          │  │         │  │        │
   │          │             │  └── retry ─┘  │         │  │        └─▶ failed
   └──────────┴─────────────┴────────────────┴─────────┴──┴─▶ failed / cancelled
```

- `transition()` refuses any move not in `ALLOWED`.
- `claim_next()` takes the oldest `queued` row with `FOR UPDATE SKIP LOCKED`. It skips rows that
  have expired or have a cancel requested.
- It claims nothing while `SX_EXTEND_PLUS_MAX_RUNNING` (default 3) jobs are in flight. In flight
  means `preparing`, `submitting`, `submitted`, `running` or `finalizing`.
- A claim is a 5-minute lease. On start, the dispatcher releases leases that a stopped
  dispatcher left behind.

### 3.3 Prepare and submit (`dispatcher._prepare`, `dispatcher._submit`)

1. **Prepare:**
   - Upload the source once to the private bucket at `extend-plus/<id>/source.mp4`.
   - Record whether the source has audio.
   - Delete the local copy once the upload's size matches.
2. **Submit attempt *n*:**
   - Each attempt writes under its own prefix, `extend-plus/<id>/a<n>/`. A late upload from an
     earlier attempt can never be read as this one.
   - Presigned URLs live as long as the run deadline (40 min).
   - The payload is contract v1 (§4). It is never logged or stored.
   - The job moves to `submitting` and the billing stage is marked submitted, both before the
     outside call.
   - `backend.submit()` returns a `remote_id`, and the job moves to `submitted`.
   - If the provider refuses the call (`BackendError(refused=True)`, also any auth error), no run
     exists: the next attempt starts at once, or the job fails with `SUBMIT_FAILED`.
   - Any other submit error (a timeout, a dropped connection) may hide a run the provider took.
     The job stays in `submitting` and is never submitted again (§6).

### 3.4 Poll and finish (`dispatcher._poll_one`, `_check_and_finish`)

- **Polling:** every 5 s the dispatcher asks `backend.status(remote_id)`; a running Modal worker also reports its stage and progress. It writes `{stage, progress}` to the
  Modal Dict `vrop-extend-plus-progress` under its FunctionCall id: the stage from the handler's steps
  (download, render, encode, upload), the render's share from ComfyUI's `VROP_NODE` log lines.
  - `RUNNING` moves the job to `running`.
  - `QUEUED` shows the phase `waiting_gpu`.
- **On `SUCCEEDED`:**
  1. `validate.check_outputs()` runs ffprobe on presigned GETs of the attempt's three files.
  2. The job moves to `finalizing`.
  3. `settle()` delivers the result.
- **On `FAILED` or `CANCELLED`:**
  - If the worker said `retryable: false`, the job fails.
  - Otherwise (a retryable error, a crash, a preemption, no report) the job retries once, unless
    dispatch is paused or the daily ceiling has no room: then it fails.
- **Files that fail validation** fail the job with no retry: the same clip gives the same files. When
  ffprobe could not read a file, the next poll checks again.
- **Cost:** each attempt's cost is added once, from `timings.total`. With no report, it uses the
  wall clock since the submit.

### 3.5 Settle (`server/extend_plus/settle.py`)

`settle()` is the only way a job ends. It is idempotent, so each tick can run it again after a
crash.

**Success:**

1. Copy `master.mp4`, `preview.mp4` and `poster.jpg` to the public `jobs/<id>/`.
2. Write `job.json` last.
3. Mark the `UserRender` `ready` and kept.
4. `capture_stage` and `finalize_job_success`.
5. Move the job to `complete`.

**Failure or cancel:**

1. `fail_stage` (definitive), then `finalize_job_failure`, which releases the hold.
2. Delete the public and GPU prefixes and the local source.
3. Move the job to `failed` or `cancelled`.

Two guards stop a crash from causing a free or lost render:

- A success on a stage that was already released becomes a failure with `RELEASED`.
- A failure on a stage that was already captured becomes a success.

A job that is not `complete` never serves its result. Download, publish and reuse-as-source all
check `jobs.result_withheld()`.

## 4. Worker contract v1

The same JSON goes over every platform. Only the transport changes.

**Request** (the dispatcher builds it in `_submit`):

```json
{
  "contract": 1,
  "job_id": "ab12cd34ef56",
  "preset": "speed_4k",
  "source": {"url": "<presigned GET>", "trim_start": 0.0, "trim_duration": 15.0},
  "outputs": {
    "master":  {"put_url": "<presigned PUT a<n>/master.mp4>",  "content_type": "video/mp4"},
    "preview": {"put_url": "<presigned PUT a<n>/preview.mp4>", "content_type": "video/mp4"},
    "poster":  {"put_url": "<presigned PUT a<n>/poster.jpg>",  "content_type": "image/jpeg"}
  },
  "deadline_s": 1800
}
```

**Success report:**

```json
{"ok": true, "worker_version": "...", "gpu": "NVIDIA H100 80GB HBM3",
 "files": {"master": {"bytes", "sha256", "width", "height", "frames", "codec", "audio"}, "preview": {...}, "poster": {...}},
 "timings": {"download", "normalise", "render", "model_source", "model_load", "encode", "upload", "total"}}
```

**Error report:** `{"ok": false, "error_code", "retryable", "detail", "timings"}`. `detail` has
URLs redacted. `timings.total` is set on errors too, because a failed run is billed.

### 4.1 What the worker does (`handler.run_job`)

1. **Download** the source from the presigned GET.
2. **Normalise** (`media.normalise`):
   - Cut the trim.
   - Convert to 24 fps constant frame rate.
   - Scale the long side to 1280 or less.
   - Drop the audio and encode as x264 CRF 12.
3. **Count frames:** `frames = min(frames_for(trim), 8·⌊(n−1)/8⌋+1)`. Here
   `frames_for(d) = min(361, 8·⌊(⌊24d⌋−1)/8⌋+1)`, so a 15 s clip gives 353 frames. Fewer than 17
   frames is `SOURCE_UNREADABLE`.
4. **Render** in one warm ComfyUI on `127.0.0.1:8189`:
   - First `h1536s2_15s_2k`, which makes the 2176² output.
   - Then `h1536s2_15s`, which reuses the first pass's latents. Only its 3840² save runs.
5. **Encode:**
   - Master: the 3840² render with the source audio muxed back (AAC). HEVC, tag `hvc1`.
   - Preview: the 2176² render scaled to 2048², H.264, with the audio.
   - Poster: a JPEG of the preview's middle frame.
6. **Upload** with PUT in this order: poster, preview, then **master last**. A master in the
   bucket means the attempt finished. The dispatcher relies on this after a crash in
   `submitting` (§6).

The worker never raises. Every error becomes a report. The deadline (`deadline_s`, 1800 s)
starts before the cold boot, so a slow model load counts against it.

### 4.2 Error codes

| Code | Retryable | Cause |
|---|---|---|
| `SOURCE_UNREADABLE` | no | Download or decode failed, or the trim is under 1 s |
| `SOURCE_TOO_LONG` | no | Trim is over 15 s |
| `MODEL_LOAD` | yes | Bundle download or check failed, or ComfyUI did not start |
| `OOM` | yes | CUDA out of memory |
| `UPLOAD_FAILED` | yes | A PUT failed |
| `RENDER_FAILED` | no | ComfyUI execution error |
| `ENCODE_FAILED` | no | ffmpeg mux or encode failed |
| `DEADLINE` | no | Worker passed `deadline_s` |

The dispatcher adds its own codes:

| Code | Meaning |
|---|---|
| `VALIDATION_FAILED` | Outputs failed the checks in §4.3. Retried once |
| `TIMEOUT` | Run deadline of 40 min passed |
| `NO_CAPACITY` | Still queued at the provider after 30 min |
| `EXPIRED` | Not started within 60 min |
| `SUBMIT_FAILED` | The provider refused the submit on every attempt |
| `SUBMIT_LOST` | A submit with no answer (or a crash during it) left no files by the 30 min queued deadline |
| `FINALIZE_FAILED` | Delivery made no progress for 10 min |
| `PROVIDER_FAILED` | Failed with no report |
| `RELEASED` | See the guard in §3.5 |

### 4.3 Validation (`server/extend_plus/validate.py`)

All of these must hold before anything is delivered or charged:

- `master.mp4` is 3840×3840 HEVC with tag `hvc1`.
- `preview.mp4` is 2048×2048 H.264.
- `poster.jpg` is a JPEG (`mjpeg`).
- Each file is 300 MiB or less.
- Each video lasts between `(frames−8)/24` and `frames/24` seconds, ±0.2 s.
- Each video has audio if and only if the source had audio.

## 5. Model files and cold start (`worker/models.py`)

A bundle is `bundles/<version>/<gpu_class>/` in the R2 bucket `vrop-models`. It holds:

- The fp8-merged transformer.
- The VAEs.
- `te_cache/` with the cached text encode.
- `manifest.json`, which lists every file's size and sha256.

The text encoder ships as a **stub**: an empty sparse file with the same size and mtime. The
cache is keyed on those, so on a cache hit the encoder is never read. The bundle is built per GPU
class because the fp8 merge's rounding depends on the GPU model. Build one with
`publish_bundle.py` on a pod of that class. A bundle is never overwritten.

At the first job, `ensure_models()` tries each source in the order of `VROP_MODEL_SOURCES`:

| Source | What it does |
|---|---|
| `local` | The manifest on disk matches and every file has its size. Nothing to copy (a fat image or a warm disk) |
| `copy:<path>` | Copy from a platform cache, such as a RunPod network volume, and hash in one pass. Never mmap straight off the mount: those reads stalled |
| `r2` | Parallel 64 MiB ranged GETs (16 threads), then sha256. Then write back to the first writable `copy:` cache |

The manifest is removed first and written last, so a copy that was cut off is never taken as
complete. Later jobs on the same worker report `model_source: "warm"` and `model_load: 0`.

Image options (`worker/Dockerfile`, CUDA 12.8 runtime, ComfyUI v0.44.0):

- **Slim (default):** code only. The bundle comes at the first job.
- **Fat:** `--build-arg BUNDLE=<version>/<gpu_class>` bakes the bundle in. R2 credentials go in
  as BuildKit secrets.
- **Known gap:** the fat image does not yet set `VROP_BUNDLE` and `VROP_GPU_CLASS` from the
  ARG. Fix this before the Phase 3 build.

Two entry points wrap the same `run_job`:

- `runpod_shim.py`: the RunPod Serverless handler. The input is the contract and the output is
  the report.
- `http_shim.py`: a dedicated box. `POST /run` with `Authorization: Bearer $VROP_HTTP_TOKEN`
  runs one job at a time.

You can also run the handler as a CLI: `python handler.py job.json`. `file://` URLs work there.
See [the worker README](../scripts/vr-outpaint/worker/README.md).

## 6. Error handling and recovery

Each tick runs `_enforce_one` on every open job, before polling:

| Situation | Action |
|---|---|
| Cancel requested (not `finalizing`) | Cancel the remote job, count its cost, settle as `cancelled` |
| `queued` or `preparing` past `expires_at` (60 min) | Fail with `EXPIRED` |
| `preparing` with its lease expired (an upload error or a crash) | Put it back to `queued` |
| `finalizing` with no heartbeat for 10 min | Fail with `FINALIZE_FAILED` |
| Past `run_deadline_at` (40 min after submit) | Cancel the remote job, fail with `TIMEOUT` |
| `submitting` (a lost submit reply, or a crash between commit and `remote_id`) | The provider may be running the attempt with no id here, so it is never submitted again. Once `master.mp4` is in the attempt prefix, count the wall clock since the submit as its cost, validate and finish. Past the queued deadline (30 min) with no master, fail with `SUBMIT_LOST`. A run that lands later bills once and is never delivered |
| `submitted`, still `QUEUED` at the provider after 30 min | Cancel, fail with `NO_CAPACITY` |

More rules:

- **Retries:** `MAX_ATTEMPTS = 2`. A job whose hold was already released never runs again.
- **One bad job never stops the others.** `_each` rolls back and logs, and the next tick tries
  again.
- **Pause:** the flag is `app_settings["extend_plus_paused"]` = `{reason, at}`. While it is set,
  dispatch stops, nothing is retried and new submits get 503. Three things set it:
  - A provider 401 or 403 (`BackendError(auth=True)`).
  - Today's booked GPU spend leaving no room under `SX_EXTEND_PLUS_DAILY_USD` for one more run at its
    worst case (the 40 min run deadline plus the idle tail: $3.73 at $5.53/h). Runs in flight count at
    that worst case too; when only they take the room, dispatch waits without a pause.
  - An admin.

  An admin sets and clears it on the EXTEND+ card of the staff console, or with `PUT /api/admin/extend-plus` and `{"unpause": true, "reason": ...}`. The
  same route sets `access` and `allowlist`.
- **Cancel by the user:** `POST /api/extend-plus/jobs/{id}/cancel`. It gives
  `409 EXTEND_PLUS_FINALIZING` once delivery has started and `409 EXTEND_PLUS_FINISHED` after it. A
  cancel answered with 202 is never charged: the route sets its flag in one conditional `UPDATE`, and
  the dispatcher locks the row before it starts the delivery.
- **Secrets:**
  - Presigned URLs are never logged or stored.
  - Sentry events and breadcrumbs drop the query strings.
  - `ffprobe` errors carry no URL.
  - The worker redacts URLs in `detail`.
  - **Open item:** a real backend must not put presigned URLs into `BackendError` text or into
    `status.error`. That text is stored in `error_detail`.

## 7. Money

- **Price:** $0.1597 start-up + $0.0310 per started second the worker renders, times the usual
  1.35 markup, rounded up (`core/models.py` `VIDEO_EXTEND_PLUS`, `core/pricing.py`
  `quote_extend_plus`). 1 s = 26 credits, 5 s = 43, 10 s = 64, 15 s = 85. Fitted on Modal H100 at
  $5.53/h all-in, 2026-12-11: a 5 s clip held the container 235 s and a 15 s clip 437 s (boot,
  download, render, encode, upload and a 60 s idle tail), so 134 s + 20.2 s per clip second. The
  idle tail is now 30 s (`scaledown_window=30`, about one cold boot: idling longer than a reboot
  costs rarely pays at low traffic), so 104 s + 20.2 s, the start-up price $0.2058 − $0.0461.
- **Billing rows:** the stage is `extend_plus` with provider `"gpu"`. The credits are held at
  submit, captured only in `settle` success, and released on any failure or cancel.
- **Interaction with other billing jobs:**
  - The billing reaper skips gpu billings while the Extend+ job is still open.
  - The fal reconcile skips gpu stages.
- **Our GPU cost:** `gpu_seconds × SX_EXTEND_PLUS_GPU_USD_PER_H`, stored as
  `provider_cost_microusd`. `gpu_seconds` is the container time the provider bills. Each job adds
  its time and the idle before it on its container (`container.idle_before_s`, at most the tail);
  a container's first job also adds its boot (`container.boot_s`) and the one idle tail before
  scale-down (`SX_EXTEND_PLUS_IDLE_S`). So the jobs of one container add up to what it bills. A
  failed or timed-out run is counted too, with a tail of its own. The daily total for the spend
  cap also counts the workers kept warm (`SX_EXTEND_PLUS_WARM`): count × hours × rate, stored in
  the app setting `extend_plus_warm_spend`. Jobs on a warm worker add their time again, so that
  part errs high.
- **GPU bucket:** a delivered job's `extend-plus/<id>/` (source and attempt files) is deleted once
  it is complete; a failed job's at release. A failed delete leaves it to a lifecycle rule.
- **New-account cap:** the daily cap for new accounts is 100 credits, so a new account can make
  one Extend+ a day. This is a product decision still open.

## 8. Switching or adding a GPU platform

The platform sits behind one small interface (`server/extend_plus/backends/base.py`):

```python
class GpuBackend(Protocol):
    name: str
    def submit(self, job_id: str, payload: dict) -> str: ...  # returns remote_id
    def status(self, remote_id: str) -> RemoteStatus: ...     # QUEUED/RUNNING/SUCCEEDED/FAILED/CANCELLED/UNKNOWN
    def cancel(self, remote_id: str) -> None: ...             # best effort, idempotent
    def set_min_workers(self, n: int) -> None: ...            # warm workers
```

To add a platform:

1. Write `backends/<platform>.py`.
   - `submit` sends the contract JSON and returns the provider's id.
   - `status` maps the provider's state to `RemoteState` and puts the worker's report in
     `output`.
   - Raise `BackendError(auth=True)` on 401 or 403.
   - Raise `BackendError(refused=True)` only when the provider surely did not take a submit (an
     error response, a refused connection). A timeout after sending must not set it.
   - `set_min_workers(n)` sets the endpoint's always-on workers; 0 must scale them away.
   - Never echo a URL in an error.

   `backends/modal.py` is the worked example. `submit` spawns `Worker.job` on the deployed app.
   `status` polls `FunctionCall.get(timeout=0)`. Modal does not tell queued from running, so the
   worker's progress entry does: none yet (Modal still waits for a GPU, or boots one) is QUEUED,
   which the provider queue deadline cancels as `NO_CAPACITY`; an unreadable entry counts as
   running, and a running job never goes back to waiting. A cancelled call comes back as a bare `RemoteError` and maps to CANCELLED.
   `set_min_workers` calls `update_autoscaler(min_containers=n)`; a redeploy resets it until the
   number changes again.
2. Register it in `_BACKENDS` in `backends/__init__.py`.
3. Run the same worker image there. Use `runpod_shim.py` for RunPod Serverless or
   `http_shim.py` for a dedicated box or Vast. Modal calls `run_job` from its own app
   (`scripts/vr-outpaint/modal/vrop_modal.py`). Point `VROP_MODEL_SOURCES` at that platform's
   cache, for example `local,copy:/runpod-volume/vrop,r2`.
4. Set `SX_EXTEND_PLUS_BACKEND=<name>` and restart `gpu-dispatcher`.

Each job row stores its `backend`, so jobs already running finish on the backend that started
them. The job table, settle, validation, billing, API and UI do not change.

## 9. Configuration

On the VPS (`.env`, read by `app` and `gpu-dispatcher`):

| Variable | Default | Meaning |
|---|---|---|
| `SX_EXTEND_PLUS_ENABLED` | off | Feature on (`features.extend_plus` in `/api/config`) |
| `SX_EXTEND_PLUS_BACKEND` | none | `fake` or `modal`. **The dispatcher exits 1 if it is unset**, so a missing value never falls back to fake and charges for test patterns |
| `SX_MODAL_APP` | `vrop-extend-plus` | Deployed Modal app, for `modal` |
| `SX_MODAL_CLASS` | `Worker` | Class in that app with the `job` method |
| `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` | none | Modal's own token (or `~/.modal.toml`). The backend reads neither itself |
| `SX_GPU_BUCKET` | none | Private R2 bucket for sources and attempt outputs. Empty means no dispatch |
| `SX_EXTEND_PLUS_MAX_RUNNING` | 3 | Jobs in flight at once (one Modal H100 or H200 container each) |
| `SX_EXTEND_PLUS_MAX_QUEUED` | 10 | Open jobs in total before `EXTEND_PLUS_BUSY` |
| `SX_EXTEND_PLUS_GPU_USD_PER_H` | none | GPU price per hour, for the cost record. Use the endpoint's real price (the flex price for flex workers) |
| `SX_EXTEND_PLUS_IDLE_S` | 30 | Idle seconds a worker bills after its last job before it scales down (Modal `scaledown_window`) |
| `SX_EXTEND_PLUS_DAILY_USD` | none | Daily spend cap (UTC day). Set it well above one worst-case run ($3.73 at $5.53/h), or dispatch pauses at once |
| `SX_EXTEND_PLUS_WARM` | none | Warm workers by time of day, `"HH:MM-HH:MM=N, ..."` in ICT. Checked once a minute; the provider is called only when the number changes |

**With a real backend the dispatcher exits 1 unless both spend variables are set above 0**, so GPU
spend is always counted and capped. Warm workers drop to 0 when the feature is off, the schedule
is empty or outside its windows, dispatch is paused, or the dispatcher stops. The first minute
after a start also sets 0, clearing what an earlier dispatcher left. A dispatcher that is killed
(not stopped) leaves the last number on the endpoint until it starts again.

In the database (`app_settings`): `extend_plus_access`, `extend_plus_allowlist` and
`extend_plus_paused`.

On the worker:

- `VROP_BUNDLE`, `VROP_GPU_CLASS` and `VROP_MODEL_SOURCES`.
- `VROP_MODELS_R2_ENDPOINT`, `VROP_MODELS_R2_ACCESS_KEY_ID` and
  `VROP_MODELS_R2_SECRET_ACCESS_KEY` (read-only, `vrop-models` only).
- `VROP_WORKER_VERSION`.
- For `http_shim` only: `VROP_HTTP_TOKEN`.

Fixed timers (`server/extend_plus/config.py`, `dispatcher.py`):

| Timer | Value |
|---|---|
| Tick | 5 s |
| Poll | 15 s |
| Expires (queued or preparing) | 60 min |
| Provider queue | 30 min |
| Run | 40 min (worker's own deadline: 30 min) |
| Finalize stale | 10 min |
| Claim lease | 5 min |
| Attempts | 2 |

The UI's ETA uses an 8 min run plus 2 min start per job ahead in the queue.

## 10. Before SIT or production

Done: the Modal app is deployed and has run jobs through `ModalBackend`; cold start and run time
are measured; the GPU price is set (5.53 USD/h). Setup steps: `docs/deploy-runbook.md` §Extend+.

Still to check on SIT:

- `SKIP LOCKED` on Postgres.
- A dispatcher restart while a job is running.
- HEVC master playback on Quest.

## 11. File map

| Path | Role |
|---|---|
| `server/extend_plus/config.py` | Switches, limits, timers, access |
| `server/extend_plus/jobs.py` | State machine, claim, leases, `result_withheld` |
| `server/extend_plus/dispatcher.py` | The `gpu-dispatcher` loop: enforce, poll, dispatch, warm, spend |
| `server/extend_plus/settle.py` | Deliver and capture, or release and clean up |
| `server/extend_plus/validate.py` | ffprobe checks on the attempt's outputs |
| `server/extend_plus/backends/` | `GpuBackend` interface, `FakeBackend`, `ModalBackend`, registry |
| `server/routers/extend_plus.py` | Submit, status and cancel API |
| `compose.yaml` service `gpu-dispatcher` | Profile `extend-plus`, 0.5 CPU, 512 MB, no healthcheck |
| `scripts/vr-outpaint/worker/handler.py` | Contract v1 `run_job`, ComfyUI render |
| `scripts/vr-outpaint/worker/media.py` | Download, normalise, mux, encode, PUT, redact |
| `scripts/vr-outpaint/worker/models.py` | `ensure_models`: bundle from local, cache or R2 |
| `scripts/vr-outpaint/worker/publish_bundle.py` | Build and upload a bundle |
| `scripts/vr-outpaint/worker/runpod_shim.py`, `http_shim.py` | Platform entry points |
| `scripts/vr-outpaint/worker/Dockerfile` | Worker image |
