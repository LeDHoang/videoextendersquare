# VR outpaint pipeline (180° / 360°): how to run

Scripts for the 2026-11-24 outpaint tests: ComfyUI API graphs, the pod runner, and the local quality and resource reports.
Results, numbers and verdicts are in [`docs/vr-outpaint-180-360-next-steps.md`](../../docs/vr-outpaint-180-360-next-steps.md).
Run outputs (mp4s, logs) are not committed: they stay in `runpod-abc-<date>/` and `docs/outpaint-fal-<date>/` (both gitignored).

## Layout

| path | what |
|---|---|
| `runner.py` | Runs on the pod. Starts a fresh ComfyUI per prompt, queues `/root/prompts/<name>.json`, logs VRAM/RAM/wall time |
| `abc/` | LTX-2.3 options A, B, C (5 s and 15 s). `setup.sh`, `build_prompts.py`, saved `prompts/`, `qa/` headset-view metrics |
| `ltx25/` | LTX-2.5 method-A runs a23, b25, b25L0, c (= b25 stage 2) and the 4K pass d. Setup, graph builders, reports |
| `fal/` | Local composite and metrics for the fal hosted endpoint comparison |
| `runai/` | Fast, fp8, refine-details and reduced-VRAM variants on runai H100s (see "Fast variants on runai") |

## Variants

| id | model / graph | canvas | built by |
|---|---|---|---|
| A, A15 | LTX-2.3 distilled + `360vroutpaint` IC-LoRA, 180° half-equirect | 1088² | `abc/build_prompts.py` |
| B, B15 | as A at a larger canvas | 1536² | `abc/build_prompts.py` |
| C | 360° canvas, seam tools on, front 180° cropped | 360/180 | saved prompt only (see note) |
| a23 | LTX-2.3 + LoRA, 1088², then ×2 refine at 2176² | 1088² / 2176² | `ltx25/build_prompts25.py` |
| b25 | LTX-2.5 + the 2.3 LoRA, same two stages | 1088² / 2176² | `ltx25/build_prompts25.py` |
| b25L0 | b25 stage 1 with LoRA strength 0 (control) | 1088² | `ltx25/build_prompts25.py` |
| c | b25's stage-2 output (`b25_s2comp`). No separate run | 2176² | (from b25) |
| d | c taken to 3840², LTX-2.5 TiledFusion + refine-details IC-LoRA | 3840² | `ltx25/build_d.py` |
| fal | `fal-ai/ltx-2.3-22b/distilled/reference-video-to-video/lora`, same LoRA and canvas as A | 1088² | fal MCP / API, then `fal/` |

Note: `abc/build_prompts.py` now lists only A15 and B15 in `RUNS`. The 5 s A/B/C/orig360 rows were not kept.
`build()` still takes C's settings: add a row with `chf`/`cvf` 360/180, `seam=True` and a front `crop`.
`abc/prompts/` holds the saved A15, B15 and B15s42 JSONs.

## Pod

- Image `runpod/comfyui:2.4.1-comfyuiv0.44.0-cuda13.2` (ComfyUI baked at `/opt/comfyui-baked`).
- GPU: RTX PRO 6000 96 GB. RAM: ≥ 160 GB for a/b/c, ≥ 192 GB for d (d peaks at ~175 GB container RAM).
- For `ltx25/`: write a Hugging Face token to `/root/.hf_token` (read by `setup25.sh`). Never pass it on a command line.
- Terminate the pod after the copy-back: a stopped pod still bills its volume disk.

## Run (on the pod)

Copy this folder to `/root/vr-outpaint/` and the input clip to ComfyUI's input dir:

```bash
cp tron15s.mp4 /opt/comfyui-baked/input/
```

### LTX-2.5 runs (a23, b25, b25L0, then d)

```bash
sh /root/vr-outpaint/ltx25/setup25.sh          # models + custom nodes, logs in /tmp/logs
python3.12 /root/vr-outpaint/ltx25/build_prompts25.py /root/prompts
cd /root/vr-outpaint && python3.12 runner.py a23 b25 b25L0
```

d takes c as input, so copy b25's stage-2 composite into `input/` first:

```bash
cp /opt/comfyui-baked/output/b25_s2comp_00001.mp4 /opt/comfyui-baked/input/
python3.12 /root/vr-outpaint/ltx25/build_d.py /root/prompts b25_s2comp_00001.mp4 1280
cd /root/vr-outpaint && python3.12 runner.py d
```

