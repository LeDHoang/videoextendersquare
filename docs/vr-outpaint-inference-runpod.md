# VR outpaint inference experiment on RunPod (2026-12-04 to 12-06)

Status: benchmark done; serving design next. Goal: find the cheapest GPU that serves the 15 s one-pass baselines
(`h1536s2_15s_2k`, `h1536s2_15s`, `h2176s2_15s_2k`, see `vr-outpaint-180-360-next-steps.md` "Rounds 22–24") for a paid
"Extend+" mode (a clip of 15 s or less in, a 4K mono 180° video out, paid with credits), and measure the setup a
serverless worker would need.

The serving path built from this is described in [extend-plus-gpu-inference.md](extend-plus-gpu-inference.md).

## Questions and answers

1. Does an RTX PRO 6000 96 GB (Blackwell, $2.69/h pod, $3.69/h serverless) match the H100 80 GB times?
   No: it is 1.5–1.8× slower.
2. Does a 48 GB Ada card (L40S class, $1.09/h pod, $1.89/h serverless, the `ADA_48_PRO` pool) run the one pass at
   all, and how much slower? Yes, it fits (44.1 GiB VRAM peak), and it is about 2.5–2.9× slower than the H100.
3. What does the setup cost when it runs on a CPU pod and only the fp8 merge and the prompts run on the GPU?
   About 10–20 min on an 8 vCPU CPU pod ($0.24/h). On the GPU pod, a global-volume start takes 7–17 min
   (software setup ~1.5 min, copying 67 GB of weights to local disk 6–15 min depending on the data center) plus the
   merge (35 s on L40S, 71 s on H100, 161 s on PRO 6000).
4. Does an H100 on RunPod match the runai H100 reference? Yes (2026-12-06): `h1536s2_15s_2k` 363 s (runai 360–405 s),
   `h2176s2_15s_2k` 495 s (runai 498 s).
5. Does the 4K output play on hardware video decoders? Not before 2026-12-06: the 3840² save was H.264 level 6.0 and
   decoded as green blocks on macOS. Fixed in `433c8744`: saves above 4096 × 2304 are now HEVC (see "The 4K output
   codec").

## Results

| step | H100 80 GB (runai reference) | H100 80 GB SXM (RunPod, 12-06) | RTX PRO 6000 96 GB | L40S 48 GB |
|---|---|---|---|---|
| fp8 merge (`fp8merge.py`) | — | 71 s | 161 s | 35 s (weights on local disk) |
| `h1536s2_15s_2k` speed, 2176² | 360–405 s | 363.4 s | 641.3 s (≈571 s without a 71.5 s cold text encode) | 1032.9 s |
| — stage 1 sampling (`sca`) | 86–108 s | 74.0 s | 154.1 s | 223.0 s |
| — stage 2 (`s2b` + `sca2`) | 156 s | 27.3 + 158.8 s | 48.9 + 241.4 s | 70.3 + 496.9 s |
| — output (`out_comp2`) | 72 s | 71.8 s | 86.8 s | 162.2 s |
| `h1536s2_15s` 4K output (reuses latents) | +83 s (H.264) | +87.9 s (HEVC, `libx265`) | +95.7 s (H.264) | +184.7 s (H.264) |
| `h2176s2_15s_2k` quality | 498 s | 494.5 s (`sca` 206.7, `s2b` 34.7, `sca2` 156.0, out 73.2) | 744.5 s | 1438.4 s (`sca` 655.2, `s2b` 83.5, `sca2` 499.4, out 159.5) |
| VRAM peak | 53.5–57.3 GiB | 75.9 / 78.5 / 67.4 GiB | 77.6 / 81.5 / 78.1 GiB | 44.1 / 43.6 / 44.1 GiB |
| RAM peak (vmhwm) | 39 / 73 GB | 63.8 / 63.8 / 97.4 GB | 63.8 / 63.8 / 97.5 GB | 63.1 / 63.1 / 73.2 GB |

A speed-preset 4K clip (2K pass plus the 4K save) takes 451 s on the H100, about 667 s on the PRO 6000 (without its
cold text encode) and 1218 s on the L40S.

All outputs are 361 frames, 15.04 s (2176², 3840², 2176²). Results (logs, summaries, vram/ram csv, mp4s) are in
`runpod_results/pro6000/`, `runpod_results/l40s/` and `runpod_results/h100/` in this worktree, not committed.

Per spec the PRO 6000 has about half the H100's FP8 tensor throughput and memory bandwidth (GDDR7 ~1.8 TB/s vs HBM3
~3.35 TB/s on SXM); the L40S has less again (~0.86 TB/s). The high VRAM peaks on the PRO 6000 and the RunPod H100
are ComfyUI keeping more weights resident on an uncapped card, not a higher need: the same graph fits in 44 GiB on
the L40S. The RunPod H100's 4K save peaked at 78.5 of 79.6 GiB, so leave the cap off only on 80 GB cards. All three
pods printed ComfyUI's "pytorch with cu130 or higher" warning: the venv pins torch 2.8.0+cu128, as on the runai runs.

