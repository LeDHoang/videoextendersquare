# Research brief: the best GPU platform for ECHO Extend+

You are doing a deep, current analysis of GPU hosting platforms for one production workload, described
below. Find the platform, or the mix of platforms, that gives our users the lowest price and the shortest
wait, without putting their videos at risk.

Rules for this research:

- Use official pricing pages and docs first. Give every number its source and the date you read it.
- Mark each number as **verified** (official page or doc) or **estimate** (your reasoning, a third-party
  benchmark, a forum post). Never present a guess as a fact.
- Say when a feature is in beta or preview, plan-gated, or "contact sales".
- Note company risk: acquisitions, shutdowns, price changes in the last 12 months.
- If a platform cannot meet a must-have (section 6), say so in one line and move on.

## 1. The product

ECHO is a short-video app for VR (Meta Quest). Extend+ is a paid feature:

- **In:** a flat, mono video clip of 1 to 15 seconds, uploaded by a user (phone video, any aspect ratio).
- **Out:** a 3840×3840 mono 180° equirectangular VR video (AI outpainting), plus a 2048×2048 preview and a
  poster image.
- **Today's price to the user:** 100 credits per clip (1 credit = $0.01; after Stripe fees we keep
  $0.0085–0.0091 per credit). We want to move to per-second pricing of about 3 credits per second of video.

## 2. The workload (measured)

**Model and runtime**

- LTX-2.5 22B distilled video transformer (Lightricks) with a VR-360 outpaint IC-LoRA merged in, stored as
  **fp8 (21 GB)**. Plus the LTX-2.5 video VAE and audio VAE (bf16).
- The 12B text encoder is **not loaded** at run time: the prompt's encoding is cached.
- The fp8 merge is built **per GPU model** (its rounding differs by GPU), so each GPU type needs its own
  model bundle.
- ComfyUI v0.44.0 with custom nodes, PyTorch 2.8.0 + CUDA 12.8 (cu128), Triton backend (compiles at run
  time, needs build tools in the image), PyTorch SDPA attention (cuDNN).
- Docker image based on `nvidia/cuda:12.8.1-runtime-ubuntu24.04`.
- **NVIDIA only.** AMD, TPUs and other chips are out of scope unless the port is trivial.

**One job, step by step**

1. Download the source over HTTPS (a presigned URL).
2. Normalise with ffmpeg: 24 fps constant frame rate, long side at most 1280 px, x264.
3. Render pass 1 at 2176×2176 (two sampling stages).
4. Render the 3840×3840 master from the same latents.
5. Mux the source audio back (AAC).
6. Encode the 2048×2048 H.264 preview and a JPEG poster.
7. Upload the 3 files over HTTPS (presigned PUT URLs), master last.

**Measured GPU time for a 15 s clip (361 frames), one GPU, warm**

| GPU | Total | Notes |
|---|---|---|
| H100 80 GB SXM | **451 s** | stage 1 74 s, stage 2 186 s, output 72 s, 4K save 88 s |
| RTX PRO 6000 96 GB (Blackwell) | ~667 s | about 1.5× slower than H100 |
| L40S 48 GB | ~1218 s | about 2.7× slower than H100 |

- The 4K save is a CPU encode (libx265) because the H100 has no NVENC. A GPU with an NVENC HEVC encoder, or
  more vCPUs, could shorten it.
- Shorter clips take less time: the work scales with the number of frames, and attention grows faster than
  linearly. Add a fixed 30–90 s per job for download, normalise, encode and upload (estimate).
- Not measured yet: H200, B200, or multi-GPU. Raylight (a multi-GPU add-on for ComfyUI, xDiT USP/Ulysses)
  lists LTX-2 support. We would use 2–8 GPU workers if it cuts the wait at a similar cost per clip.

**Resource peaks**

- **VRAM:** 44 GiB with a cap (fits a 48 GB card); up to 78.5 GiB uncapped on 80 GB cards. Need at least
  48 GB, prefer 80 GB or more.
- **Host RAM:** 64 GB peak (speed preset), 97 GB (quality preset). Need at least 64 GB, prefer 128 GB.
- **CPU:** at least 16 vCPU; more makes the 4K encode faster.
- **Output size:** each file is at most 300 MB. The master is HEVC Main, level 6.0, tagged `hvc1`.

## 3. Storage needed for fast inference (important)

