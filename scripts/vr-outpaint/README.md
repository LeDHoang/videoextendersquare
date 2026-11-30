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
| `runai/` | The current baseline on runai H100s: setup, the merged fp8 transformer, prompt builder and job (see "The runai baseline") |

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

### fal comparison

1. `fal/mkref.py SRC OUT NFRAMES`: project the source clip onto the 1088² half-equirect canvas (the reference video).
2. Send the reference to the fal endpoint above with the `360vroutpaint` LoRA.
3. `fal/feather.py RAW REF MASK OUT`: paste the source back with a 12 px feather (same composite for every raw).
4. `fal/cmp.py FAL A_RAW REF MASK OUT`: side-by-side sheet against A.
5. `fal/metrics_geo_fal.py COMPARE_DIR`: headset-view metrics.

## The runai baseline (H100 80 GB)

`runai/` holds only what runs the current baseline. It runs from a run folder at the repo root
(`runpod-abc-runai-<date>/`, gitignored), next to a local ComfyUI v0.44.0 install (`comfy/`) and its `venv/`. What was
tried on the way, and the numbers below, are in the doc (rounds 2–16). The scripts of the earlier variants (cfast,
refine-details, d fast, the round-3 nodes, `job_candidates.sh`, `compare_runai.py`) are in commit 614819e.

Baselines, set on 2026-11-30 (the doc's "Round 16"):

| baseline | prompt | output | graph |
|---|---|---|---|
| **4K** | `gqf8ms2` (frames 0..120), `gqf8ms2_w` (frames 1..121) | 3840²: `gqf8ms2_comp_00001.mp4`, `gqf8ms2_w_comp_00001.mp4` | b25's two stages on the IC-LoRA-merged fp8 transformer, the GPU nodes in `vrop_fast.py`, 768 px VAE tiles, the sparse guide (margin 2) and the seam colour match |
| **2K** | `gqf8ms2_2k_w` (frames 1..121) | 2176²: `gqf8ms2_2k_w_comp_00001.mp4` | the 2176² output of `gqf8ms2_w`, from its latents |

Each `*_comp` video is the final output: the full equirect, the generated area with the source pasted back and its seam
colour matched. Known flaws:
- igreel: a black band left of the source in 1 of 2 samples;
- igreel: a sawtooth edge along the generated halo arch, where the kept guide cells end;
- the 4K output looks good but a bit unstable.

| file | what |
|---|---|
| `setup_env.sh` | One-time setup in the run folder: uv venv, ComfyUI, custom nodes, the LTX-2.5 models and the LoRA (HF token read from the repo `.env`). Installs `vrop_fast.py` |
| `job_merge.sh`, `fp8merge.py` | A 1-GPU job, once: the transformer with the IC-LoRA merged in, in fp8 (21 GB). Run it on the GPU model the baseline runs on. Never publish the file: the LoRA's licence is non-commercial |
| `build_runai.py` | Writes the three prompts to `prompts/`, from b25 (`ltx25/build_prompts25.py`). `build_runai.py VIDEO SUFFIX` for another clip in `input/` |
| `job_baselines.sh` | The job: `gqf8ms2` cold, then `gqf8ms2_w` and `gqf8ms2_2k_w` in the same ComfyUI. `V=` picks a clip's prompts, `JOB=` the folder name (default `base`) |
| `runner_runai.py` | `runner_runai.py JOB [--warm] NAME...`: logs to `logs/JOB/` (per-node seconds, VRAM, RAM), videos to `out/JOB/` |
| `vrop_fast.py` | The baseline's nodes (`RectilinearToEquirectGPU`, `ICLoRAGuideSparsify`, `Stage2Bridge`, `DecodePasteSave`) and patches (the tiled Triton na3d, the VAE encode estimate, the VRAM cap) |
| `submit.sh` | Submits a 1-GPU runai job. Set `NFS_ARGS` (the `--nfs` mounts for the run folder and `$HOME`) and `NODE_POOL` |

From the repo root (`tron15s.mp4` is the clip from "Run (on the pod)"):

```bash
mkdir -p runpod-abc-runai-2026-11-30/input && cd runpod-abc-runai-2026-11-30
cp ../scripts/vr-outpaint/runai/* . && cp ../tron15s.mp4 input/
sh setup_env.sh > logs_setup.txt 2>&1
EXTRA=--run-as-user bash submit.sh model-test-a IMAGE sh -c "sh $PWD/job_merge.sh > $PWD/logs/job_merge.txt 2>&1"
venv/bin/python build_runai.py                 # writes prompts/gqf8ms2*.json
# after JOB_MERGE_DONE in logs/job_merge.txt:
EXTRA=--run-as-user bash submit.sh model-test-b IMAGE sh -c "sh $PWD/job_baselines.sh > $PWD/logs/job_baselines.txt 2>&1"
```

The videos land in `out/base/` once `logs/job_baselines.txt` ends in `JOB_BASELINES_DONE`. For another clip, copy it to
`input/`, run `venv/bin/python build_runai.py igreel.mp4 _ig` and submit `sh -c "V=ig sh $PWD/job_baselines.sh > ..."`;
its videos land in `out/base_ig/`.

Measured on the 5 s chunk (121 frames), tron / igreel, H100 80 GB on a 96 GB host:

| prompt | warm | cold (fresh ComfyUI, weights read from storage) | VRAM peak, whole GPU (cold / warm) | RAM peak |
|---|---|---|---|---|
| `gqf8ms2` (4K) | 71.2 / 76.3 s, ~14–15 s per input second | 174.8 / 156.7 s | 69.8–71.5 / 61 GiB | 60 GiB |

`gqf8ms2_2k_w` only runs the 2176² output (~19 s), because it reuses `gqf8ms2_w`'s latents; a 2K-only chunk would take
~69 / 74 s warm. Smaller cards are not validated. `CAP=N` caps PyTorch at N GB, but the whole-GPU peak runs 2.2–3.2 GiB
above the cap, so an N GB card needs a run at a cap of about N − 3.5 (see the doc's correction of the 24 GB claims).

The job's settings (`job_baselines.sh`):
- `OMP_NUM_THREADS=16 MKL_NUM_THREADS=16`: the container reports 256 CPUs, and without the cap the CPU tile blend in the
  VAE decode stalled for over 20 min.
- `VROP_COMFY_ARGS="--enable-triton-backend --cache-ram 10 100000"`: comfy-kitchen's triton kernels, and ComfyUI's
  RAM-pressure cache set to drop every cached output the running prompt does not use (the 60 GiB RAM peak is with it).
- `VROP_NA3D_TILE=1`: `vrop_fast.py`'s tiled Triton na3d in the VAE decoder (needs the triton backend).
- `VROP_ATTN=--use-pytorch-cross-attention VROP_SDPA_CUDNN=1`: SDPA with cuDNN first.
- `VROP_TIMEOUT_S=2400` (runner default 7200) ends a hung prompt; the runner then sends SIGUSR1, which dumps all Python
  stacks to `.comfy.log`. `VROP_NODE_TIMES=1` logs each node's seconds.

`--warm` keeps one ComfyUI for all prompts of a job. Run at most 2 jobs at a time and delete finished ones
(`runai training delete NAME`).
