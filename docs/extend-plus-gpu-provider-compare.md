# Extend+ GPU provider: Baseten vs Modal vs RunPod (2026-12-11)

Question: which provider gives the lowest cost per 15 s 4K Extend+ clip at an acceptable user wait, cold and warm?
Research only, no GPU spend. Every price and doc claim below was read on **2026-12-11**; sources are listed at the end
as [S1]…[S22]. Numbers marked **(est.)** are my reasoning, not a measurement or a doc.

## Headline

**Modal on an H100 (`gpu="H100"`, which Modal may run on an H200 at the H100 price; bundle and Triton cache baked into the image) is the lowest cost per clip
that also meets the wait targets, cold and warm.** Measured: $0.64 warm, $0.70 cold (plus the idle tail you choose),
cold wait +40 s. RunPod Serverless H100 is about 12–14% dearer per clip at today's $5.89/h. Baseten is the dearest
(H100 $6.50/h, per-minute billing) and has the most migration work.

The only option that is cheaper per clip under serverless billing, RunPod Serverless RTX PRO 6000 ($0.63–0.67 warm, a
tie with Modal H100 within the error of the estimate), renders in about 10–11 minutes and so fails the 8-minute warm
wait target. The wait target, not the price, rules it out.

At steady high traffic (scenario C, 2,000 clips/day), an always-on RunPod Pod becomes cheaper than any serverless
option once it is busy more than about 84% of the time (H100 SXM, $4.39/h). That is a later step, not the first move.

No option meets the $0.30/clip cost target from the research brief. The cheapest measured path is about twice that.

## 1. Inputs (ours, measured)

| | Value | Source |
|---|---|---|
| Clip | 15 s, 353 frames, 4K HEVC master | Modal run, 2026-12-11 |
| Modal H100 warm job | 416 s (render 411 s, encode and the rest ~5 s) | Modal run, 2026-12-11 |
| Modal H100 cold wall | 456 s: +~10 s container start, 14.7 s ComfyUI boot, 15 s first-job VRAM load | Modal run, 2026-12-11 |
| Modal config | H100 + 10 physical cores + 96 GiB RAM = $5.53/h | `scripts/vr-outpaint/modal/vrop_modal.py`, [S9] |
| RunPod H100 (earlier run) | 1.25 s/frame, so 441 s for 353 frames | earlier RunPod run |
| RTX PRO 6000 vs H100 | 667 s vs 451 s for 361 frames (×1.48) | `docs/extend-plus-gpu-platform-research-prompt.md` |

Two cautions on speed:
- The Modal/RunPod H100 gap (1.16 vs 1.25 s/frame) is confounded. The runs used different code (the 4K save changed
  since) and possibly a different H100 variant. Treat the two as roughly equal until both run the same image.
- PRO 6000 time for 353 frames is given as a range: 615 s (Modal's 416 s × 1.48) to 652 s (the PRO 6000 measurement
  scaled to 353 frames). The 667 s run included the old slow 4K save, so the truth may sit lower. **(est.)**

## 2. Per-provider table

