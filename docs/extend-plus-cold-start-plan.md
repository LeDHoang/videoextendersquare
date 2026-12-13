# Extend+ cold start: plan (2026-12-11)

Goal: the first job on a fresh GPU worker costs as little billed time as possible, and the user waits for it as
little as possible. Sources: the RunPod and Modal docs read on 2026-12-11 (listed at the end) and the worker code in
`scripts/vr-outpaint/worker/`.

## 1. What a cold start does today

The worker image holds code only (`VROP_MODEL_SOURCES=local,r2`). The first job of a process runs, in order:

| Step | Where | Billed? | Cost today |
|---|---|---|---|
| Pull the image (~10 GB) | host | RunPod: no, if pulled while scaled down. Modal: lazy load | small |
| `runpod_shim.py` imports, then waits for a job | worker | yes | seconds |
| `ensure_models`: 28 GB from R2 in 64 MiB parts, then sha256 of every file | first job | yes | minutes (R2 rate) |
| Start the ComfyUI subprocess, import torch and the node packs, wait for `/object_info` | first job | yes | ~15–30 s (estimate) |
| First prompt: read 21 GB fp8 + VAEs from disk into VRAM | first job | yes | ~10–60 s, disk-bound |
| Triton JIT compile of our kernels (`--enable-triton-backend`, `VROP_NA3D_TILE`) | first job | yes | not measured; no `TRITON_CACHE_DIR` is set, so every cold worker compiles again |
| Download and normalise the source | first job | yes | ~10–20 s, after the boot, not alongside it |

Nothing here has been timed end to end on a Serverless worker. Step 1 of the plan measures it.

## 2. What the docs say (the parts that decide the design)

RunPod Serverless:
- Pulling the image and downloading a cached model happen while the worker is scaled down: not billed. Billing
  starts at cold start and covers the handler loading the model, the jobs and the idle timeout.
- Private models not on Hugging Face: "bake it into your Docker image". Baked models are "on machine disk before the
  worker starts". Image size slows how fast new hosts become ready, not the billed cold start.
- A private Hugging Face repo also works as a cached model (one per endpoint, beta, residency of large models not
  guaranteed). A host without it holds the job in the queue, unbilled, while it downloads.
- FlashBoot keeps worker state after spin-down, best with steady traffic. Console default on, REST v2 default OFF.
- Idle timeout: console default 5 s, REST v2 10 s. `initTimeout` default 420 s (60–14400). Execution timeout console
  default 600 s, REST v2 300000 ms. An endpoint with no requests for 7 days drops max workers to 2, after 14 days to 0.
- Active workers (min ≥ 1) remove cold starts but bill 24/7; the discount is by sales inquiry.
- The only documented way to start a worker ahead of a job is active workers or sending it a job.
- Price conflict: runpod.io/pricing (updated 2026-12-03) lists Serverless H100 at $5.89/h; the docs' endpoint
  configuration table lists H100 PRO at $0.00116/s ($4.18/h). The bill decides; until then plan with $5.89/h.

Modal:
- Containers boot in about 1 s; images load lazily from a content-addressed cache. Global-scope imports and
  `@modal.enter` are the real boot cost. The docs do not say plainly whether `@modal.enter` time is billed; assume it is.
- Weights: a Volume v2 ("up to 2.5 GB/s", not guaranteed) or the image; "performance is similar".
- Memory snapshots: CPU snapshots are GA; GPU snapshots are alpha. GPU snapshots capture CUDA state, compiled
  kernels and weights in VRAM, and "do not speed up model loading from storage". Child processes and open sockets
  are not documented; ComfyUI runs as a subprocess with an HTTP server, so it needs a test or an in-process rewrite.
  Snapshots are per GPU type (2–3 each) and are rebuilt on every redeploy.
- All GPU functions are preemptible and `nonpreemptible` is not supported for GPU functions: a preempted 8-minute
  job restarts from zero on the same input.
- `gpu="H100"` may run on an H200 at the same price; `"H100!"` pins it. Our fp8 bundle is built on an H100. An H200 run
  was checked on 2026-12-13 (valid outputs), so the worker uses `"H100"` and allows H200.

## 3. The design

The cold path we want, in order, on either platform:

1. **The bundle is in the image.** Build one image per GPU class with `--build-arg BUNDLE=<version>/<gpu_class>`
   (the Dockerfile already does this) and set `ENV VROP_BUNDLE`, `VROP_GPU_CLASS` and `VROP_MODEL_SOURCES=local`, which
   the Dockerfile leaves unset today. `ensure_models` then only checks sizes and remakes the stubs: no download, no
   hash. Image about 38 GB, under RunPod's 80 GB builder limit; build locally and push by digest, not `:latest`.