H100 run details (pod `vrop-hevc-h100-gv`, H100 SXM, secure cloud, EUR-IS-3, 20 vCPU, $4.39/h; times in ICT):
created 16:56:59, software setup done ~16:58:47, weights copied from the global volume by 17:13:48 (~15 min,
~75 MB/s in total), merge 71 s, prompts 17:15:12–17:30:58, results on the global volume 17:31:06, pod deleted itself
right after.

## The 4K output codec

- **Symptom:** both 4K speed files (PRO 6000 and L40S runs) showed green blocks at the same spots in QuickTime; the
  2K files played fine.
- **Cause:** `SourcePasteSave` (`runai/vrop_fast.py`) encoded every save with `libx264`. A 3840² frame needs H.264
  level 6.0, above what macOS VideoToolbox decodes in hardware. `ffmpeg -hwaccel videotoolbox` reported "hardware
  accelerator failed to decode picture" 87 and 85 times on the two files; the software decoder decoded them with no
  errors, so the files were valid. The 2K files are level 5.0 and decode in hardware with 0 errors.
- **Fix (`433c8744`):** `_video_codec` keeps `libx264` up to H.264 level 5.2's frame size (36,864 macroblocks,
  4096 × 2304) and uses HEVC tagged `hvc1` above it: `hevc_nvenc` when a 1-frame probe encode succeeds, else
  `libx265 -preset fast` at the same crf (17). The H100 has no NVENC (its ffmpeg lists `hevc_nvenc` but cannot open
  it), so it used `libx265`.
- **Verified:** local encodes of 2176² and 3840² test frames, then the RunPod H100 run. The H100's 4K file is HEVC
  level 6.0, 11.7 MB, 6.24 Mbps, 361 frames, and decodes in VideoToolbox hardware with 0 errors. The save step took
  87.9 s (H.264 had +83 s), so HEVC costs about 5 s.
- **Open:** 6.2 Mbps is far below Meta's "higher than 35 Mbps" guidance for 180° video. The dark tron clip compresses
  well, so this may be fine, but nobody has judged it in a headset yet. If it looks soft, set a minimum bitrate.
  `hevc_nvenc` (L40S, PRO 6000) is untested.

Headset playback of a 3840² mono 180° HEVC file (sources checked 2026-12-06; not yet tested on a headset):

| headset | expected | source |
|---|---|---|
| Quest 2 / 3 / 3S / Pro | plays | Meta: 180° 2D up to 5760×5760 (hardware decode limit), H.265 or AV1 recommended; Quest Browser plays 8K only with H.265 or AV1 |
| Apple Vision Pro | very likely | Apple recommends HEVC for 180°/360° video; no size limit found. The file decodes on an Apple-silicon Mac |
| Pico 4 Ultra | likely | a developer-forum report only: hardware decode up to 8192×4320, the browser caps H.264 at 4096×4096 |
| Galaxy XR / Android XR | unknown | no published limits found |

Our player today:
- The headset copy is capped at 2048² per eye, H.264 (`server/media_copies.py`, `HEADSET_LONG_SIDE = 4096`). The
  player serves the full-size master only when the measured link is fast enough.
- `masterPlayable` (`ui/assets/reels.html`) treats any H.264 master as playable everywhere. A level-6.0 H.264
  master decodes as green blocks without a playback error, so it never falls back to the headset copy.