| | Modal | RunPod Serverless | RunPod Pods (Secure Cloud) | Baseten Dedicated Inference |
|---|---|---|---|---|
| GPU we would use | H100 SXM, `H100` (H200 allowed at the H100 price) | H100 "PRO" pool | H100 SXM (or PCIe) | H100 |
| GPU price | $0.001192/s ($4.29/h) [S9] | $5.89/h [S12], confirmed by the live catalog [S22] | SXM $4.39/h, PCIe $2.89/h, NVL $3.19/h [S12][S22] | $0.10833/min ($6.50/h) [S1][S2] |
| CPU and RAM | Extra: $0.0000131/core/s, $0.00000222/GiB/s; billed on max(request, use) [S9]. Our 10 cores + 96 GiB adds $1.24/h | Included | Included (SXM: 20 vCPU, 125 GB RAM) [S12] | Included (16 vCPU, 118 GiB) [S2] |
| Effective $/h, our config | **$5.53** | **$5.89** | **$4.39** (SXM) | **$6.50** |
| Other GPUs ($/h) | H200 $4.99, B200 $7.49, PRO 6000 $3.39, + CPU/RAM [S9] | H200 $6.99, B200 $12.19, PRO 6000 $3.69 [S12][S22] | H200 $5.29, B200 $8.99, PRO 6000 $2.69 [S12] | H200 $7.50, B200 $9.98, PRO 6000 $4.00 [S1][S2] |
| Billing unit | Per second [S9] | Per second, rounded up [S13] | Per second [S16] | **Per minute**; partial minutes round up [S3] |
| Cold start: what is billed | "Application load time" is billed, so `@modal.enter` counts [S9]. Image is lazily loaded | Billed from worker start (Running). Image pull and cached-model download happen while scaled down and are not billed; a pull during cold start is billed [S13][S15] | Everything while the pod runs | Image pull not billed; "cold start and model load" billed; failed boots free [S3] |
| Measured or expected cold extra | **+40 s wall, measured** | Not measured with the baked image. Est. ~30–60 s once steps 1–4 of the cold-start plan land; minutes today (bundle from R2) | n/a (always on) | Not measured. Model load ~30 s like Modal **(est.)**; a 38 GB custom image on a fresh node may add minutes of unbilled pull (unverified: streaming is documented only for Truss-built images [S5]) |
| Idle tail after a job | `scaledown_window` 2 s – 60 min, default 60 s [S11] | Idle timeout, console default 5 s, REST 10 s [S14] | n/a | `scale_down_delay` 0–3600 s, **default 900 s**; `autoscaling_window` 10–3600 s, default 60 s [S4] |
| Max job length | `timeout` 1 s – 24 h [S10] | Execution timeout 5 s – 7 days; job TTL default 24 h is a hard limit [S14] | Unlimited | Async: 1 h per attempt, queue up to 72 h; sync predict timeout 1200 s default [S6][S7] |
| Preemption | **All GPU functions are preemptible**; restart from zero on the same input; `nonpreemptible` not supported for GPU [S8] | No mid-job preemption documented. "Throttled" applies to scaled-down workers only [S15] | On-demand Pods "cannot be displaced by other users" [S16][S12] | None documented for inference (spot is a training feature) |
| How weights get in | Baked into the image (done in `vrop_modal.py`), or a Volume | Bake into the image (private, not on HF) or one HF cached model per endpoint [S17][S15] | Image or volume | BDN mirror from `r2://`, or a BDN sealed volume, mounted read-only before the container starts [S18]; or in the image. Caches drop data after 24 h unused [S18] |
| Compile cache | Bake `TRITON_CACHE_DIR` into the image (done) | Bake into the image | Local disk | Same, or the "startup cache" that saves `TRITON_CACHE_DIR` from the first replica (turned on by support) [S19] |
| Pre-warm API | `autoscaler.update(min_containers=…)`, `buffer_containers` [S11] | Active workers (min) via REST, or send a job [S14] | Start/stop via REST; a restart can get zero GPUs [S16b] | `POST …/wake`, `PATCH …/autoscaling_settings` (`min_replica`) [S4b] |
| Submit / poll / cancel | `spawn()` → id; `FunctionCall.from_id(id).get(timeout=0)`; `cancel(terminate_containers=True)`; results kept 7 days [S20] | `/run`, `/status`, `/cancel` (queued **or running**), `/retry`; results kept 30 min [S21][S14] | Our `http_shim.py` (`POST /run`, sync) | `/async_predict` → `request_id`; status has no output (kept 1 h); output only via webhook (2 attempts, 10 s timeout); **cancel only while QUEUED**; retries default 3 attempts [S6] |
| Egress | $0.04/GiB beyond the plan's free 1 TiB/month (Starter), 10 TiB (Team) [S9] | No egress line in Serverless pricing [S13] | "No fees for data ingress or egress" [S16] | Not listed on the pricing page or in the docs; unverified |
| GPU pool risk | `H100` may run on H200 at the same price; `H100!` pins it [S8b]. We allow it: our bundle runs on H200 (checked 2026-12-13) | The $5.89 "ADA_80_PRO" pool mixes H100 SXM, PCIe and NVL [S22]. Our fp8 bundle is per GPU model and PCIe/NVL are slower: needs a check | Pick the exact model | Single H100 SKU |
| Plan limits | Starter: 10 GPU concurrency; Team ($250/month): 50 [S9] | $80/h spend limit by default; worker cap by balance tier [S13][S15] | Balance ≥ 1 h of the config [S16] | Default `max_replica` 1 per deployment [S4] |
| Spend controls | Environment budgets (Team) [S9] | Spend limit [S13] | — | Monthly budget emails; enforcement does **not** stop dedicated deployments [S3] |