2. **The compile cache is in the image.** Set `TRITON_CACHE_DIR` (and `TORCHINDUCTOR_CACHE_DIR` if Inductor is used)
   to a path inside the image. Fill it by running one short warm-up render on that GPU class, then commit it to the
   image: a build step with a GPU on Modal (`run_function(..., gpu="H100")`), or on RunPod a GPU pod that runs the
   warm-up and uploads the cache to R2 for the image build. A cold worker then loads kernels instead of compiling.
3. **Boot at init, not at the first job.** Start ComfyUI and load the models when the worker starts: before
   `runpod.serverless.start` on RunPod, in `@modal.enter` on Modal. While Python imports torch and the node packs,
   read the weight files once in parallel threads so they sit in the page cache; the load into VRAM then runs at
   memory speed. Load the weights into VRAM with a load-only warm-up prompt.
4. **Overlap the job's own CPU work with the boot.** On a cold worker, download and normalise the source while the
   models load. The handler today downloads and normalises first and only then boots (`_boot()` runs inside
   `render()`), so the two run one after the other.
5. **Start the GPU before the user presses Run.** When a user asks for an Extend+ quote, the dispatcher asks the
   backend for one warm worker (`set_min_workers(1)` for a short time, or a warm-up job). The user spends tens of
   seconds on the price and trim, which hides the cold start. If they leave, we pay one boot plus the idle timeout.
   `SX_EXTEND_PLUS_WARM` already covers busy hours by schedule.
6. **Idle timeout about equal to the billed cold start.** Waiting after a job costs the same per second as a cold
   start. Setting the idle timeout equal to the cold start's billed seconds never costs more than twice the best
   possible choice. Today's 5 s is right only while a cold start is long; once it is ~30 s, use ~30 s.
7. **Endpoint settings (RunPod):** `flashboot` on (REST default is off), `initTimeout` 600 s,
   `executionTimeout` 1800000 ms, one GPU type per endpoint (the bundle is per GPU class), and a request at least
   every 7 days so max workers are not cut.

Modal only, as an experiment after the above: a GPU memory snapshot taken after step 3's warm-up. It would capture
imports, the CUDA context, compiled kernels and the weights in VRAM. It only works if ComfyUI survives a
checkpoint as a subprocess, or after we run ComfyUI in-process. Preemption restarts are a cost RunPod does not have.

## 4. Expected result (estimates until step 1's measurement)

| | Billed cold start | What the user waits for beyond the render |
|---|---|---|
| Today (code image, bundle from R2, compile on first job) | minutes | the same minutes |
| Steps 1–4 | ~25–40 s (ComfyUI imports with the weights read alongside, then VRAM load) | ~25–40 s |
| Steps 1–5, user takes ≥ 40 s from quote to Run | ~25–40 s | ~0 s |
| Modal with a working GPU snapshot | ~10–20 s (Modal's own examples: 4–10× faster) | ~0–20 s |

At $5.89/h a 35 s cold start costs $0.06. Today's cold start, if 3 minutes, costs $0.29.

## 5. Order of work

1. Measure today's cold start on one RunPod Serverless H100 worker, split by step (the handler's `timings` already
   has `model_load`; add the ComfyUI start and the first-prompt load and compile).
2. Bake the bundle and set the three env vars (Dockerfile only). Measure again.
3. Bake the Triton cache. Measure again.
4. Boot at init with the page-cache read; move download and normalise alongside it. Measure again.
5. Pre-warm on quote in the dispatcher and the quote route; set the idle timeout from step 4's number.
6. Optional: the Modal GPU snapshot test.

## Sources

- RunPod: serverless/endpoints/endpoint-configurations, serverless/workers/overview, serverless/pricing,
  serverless/development/optimization, serverless/endpoints/model-caching, serverless/workers/create-dockerfile,
  serverless/workers/deploy, serverless/workers/github-integration, serverless/development/volume-cache,
  serverless/workers/concurrent-handler, serverless/endpoints/job-states, storage/network-volumes (docs.runpod.io);
  runpod.io/pricing.
- Modal: docs/guide/cold-start, memory-snapshots, images, volumes, model-weights, lifecycle-functions,
  concurrent-inputs, gpu, preemption; docs/examples/gpu_snapshot; blog/gpu-mem-snapshots, blog/truly-serverless-gpus;
  modal.com/pricing.
