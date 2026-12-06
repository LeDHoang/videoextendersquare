# VR outpaint inference experiment on RunPod (2026-12-04 to 12-06)

Status: done. Goal: find the cheapest GPU that serves the 15 s one-pass baselines (`h1536s2_15s_2k`,
`h1536s2_15s`, `h2176s2_15s_2k`, see `vr-outpaint-180-360-next-steps.md` "Rounds 22–24") for an "Extend Enhanced"
mode, and measure the setup a serverless worker would need.

## Questions and answers

1. Does an RTX PRO 6000 96 GB (Blackwell, $2.69/h pod, $3.69/h serverless) match the H100 80 GB times?
   No: it is 1.5–1.8× slower.
2. Does a 48 GB Ada card (L40S class, $1.09/h pod, $1.89/h serverless, the `ADA_48_PRO` pool) run the one pass at
   all, and how much slower? Yes, it fits (44.1 GiB VRAM peak), and it is about 2.5–2.9× slower than the H100.
3. What does the setup cost when it runs on a CPU pod and only the fp8 merge and the prompts run on the GPU?
   About 10–20 min on an 8 vCPU CPU pod ($0.24/h). On the GPU pod, a global-volume start takes about 7 min
   (software setup ~1 min, copying 71 GB of weights to local disk ~6 min) plus the merge (35 s on L40S, 161 s on
   PRO 6000).

## Results

| step | H100 80 GB (runai reference) | RTX PRO 6000 96 GB | L40S 48 GB |
|---|---|---|---|
| fp8 merge (`fp8merge.py`) | — | 161 s | 35 s (weights on local disk) |
| `h1536s2_15s_2k` speed, 2176² | 360–405 s | 641.3 s (≈571 s without a 71.5 s cold text encode) | 1032.9 s |
| — stage 1 sampling (`sca`) | 86–108 s | 154.1 s | 223.0 s |
| — stage 2 (`s2b` + `sca2`) | 156 s | 48.9 + 241.4 s | 70.3 + 496.9 s |
| — output (`out_comp2`) | 72 s | 86.8 s | 162.2 s |
| `h1536s2_15s` 4K output (reuses latents) | +83 s | +95.7 s | +184.7 s |
| `h2176s2_15s_2k` quality | 498 s | 744.5 s | 1438.4 s (`sca` 655.2, `s2b` 83.5, `sca2` 499.4, out 159.5) |
| VRAM peak | 53.5–57.3 GiB | 77.6 / 81.5 / 78.1 GiB | 44.1 / 43.6 / 44.1 GiB |
| RAM peak (vmhwm) | 39 / 73 GB | 63.8 / 63.8 / 97.5 GB | 63.1 / 63.1 / 73.2 GB |

All outputs are 361 frames, 15.04 s (2176², 3840², 2176²); none was reviewed by eye yet. Results (logs, summaries,
vram/ram csv, mp4s) are in `runpod_results/pro6000/` and `runpod_results/l40s/` in this worktree, not committed.

Per spec the PRO 6000 has about half the H100's FP8 tensor throughput and memory bandwidth (GDDR7 ~1.8 TB/s vs HBM3
~3.35 TB/s on SXM); the L40S has less again (~0.86 TB/s). The PRO 6000's higher VRAM peak is ComfyUI keeping more
weights resident on a larger card, not a higher need: the same graph fits in 44 GiB on the L40S. Both pods printed
ComfyUI's "pytorch with cu130 or higher" warning: the venv pins torch 2.8.0+cu128, as on the runai H100 runs.

## Cost per speed-2K clip

| GPU | seconds | RunPod Serverless | fal |
|---|---|---|---|
| H100 | 405 | $5.89/h ≈ $0.66 | $4.50/h ≈ $0.51 |
| RTX PRO 6000 | 571 | $3.69/h ≈ $0.59 | $4.00/h ≈ $0.63 |
| L40S / 48 GB pool | 1033 | $1.89/h ≈ $0.54 | — |

The 48 GB card is cheapest on RunPod but not cheaper than fal's H100, and a user waits about 17 min instead of
about 7. Recommendation: serve on the H100 class (fal if access is approved, else RunPod Serverless).

Benchmark spend: PRO 6000 pod ≈ $1.17, L40S pod ≈ $1.11 (including ~10 min lost to the stall below), a first L40S pod
in Stockholm ≈ $0.62 (aborted: HF downloads at ~1 MB/s), CPU pods a few cents.

## Setup

- `vrop-bench-ne1` (`6isri3cdd4`, US-NE-1, 180 GB network volume, kept): the repo at `/workspace/vrop` (branch
  `180videooutpaint`), the run folder `/workspace/vrop/run` (the `runai/` scripts, `setup_env.sh` venv, ComfyUI,
  nodes, the weights, `prompts/`, the tron 15 s clip in `input/`), the PRO 6000 fp8 merge and the HF token in
  `/workspace/vrop/.env`. Setup ran on an 8 vCPU / 16 GB CPU pod: `setup_env.sh`, then `runpod/dl.sh` (hf_xet's
  high-performance mode got OOM-killed on 16 GB; default xet works). `runpod/gpu_job.sh` runs on a GPU pod there
  from its start command: the merge if missing, `job_onepass.sh`, then the pod deletes itself.
- `vrop-models` (`cmxapgztk000007l2ft7657d8`, global volume, kept): the five weight files (67 GB, inside the free
  100 GB), `scripts/` (`gpu_job.sh`, `gv_job.sh`), `input/tron15s.mp4` and `results/`. A global volume mounts in any
  data center, so a 48 GB pod can start wherever there is stock, with no HF download and no token on the pod.
  `runpod/gv_job.sh` is the start command (global volume at `/gv`): setup on the container disk, copy the weights
  to local disk, merge, `job_onepass.sh`, copy results to `/gv/vrop/results/<gpu>_<time>`, delete the pod.
  Reading the weights through mmap straight off the global volume stalls (~0 MB/s), so the script copies them
  first (~200 MB/s with parallel `cp`). Use a 120 GB container disk.

Lessons: network volumes tie the GPU to one data center, and US-IL-1 (the first 48 GB volume, deleted) had no GPU
stock for a day. Some hosts (Stockholm, Cudo) download from Hugging Face at ~1 MB/s: test HF speed before setup on
a volume-less pod. The SSH proxy needs a PTY: transfer files as base64 over `ssh -tt` with a pause before the data.