**What must be on fast local disk before the first job**

- The model bundle: **about 28 GB** (fp8 transformer 21 GB, the VAEs, the cached text encoding, a manifest
  with sha256). One bundle per GPU type.
- The image: about 10 GB without the models, about 38 GB with the bundle built in.
- Per-job scratch: a few GB (normalised source, 2176² and 3840² intermediates, outputs).
- The full raw weights (67 GB) are only needed to build a new bundle, not to serve.

**What we learned on RunPod**

- Reading weights straight off a network filesystem (mmap from a RunPod global volume) stalled at about
  0 MB/s. Copying to local NVMe first worked.
- Copying from the global volume ran at 75–200 MB/s: 6–15 minutes for 67 GB.
- A network volume pins workers to one data center; one data center had no GPU stock for a whole day.
- Some hosts download from Hugging Face at about 1 MB/s.

**What we want from the platform, best first**

1. A way to have the 28 GB on local NVMe when a worker starts, **without paying GPU time for the
   download**: a pre-pulled or lazily streamed image, a platform model cache, or a regional shared cache that
   reads at 1–2 GB/s or more.
2. Local NVMe of at least 150 GB per worker, reading at 2 GB/s or more (21 GB into VRAM in about 10 s).
3. A memory or GPU snapshot that restores a warm ComfyUI with the weights already loaded. This would be the
   biggest cold-start win, if it exists.
4. Clear storage prices: $/GB-month, read/write request fees, and whether storage bills while workers are
   scaled to zero.

**Object storage**

- Sources and outputs live in Cloudflare R2 (S3 API, no egress fees). Workers get only presigned URLs, never
  credentials.
- We need fast bandwidth from the GPU region to R2 (1 Gbps or more) and no, or low, egress fees for about
  0.5 GB uploaded per job.

## 4. How we call the platform

- Our backend (FastAPI, Postgres, Docker Compose on one CPU-only VPS) runs a dispatcher.
- Every 5 s it submits queued jobs, enforces deadlines and handles cancels. It polls each running job every
  15 s, and sets the number of warm workers on a schedule.
- Jobs take 8–30 minutes, so we need an **async job mode**. A 100 s or 300 s HTTP request limit is a
  blocker unless there is a queue or async API.
- We need a configurable job time limit of at least 30 minutes.

**The API we need**

- Async submit that returns an ID.
- Status: queued / running / succeeded / failed / cancelled, with our JSON report.
- An idempotent cancel.
- Set min and max workers, or pause and resume.
- Auth errors (401/403) that we can tell apart from other errors.
- If possible, no logging of request payloads: they hold presigned URLs (40-minute lifetime).

**The worker**

- One JSON job in, one JSON report out.
- We already have a RunPod Serverless handler and a plain HTTP server (`POST /run`). Adding a webhook or a
  status route is easy.

**Concurrency:** 1 running job today, a queue of at most 10, at most 3 jobs per user. We want to scale to N
workers later.

## 5. Traffic and targets (assumptions; adjust these before running)

- **Traffic:** early stage, sporadic bursts. The team is in Vietnam (ICT, UTC+7); users are global Quest
  owners.
- **Scenarios to price:**

| Scenario | Clips per day |
|---|---|
| A | 20 |
| B | 200 |
| C | 2,000 |

  Average clip 10 s; also show the worst case of 15 s. The busiest hour carries 15% of the day's clips.
- **Cost target:** all in, at most **$0.02 per second of output video** (at most $0.30 per 15 s clip). "All
  in" includes cold starts, idle tails, storage, egress and failed runs. Today, RunPod Serverless flex on an
  H100 costs $0.74 for the render alone.