### LTX-2.3 A/B (15 s)

```bash
sh /root/vr-outpaint/abc/setup.sh
python3.12 /root/vr-outpaint/abc/build_prompts.py /root/prompts
cd /root/vr-outpaint && python3.12 runner.py A15 B15
```

Each run writes `<name>.comfy.log`, `.vram.csv`, `.ram.csv` and `.summary.json` to `/workspace/results` and prints
`RUNNER_DONE`. Videos land in `/opt/comfyui-baked/output/`.

## Copy back and report (local, from the repo root)

Copy `/workspace/results/*` into `runpod-abc-<date>/ltx25/logs/` and the output mp4s into `runpod-abc-<date>/ltx25/out/`.
Then:

```bash
.venv/bin/python scripts/vr-outpaint/ltx25/resources.py runpod-abc-2026-11-24/ltx25
```

```bash
.venv/bin/python scripts/vr-outpaint/ltx25/compare_quality.py runpod-abc-2026-11-24/ltx25
```

`resources.py` writes `resources.md` / `resources.json` into the run folder. `compare_quality.py` writes crops, full frames
and `metrics.json` into `<run folder>/compare/`.

For the A/B/C runs, render 90° headset views and score them (`IN` = folder of mp4s, `OUT` = compare dir):

```bash
bash scripts/vr-outpaint/abc/qa/views15.sh runpod-abc-2026-11-24/15s runpod-abc-2026-11-24/15s/compare
```

```bash
.venv/bin/python scripts/vr-outpaint/abc/qa/metrics_geo15.py runpod-abc-2026-11-24/15s/compare
```

`views.sh` / `metrics.py` / `metrics_geo.py` are the 5 s versions.

## Fast variants on runai (H100 80 GB)

The fast, fp8, refine-details and reduced-VRAM runs ran on runai, not on a pod. Their scripts are in `runai/`. They
run from a run folder at the repo root (`runpod-abc-runai-<date>/`, gitignored), next to a local ComfyUI v0.44.0
install (`comfy/`) and its `venv/`.