Baseten's billing API example shows a `surcharge_cost` of about 10%. Its reference calls it a "model distribution
surcharge" [S3b], which belongs to selling a model through Baseten's Distribution Platform. It should not apply to our
own deployment; confirm on the first invoice.

## 3. Cost per 15 s clip

Formula: (billed seconds) × (effective $/s). Warm = the job alone (steady traffic, tail shared across jobs). Cold =
cold extra + job + the shortest sensible idle tail (low traffic, every clip starts a worker). Storage and
container-disk charges are under $0.01/clip and left out.

| Provider, GPU | $/h | Job s | Warm | Cold (tail as set) | Cold wait beyond render | Meets warm ≤ 8 min? |
|---|---|---|---|---|---|---|
| **Modal H100!** | 5.53 | 416 | **$0.64** | **$0.70** (tail 2 s) · $0.76 (tail 40 s) · $0.79 (default 60 s) | **+40 s (measured)** | Yes (6.9 min) |
| RunPod Serverless H100 | 5.89 | 441 | $0.72 | $0.79 (35 s cold, 5 s idle, est.) · $0.83 (60 s cold) | ~30–60 s (est., unmeasured) | Yes (7.4 min) |
| RunPod Serverless PRO 6000 | 3.69 | 615–652 | $0.63–0.67 | $0.67–0.71 | ~30–60 s (est.) | **No (10.3–10.9 min)** |
| Modal PRO 6000 | 4.63 | 615–652 | $0.79–0.84 | $0.84–0.89 | ~40 s (est.) | No |
| Baseten H100 | 6.50 | 416 (est.) | $0.75 | $0.87 (delay 0, window 10 s: 8 billed min) · $1.08 (delay 60 s) · **$2.60 (defaults)** | unmeasured; model load ~30 s plus any image pull on a fresh node | Yes |
| Baseten PRO 6000 | 4.00 | 615–652 | $0.68–0.72 | $0.80 | unmeasured | No |
| RunPod Pod H100 SXM, always on | 4.39 | 441 | $0.54 at 100% busy; $0.54 ÷ utilisation | n/a | 0 | Yes |
| RunPod Pod H100 PCIe, always on | 2.89 | unmeasured | $0.35 if as fast as SXM, $0.46 if 1.3× slower (est.) | n/a | 0 | Unknown |
| RunPod Pod PRO 6000, always on | 2.69 | 615–652 | $0.46–0.49 at 100% busy | n/a | 0 | No |

Reading the table:
- The RunPod docs' endpoint table still lists H100 PRO at $0.00116/s ($4.18/h) [S14]. The pricing page (updated
  2026-12-03) [S12] and the live catalog API [S22] both say $5.89/h. Plan with $5.89; the bill decides.
- H200 and B200 are not measured. To beat Modal H100 per clip they must be faster than H100 by at least: Modal H200
  11%, B200 37%; RunPod Serverless H200 16%, B200 52%; Baseten H200 13%, B200 35%. Diffusion is mostly compute-bound,
  so H200 (same compute, faster memory) is unlikely to clear 11% **(est.)**. On Modal, an unpinned `gpu="H100"` can
  land on an H200 at the H100 price [S8b]. The fp8 bundle was checked on an H200 on 2026-12-13 (a 41-frame job rendered
  and passed validation), so the worker uses `gpu="H100"` and takes that free speed when Modal offers it.
- Modal's CPU/RAM is 22% of our Modal bill. RAM peak is 64 GB on the speed preset, so asking 72 GiB instead of 96
  saves about $0.02/clip. The cores drive the encode; leave them.
- Modal egress: at about 0.5 GB uploaded per clip, the free 1 TiB covers ~2,000 clips/month on Starter. Beyond it,
  add ~$0.02/clip.

### By traffic (the research brief's scenarios; 15% of the day in the busiest hour)

