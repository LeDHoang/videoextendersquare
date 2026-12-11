# GPU cost per clip for LTX-2.5 22B fp8 video jobs (read 2026-12-11)

All prices were read on 2026-12-11 unless a row says otherwise. Vast.ai prices come from its public offer API, read at 16:06–16:10 ICT. No cloud resources were created.

## Assumptions

- **Baseline:** 416 s per clip on an H100 (the brief's Modal warm job). A clip is one speed-preset 15 s 4K job.
- **Relative clip time, measured:** these come from our own RunPod benchmark of 2026-12-06 (`docs/vr-outpaint-inference-runpod.md` in the `vr-outpaint-inference` worktree).
  - H100 SXM: 451 s, ratio 1.00.
  - RTX PRO 6000: 667 s, ratio 1.48 (1.5–1.8× slower depending on preset).
  - L40S: 1218 s, ratio 2.70.
- **Check:** these ratios reproduce the brief's 9 % result. On RunPod pods an H100 SXM clip costs $0.55 (451 s × $4.39/h) and a PRO 6000 clip costs $0.50 (667 s × $2.69/h).
- **Relative clip time, assumed (untested on our job):**
  - H200: 0.95. It has the same tensor compute as the H100 and 1.43× the memory bandwidth.
  - B200 and B300: 0.65, about 1.55× faster. The evidence ranges from 1.2× to 1.6×:
    - MLPerf v5.0 SDXL shows B200 at 1.6× the H200 (https://developer.nvidia.com/blog/nvidia-blackwell-delivers-massive-performance-leaps-in-mlperf-inference-v5-0).
    - Baseten's Wan 2.2 speedups imply about 1.2× B200 over H100 (3.2/2.6, derived) (https://www.baseten.co/blog/wan-2-2-video-generation-in-less-than-60-seconds/).
    - B300 has the same dense FP8 as B200, so it gets the same ratio.
  - A100 80GB: 2.8, with a range of 2.2–3.5. It has no FP8 tensor cores, so fp8 weights are upcast to bf16.
  - GH200 and H100 PCIe: 1.0. This is untested. The PCIe card has a lower clock and power limit, so it is probably slower; how much slower is our assumption, with no source.
- **Memory fit:**
  - Measured VRAM peak is 44 GiB when capped on the L40S and up to 81 GiB uncapped.
  - Host RAM peak is 64–97 GB.
  - The RTX 5090 (32 GB) does not fit without CPU offload. It gets no $/clip below.
  - A100 40GB does not fit either.
  - Salad lists only the 5090 and 4090 publicly, so Salad is not viable for this job.
- **Modal CPU/RAM:** Modal bills CPU and RAM on top of GPU. The brief's $0.65 per H100 clip implies $1.33/h for CPU and RAM, which is added to every Modal row.
- **What the table includes:** GPU seconds only. There is no cold start, queue or storage cost in it; those are in Q3 and Q4.

## Q1. $/h and $/clip

Each cell shows the list price per hour, then the cost per clip. "—" means the provider does not list that GPU, or the GPU does not fit the job.

| platform | B300 | B200 | H200 | H100 SXM | H100 PCIe | GH200 | RTX PRO 6000 | L40S | A100 80GB |
|---|---|---|---|---|---|---|---|---|---|
| Modal (+$1.33/h CPU/RAM) | $8.99 → $0.78 | $7.49 → $0.66 | $4.99 → $0.69 | $4.29 → $0.65 | — | — | $3.39 → $0.81 | $1.99 → $1.04 | $2.69 → $1.30 |
| RunPod Serverless flex | $13.99 → $1.05 | $12.19 → $0.92 | $6.99 → $0.77 | $5.89 → $0.68 | — | — | $3.69 → $0.63 | $1.89 → $0.59 | $2.99 → $0.97 |
| RunPod pod, secure | $9.29 → $0.70 | $8.99 → $0.68 | $5.29 → $0.58 | $4.39 → $0.51 | $2.89 → $0.33* | — | $2.69 → $0.46 | $1.09 → $0.34 | $2.19 → $0.71 |
| RunPod pod, community | $6.94 → $0.52 | $5.98 → $0.45 | $3.59 → $0.39 | $2.69 → $0.31 | $1.99 → $0.23* | — | $1.69 → $0.29 | $0.79 → $0.25 | $1.39 → $0.45 |
| Vast on-demand, median | — | $8.57 → $0.64 | $4.80 → $0.53 | $2.87 → $0.33 | $2.60 → $0.30* | — | $1.54 → $0.26 | $0.75 → $0.23 | $1.16 → $0.38 |
| Vast on-demand, cheapest | — | $7.50 → $0.56 | $3.76 → $0.41 | $1.74 → $0.20 | $2.54 → $0.29* | — | $1.00 → $0.17 | $0.64 → $0.20 | $0.94 → $0.30 |
| Vast interruptible (median min bid) | — | $5.94 → $0.45 | $1.58 → $0.17 | $1.96 → $0.23 | $2.00 → $0.23* | — | $1.07 → $0.18 | $0.53 → $0.17 | $0.94 → $0.30 |
| Lambda on-demand 1× | — | $7.99 → $0.60 | — | $4.89 → $0.57 | $3.79 → $0.44* | $2.59 → $0.30* | — | — | — |
| Together dedicated inference | — | $9.29 → $0.70 | $5.99 → $0.66 | $5.49 → $0.63 | — | — | — | — | — |
| Together GPU cluster, preemptible | — | $4.65 → $0.35 | $3.00 → $0.33 | $2.00 → $0.23 | — | — | — | — | — |
| Baseten dedicated (per minute) | — | $9.98 → $0.75 | — | $6.50 → $0.75 | — | — | $4.00 → $0.68 | — | $4.00 → $1.29 |
| fal serverless, list | — | $7.99 → $0.60 | $6.00 → $0.66 | $4.50 → $0.52 | — | — | $4.00 → $0.68 | — | — |
| fal "as low as" (volume deal) | — | $5.49 → $0.41 | $2.99 → $0.33 | $2.49 → $0.29 | — | — | $1.99 → $0.34 | — | — |
| Lightning AI (ex-TensorDock) | — | $9.86 → $0.74 | $4.50 → $0.49 | $5.45 → $0.63 | — | — | $4.63 → $0.79 | $2.97 → $0.93 | — |
| Hyperbolic (tracker, Aug 2026) | — | $5.99 → $0.45 | $3.99 → $0.44 | $3.19 → $0.37 | — | — | — | — | — |

Vast interruptible H200 at $0.17 is based on only 3 offers; do not read it as cheaper than H100.

**RTX 5090 (32 GB): the job does not fit, so there is no $/clip.** Prices for reference:

- RunPod: secure $1.39/h, community $0.69/h, serverless $1.89/h.
- Vast: cheapest $0.34/h, median $0.62/h (unfiltered query, 64 offers).
- Salad: $0.25–0.60/h.

**GB200 / GB300:** only Together lists GB200 (NVL72 rack, "contact us"). Nobody offers it as a single GPU.

\* The speed is untested; the row assumes H100 SXM speed. GH200 has an ARM (aarch64) host, so the fp8 bundle and image need an arm64 build.

Seconds per clip and the 24/7 capacity of one GPU:

| GPU | s/clip | clips/day |
|---|---|---|
| B200 / B300 | 270 | 320 |
| H200 | 395 | 219 |
| H100 | 416 | 208 |
| RTX PRO 6000 | 615 | 140 |
| L40S | 1123 | 77 |
| A100 80GB | 1165 | 74 |

With the measured 451 s and 667 s instead, one H100 does 191 clips/day and one PRO 6000 does 129.

**Blackwell speedup needed to match the H100 $/clip on the same platform:**

| platform | B200 needs | B300 needs | H200 needs |
|---|---|---|---|
| Modal | 1.57× | 1.84× | 1.12× |
| RunPod Serverless | 2.07× | 2.38× | 1.19× |
| RunPod secure pod | 2.05× | 2.12× | 1.21× |
| Lambda | 1.63× | — | — |
| Baseten | 1.54× | — | — |
| fal list | 1.78× | — | 1.33× |

Our evidence for B200 is 1.2–1.6×. So B200 is close to break-even only on Modal, Baseten and Lambda, and is cost-neutral at best. Its gain is wait time (about 4.5 min vs 7 min), not money. Benchmark one clip before you build a B200 fp8 bundle.

Platforms that are not viable or not comparable:

- **Salad:** it lists only the RTX 5090 ($0.25–0.60/h) and RTX 4090. Both are 32 GB or less, so the job does not fit.
- **SF Compute:** priced by an order book; the price page is behind a login. Third-party sources give about $1.94–2.50 per GPU-hour for H100, with a minimum of one 8-GPU node, and 4 nodes for 4 h on the web buy page. There is no 1-GPU product.
- **Shadeform:** a broker that resells other clouds at their price with no markup. Its price page returns 404. Trackers show RTX PRO 6000 at $1.65–2.19/h and H100 at about $2.01/h (unverified).
- **TensorDock:** its site now says "TensorDock is now Lightning AI".
- **Lambda:** lists no RTX PRO 6000, H200 or A100 80GB on the 1× table. Its A100 is 40 GB, which does not fit.

Prices read 2026-12-11:

- Modal: https://modal.com/pricing (GPU, CPU and RAM per second; Starter plan $30/month free)
- RunPod pods and serverless: https://www.runpod.io/pricing and https://www.runpod.io/serverless/gpu-pricing
  - Only one serverless rate is shown per GPU; there is no separate flex vs active rate.
  - The brief's $4.18/h H100 rate is not on the page. A cached landing page shows active H100 at $0.00124/s ($4.46/h).
  - Community-cloud prices come from the page's structured data.
- RunPod billing and storage: https://docs.runpod.io/serverless/pricing and https://docs.runpod.io/pods/pricing
- Vast offer API: `https://console.vast.ai/api/v0/bundles/` with filters 1 GPU, ≥44 GB VRAM, host RAM ≥96 GB, reliability ≥0.98, on-demand.
  - Offer counts: H100 SXM 6, H100 PCIe 2, H200 3, B200 4, PRO 6000 WS 28, PRO 6000 Server 25, L40S 8, A100 80 SXM 13.
  - Datacenter-only H100 SXM: $2.40–4.40/h, 2 offers.
- Lambda: https://lambda.com/pricing (the 1× table mapping is uncertain)
- Together: https://www.together.ai/pricing
- Baseten: https://www.baseten.co/pricing/
- fal: https://fal.ai/pricing
- Salad: https://salad.com/pricing
- Lightning AI: https://lightning.ai/pricing (redirect from https://www.tensordock.com/pricing). Prices vary by section; the low end is shown.
- Hyperbolic: https://usagepricing.com/blueprint/hyperbolic (third-party, August 2026). https://www.hyperbolic.ai/pricing returned 404.
- SF Compute: https://www.spheron.network/blog/spheron-vs-sf-compute/ (third-party) and https://sfcompute.com/prices
- Shadeform: https://www.spheron.network/blog/shadeform-alternatives/ and https://computeprices.com/providers/shadeform/gpus/rtx-pro-6000 (third-party)

## Q2. Per-second billing, scale-to-zero, cold start, interruptible

| platform | billing | scale to zero | cold start for a ~40 GB image plus 21 GB weights | interruptible serverless |
|---|---|---|---|---|
| Modal | per second | yes | Image is lazy-loaded; weights come from a Volume. GPU memory snapshots cut a small model from about 2 min to about 10 s. Snapshots do not help when weight loading dominates, which is our case. | All GPU functions are preemptible at the normal price; there is no discount and no non-preemptible option for GPU. |
| RunPod Serverless | per second, rounded up | yes (flex; idle timeout default 5 s) | Image pull and caching are not billed. Model load in the handler is billed. The "sub-200 ms FlashBoot" claim is for warm restarts, not a 21 GB load. Our estimate is 90–120 s of billed GPU time per cold worker (not measured). | No. The pricing FAQ says RunPod offers no spot. Savings plans are deprecated. |
| fal | per second | yes (min runners 0; idle keep-alive is billed) | Not billed while PENDING or pulling the image. SETUP and IDLE are billed. | No |
| Baseten | per minute | yes (min_replica 0) | Model load is billed. The default scale-down delay is reported as 900 s (third-party); at 100 clips/day that keeps a replica up most of the day, so lower it. | No |
| Vast Serverless | per second, same rate as instances | partly: workers go Inactive and only storage bills (about $20/mo per 100 GB disk) | There is no shared volume. Each new host downloads the image and about 50 GB of models. Loading is billed. An Inactive host can be rented by someone else. | The launch post says Interruptible pricing is allowed. The pricing doc does not mention it (unconfirmed). |
| Salad | per second while running | yes | Image download is not billed. | Yes, every tier is interruptible. The job does not fit its GPUs. |
| Lambda, Lightning, Hyperbolic, SF Compute, Shadeform, Together (dedicated and clusters) | VM or instance, hourly or per second | no | not applicable | Together clusters: preemptible $2.00/h H100. Lightning: "up to 80 % off" interruptible. |

Sources, read 2026-12-11:

- https://modal.com/docs/guide/preemption
- https://modal.com/blog/mistral-3
- https://modal.com/docs/guide/memory-snapshots
- https://docs.runpod.io/serverless/pricing
- https://www.runpod.io/product/serverless
- https://fal.ai/pricing
- https://docs.baseten.co/deployment/autoscaling/cold-starts
- https://www.beam.cloud/blog/baseten-pricing (third-party)
- https://docs.vast.ai/guides/serverless/pricing
- https://vast.ai/products/serverless
- https://salad.com/pricing

## Q3. Credit programs and the realistic floor

| program | amount | conditions | how to apply |
|---|---|---|---|
| Modal for Startups | "thousands" of dollars; no fixed amount; expires after 1 year | Seed to Series A: raised money from a partner VC (40+, incl. YC, a16z) or more than $1M from any fund. Must be new to Modal. | https://modal.com/startups; a card is required. Starter plan gives $30/month free regardless. |
| RunPod Startup Program | Starter $1K (raised < $1M). Venture $5K (verified VC: a16z, Neo, SPC; raised < $5M). Growth Track: $25K commit + $10K bonus, or $50K commit + $25K bonus. Credits expire after 1 year. | Starter and Venture are for new RunPod customers only. We already have a RunPod account, so only Growth Track applies. Its $35K for $25K equals 28.6 % off. | https://www.runpod.io/startup-program |
| NVIDIA Inception | free; no dollar amount listed; partner credits and hardware rebates | incorporated, under 10 years old, has a website | https://www.nvidia.com/en-us/startups/ |
| AWS Activate | Founders up to $5K (starts at $1K, self-funded). Portfolio up to $200K (needs an Org ID from a VC or accelerator). AI Startups $200K+ (invite only). | pre-Series B, founded under 10 years ago | https://aws.amazon.com/startups/credits |
| Google for Startups Cloud | AI tier up to $350K over 2 years ($250K in year 1) | VC-funded and AI-first; the "Vertex/Gemini" condition appears on the AI page | https://cloud.google.com/startup/ai (search snippets only; terms change yearly) |
| Microsoft for Startups (Azure) | up to $5K self-serve; investor path about $100K; Level 4 $150K | these figures come from search snippets and forum answers (unverified) | https://learn.microsoft.com/microsoft-for-startups/benefits/azure |
| Lambda | about $5K–7.5K | third-party listings only; may require Inception | https://xraise.ai/blog/lambda-credits-for-startups/ (unverified) |

How far credits go at 100 clips/day and about $0.74/clip: $1K lasts about 13 days, $5K about 68 days, and the $30/month Modal plan covers about 46 clips. Hyperscaler credits are large, but they pay hyperscaler GPU list prices. We did not check those prices; a third-party snippet puts AWS p5 at about $6.88 per H100-hour.

**Floor including cold start and idle.** A cold start adds 105 s of billed GPU time (estimated). At 100 clips/day the gaps average 14 min, so with a 5 s idle timeout nearly every clip is cold. At 1000 clips/day we assume 10 % of clips are cold.

| setup | 100 clips/day | 1000 clips/day |
|---|---|---|
| RunPod Serverless PRO 6000 | $0.74 | $0.64 |
| RunPod Serverless H100 | $0.85 | $0.70 |
| Modal H100 (incl. CPU/RAM) | $0.81 | $0.67 |
| fal H100, list price | $0.65 | $0.53 |
| Vast Serverless PRO 6000 (untested), median host $1.54, 105 s cold start | $0.32 | $0.27 |
| same, datacenter-only hosts $1.85–2.27 (3 offers) | $0.37–0.45 | $0.32–0.39 |
| same, fresh host cold start of 6–15 min (weights copy measured on 12-06) | $0.42–0.65 (median host) | if few workers are kept Inactive: about $0.27–0.30 |
| 1× PRO 6000 always on: RunPod community / Vast median / Vast cheapest | $0.41 / $0.37 / $0.24 | not possible: one box tops out at 140/day |
| Fleet at a 75 % utilization target: 10× PRO 6000, RunPod community / Vast median | — | $0.41 / $0.37 |
| Fleet: 7× H100, Vast median $2.87 (only 6 H100 SXM offers exist) or RunPod community PCIe $1.99 (untested speed) | — | $0.48 / $0.33 |

All Vast Serverless rows above are untested. The 105 s cold start is the RunPod network-volume estimate. Vast has no shared volume, and a fresh host must download about 50 GB of weights; our 12-06 benchmark measured that copy at 6–15 min. Median hosts are individually run machines; datacenter hosts cost more.

**Realistic floor:**

- At 100 clips/day:
  - $0.37–0.45/clip on Vast datacenter hosts. This is untested, and fresh-host cold starts can push it toward $0.65.
  - $0.37–0.41/clip on one always-on community or Vast box.
  - $0.65–0.74/clip on mainstream serverless (RunPod, fal, Modal).
- At 1000 clips/day:
  - About $0.33–0.41/clip on a fleet of community or marketplace boxes.
  - $0.53–0.67/clip on mainstream serverless.
- Interruptible Vast bids could cut the price by about 30 % more ($0.17–0.23 GPU-only). That requires retry logic and exposes user videos to individually run hosts.
- "Near costless" is only possible while startup credits last. Our GPU floor is about $0.25/clip, not $0.

## Q4. Is a dedicated box cheaper than serverless?

Break-even utilization is the dedicated $/h divided by the serverless $/h. The break-even clips per day is the box's cost per day divided by the serverless cost per clip.

| 1× RTX PRO 6000, always on | $/month (730 h) | break-even vs RunPod Serverless PRO 6000 (every clip cold / warm) | vs Modal H100 (cold / warm) |
|---|---|---|---|
| RunPod secure, $2.69/h | $1,964 | 87 / 102 clips/day | 79 / 99 |
| RunPod community, $1.69/h | $1,234 | 55 / 64 | 50 / 62 |
| Vast median, $1.54/h | $1,124 | 50 / 59 | 45 / 57 |
| Vast cheapest, $1.00/h | $730 | 33 / 38 | 30 / 37 |

Against Vast Serverless (same $/h as a Vast box), a dedicated Vast box only wins above about 85 % utilization (615/720 s), that is above 120 of 140 clips/day. A RunPod community box wins at 132/day (94 % utilization), and a RunPod secure box (210/day) never wins. So a dedicated box against Vast Serverless is impractical, though not impossible.

Limits of one box:

- **Capacity:** one PRO 6000 does at most 140 clips/day (129 at the measured 667 s).
- **Queueing:** at the RunPod-secure break-even of 87/day, the box runs at 62 % utilization. A burst of 10 clips makes the last user wait about 1.7 h (10 × 10.25 min).
- **At 1000 clips/day:** you need about 8 PRO 6000s at 100 % utilization, or 10 at 75 %. Alternatively 5–7 H100s. One box cannot serve this.

Practical shape:

- From about 50–60 clips/day, keep one community or Vast PRO 6000 box always on.
- Send overflow and bursts to RunPod Serverless on the same GPU class (PRO 6000, $0.74 cold), so you keep one fp8 bundle.
- Overflow to Modal or fal would mean an H100, and so a second fp8 bundle.
- Add boxes as base load grows.