Baselines since round 3 (see the doc's "Round 3"):
- **cfastp2s_gqs** is the 4K and general baseline. It outputs 3840², needs a 24 GB card and has the best seam measured.
  It is the fast stack, with `SourcePasteSave` as the final save and its seam colour match on.
- **cfastp2s** is the 2K baseline (2176², 24 GB card).

rdt512o256 (round 2) stays the sharper 2176² option.

| id | graph | built by |
|---|---|---|
| cfast | b25 + GPU composite (`EquirectSourceCompositeGPU`), only the stage-2 comp saved, x264 veryfast (H100 has no NVENC) | `build_runai.py` |
| cfastp | cfast + fp8 weights (`fp8_e4m3fn_fast`) + 1024 VAE tiles | `build_runai.py` |
| rdfast | cfast stage 1, stage 2 = refine-details IC-LoRA at 2176² | `build_runai.py` |
| dfast | d with the GPU composite and fast encode | `build_runai.py` |
| cfast2, cfastp2 | cfast / cfastp with the 2176² upscale on the GPU (`ImageScaleGPU`, bicubic) | `build_runai.py` |
| cfastp2s | cfastp2 with cfast's VAE tiles (the 1024 tiles OOM below 48 GB) | `build_runai.py` |
| rdnt, rdt512o256 | rdfast with an untiled / 512+256 guide encode (the 512+64 tiled encode imprints a grid; 512 / 256 is the node max) | `build_runai.py` |
| rdlite | c's 2-step stage 2 sampled with the refine-details LoRA and guide | `build_runai.py` |
| dlite | d from the encoded c, re-noised to 0.725, 2 steps | `build_runai.py` |
| cfastp2s_g | cfastp2s with the projection and the VAE tile blend on the GPU (`RectilinearToEquirectGPU`, `VAEDecodeTiledGPU`, `VAEEncodeTiledGPU`, per-tile encode memory estimate) | `build_runai.py` |
| cfastp2s_gq | cfastp2s_g saved by `SourcePasteSave`: the composite upscaled to 3840² plus the source detail it lacks there, one encode; `seam_match` off | `build_runai.py` |
| **cfastp2s_gqs** | cfastp2s_gq with `seam_match` on (the outpaint's colour matched to the source along the footage border, per frame) | `build_runai.py` |
| cfastp2s_ga, c4k, cfastp2s_gp, cfastp2s_g3, cfastp2s_g3p, cfastp2s_g3q | dropped in round 3: source-anchored stage 2, the stock composite at 3840², the 3840² source pasted over the composite, a 3-step stage 2 | `build_runai.py` |
| `*_w` | the same graph on frames 1..121, queued second on a warm ComfyUI (warm timing) | `build_runai.py` |

The GPU nodes are in `runai/vrop_fast.py` (installed to `comfy/custom_nodes/`). `VROP_VRAM_CAP_GB=N` caps the process at N GB
(`torch.cuda.set_per_process_memory_fraction`), and the runner passes `--reserve-vram` to ComfyUI so it plans for N GB.
At 16 GB and below the GPU composite runs out of VRAM and falls back to the stock CPU composite (slower, same output).
`VROP_TIMEOUT_S` (default 7200) ends a hung prompt; the runner then sends SIGUSR1, which dumps all Python stacks to `.comfy.log`.
Set `OMP_NUM_THREADS=16 MKL_NUM_THREADS=16` in the job: the container reports 256 CPUs, and without the cap the CPU
tile-blend in the VAE decode stalled for over 20 min.
The fast stack (cfastp2s_g and later) also needs these job settings; `job_baselines.sh` sets them:
- `VROP_COMFY_ARGS=--enable-triton-backend`: comfy-kitchen's triton kernels, with `rms_rope_` chunked to the grid limit.
- `VROP_ATTN=--use-pytorch-cross-attention VROP_SDPA_CUDNN=1`: SDPA with cuDNN first.

Its stage-2 decode keeps the whole decoded output on the GPU, so it runs out of memory at 16 GB. cfastp2s falls back
to the CPU there instead.

| file | what |
|---|---|
| `setup_env.sh` | One-time setup in the run folder: uv venv, ComfyUI, custom nodes, models (HF token read from the repo `.env`) |
| `build_runai.py` | Writes every variant above to `prompts/*.json` |
| `runner_runai.py` | `runner.py` for runai: `runner_runai.py JOB [--warm] NAME...`, logs to `logs/JOB/`, videos to `out/JOB/` |
| `vrop_fast.py`, `h264veryfast-mp4.json` | GPU nodes, `SourcePasteSave` (3840² save with the seam colour match) and the x264 veryfast encode preset (installed by `setup_env.sh`) |
| `submit.sh` | Submits a 1-GPU runai job. Set `NFS_ARGS` (the `--nfs` mounts for the run folder and `$HOME`) and `NODE_POOL` |
| `job_baselines.sh` | Runs the two baselines on one node: cfastp2s_gqs cold + warm, then cfastp2s cold (`CAP=N`: at an N GB VRAM cap) |
| `job_candidates.sh` | Round 2: the two candidates (cfastp2s at a 24 GB cap, rdt512o256) and rdlite cold + warm |
| `compare_runai.py` | Comparison against c (`b25_s2comp_00001.mp4` at the repo root): sheets and `metrics.json` in `compare/` |

From the repo root (`tron15s.mp4` is the clip from "Run (on the pod)"):

```bash
mkdir -p runpod-abc-runai-2026-11-25/input && cd runpod-abc-runai-2026-11-25
cp ../scripts/vr-outpaint/runai/* . && cp ../tron15s.mp4 input/
sh setup_env.sh > logs_setup.txt 2>&1
venv/bin/python build_runai.py                 # writes prompts/*.json
EXTRA=--run-as-user bash submit.sh model-test-a IMAGE sh -c "sh $PWD/job_baselines.sh > $PWD/logs/job_baselines.txt 2>&1"
venv/bin/python compare_runai.py               # after JOB_BASELINES_DONE
```

`--warm` keeps one ComfyUI for all prompts of a job. Run at most 2 jobs at a time and delete finished ones
(`runai training delete NAME`). dfast and dlite also need `b25_s2comp_00001.mp4` (c) in `input/`.

### fal comparison

1. `fal/mkref.py SRC OUT NFRAMES`: project the source clip onto the 1088² half-equirect canvas (the reference video).
2. Send the reference to the fal endpoint above with the `360vroutpaint` LoRA.
3. `fal/feather.py RAW REF MASK OUT`: paste the source back with a 12 px feather (same composite for every raw).
4. `fal/cmp.py FAL A_RAW REF MASK OUT`: side-by-side sheet against A.
5. `fal/metrics_geo_fal.py COMPARE_DIR`: headset-view metrics.