| Scenario | Clips/day | Busiest hour | H100 workers busy at peak | What it means |
|---|---|---|---|---|
| A | 20 | 3 | 0.3 | Nearly every clip is cold. Modal ≈ $0.70–0.76/clip (~$460/month); RunPod Serverless H100 ≈ $0.79; Baseten ≈ $0.87 only with `scale_down_delay` 0, $2.60 on defaults |
| B | 200 | 30 | 3.5 (0.96 on average) | Mixed. Cost lies between the warm and cold columns. Still serverless; pre-warm on quote (cold-start plan step 5) hides most cold waits |
| C | 2,000 | 300 | 34.7 (9.6 on average) | Mostly warm: Modal ≈ $0.64 + $0.02 egress. Needs Modal Team (50 GPUs). Base load on always-on Pods beats serverless where a Pod stays ≥ 84% busy (H100 SXM vs Modal), ≥ 55–72% (H100 PCIe, speed unmeasured) |

User price check: 100 credits nets $0.85–0.91, so Modal H100 leaves $0.21–0.27 a clip before failures and storage.
At the planned 3 credits per second, a 15 s clip nets $0.38–0.41, below the cost of every option here.

## 4. Recommendation

**Use Modal, H100 pinned, for Extend+ now.** The deciding reasons, in order:

1. **Lowest measured cost per clip that meets both wait targets.** $0.64 warm, $0.70 cold with a short tail. Only
   PRO 6000 is as cheap, and it breaks the 8-minute warm target on every provider.
2. **The cold start is measured and short.** +40 s wall with the bundle and Triton cache in the image, inside the
   60 s target. RunPod's baked-image cold start and Baseten's cold start are both unmeasured.
3. **Per-second billing and a 2 s minimum idle tail.** Low traffic pays almost nothing for idle time. Baseten bills per
   minute and defaults to a 15-minute scale-down; RunPod is per second too, but its H100 costs more per hour.
4. **A working prototype exists.** `vrop_modal.py` already runs contract v1 jobs on Modal. The dispatcher adapter is
   new work on any provider, so it does not favour one.
5. **One GPU family.** `gpu="H100"` runs on an H100, or on an H200 at the same price when Modal upgrades it. The H100
   fp8 bundle runs on both (H200 checked 2026-12-13). RunPod's $5.89 pool mixes
   SXM, PCIe and NVL.

Risks we accept with Modal:
- **Preemption.** A preempted GPU job restarts from zero; we pay the lost minutes and the user waits up to ~7 more.
  Modal calls it rare and gives no rate. Count restarts in production (the report already has the timings).
- **Egress** of ~$0.02/clip beyond the free 1 TiB/month, and the **Team plan** ($250/month) above 10 GPUs at once.
- Results of `spawn` are kept 7 days; our dispatcher already polls every 15 s, so this is not a constraint.

**When to revisit:**
- If RunPod drops Serverless H100 back to the docs' $0.00116/s, RunPod becomes the cheapest serverless H100
  ($0.51 warm). Recheck the pricing page monthly.
- At scenario C traffic, add always-on RunPod Pods for the base load (H100 SXM, or H100 PCIe after one speed and
  bundle test) and keep Modal for the peaks.
- Baseten is worth another look only if we need its multi-cloud capacity or a no-preemption guarantee at scale, and
  after a measured cold start; on today's list prices it is the most expensive.

## 5. Migration effort for our worker

The worker is a ComfyUI subprocess driven by `scripts/vr-outpaint/worker/handler.py` (`run_job`: contract v1, one
JSON job in, one JSON report out, files over presigned URLs). On the dispatcher side, `server/extend_plus/backends/`
holds only the `GpuBackend` protocol and a `FakeBackend`: every provider below needs a new backend adapter
(submit, status with the report as `RemoteStatus.output`, cancel, warm-worker count, 401/403 as `auth=True`).

**Modal (recommended): about 1–2 days (est.).**
- `vrop_modal.py` already bakes the bundle and the Triton cache and boots ComfyUI in `@modal.enter`. It passes the clip
  as bytes and writes outputs to a Modal Volume. For production, add a method that takes the contract v1 job as-is
  (presigned source URL and PUT URLs); `run_job` already handles those.
- Dispatcher: a Modal backend adapter with `Function.from_name(...)`, `spawn`, `FunctionCall.from_id(...).get(timeout=0)`,
  `cancel(terminate_containers=True)`, and `autoscaler.update(min_containers=…)` for the warm schedule and pre-warm on
  quote. The backend is Python, so the Modal SDK fits.