- `canPlayHevc` probes `hvc1.1.6.L150` (level 5.0); a 3840² HEVC file is level 6.0 (`L180`), so a "yes" from that
  probe does not prove the 4K master plays.

## Cost per 15 s speed-preset 4K clip

GPU seconds only (no cold start, no queue): 451 s on H100, 667 s on PRO 6000, 1218 s on L40S. Prices as listed on
2026-12-06; "+ CPU/RAM" means the provider bills those on top.

| provider | H100 80 GB | RTX PRO 6000 96 GB | L40S 48 GB |
|---|---|---|---|
| RunPod Serverless (flex) | $5.89/h → $0.74 | $3.69/h → $0.68 | $1.89/h → $0.64 |
| RunPod pod (secure) | $4.39/h → $0.55 | $2.69/h → $0.50 | $1.09/h → $0.37 |
| fal (list; "as low as") | $4.50/h → $0.56 ($2.49 → $0.31) | $4.00/h → $0.74 ($1.99 → $0.37) | — |
| Modal | $4.29/h → $0.54 + CPU/RAM (≈ $0.65) | $3.39/h → $0.63 + CPU/RAM | $1.99/h → $0.67 + CPU/RAM |
| Cerebrium | $3.40/h → $0.43 + RAM (≈ $0.49) | $2.50/h → $0.46 + RAM | $1.95/h → $0.66 + RAM |
| Koyeb | $2.50/h → $0.31 | $2.20/h → $0.41 | $1.20/h → $0.41 |
| Replicate | $5.49/h → $0.69 | — | $3.51/h → $1.19 |
| Vast.ai Serverless (marketplace, cheapest–median) | $1.74–3.14/h → $0.22–0.39 | $1.00–1.47/h → $0.19–0.27 (WS) | $0.67–0.81/h → $0.23–0.27 |

- At RunPod pod prices the PRO 6000 is about 9 % cheaper per clip than the H100 but the user waits ~11 min instead of
  ~7.5 min. On RunPod Serverless the PRO 6000 is $0.06 cheaper per clip.
- A new serverless worker adds a cold start (~1.5–2 min of GPU time on RunPod with a network volume, estimated, not
  measured).
- Today's credit rule (`core/pricing.py`: provider cost × 1.35, 1 credit = $0.01) would price an H100 clip on RunPod
  Serverless at 100 credits.
- Storage for the serving files (~28 GB with the text encoder cached, ~54 GB with it): RunPod network volume
  $0.07/GB/month (60 GB ≈ $4.20), RunPod global volume free up to 100 GB, Modal volumes free up to 1 TiB, Cerebrium
  first 100 GB free, Vast ~$0.20/GB/month per worker disk.

## Vast.ai Serverless (reviewed 2026-12-06, not tested)

- **Billing:** the same per-second price as a Vast instance, no serverless surcharge. Ready and Loading workers bill
  GPU, storage and bandwidth; Creating and Inactive (stopped) workers bill storage and bandwidth only. Loading time
  is billed even for a worker removed before it is Ready.
- **No shared volume:** each new worker pulls the image and the ~50 GB of model files onto its own host. Inactive
  workers keep their disk (≈ $20/month each at 100 GB) and resume faster, but while stopped another customer can rent
  their GPU ("Unavailable"); the engine retries every 90 s and destroys the worker after 10 failed tries.
- **ComfyUI template:** models and nodes come from a provisioning script or a custom image; outputs can upload to S3
  (R2 works) with a presigned URL, and a webhook fires on completion or failure.
- **Prices** (public offer search, on-demand, 1 GPU, host RAM ≥ 96 GB, reliability ≥ 0.98, 2026-12-06 17:45 ICT):

| GPU | offers | min / median / max | data-center hosts |
|---|---|---|---|
| H100 SXM | 7 | $1.74 / $3.14 / $4.67 | 2: $3.14–3.94 |
| H100 NVL | 3 | $3.29 / $3.38 / $3.39 | 1: $3.29 |
| H200 | 3 | $3.63 / $4.61 / $5.26 | 0 |
| RTX PRO 6000 WS | 30 | $1.00 / $1.47 / $2.40 | 4: $1.73–2.40 |
| RTX PRO 6000 S | 18 | $1.31 / $1.60 / $2.81 | 2: $2.07–2.81 |
| L40S | 8 | $0.67 / $0.81 / $0.87 | 1: $0.80 |
| RTX 6000 Ada | 9 | $0.54 / $0.67 / $1.00 | 0 |

  Median host storage ~$0.20/GB/month, bandwidth ~$2.67/TB down and $4.00/TB up.