- **Wait target:**
  - warm job: at most 8 min for a 15 s clip (today's level); stretch goal 2 min;
  - cold start: at most 60 s; stretch goal 10 s;
  - queue wait at the busiest hour: under 2 minutes.

## 6. Must-haves

1. NVIDIA data-center GPUs (H100, H200, B200, RTX PRO 6000, L40S class) in professional data centers (Tier
   III, ISO 27001 or SOC 2). **No consumer or community hosts:** user videos must not sit on private
   machines.
2. Per-second billing. Scale to zero, or start and stop through our own API calls. No long commitments.
3. Our own Docker image (CUDA 12.8), up to about 40 GB.
4. Async jobs of 30 minutes or more.
5. An API for submit, status, cancel and scaling.
6. Spend controls: a hard spend cap or alerts, and a billing API.
7. Data handling:
   - files deleted after the job;
   - no training on our data;
   - a DPA available;
   - a choice of region (EU, US or Asia).

## 7. Nice-to-haves

- Memory or GPU snapshots and fast restore.
- A platform model cache.
- NVENC on the card.
- Multi-GPU nodes with NVLink, for the multi-GPU option.
- Committed-use or reserved discounts, so we can cover base load cheaply later.
- Webhooks on job completion.
- Logs we can send to Sentry or OpenTelemetry.
- Asia regions.
- Steady capacity, with no "no stock" days.

## 8. Platforms to evaluate

Verify current offers; add any we missed.

**Already looked at in Dec 2026 (verify):**

| Platform | What we found |
|---|---|
| RunPod Serverless | H100 flex $5.89/h. FlashBoot. Image pull and model-cache downloads not billed. Execution timeout 600 s by default, configurable |
| RunPod pods | H100 secure $4.39/h |
| Koyeb | H100 $2.50/h, H200 $3.00, B200 $5.50, RTX PRO 6000 $2.20, L40S $1.20. Scale-to-zero only after at least 5 min idle. 100 s HTTP request limit (900 s on the Scale plan). Volumes at most 10 GB, in preview. Acquired by Mistral AI in Feb 2026 |
| Vast.ai, data-center hosts only | Very thin: 1 H100 SXM at $4.04/h on 2026-12-11. The model download on each new host is billed |
| Modal | H100 $4.29/h, plus CPU and RAM |
| Cerebrium | H100 $3.40/h, plus RAM |
| fal | H100 $4.50/h list price |
| Replicate | H100 $5.49/h |

**Also check:**

- Baseten, Beam, Lambda, Nebius, Verda (ex-DataCrunch), CoreWeave, Together AI (dedicated endpoints).
- Lightning AI, Hyperbolic, Novita, Scaleway, OVHcloud, Genesis Cloud, TensorDock (data-center tier only).
- Google Cloud Run GPUs, AWS SageMaker async inference and AWS Batch, Azure Container Apps serverless GPUs,
  DigitalOcean / Paperspace GPU droplets.
- Spot or reserved marketplaces (for example SF Compute) for base load.

Exclude any platform that only offers community or consumer hosts.

## 9. Cost model to apply

Per clip:

```
cost_per_clip = rate_per_s × (render_s + overhead_s)
              + rate_per_s × cold_start_s × share_of_cold_jobs
              + rate_per_s × idle_tail_s × (scale_downs ÷ clips)
              + storage_per_month ÷ clips_per_month
              + egress_per_clip
              + 3% for failed or retried runs
```

- Take `render_s` from section 2. Scale it for other GPUs only with published evidence or your own reasoning,
  and mark that as an estimate.
- Show the result per clip and per second of video, for scenarios A, B and C.
- Include break-even volumes: when an always-on dedicated GPU, or a reserved one, beats serverless.

## 10. What to send back

1. **Top 3**, ranked. For each:
   - all-in $ per clip and $ per second of video for scenarios A, B and C;
   - warm and cold wait (median and 90th percentile if known);
   - the main risks.
2. **A full comparison table**, one row per platform, with these columns:
   - GPU types and $/hour;
   - billing step and minimum charge;
   - scale-to-zero behaviour and idle-tail billing;
   - cold start: what is billed, and expected seconds;
   - image size limit and how images are pulled or cached;
   - model storage options (type, size limits, read speed, price, region lock);
   - snapshot or restore support;
   - async or queue support and the maximum job time;
   - API for submit, status, cancel and scaling;
   - concurrency limits and quotas;
   - regions;
   - data-center tier and compliance;
   - egress price;
   - spend controls;
   - must-haves met (yes/no);
   - sources with dates.
3. **A storage design for each of the top 3:** where the 28 GB lives, the expected load time, and the
   monthly cost.
4. **Hybrid options**, for example a reserved GPU for base load plus serverless for bursts, with break-even
   volumes.
5. **A one-day test plan for the top 2:** what to time (image pull, cold start, render, upload), and the
   expected test cost.
6. **What would make the wait "seconds" instead of minutes** with this model (multi-GPU, faster GPUs, a
   quick preview first), with honest numbers. Mark what is proven and what is speculation.