- Settings: `gpu="H100"` (H200 allowed), `timeout` ≥ 1800 s, `scaledown_window` set from the cold-start plan's rule (about the
  billed cold start, ~40 s), memory request ~72 GiB.
- Rebuild the image per bundle version; `modal deploy` per release.

**RunPod Serverless: about 1–2 days (est.).** `runpod_shim.py` and the Dockerfile exist. Remaining: a RunPod backend
adapter (`/run`, `/status`, `/cancel`, REST v2 for min workers; its states map one to one onto `RemoteState`), the cold-start plan steps 1–4 (bake the bundle and Triton cache, boot at init), REST settings
(`flashboot` on, `initTimeout` 600 s, execution timeout 1800 s), and pinning the GPU model, which the pool does not
allow today.

**Baseten: about 3–5 days (est.).**
- A Truss `config.yaml` with `docker_server` and our image as `base_image` (Debian with Python on `PATH`), pushed to a
  registry Baseten pulls from (ECR, Artifact Registry or Docker Hub) [S5]. Do not bind port 8080 [S5].
- `http_shim.py` is single-threaded and blocks for the whole ~8-minute render, so health and readiness checks would
  stall. It needs a threaded server with a separate health route.
- Async only: the 1200 s sync timeout is too tight with a cold start in front [S7]. `/async_predict` returns no output
  on status; the report needs a webhook receiver on the VPS, or the worker must PUT the report to a presigned URL.
- A running async job cannot be cancelled [S6]; deadlines must stay in the worker (`deadline_s`).
- Set `inference_retry_config.max_attempts` to 1, or a failed render can be billed up to 3 times [S6].
- If weights come in through BDN, the mount is read-only [S18]; `ensure_models` remakes the stubs in the models
  folder, so point it at a writable copy or bake the bundle into the image instead.
- Autoscaling settings: `min_replica` 0, `scale_down_delay` near 0, `max_replica` raised from 1 [S4].

## 6. What is not known yet

- RunPod Serverless cold start with the baked image (cold-start plan step 1–2): unmeasured.
- Baseten: cold start, image pull time for a 38 GB custom image, whether the BDN "Pulling weights" phase is billed,
  egress fees, and the real H100 speed. None measured or documented.
- H100 PCIe and B200 speed with our bundle: unmeasured. H200: one cold 41-frame job only (render 53.7 s, outputs valid);
  no 15 s clip measured.
- Modal preemption rate for 7-minute GPU jobs: undocumented.
- RunPod Pods start/stop was read only to the extent above: a stopped Pod keeps billing its volume disk and a restart
  can come back with zero GPUs [S16b]. The Pod design here is "always on" only.

## 7. Modal billing (checked 2026-12-13)

- **After the free credit:** Modal does not stop; it charges the card on file. "At the end of each billing cycle, you
  are auto-charged for the Modal usage incurred during that cycle (less any credits and incremental usage charges)",
  plus "the first time you exceed certain thresholds" within the cycle (thresholds not published). A payment method
  is required to use Modal at all [S23].
- **Plans:** Starter $0 + usage, $30/month credit, 10 GPUs at once, 3 seats. Team "$250 + compute / month": the $250
  is a subscription fee, not compute credit; it adds a $100/month credit, 50 GPUs at once, unlimited seats,
  Environment budgets and billing reports. Usage is billed the same per-second rates on both [S9]. Our 3-GPU cap fits
  Starter: Team would cost about $180/month more ($250 less the extra $70 credit) for nothing we use.
