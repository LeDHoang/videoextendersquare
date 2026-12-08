# Extend+ Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Paid Extend+: a flat mono clip of 15 s or less in, a 3840² HEVC mono 180° video out, run on a rented GPU through a durable queue that never touches the normal job path.

**Architecture:** Durable `extend_plus_jobs` rows. A new `gpu-dispatcher` container claims rows, uploads the source to a private R2 bucket and submits through a `GpuBackend` adapter (only `FakeBackend` in this plan). It polls, validates the outputs, copies them to the public `jobs/<hash>/` prefix and settles credits. A worker image (code only) loads a model bundle from R2 or a platform cache and implements a JSON contract.

**Tech Stack:** FastAPI, SQLAlchemy + alembic (SQLite tests, Postgres prod), boto3 (R2), React + vitest, ComfyUI worker (Python), Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-06-extend-plus-design.md`. Read sections 5–6 before any task.

**Branch:** `extend-plus` (from `origin/dev @ 084e7528`). Run everything from the repo root of that worktree. Workers in a git worktree must set `PYTHON_DOTENV_DISABLED=1` for pytest and alembic.

**Out of this plan (ops, after review):** spec Phase 3 (real backend adapter, endpoint, measurements, final price), Phase 5 (SIT), Phase 6 (prod beta), Phase 7.

## Global Constraints

- Feature off unless `SX_EXTEND_PLUS_ENABLED=1`. Access: `app_settings["extend_plus_access"]` ∈ `admin` | `allowlist` | `all`, default `admin`. Allowlist key `app_settings["extend_plus_allowlist"]` is a list of user ids.
- Billing kind `extend_plus`; stage name `extend_plus`; model id `echo/extend-plus-180-4k`; stage `provider` `"gpu"` (fal stages `"fal"`).
- `UserRender` row: `kind="video"`, `role="ext180"` (`role` is `String(8)`), `projection="equirect180"`.
- Job id: `uuid.uuid4().hex[:12]`, used as the `UserRender` id, the billing `job_id` and the `extend_plus_jobs.id`.
- Limits: trim 1–15 s; frames = `min(361, 8 * ((floor(trim_duration * 24) - 1) // 8) + 1)`; output fps 24; expected duration = frames / 24 (validator tolerance 0.2 s).
- Caps: `SX_EXTEND_PLUS_MAX_RUNNING` (default 1), `SX_EXTEND_PLUS_MAX_QUEUED` (default 10, non-terminal jobs in total), at most 3 non-terminal jobs per user.
- Timers: `expires_at` = created + 60 min while not dispatched. At dispatch: `queued_deadline_at` = now + 30 min (remote still QUEUED), `run_deadline_at` = now + 40 min. A `finalizing` job stale for 10 min fails. Max 2 attempts. Poll every 15 s; loop tick 5 s.
- Placeholder provider cost $0.74 per clip, which is 100 credits under `credits_for_cost` (1.35 markup, $0.01 per credit).
- Private bucket env `SX_GPU_BUCKET`. Keys: `extend-plus/<job_id>/source.mp4`, and per attempt `extend-plus/<job_id>/a<n>/{master.mp4,preview.mp4,poster.jpg}`.
- Outputs: master 3840×3840 HEVC `hvc1`; preview 2048×2048 H.264; poster JPEG; size per file > 0 and ≤ 300 MB.
- Presigned URLs never appear in logs.
- Capture only in `settle()` after validation and the public copy.
- New error codes: `EXTEND_PLUS_DISABLED` (404), `EXTEND_PLUS_BUSY` (429), `EXTEND_PLUS_USER_LIMIT` (429), `EXTEND_PLUS_PAUSED` (503), `EXTEND_PLUS_SOURCE` (400).
- Migration revision `20261207_0034`, `down_revision = "20261206_0033"`; use `op.batch_alter_table`.
- Never add Co-Authored-By or "Generated with" lines to commits.
- `make test` green before the branch is called done.

## Review Focus

1. **App restarts between the credit reserve and the job-row insert.** The hold must be released by the reaper after its TTL, not kept forever. Test in Task 6: `test_reaper_releases_gpu_billing_without_job_row`.
2. **A late upload from a cancelled or retried attempt.** It must never become the delivered result. Test in Task 8: `test_retry_ignores_attempt_one_files`.
3. **The dispatcher dies at every step boundary.** Every billing still ends captured or released. Test in Task 8: `test_crash_at_each_step_settles`.
4. **A source with no audio track.** It must succeed with a silent result, not fail validation. Tests in Task 4 (`test_mux_audio_skips_silent_source`) and Task 8 (`test_validation_accepts_silent_when_source_silent`).
5. **A quote made for normal Extend reused for Extend+, or the reverse.** It must be refused (409), so a cheap quote can't pay for an expensive job. Test in Task 9: `test_video_quote_rejected_for_extend_plus`.

---

## Parallel waves

| Wave | Tasks (parallel inside a wave) | Needs |
|---|---|---|
| A | 1 DB · 2 Storage · 3 Backends · 4 Worker · 5 Player | — |
| B | 6 Billing · 7 Job service | 1 |
| C | 8 Dispatcher · 9 API · 10 Frontend | 2, 3, 6, 7 (Task 10 needs only Task 9's interface block) |
| D | 11 Integration check | all |

Tasks in one wave touch disjoint files. Each runs in its own worktree from the `extend-plus` tip after the previous wave merged.

---

### Task 1: Schema

**Files:**
- Create: `migrations/versions/20261207_0034_extend_plus_jobs.py`
- Modify: `server/social/models.py` (add `ExtendPlusJob`; add `provider` to `CloudGenerationStage` at ~1140-1166), `server/social/database.py:14`
- Test: `tests/test_migration_extend_plus.py`

**Interfaces:**
- Produces: `ExtendPlusJob` (table `extend_plus_jobs`) with columns exactly as spec §5.1:
  - `id String(32) PK`, `user_id String FK users.id index`, `status String(16) index`, `phase String(32)`, `progress Float default 0`
  - `backend String(24)`, `remote_id String(160) index nullable`, `attempts Integer default 0`
  - `claimed_at`, `heartbeat_at`, `last_polled_at`, `expires_at`, `queued_deadline_at`, `run_deadline_at` (all `DateTime(timezone=True)`)
  - `cancel_requested Boolean default False`
  - `params JSON`, `source_rel String(255)`, `source_key String(255)`, `result_prefix String(255)`, `result JSON`
  - `gpu_seconds Float`, `provider_cost_microusd Integer`, `error_code String(40)`, `error_detail String(500)`
  - `created_at`, `updated_at`, `started_at`, `finished_at`
- Produces: `CloudGenerationStage.provider = Column(String(16), nullable=False, default="fal", server_default="fal")`.
- `EXPECTED_SCHEMA_REVISION = "20261207_0034"`.

- [ ] **Step 1: Write failing test**: `test_upgrade_adds_extend_plus_jobs_and_stage_provider`. Run `alembic upgrade head` on a temp SQLite file (copy the pattern of the newest `tests/test_migration_*.py`). Assert:
  - table `extend_plus_jobs` exists with the columns above;
  - `cloud_generation_stages.provider` exists and an existing row reads `"fal"`;
  - `downgrade -1` removes both.
- [ ] **Step 2: Run** `PYTHON_DOTENV_DISABLED=1 .venv/bin/python -m pytest tests/test_migration_extend_plus.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement** the migration, the model and the revision bump.
- [ ] **Step 4: Run** the test, then `.venv/bin/python -m pytest -q tests/test_billing.py tests/test_migration_*.py`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(extend-plus): extend_plus_jobs table and stage provider`.

### Task 2: R2 helpers for the private GPU bucket

**Files:**
- Modify: `server/media_store.py`
- Test: `tests/test_media_store_gpu.py`

**Interfaces:**
- Produces, all in `server/media_store.py`, using `client()` (tests inject a fake through `set_client`). Each helper raises `MediaStoreError` on failure unless the description says otherwise.
  - `gpu_bucket() -> str`: `SX_GPU_BUCKET`, stripped. `""` means the feature cannot dispatch.
  - `presign_get(bucket: str, key: str, ttl_s: int) -> str`: `generate_presigned_url("get_object", ...)`.
  - `presign_put(bucket: str, key: str, ttl_s: int, content_type: str) -> str`: signs `ContentType`, so the worker must send the same header.
  - `head(bucket: str, key: str) -> int | None`: the size in bytes, or None when missing.
  - `upload_to(bucket: str, local: str | Path, key: str) -> None`.
  - `copy_to_public(src_bucket: str, src_key: str, dst_key: str) -> None`: server-side `copy_object` into `R2_PUBLIC_BUCKET` with the `content_type(dst_key)` and `CACHE_CONTROL` of `_upload`. On a provider refusal, fall back to `download_fileobj` + `upload_fileobj` through a temp file.
  - `delete_prefix(bucket: str, prefix: str) -> int`: list + batched `delete_objects` (`_DELETE_BATCH`). Never raises; logs and returns the count.
  - `redact(url: str) -> str`: the URL without its query string, for logs.

- [ ] **Step 1: Write failing tests**, with a fake client recording calls:
  - `test_presign_put_signs_content_type`: `Params` has `ContentType` and `ExpiresIn == ttl_s`.
  - `test_head_missing_returns_none`: fake raises a `{"Error": {"Code": "404"}}` error, result is None.
  - `test_copy_to_public_falls_back_to_stream`: `copy_object` raises, the object still lands in the public bucket.
  - `test_delete_prefix_batches`: 2500 keys give 3 delete calls.
  - `test_redact_drops_query`: `redact("https://x/a.mp4?X-Amz-Signature=s") == "https://x/a.mp4"`.
- [ ] **Step 2: Run** `.venv/bin/python -m pytest tests/test_media_store_gpu.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement** the helpers.
- [ ] **Step 4: Run** the tests plus `tests/test_media_store*.py`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(extend-plus): presign, head, copy and prefix delete for the GPU bucket`.

### Task 3: GPU backend interface and FakeBackend

**Files:**
- Create: `server/extend_plus/__init__.py` (empty), `server/extend_plus/backends/__init__.py`, `server/extend_plus/backends/base.py`, `server/extend_plus/backends/fake.py`
- Test: `tests/test_extend_plus_backends.py`, fixture `tests/fixtures/extend_plus/` (tiny clips made by ffmpeg in a session fixture, not committed binaries)

**Interfaces:**
- Produces in `base.py`:
  - `class RemoteState(str, Enum)`: `QUEUED`, `RUNNING`, `SUCCEEDED`, `FAILED`, `CANCELLED`, `UNKNOWN`.
  - `@dataclass class RemoteStatus`: `state: RemoteState; output: dict | None = None; error: str | None = None; progress: float | None = None`.
  - `class BackendError(Exception)` with attribute `auth: bool = False` (True for 401/403, so the dispatcher pauses).
  - `class GpuBackend(Protocol)`: `name: str`; `submit(job_id: str, payload: dict) -> str`; `status(remote_id: str) -> RemoteStatus`; `cancel(remote_id: str) -> None`; `set_min_workers(n: int) -> None`.
- Produces in `backends/__init__.py`: `get_backend(name: str | None = None) -> GpuBackend`. Default name is `SX_EXTEND_PLUS_BACKEND`, else `"fake"`; an unknown name raises `ValueError`. The registry is a dict, so a later `runpod.py` adds one line.
- Produces in `fake.py`: `FakeBackend(name="fake")`. State is in memory, keyed by `remote_id = "fake-" + uuid hex`.
  - `submit` stores the payload. Each `status` call advances QUEUED → RUNNING → SUCCEEDED.
  - On reaching SUCCEEDED, it PUTs fixture files (master 3840² HEVC, preview 2048² H.264, poster JPEG, each made with ffmpeg at 24 fps and the payload's frame count) to the payload's `put_url`s with `urllib.request` and header `Content-Type`. It returns the contract-v1 `ok: true` report (spec §5.4).
  - Failure injection is a class attribute `FakeBackend.script: dict[str, str]`, job_id to one of `"retryable"`, `"fatal"`, `"stuck_queued"`, `"hang"`, `"provider_failed"`, `"auth"`, `"no_upload"`, `"bad_codec"`.
  - `cancel` sets CANCELLED. `set_min_workers` records the value.

- [ ] **Step 1: Write failing tests**:
  - `test_fake_happy_path_puts_three_files`: uses a local `http.server` that accepts PUT and records bodies and content types. Three PUTs; the final status is SUCCEEDED with `output["ok"] is True`.
  - `test_fake_script_fatal`: FAILED with `output == {"ok": False, "error_code": "SOURCE_UNREADABLE", "retryable": False, ...}`.
  - `test_fake_auth_raises_backend_error_auth`: `BackendError.auth is True`.
  - `test_get_backend_unknown_raises`.
- [ ] **Step 2: Run** `.venv/bin/python -m pytest tests/test_extend_plus_backends.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement** the backend modules.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(extend-plus): GPU backend interface and fake backend`.

### Task 4: Worker image, contract handler and model bundle loader

**Files:**
- Create in `scripts/vr-outpaint/worker/`:
  - `handler.py` (contract v1, CLI `python handler.py job.json`)
  - `media.py` (normalise, mux audio, encode preview/poster, PUT with retries)
  - `models.py` (`ensure_models`)
  - `publish_bundle.py`
  - `Dockerfile`
  - shims `runpod_shim.py` and `http_shim.py`
  - `README.md`
- Modify: `scripts/vr-outpaint/runai/build_runai.py` (optional 3rd argv `FRAMES`, default 361, used for the `*_15s*` prompts); `scripts/vr-outpaint/README.md` (one row for `worker/`)
- Test: `tests/test_vrop_worker.py` (imports by path; no GPU and no ComfyUI)

**Interfaces:**
- Consumes: contract v1 (spec §5.4), `vrop_fast._video_codec`, and prompts `h1536s2_15s_2k` then `h1536s2_15s` run in one warm ComfyUI. The second reuses the first's latents.
- Produces:
  - `frames_for(trim_duration: float) -> int`: the Global Constraints formula.
  - `normalise(src: Path, dst: Path, trim_start: float, trim_duration: float) -> int`: trims and converts to 24 fps CFR with ffmpeg; returns the frame count.
  - `mux_audio(video: Path, source: Path, trim_start: float, duration: float, dst: Path) -> bool`: `-c:v copy`, AAC audio. Returns False and copies the video as is when the source has no audio stream.
  - `encode_preview(src_2k: Path, dst: Path) -> None`: 2048² H.264 from the 2176² output.
  - `encode_poster(src: Path, dst: Path) -> None`: a JPEG of the middle frame.
  - `put_file(url: str, path: Path, content_type: str) -> None`: 3 tries, then raises `UploadFailed`.
  - `run_job(job: dict) -> dict`: the full contract. It never raises; any error becomes `{"ok": False, "error_code", "retryable", "detail"}`. Codes and retryable flags:
    - `SOURCE_UNREADABLE` and `SOURCE_TOO_LONG`: retryable False.
    - `MODEL_LOAD`, `OOM`, `UPLOAD_FAILED`: retryable True.
    - `RENDER_FAILED`, `ENCODE_FAILED`, `DEADLINE`: retryable False.
    It PUTs the master last. Each file's report carries `{bytes, sha256, width, height, frames, codec, audio}`. `timings` includes `model_source` and `model_load`.
  - `ensure_models(bundle: str, gpu_class: str, dest: Path, sources: str) -> dict`. `sources` is the `VROP_MODEL_SOURCES` string, e.g. `"local,copy:/runpod-volume/vrop,r2"`. Returns `{"source": str, "seconds": float}`. Order and rules as spec §5.12:
    - `local` needs a manifest match.
    - `copy:` copies to `dest`, then checks.
    - `r2` downloads with ranged parallel GETs (bucket `vrop-models`, key `bundles/<bundle>/<gpu_class>/`, read-only creds `VROP_MODELS_R2_*`) and checks sha256.
    - `manifest.json` is written last.
    - After an `r2` fallback it writes back to the first writable `copy:` path.
  - `publish_bundle.py --gpu-class h100 --bundle <version>`: run on a GPU pod. It runs the fp8 merge, caches the text encode, writes the manifest and uploads.
  - Dockerfile: CUDA base with the pinned ComfyUI v0.44.0, node packs and venv as in `runai/setup_env.sh`. No weights by default; `ARG BUNDLE` (when set) runs `ensure_models(..., sources="r2")` at build time.
  - `runpod_shim.py` is `runpod.serverless.start({"handler": lambda e: run_job(e["input"])})`. `http_shim.py` serves `POST /run` (dedicated box).

- [ ] **Step 1: Write failing tests** (they use ffmpeg from PATH; skip if missing):
  - `test_frames_for`: `frames_for(15) == 353`, `frames_for(10) == 233`, `frames_for(1) == 17`, `frames_for(20) == 361`.
  - `test_normalise_trims_to_24fps`: a 30 fps 3 s clip with trim 0.5/2.0 gives 48 frames at 24 fps.
  - `test_mux_audio_keeps_audio` and `test_mux_audio_skips_silent_source` (returns False and the output has no audio stream).
  - `test_ensure_models_prefers_local_then_copy_then_r2`: temp dirs plus a fake R2 client. A missing manifest falls through; a corrupt sha256 is rejected; an `r2` fallback writes back to the `copy:` dir.
  - `test_run_job_bad_source_is_not_retryable`: a URL to a text file gives `error_code == "SOURCE_UNREADABLE"` and `retryable is False`.
  - `test_run_job_upload_failure_is_retryable`: the PUT server returns 500, giving `UPLOAD_FAILED` and `retryable is True`. The ComfyUI step is stubbed by a monkeypatched `render(...)`.
- [ ] **Step 2: Run** `.venv/bin/python -m pytest tests/test_vrop_worker.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement** the worker modules, Dockerfile, shims and README (how to run the CLI on a pod, env vars, `VROP_MODEL_SOURCES` per platform per spec §5.12).
- [ ] **Step 4: Run** the tests. Expected: PASS. `docker build` is not run here; the GPU check is spec Phase 2.4 (ops, after the plan).
- [ ] **Step 5: Commit** `feat(vr-outpaint): Extend+ worker contract, model bundle loader and image`.

### Task 5: Player HEVC and level checks

**Files:**
- Modify: `ui/assets/reels.html` (~3068-3091: `masterPlayable`, `canPlayHevc`)
- Test: `web/tests/reels-playable.test.js` (node:test; extract the two functions by source slice or test through a small exported helper if `reels.html` already exposes one; otherwise move them into `ui/assets/playable.js`, loaded by `reels.html`)

**Interfaces:**
- Produces: `masterPlayable(entry)` rules:
  - H.264 master with `width * height > 4096 * 2304` returns false (level 6.0 decodes as green blocks).
  - HEVC master with `width * height > 4096 * 2304` needs `canPlayHevc6()`, which probes `video/mp4; codecs="hvc1.1.6.L180.90"`.
  - Otherwise unchanged.

- [ ] **Step 1: Write failing tests**:
  - `h264_3840_square_not_playable`.
  - `hevc_3840_needs_L180` (stub `canPlayType`: L150 yes, L180 no, gives false).
  - `hevc_2048_uses_L150`.
  - `h264_1080_playable`.
- [ ] **Step 2: Run** `cd web && node --test tests/reels-playable.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** the test, then `cd web && npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `fix(player): refuse level-6 H.264 masters, probe HEVC level 6.0 for 4K`.

### Task 6: Pricing, quotes and billing for Extend+

**Files:**
- Modify:
  - `core/pricing.py`: `StageCost.provider: str = "fal"` added to `as_dict`; new `quote_extend_plus`.
  - `core/models.py`: `VIDEO_EXTEND_PLUS` catalog and `EXTEND_PLUS_MODEL`.
  - `server/billing/parameters.py`: `extend_plus_parameters`.
  - `server/billing/service.py`: `price_job` kind; `create_billing_job` copies `provider`.
  - `server/routers/billing.py`: `_staged_metadata` and `quote` accept `extend_plus`.
  - `server/billing/runtime.py`: reconcile filter; reaper skip.
- Create: `docs/Fal-ai-docs/` page only if `tests/test_pricing_docs.py` requires one for every catalog entry. Otherwise exclude `VIDEO_EXTEND_PLUS` from that test with a one-line reason.
- Test: `tests/test_extend_plus_billing.py`

**Interfaces:**
- Consumes: `ExtendPlusJob`, `CloudGenerationStage.provider` (Task 1).
- Produces:
  - `models.EXTEND_PLUS_MODEL = "echo/extend-plus-180-4k"`.
  - `models.VIDEO_EXTEND_PLUS = [{label: "Extend+ 4K 180°", model: EXTEND_PLUS_MODEL, pricing_kind: "per_clip", price_usd: "0.74", credit_enabled: True, max_source_seconds: 15, pricing_source: "docs/vr-outpaint-inference-runpod.md", ...}]`. No `fal_unit`. Included in `config_payload` with `kind: "extend_plus"`. Not in `_CODE_CATALOGS` price sync.
  - `pricing.quote_extend_plus(*, duration: float, params: dict) -> dict`: one stage `extend_plus` with `provider="gpu"`; credits `credits_for_cost(Decimal(price_usd))`. Raises `PricingError` when the effective duration (`_effective_duration`) is over 15 s, or below 1 s.
  - `parameters.extend_plus_parameters(raw) -> dict`: `{"trim_enabled": True, "trim_start": float ≥ 0, "trim_duration": clamp(1, 15)}`.
  - `service.price_job(kind="extend_plus", ...)` routes to `quote_extend_plus`.
  - `create_billing_job` sets `CloudGenerationStage.provider = stage.get("provider", "fal")`.
  - The quote route accepts `kind == "extend_plus"`. Staged metadata is the video's; parameters come from `extend_plus_parameters`. It refuses a spherical or stereo staged video with 400 `EXTEND_PLUS_SOURCE`, using `staged_labels(stage_id, "video")` projection/stereo.
  - Runtime:
    - `reconcile_pending_requests` adds `CloudGenerationStage.provider == "fal"`.
    - `reap_stale_reservations` skips a billing that has a `provider != "fal"` stage while a non-terminal `ExtendPlusJob` with `id == billing.job_id` exists. Non-terminal is a status not in `complete`/`failed`/`cancelled`. Without such a job it reaps as today; for a `submitted` gpu stage with no job row it calls `fail_stage`.

- [ ] **Step 1: Write failing tests**:
  - `test_quote_extend_plus_is_100_credits`: 15 s gives `credits == 100` and `stages[0]["provider"] == "gpu"`.
  - `test_quote_extend_plus_refuses_over_15s`: a 20 s source with trim 20 raises `PricingUnavailable`.
  - `test_billing_stage_gets_gpu_provider`: after `create_billing_job`, the stage row has `provider == "gpu"`.
  - `test_reconcile_skips_gpu_stage`: monkeypatch `fal_client.SyncClient` to fail the test if called.
  - `test_reaper_keeps_gpu_billing_with_live_job`: billing 2 h old, job `running`, stays held.
  - `test_reaper_releases_gpu_billing_without_job_row` (Review Focus 1).
  - `test_quote_route_extend_plus_rejects_spherical`: 400 `EXTEND_PLUS_SOURCE`.
- [ ] **Step 2: Run** `.venv/bin/python -m pytest tests/test_extend_plus_billing.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** the new tests and `tests/test_billing.py tests/test_pricing*.py tests/test_cloud_routes.py tests/test_fal_prices.py tests/test_security_money.py`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(extend-plus): per-clip pricing, gpu stages, reaper and reconcile guards`.

### Task 7: Job service

**Files:**
- Create: `server/extend_plus/jobs.py`, `server/extend_plus/config.py`
- Test: `tests/test_extend_plus_jobs.py`

**Interfaces:**
- Consumes: `ExtendPlusJob` (Task 1).
- Produces in `config.py`: `enabled() -> bool`; `max_running() -> int`; `max_queued() -> int`; `PER_USER = 3`; `MAX_ATTEMPTS = 2`; and `timedelta` constants `EXPIRES`, `QUEUED_DEADLINE`, `RUN_DEADLINE`, `FINALIZE_STALE`, `POLL`. Values come from Global Constraints. Env is read on each call (no caching), like `server/features.py`.
- Produces in `jobs.py`. The caller commits for every function.
  - `TERMINAL = {"complete", "failed", "cancelled"}`; `ACTIVE_REMOTE = {"submitting", "submitted", "running"}`.
  - `ALLOWED`:

    | from | to |
    |---|---|
    | `queued` | `preparing`, `cancelled`, `failed` |
    | `preparing` | `submitting`, `queued` (lease lost), `failed`, `cancelled` |
    | `submitting` | `submitted`, `failed`, `cancelled`, `submitting` (next attempt) |
    | `submitted` | `running`, `finalizing`, `submitting` (retry), `failed`, `cancelled` |
    | `running` | `finalizing`, `submitting` (retry), `failed`, `cancelled` |
    | `finalizing` | `complete`, `failed` |

  - `create(db, *, job_id: str, user_id: str, params: dict, source_rel: str, now: datetime) -> ExtendPlusJob`: status `queued`, `expires_at = now + EXPIRES`.
  - `transition(db, job, to: str, **fields) -> None`: raises `IllegalTransition` outside `ALLOWED`; sets `updated_at`; sets `finished_at` on terminal.
  - `claim_next(db, now) -> ExtendPlusJob | None`: oldest `queued` with no live lease (`claimed_at` is None or older than 5 min), under `with_for_update(skip_locked=True)`. Returns None when the count of jobs in `preparing` + `ACTIVE_REMOTE` + `finalizing` is ≥ `max_running()`. Sets `claimed_at` and `heartbeat_at`.
  - `counts(db, user_id: str | None = None) -> dict[str, int]` with keys `non_terminal` and `user_non_terminal`.
  - `queue_position(db, job) -> int | None`: 1-based among `queued`, by `created_at`; None if not queued.
  - `release_stale_leases(db) -> int`: clears `claimed_at` on `queued`/`preparing` rows and moves `preparing` back to `queued`.
  - `is_live(db, job_id: str) -> bool`: the row exists and is not terminal.

- [ ] **Step 1: Write failing tests**:
  - `test_every_allowed_transition` and `test_illegal_transition_raises` (e.g. `complete` → `running`).
  - `test_claim_respects_max_running`: with `SX_EXTEND_PLUS_MAX_RUNNING=1` and one `running` job, `claim_next` returns None.
  - `test_claim_fifo`.
  - `test_release_stale_leases_requeues_preparing`.
  - `test_queue_position`.
- [ ] **Step 2: Run** `.venv/bin/python -m pytest tests/test_extend_plus_jobs.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(extend-plus): durable job state machine and claim`.

### Task 8: Dispatcher, settle and validation

**Files:**
- Create: `server/extend_plus/dispatcher.py`, `server/extend_plus/settle.py`, `server/extend_plus/validate.py`
- Modify: `compose.yaml` (service `gpu-dispatcher`), `deploy/entrypoint.sh` (role `gpu-dispatcher` → `python -m server.extend_plus.dispatcher`), `server/metrics.py` (`evaluate_alerts`: 4 metrics)
- Test: `tests/test_extend_plus_dispatcher.py`

**Interfaces:**
- Consumes: Tasks 2, 3, 6, 7. Billing: `mark_stage_submitted(db, job_id, "extend_plus", job_id)`, `capture_stage`, `finalize_job_success`, `fail_stage(..., definitive=True)`, `finalize_job_failure(db, job_id, error_code)`. Results: `output._r2_prefix(job_id)`, `media_store.put_json`, and `render_index.finished`-equivalent fields on `UserRender` (`status`, `kept`, `file_name="master.mp4"`, `preview_name="preview.mp4"`, `thumb_name="poster.jpg"`).
- Produces:
  - `validate.check_outputs(bucket: str, prefix: str, *, frames: int, source_has_audio: bool, ttl_s: int = 600) -> tuple[bool, str | None]`. It HEADs each file and runs `ffprobe` over `presign_get` URLs. It checks dimensions, codec, duration within 0.2 s of `frames / 24`, and audio present iff `source_has_audio`. Returns `(ok, reason)`.
  - `settle.settle(db, job, outcome: Literal["success", "failure", "cancelled"], *, error_code: str | None = None) -> None`. It is idempotent and returns early on terminal jobs.
    - `success`: copy the 3 files to `jobs/<hash>/`, write `job.json` (`kind: "video"`, `owner_id`, `elapsed`, `files: {"path": "master.mp4", "preview": "preview.mp4"}`, `result: {"projection": "equirect180", ...}`), update `UserRender` to ready and kept, `capture_stage` + `finalize_job_success`, then `complete`.
    - `failure`/`cancelled`: `fail_stage` + `finalize_job_failure(error_code)`, `delete_prefix(gpu_bucket, "extend-plus/<id>/")`, `UserRender` failed, terminal status.
  - `dispatcher.tick(now: datetime, backend_for: Callable[[str], GpuBackend] = get_backend) -> None`: the three passes of spec §5.7 in this order: enforce, poll, dispatch.
    - **Dispatch.** Upload the source to `extend-plus/<id>/source.mp4`, `drop_local` it, and mint URLs for `a<attempt>` with TTL = `run_deadline_at - now`. Commit `submitting` (attempts += 1), then `mark_stage_submitted`, then `backend.submit`, then commit `submitted` + `remote_id`. Payload is contract v1 with `deadline_s = 1800`.
    - **Poll.** Jobs in `submitted`/`running` with `last_polled_at` older than `POLL`. SUCCEEDED leads to `finalizing`, validate, then `settle(success)`, or a retry when attempts < `MAX_ATTEMPTS`. A retryable FAILED, or a provider FAILED with no report, leads to a retry when attempts < 2, else failure. A non-retryable FAILED leads to failure with the worker's `error_code`. A status `BackendError` keeps polling until `run_deadline_at`. `BackendError.auth` pauses dispatch.
    - **Enforce.** `cancel_requested`: `backend.cancel`, then `settle(cancelled)` (not in `finalizing`). `expires_at` passed while `queued`: failure `EXPIRED`. `queued_deadline_at` passed and remote QUEUED: cancel, failure `NO_CAPACITY`. `run_deadline_at` passed: cancel, failure `TIMEOUT`. `finalizing` older than `FINALIZE_STALE`: failure `FINALIZE_FAILED`. A job in `submitting` at start-up: if the attempt's master exists (`head`), go to `finalizing`; else the next attempt, or failure.
    - Pause state lives in `app_settings["extend_plus_paused"] = {"reason": str, "at": iso}`. Set on auth error, or when today's (UTC) sum of `provider_cost_microusd` ≥ `SX_EXTEND_PLUS_DAILY_USD × 1e6`. Cleared by admin (Task 9).
    - Warm workers: once a minute, parse `SX_EXTEND_PLUS_WARM` (`"HH:MM-HH:MM=N"` in ICT, comma separated) and call `set_min_workers`.
    - `provider_cost_microusd` comes from the report's GPU seconds × `SX_EXTEND_PLUS_GPU_USD_PER_H`.
  - `dispatcher.main()` mirrors `media_worker.main` (signals, `release_stale_leases`, 5 s loop, Sentry init as in the app).
  - compose: `gpu-dispatcher` uses image `echo-app:latest`, `SX_ROLE: gpu-dispatcher`, the `data` and `output` volumes, `cpus: 0.5`, `mem_limit: 512m`, healthcheck disabled, `stop_grace_period: 30s`, and depends on `app` healthy.

- [ ] **Step 1: Write failing tests**: FakeBackend, a fake S3 client that also serves presigned URLs through a local HTTP server, SQLite. `ffprobe` is stubbed by monkeypatching `validate._probe`, except one real-ffprobe test on fixture files.
  - `test_happy_path_captures_once`: ends `complete`; ledger has one capture; `UserRender.kept` with `file_name == "master.mp4"`.
  - `test_retryable_then_success`.
  - `test_fatal_releases`.
  - `test_cancel_before_dispatch_releases`; `test_cancel_while_running_cancels_remote`.
  - `test_expired_while_paused_releases`.
  - `test_no_capacity_releases`; `test_timeout_releases`.
  - `test_validation_bad_codec_retries_then_fails`.
  - `test_retry_ignores_attempt_one_files` (Review Focus 2).
  - `test_crash_at_each_step_settles` (Review Focus 3): raise at each boundary, re-run `tick`, every billing ends captured or released.
  - `test_validation_accepts_silent_when_source_silent` (Review Focus 4).
  - `test_auth_error_pauses_dispatch`.
  - `test_presigned_urls_not_logged` (caplog has no `X-Amz-`).
  - `test_warm_schedule_calls_set_min_workers`.
- [ ] **Step 2: Run** `.venv/bin/python -m pytest tests/test_extend_plus_dispatcher.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement** the dispatcher, settle, validation, compose and entrypoint changes, and the alert metrics (oldest queued age, failures/hour, holds past deadline, daily GPU spend).
- [ ] **Step 4: Run** the tests, then `docker compose config -q`. Expected: PASS, no error.
- [ ] **Step 5: Commit** `feat(extend-plus): gpu-dispatcher with settle, validation and deadlines`.

### Task 9: API, library liveness and access flag

**Files:**
- Create: `server/routers/extend_plus.py`
- Modify:
  - `server/app.py:442-450`: register the router.
  - `server/routers/uploads.py:817-819`: liveness for `role == "ext180"`; `_render_item` adds `master_url` when `row.kept and row.preview_name`.
  - `server/routers/config.py`: `features.extend_plus` for the caller, via `get_optional_auth`.
  - `server/routers/admin.py`: access, allowlist, unpause.
- Test: `tests/test_extend_plus_routes.py`

**Interfaces:**
- Consumes: Tasks 6 and 7, `create_billing_job`, `stage_fingerprint`, `render_index.started`, `kill_switch.require_open`, `trust.limit`.
- Produces:
  - `extend_plus_allowed(db, user) -> bool` in `server/extend_plus/config.py` (shared with config.py).
  - `POST /api/extend-plus/jobs`, CSRF + origin. Body JSON `{stage_id: str, quote_id: str, trim_start: float, trim_duration: float}`. Returns 202 `{job_id}`. Order:
    1. `enabled()` and `extend_plus_allowed()` (404 `EXTEND_PLUS_DISABLED`)
    2. `kill_switch.require_open(paid=True)`
    3. paused (503 `EXTEND_PLUS_PAUSED`)
    4. staged video exists and is owned (400 `INVALID_STAGE`)
    5. flat mono check (400 `EXTEND_PLUS_SOURCE`)
    6. caps (429 `EXTEND_PLUS_USER_LIMIT` / `EXTEND_PLUS_BUSY`)
    7. `create_billing_job(kind="extend_plus", payment_source="credits", params=extend_plus_parameters(body), quote_id, fingerprint, daily_credit_cap=trust.limit(db, user, "daily_credits"))`, with the same error mapping as `video.py:572-581`
    8. copy the staged file to `output/extend_plus/<id>/source.mp4`
    9. `render_index.started(job_id, user_id, kind="video", role="ext180", stage_id, projection="equirect180")`
    10. `jobs.create`, then commit

    Any exception after step 7 calls `finalize_job_failure(db, job_id, "enqueue_failed")` and removes the copied file.
  - `GET /api/extend-plus/jobs/{id}`, owner only, else 404. Returns `{job_id, status, phase, progress, queue_position, eta_s, error_code, message}`. `eta_s` = queue_position × 480 + 120 while queued; 480 − elapsed-since-`started_at` while running; None otherwise.
  - `POST /api/extend-plus/jobs/{id}/cancel`, CSRF, owner. Returns 202, or 409 `EXTEND_PLUS_FINALIZING`. Sets `cancel_requested`.
  - `/api/config` gains `features.extend_plus: bool`.
  - Admin: `PUT /api/admin/extend-plus` with body `{access?, allowlist?, unpause?: bool}`; `require_admin_csrf`.

- [ ] **Step 1: Write failing tests**:
  - `test_disabled_returns_404`; `test_admin_only_access`.
  - `test_submit_creates_job_and_holds_credits`: billing status reserved, 100 credits held, job queued, `UserRender.role == "ext180"`.
  - `test_spherical_source_rejected`.
  - `test_user_limit_429`; `test_queue_full_429`; `test_paused_503`.
  - `test_failure_after_reserve_releases` (copy raises).
  - `test_video_quote_rejected_for_extend_plus` (Review Focus 5; 409 `INVALID_QUOTE`).
  - `test_status_owner_only`; `test_cancel_sets_flag`; `test_cancel_finalizing_409`.
  - `test_mine_keeps_ext180_working_row_live` (JobManager does not know the id).
  - `test_render_item_master_url`.
- [ ] **Step 2: Run** `.venv/bin/python -m pytest tests/test_extend_plus_routes.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** the tests and `tests/test_cloud_routes.py tests/test_uploads*.py tests/test_config*.py`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(extend-plus): submit, status, cancel routes and access flag`.

### Task 10: Upload page Extend+ flow

**Files:**
- Modify:
  - `web/src/components/upload/useExtendConfig.js`: `MODES` gains `'EXTEND+ 4K 180°'` only via the config flag; `parametersFor` for that mode.
  - `web/src/components/upload/OptionsPanel.jsx`: `ModeChoice` shows the card when `extendPlus` is true.
  - `web/src/components/upload/MediaDialog.jsx:217`: pass `extendPlus = features.extend_plus && !isSpherical(cover) && !stereo`.
  - `web/src/pages/UploadPage.jsx`: funding kind `extend_plus` when the mode is picked; `make()` posts `/api/extend-plus/jobs`.
  - `web/src/components/upload/JobWatcher.jsx`: `kind === 'extend_plus'` polls `GET /api/extend-plus/jobs/{id}` every 5000 ms and maps status `complete`/`failed`/`cancelled` to the same callbacks.
  - `web/src/utils/billingErrors.js`: messages for the new codes.
  - `web/src/components/upload/mediaItems.js`: fold `master_url`.
  - `web/src/pages/PrivacyPage.jsx`: one sentence: "Extend+ clips are processed on a rented GPU server; the clip and its result are deleted from that service within 7 days." (spec D5).
- Test: `web/src/components/upload/extendPlus.test.jsx`, plus new cases in `web/tests/cloud-billing.test.js`

**Interfaces:**
- Consumes: Task 9's routes and `features.extend_plus`; Task 6's quote kind `extend_plus`, whose parameters are only `{trim_start, trim_duration}` (`trim_enabled` is implied).
- Produces:
  - Mode label `EXTEND+ 4K 180°`.
  - Quote line text `About 8–12 min once it starts`.
  - Progress text by status: `queued` → `In queue · #{queue_position} · about {Math.ceil(eta_s/60)} min`; `preparing`/`submitting`/`submitted` → `Starting GPU`; `running` → `Generating 180°`; `finalizing` → `Saving 4K`.
  - Cancel is shown until `finalizing`. Payment is credits only: the BYOK option is hidden in this mode.
  - Error copy:
    - `EXTEND_PLUS_BUSY`: "Extend+ is busy. Try again in a few minutes."
    - `EXTEND_PLUS_USER_LIMIT`: "You already have 3 Extend+ jobs going."
    - `EXTEND_PLUS_PAUSED`: "Extend+ is paused for now. Your credits were not charged."
    - `EXTEND_PLUS_SOURCE`: "Extend+ needs a flat (not 180°/360° or 3D) video."
    - `NO_CAPACITY`/`TIMEOUT`/`EXPIRED`/any worker code: "Extend+ could not finish this clip. Your credits were returned."

- [ ] **Step 1: Write failing tests** (vitest, mocks as in `UploadPage.test.jsx`):
  - `hides_extend_plus_without_flag`; `hides_extend_plus_for_spherical`.
  - `quotes_with_kind_extend_plus`.
  - `submit_posts_extend_plus_jobs` (body has `stage_id`, `quote_id`, `trim_start`, `trim_duration`).
  - `watcher_polls_and_settles`; `shows_queue_position_text`.
  - `maps_busy_error`.
- [ ] **Step 2: Run** `cd web && npx vitest run src/components/upload/extendPlus.test.jsx`. Expected: FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** `cd web && npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): Extend+ mode, quote, submit and progress`.

### Task 11: Integration check (no new code unless a defect is found)

- [ ] **Step 1:** Run `make test` on the merged `extend-plus` branch. Expected: all pass.
- [ ] **Step 2:** Run local staging (SeaweedFS as R2) with `SX_EXTEND_PLUS_ENABLED=1`, `SX_EXTEND_PLUS_BACKEND=fake`, `SX_GPU_BUCKET` set, and `extend_plus_access=all`. Submit one clip from the Upload page in the browser. It shows queue, then progress, then done; the Library opens the 180° player; download gives the 3840² HEVC master; the wallet shows 100 credits spent.
- [ ] **Step 3:** In the same setup, cancel one job mid-run and check the credits come back. Then restart the dispatcher container mid-job and check the job still completes.
- [ ] **Step 4:** Run `/code-review` on the branch, fix confirmed findings, re-run `make test`.
- [ ] **Step 5:** Report: commands run, screenshots, the ledger query showing every Extend+ billing captured or released.