- **Risks:** first start on a new host (image and model download at that host's speed), Inactive workers taken by
  other renters, user videos on individually run hosts (a data-center filter raises the H100 clip to $0.39–0.49 and
  leaves 2 offers), host CPU/RAM/disk variance (the 4K save is CPU-bound and the job needs 64–97 GB RAM), thin H100
  supply.
- **Next test if pursued:** one Vast data-center H100 instance (not serverless, ~$3–4): time a clip on their hardware
  and measure how long a fresh host takes to download the model files from R2.

## Spend

| run | cost |
|---|---|
| RTX PRO 6000 pod (US-NE-1, network volume) | ≈ $1.17 |
| L40S pod (global volume, including ~10 min lost to the mmap stall) | ≈ $1.11 |
| first L40S pod in Stockholm (aborted: HF downloads at ~1 MB/s) | ≈ $0.62 |
| H100 SXM pod (EUR-IS-3, global volume; ~15 of its ~34 min copying weights) | ≈ $2.50 |
| CPU pods (setup, copies, read-backs) | a few cents |

## Setup

- `vrop-bench-ne1` (`6isri3cdd4`, US-NE-1, 180 GB network volume, kept): the repo at `/workspace/vrop` (branch
  `180videooutpaint`), the run folder `/workspace/vrop/run` (the `runai/` scripts, `setup_env.sh` venv, ComfyUI,
  nodes, the weights, `prompts/`, the tron 15 s clip in `input/`), the PRO 6000 fp8 merge and the HF token in
  `/workspace/vrop/.env`. Setup ran on an 8 vCPU / 16 GB CPU pod: `setup_env.sh`, then `runpod/dl.sh` (hf_xet's
  high-performance mode got OOM-killed on 16 GB; default xet works). `runpod/gpu_job.sh` runs on a GPU pod there
  from its start command: the merge if missing, `job_onepass.sh`, then the pod deletes itself.
- `vrop-models` (`cmxapgztk000007l2ft7657d8`, global volume, kept): the five weight files (67 GB, inside the free
  100 GB), `scripts/` (`gpu_job.sh`, `gv_job.sh`), `input/tron15s.mp4` and `results/` (one folder per run,
  e.g. `NVIDIA_H100_80GB_HBM3_12060957/`). A global volume mounts in any data center, so a pod can start wherever
  there is stock, with no HF download and no token on the pod. `runpod/gv_job.sh` is the start command (global
  volume at `/gv`): setup on the container disk, copy the weights to local disk, merge, `job_onepass.sh`, copy results
  to `/gv/vrop/results/<gpu>_<time>`, delete the pod. Reading the weights through mmap straight off the global volume
  stalls (~0 MB/s), so the script copies them first. Use a 120 GB container disk.

Lessons:
- Network volumes tie the GPU to one data center, and US-IL-1 (the first 48 GB volume, deleted) had no GPU stock for
  a day.
- The global-volume copy speed depends on the data center: ~200 MB/s with 5 parallel `cp` for the L40S run, ~75 MB/s
  in EUR-IS-3 for the H100 run (15 min of a 34 min pod). When the GPU type has stock in US-NE-1, use
  `vrop-bench-ne1` instead (no copy). For serving, keep the files on a network volume or in the image and store each
  GPU type's fp8 merge (21 GB), so no job copies the 42 GB bf16 transformer.
- Some hosts (Stockholm, Cudo) download from Hugging Face at ~1 MB/s: test HF speed before setup on a volume-less pod.
- The H100 has no NVENC: video encodes there run on the CPU.
- The SSH proxy needs a PTY: transfer files as base64 over `ssh -tt` with a pause before the data. In the captured
  output the marker line after the echoed command carries a terminal escape prefix, so match the marker at the end
  of the line and skip the echoed command line.