- **Caps:** a Workspace spend limit (Usage & Billing, https://modal.com/settings/usage) caps out-of-pocket charges:
  "When the spend limit is reached, Modal stops workloads that would incur additional out-of-pocket charges." A
  Workspace budget caps total usage before credits [S24]. Set a spend limit: SIT, prod and local tests share one
  workspace, and each dispatcher's daily ceiling counts only its own jobs.
- The plan figures come from a summarised part of the pricing page, not verbatim: check [S9] before relying on them.

## Sources (all read 2026-12-11)

- [S1] Baseten pricing: https://www.baseten.co/pricing/
- [S1b] Baseten Dedicated Inference product page: https://www.baseten.co/products/dedicated-inference/
- [S2] Baseten resources, instance type reference: https://docs.baseten.co/deployment/resources.md
- [S3] Baseten billing and usage ("What's billed", replica lifecycle table, budgets): https://docs.baseten.co/organization/billing.md
- [S3b] Baseten billing usage summary API (`surcharge_cost` = "Model distribution surcharge"): https://docs.baseten.co/reference/management-api/billing/gets-billing-usage-summary-for-a-date-range.md
- [S4] Baseten autoscaling: https://docs.baseten.co/deployment/autoscaling/overview.md
- [S4b] Baseten scale a deployment, scale to zero, wake: https://docs.baseten.co/deployment/manage/scaling.md
- [S5] Baseten custom Docker containers: https://docs.baseten.co/development/model/custom-server.md ; startup times (image streaming for Truss-built images): https://docs.baseten.co/deployment/autoscaling/startup-times.md
- [S6] Baseten async inference: https://docs.baseten.co/inference/async.md
- [S7] Baseten request lifecycle and timeouts: https://docs.baseten.co/deployment/autoscaling/request-lifecycle.md
- [S8] Modal preemption: https://modal.com/docs/guide/preemption.md
- [S8b] Modal GPU guide (H100 → H200 upgrade, `H100!`): https://modal.com/docs/guide/gpu.md. Verified 2026-12-13,
  section "H200 and H100 GPUs": "Modal may automatically upgrade a `gpu="H100"` request to run on an H200." / "This
  automatic upgrade does *not* change the cost of the GPU." / "you can pass `gpu=H100!` to avoid it." The guide says
  nothing of per-GPU builds: our fp8 bundle and Triton cache are made on an H100. An H200 run was checked on SIT on 2026-12-13: it works.
- [S9] Modal pricing (GPU, CPU, memory, egress, plans, billable time FAQ): https://modal.com/pricing
- [S10] Modal timeouts: https://modal.com/docs/guide/timeouts.md
- [S11] Modal scaling and cold start (`min_containers`, `buffer_containers`, `scaledown_window`): https://modal.com/docs/guide/scale.md , https://modal.com/docs/guide/cold-start.md
- [S12] RunPod pricing page (updated 2026-12-03): https://www.runpod.io/pricing
- [S13] RunPod Serverless pricing: https://docs.runpod.io/serverless/pricing.md
- [S14] RunPod endpoint settings (per-second table, idle/exec timeouts, TTL, retention, FlashBoot): https://docs.runpod.io/serverless/endpoints/endpoint-configurations.md
- [S15] RunPod worker overview (states and billing, baking models): https://docs.runpod.io/serverless/workers/overview.md
- [S16] RunPod Pods pricing (per second, no egress fees, on-demand not displaced): https://docs.runpod.io/pods/pricing.md
- [S16b] RunPod manage Pods (stop/start, zero GPUs on start): https://docs.runpod.io/pods/manage-pods.md
- [S17] RunPod cached models (HF only, one per endpoint): https://docs.runpod.io/serverless/endpoints/model-caching.md
- [S18] Baseten Delivery Network (R2 source, read-only mount, 24 h cache expiry): https://docs.baseten.co/development/model/bdn.md
- [S19] Baseten startup cache: https://docs.baseten.co/development/model/startup-cache.md
- [S20] Modal job queues and `FunctionCall` (7-day results, cancel): https://modal.com/docs/guide/job-queue.md , https://modal.com/docs/sdk/py/latest/FunctionCall.md
- [S21] RunPod send requests (`/run`, `/status`, `/cancel`, webhooks, rate limits): https://docs.runpod.io/serverless/endpoints/send-requests.md
- [S22] RunPod live GPU catalog via the RunPod API (`list-gpu-types`, read 2026-12-11): H100 SXM/PCIe/NVL serverless $5.89/h in pool ADA_80_PRO; RTX PRO 6000 serverless $3.69/h; H200 $6.99/h; B200 $12.19/h
- Ours: `docs/extend-plus-cold-start-plan.md`, `docs/extend-plus-gpu-platform-research-prompt.md`, `scripts/vr-outpaint/modal/vrop_modal.py`, `scripts/vr-outpaint/worker/`
- [S23] Modal billing guide (read 2026-12-13): https://modal.com/docs/guide/billing
- [S24] Modal budgets guide (read 2026-12-13): https://modal.com/docs/guide/budgets
