# VR outpaint (180° / 360°): next steps for the outpainting pipeline

Date: 2026-11-24, updated 2026-11-30. Status: research note. Current baselines: gqf8ms2 (4K) and its 2176² output gqf8ms2_2k_w (2K) on an 80 GB H100; see "Round 16". One test run on 2026-11-24 measured the example workflow and options A, B and C (see "Measured on a 96 GB card" and "Quality comparison"). A second run the same day made full 15 s clips with A and B (see "15 s runs"). The other memory and time figures are still estimates from model file sizes and token counts.

## Repos reviewed

- [Burgstall-labs/ComfyUI-VR-Outpaint-Tools](https://github.com/Burgstall-labs/ComfyUI-VR-Outpaint-Tools): projects a flat video into an equirect canvas, then pastes the source back after generation.
  - `EstimateCameraGeoCalib` estimates the camera.
  - `RectilinearToEquirect` (with `canvas_hfov_deg` / `canvas_vfov_deg`) does the projection.
  - `EquirectSourceComposite` tone-matches the source and pastes it back. Its `wrap_w` option must be off for partial canvases.
- [Burgstall-labs/ComfyUI-Seamless-Equirectangular](https://github.com/Burgstall-labs/ComfyUI-Seamless-Equirectangular): model patches that hide the left/right seam of a 360° video.
  - `EquirectPerStepRoll`, `EquirectCircularVAE` and `EquirectWrappedNoise` handle the seam.
  - EquiRoPE and EquiRoPEGeometricCFG are geometry refinements.

Neither repo states a minimum VRAM or RAM. The only memory figures in the code are for `EquirectSourceComposite`:
- 84.4 MiB per 3840×1920 float32 frame.
- A floor of about 253 MiB per frame.
- Work is chunked at 8 Mpx.

## Blockers before anything ships

1. **Licence.** Obtained, confirmed by the owner 2026-12-20.
   - Both node packs are PolyForm Noncommercial.
   - The IC-LoRA (`360vroutpaint_v2_step07000`) needs a commercial licence from Burgstall Labs Oy.
   - The LTX-2 Community licence applies separately.
   - ECHO is commercial, so all of this must be cleared first.
2. **Hosting.** Our current path is fal `fal-ai/ltx-2.3-quality/outpaint[/lora]`, which has these limits:
   - Aspect ratios 1:1, 16:9 and 9:16 only.
   - 480p, 720p and 1080p.
   - At most 481 frames.

   It cannot produce a 2:1 equirect canvas, take the IC-LoRA guide, or apply the seam patches. This work needs self-hosted ComfyUI on our own GPU.
3. **Playback.**
   - Equirect output must be rendered on a sphere or hemisphere in the player, which is a new path next to the flat reel player.
   - Output is mono, not stereo VR180.

## Model stack (from the example workflow)

| Part | File | Size |
|---|---|---|
| Transformer | LTX-2.3 22B distilled-1.1 `mxfp8_block32` (Blackwell-native) | ~25 GB (`fp8_scaled` 25.23 GB, `int8_convrot` 21.5 GB) |
| Text encoder | Gemma 3 12B | 24.38 GB bf16 / 13.21 GB fp8_scaled |
| Text projection | loaded from `ltx-2.3-22b-dev.safetensors` | 46 GB on disk; swap for `ltx-2.3_text_projection_bf16` (2.3 GB) |
| IC-LoRA | `360vroutpaint_v2_step07000` | 1.31 GB |
| VAEs + upscaler | video VAE / audio VAE / spatial x2 | 1.45 / 0.36 / 1.0 GB |

Disk is about 100 GB, or about 55 GB with the projection swap.

### How the token count is worked out

- The latent is 32× smaller in each spatial direction and 8× smaller in time.
- The frame count must be 8n+1. For example, 149 loaded frames give 19 latent frames, which is 145 frames used.
- The IC-LoRA guide is the projected flat video, placed on the canvas and fed as a reference. Its tokens sit next to the output tokens, so the token count roughly doubles.
- The full-size guide is inferred from the workflow value `1`. It was not checked by a run.

## Measured on a 96 GB card (2026-11-24)

Setup:
- Runpod RTX PRO 6000 Blackwell (96 GB), 251 GB RAM, image `runpod/comfyui:2.4.1-comfyuiv0.44.0-cuda13.2`, `--use-sage-attention`.
- Input: 5 s tron clip, 121 frames at 24 fps. Sampler `euler_ancestral`, 8 steps, the example workflow's values otherwise.
- Text projection swapped for `ltx-2.3_text_projection_bf16`.
- A fresh ComfyUI process per run, so every run includes model loading.
- A and B: canvas 180/180, seam tools off. C and the example: 360/180, seam tools on. C also crops the front 1088×1088.

| Run | Canvas | Total time | Sampling | Load, decode, composite | VRAM peak | RAM peak (VmHWM) |
|---|---|---|---|---|---|---|
| Example workflow | 2560×1280 | 378 s | 283 s (35.5 s/step) | 95 s | 67.3 GB | 81.3 GB |
| **C** 360° then crop | 2176×1088 | 254 s | 170 s (21.3 s/step) | 83 s | 62.0 GB | 76.0 GB |
| **A** 180° small | 1088×1088 | 101 s | 36 s (4.5 s/step) | 65 s | 57.5 GB | 68.9 GB |
| **B** 180° large | 1536×1536 | 176 s | 96 s (12.1 s/step) | 80 s | 61.8 GB | 75.9 GB |

Seconds of compute per second of input video:

| Run | Total | Sampling only |
|---|---|---|
| Example workflow | ~75 | ~56 |
| C | ~50 | ~34 |
| A | ~20 | ~7 |
| B | ~35 | ~19 |

Caveats:
- VRAM and RAM are upper bounds. On a 96 GB card ComfyUI keeps every model resident and offloads nothing. A 15 s A run capped at 48 GB sampled at the same speed (see "15 s runs").
- The RAM peak includes memory-mapped model files.
- The load column is paid again on every cold start. A warm worker with the models loaded skips most of it, so the per-second cost falls toward the sampling column.
- C and B have nearly the same pixel count, but C samples about 1.8× slower per step. The likely cause is the seam tools, which are on in C and off in B. This was not isolated.
- A 15 s single pass costs more than 3× a 5 s run, because attention cost grows faster than the token count. 3 × 5 s chunks cost about 3×.
- Quality was compared on a flat screen only (see "Quality comparison"). The outputs still need review in a Quest 3.

## Quality comparison (5 s tron, 2026-11-24)

### Where the footage lands

GeoCalib estimates the source focal length, and that estimate overrides `hfov_deg` 90. On the tron clip the footage covers only about **48.5° × 28.4°**, not 90°. The model invents everything else, about 132° of the 180° width.

| Option | px/° | Footage patch on the canvas |
|---|---|---|
| A 1088² 180° | ~6.0 | ~293 × ~172 px |
| B 1536² 180° | ~8.5 | ~414 × ~242 px |
| C 2176×1088 360°, front crop | ~6.0 | ~293 × ~172 px |
| Example workflow 2560×1280 360° | ~7.1 | ~345 × ~202 px |

A and C put the footage on the same pixels. They differ only in how the model fills the rest: A sees a square 180° canvas, C sees the full 2:1 360° canvas it was trained on.

### File sizes (5.04 s, h264 crf 19, 24 fps)

| File | Size | Bitrate |
|---|---|---|
| Source 5 s cut (1280×720) | 1.28 MB | |
| A composite | 1.88 MB | 2.98 Mb/s |
| A raw | 1.54 MB | |
| B composite | 2.88 MB | 4.57 Mb/s |
| B raw | 2.32 MB | |
| C front 180° crop | 1.55 MB | |
| C composite (full 360°) | 3.14 MB | |
| C raw (full 360°) | 2.50 MB | |
| Example composite | 2.61 MB | |
| Example raw | 1.99 MB | |

A 15 s clip is roughly 3× these sizes.

### Metrics

Method:
- Each output was reprojected to five 90° perspective views (front, left, right, up, down) at 960×960.
- Footage and generated regions were split with geometric masks from the projection, not from pixel differences.
- Sharpness is the variance of the Laplacian. Higher is sharper.
- Warp error is the mean absolute error after warping frame t onto frame t+1 with optical flow. Lower is steadier.
- Seam ΔE is the CIEDE2000 colour step across the footage border.
- Scripts and outputs are in `runpod-abc-2026-11-24/compare/` (not committed). `metrics_geo.json` holds the numbers.

Generated region, mean of the five views:

| Option | Sharpness | Warp error |
|---|---|---|
| A | 355 | 2.87 |
| B | 596 | 2.63 |
| C | 242 | 2.28 |
| Example workflow | 217 | 1.69 |

- Seam ΔE is 1.3–3.4 for A, B and C. The example workflow reaches 5.1 in the up view.
- Raw-vs-source PSNR is 27–33 dB for every option.
- Footage-region warp error is 5.6–8.1 for every option. That is the source motion, not a defect.

### What the frames show

- **A:** the horizon bends like a fisheye. The invented areas have blocky smear.
- **B:** the sharpest option, with a level horizon. It adds yellow streaks, and the down view has curved tracks.
- **C:** soft and blotchy, with some doubled structures.
- **Example workflow:** the most natural and the steadiest, but also the softest.

### Verdict

- B is the best of the three 180° options on a flat screen.
- C is steadier than B but softer, and costs about the same.
- A is the weakest.
- Not checked yet: viewing in a Quest 3, and a learned image-quality model.

## 15 s runs (2026-11-24)

Setup:
- Same card, image and settings as "Measured on a 96 GB card".
- Input: 15 s tron clip, 361 frames at 24 fps (`-ss 20`, scaled to 1280×720).
- A fresh ComfyUI process per run.
- A15cap48 is A15 with a second process holding 48.2 GB of the card, so ComfyUI had about 48 GB left. This stands in for a 48 GB card.

| Run | Canvas | Total time | Sampling | VRAM peak | RAM peak (VmHWM) | Cost at $2.69/h |
|---|---|---|---|---|---|---|
| A15 | 1088×1088 | 282 s | 175 s (21.9 s/step) | 67.6 GB | 85.4 GB | ~$0.21 |
| A15cap48 | 1088×1088 | 304 s | 175 s (21.9 s/step) | ~48.1 GB (all it was given) | 86.0 GB | ~$0.23 |
| B15 | 1536×1536 | 727 s | 562 s (70.4 s/step) | 86.6 GB | 119.3 GB (cgroup 123.6 GB) | ~$0.54 |

- **A fits a 48 GB card at the same sampling speed.** ComfyUI's dynamic VRAM loading filled the ~48 GB it had. Only loading took longer (+22 s). The capped output is not bit-identical to the uncapped one (PSNR ~28 dB), but it is the same scene.
- **B15 is about 2.6× slower than A15.** B has ~2× the tokens, and attention cost grows faster than the token count. 15 s vs 5 s: A went from 4.5 to 21.9 s/step (4.9×), B from 12.1 to 70.4 s/step (5.8×).
- **B15 needs a 192 GB RAM host.** Its 123.6 GB cgroup peak is too close to a 128 GB host.

Files (15.04 s, h264 crf 19):

| File | Size |
|---|---|
| A15 composite | 3.87 MB |
| A15 raw | 3.01 MB |
| B15 composite | 4.77 MB |
| B15 raw | 3.51 MB |

### B15 output is broken

- From about 2 s on, the left ~30% of the B15 canvas and most of the sky decode to pure black (pixel value 0). A hard vertical edge separates it from the generated scene.
- The first frames are fine. The black area stays for the rest of the clip.
- B at 5 s (same settings, 121 frames) and A15 do not show this.
- The composite hides part of it, because the tone match lifts the black to dark grey, but the edge stays visible.
- Cause not isolated. Candidates: the 1536² × 361-frame token count (~212k) is far outside what the IC-LoRA saw in training, or a decode problem at that size. A rerun with another seed, or B as 3 × 5 s chunks, would tell them apart.

### A15 quality

Same method as the 5 s comparison. Scripts `scripts/qa/views15.sh` and `metrics_geo15.py`, outputs in `runpod-abc-2026-11-24/15s/compare/` (not committed). Contact sheets at frames 60, 180 and 300.

| Metric (mean of five views) | A15 | A 5 s |
|---|---|---|
| Generated-region sharpness | 383 | 355 |
| Generated-region warp error | 1.36 | 2.87 |
| Seam ΔE | 3.0 (1.6–4.2) | 1.5–3.4 |
| Raw-vs-source PSNR | 29–33 dB | 27–32 dB |

- At frames 60, 180 and 300, A15 shows no black areas, the stadium and track stay consistent, and the close-up at frame 300 is clean. The full clip was not watched frame by frame.
- The fisheye-bent horizon from A at 5 s is still there.
- The two clips have different shots, so the warp errors are not directly comparable. The lower A15 figure does not prove A got steadier.
- B15 numbers are left out. The black area makes them look better than they are (black is perfectly steady).

## fal hosted endpoint (2026-11-24)

Same input, LoRA and 1088² half-equirect canvas as A, run through fal `fal-ai/ltx-2.3-22b/distilled/reference-video-to-video/lora` instead of our ComfyUI graph. Each fal output got the same feather composite and the same five 90° headset views (front, left, right, up, down) as A. Metrics and contact sheets are in `docs/outpaint-fal-2026-11-24/` (local, not committed). Scripts are in `scripts/vr-outpaint/fal/`. The mp4s (~47 MB) stay in `runpod-abc-2026-11-24/fal/` (not committed).

Runs:
- 5 s (121 frames) and 15 s (361 frames), each with `use_multiscale` on (MS) and off (no-MS).
- A15same is A15 re-rendered through the same scripts, so all 15 s rows are comparable.

| Metric (mean of five views) | A 5 s | fal no-MS 5 s | fal MS 5 s | A15same | fal no-MS 15 s | fal MS 15 s |
|---|---|---|---|---|---|---|
| Seam ΔE | 2.10 | 2.52 | 3.65 | 3.38 | 3.86 | 4.02 |
| Generated-region sharpness | 225 | 232 | 87 | 225 | 264 | 60 |
| Raw-vs-source PSNR (dB) | 25.2 | 25.7 | 15.0 | 21.9 | 25.5 | 17.2 |
| Source-area PSNR vs reference (dB) | 22.99 | 23.78 | 14.20 | 21.18 | 24.88 | 16.44 |

- **Multiscale breaks reference adherence.** With MS on, the source area drops ~9 dB and the model replaces the scene. MS must stay off.
- **fal without MS is close to A on the numbers, but not in the headset.** Seam ΔE is a little worse (+0.4–0.5), sharpness and source fidelity are equal or slightly better. fal no-MS 15 s source-area PSNR by quarter: 22.10 / 21.12 / 26.36 / 29.88 dB. Viewed on the Quest, every fal output looks far from A and B, so these metrics do not capture the gap.
- **Visually A is still more coherent.** fal no-MS 15 s keeps the source Tron figures, but adds a smoke-like blob beside the source and a busier dotted floor. A15 has cleaner curved light tracks.
- **No yellow cast.** Mean LAB b\* (positive = yellow): reference source −3.95; A15 generated −3.81, source −3.95; fal no-MS 15 s generated −3.30, source −3.64. The "yellow" look in the MS runs comes from the replaced content, not a colour shift.
- **Model version gap not provable.** fal does not say which LTX 2.3 build it serves. Confirmed differences from our graph: no NAG, default sigmas instead of our ManualSigmas, no tone-matched source composite, and the MS option.
- **Cost.** About $0.20 per 5 s and $0.60 per 15 s clip. This round spent about $1.40.

## LTX-2.5 and a 4K pass for method A (2026-11-24)

Method A (180°, 5 s, first 121 frames of the tron clip) on one RTX PRO 6000 96 GB, $2.69/h. Scripts, logs and outputs are in `runpod-abc-2026-11-24/ltx25/` (not committed; its `README.md` and `resources.md` have the full tables).

| run | what | native size | wall | GPU busy | VRAM peak | RAM peak (RSS) | cost |
|---|---|---|---|---|---|---|---|
| a23 | LTX-2.3 + `360vroutpaint` IC-LoRA, then ×2 refine | 1088² / 2176² | 7.2 min | 1.4 min | 60.4 GB | 103.5 GB | $0.32 |
| b25 | LTX-2.5 + the same 2.3 LoRA, then ×2 refine. Stage 2 is "c" | 1088² / 2176² | 10.5 min | 2.0 min | 73.0 GB | 118.1 GB | $0.47 |
| b25L0 | b stage 1 with the LoRA at 0 (control) | 1088² | 2.4 min | 0.9 min | 73.0 GB | 83.8 GB | $0.11 |
| d | c taken to 3840²: LTX-2.5 TiledFusion (1280² tiles, 50 % overlap, 8 steps) + `refine-details` IC-LoRA | 3840² | 38.4 min | 26.6 min | 52.1 GB | 138.1 GB | $1.72 |

d runs on top of b, so a d clip costs about 49 min and $2.19 end to end. d needs about 175 GB container RAM, so pick a pod with ≥ 192 GB RAM.

Findings:
- **The 2.3 LoRA works on LTX-2.5.** With it off, the outpaint area stays black. With it on, 2.5 gives cleaner stadium content than 2.3 and less outpaint flicker (0.354 vs 0.608 mean frame diff).
- **Headset ranking (Quest 3): d comp > d raw > c comp.** On a flat screen, d looked like a modest gain (detail +16 % in the source, +65 % in the outpaint versus c). In the headset it is clearly the best result. d also adds faint grain and blue sparkle dots in dark areas.
- **Stage 2 raw regenerates the source.** Stage 2 re-noises the whole canvas to σ 0.725 and samples 2 steps with the stage-1 guides cropped off, so nothing anchors the source area. The model re-imagines it, which shows as hallucinated people in the group. The comp output pastes the real source back over that area, so it hides the problem. d's raw stays faithful because the refine-details IC-LoRA takes c comp (`b25_s2comp`) as its reference video.

  | output | source-area PSNR of raw vs real source |
  |---|---|
  | a23 stage 1 | 26.34 dB |
  | b25 stage 1 | 24.90 dB |
  | a23 stage 2 | 19.48 dB |
  | b25 stage 2 (c) | 19.32 dB |
  | d | 26.35 dB |

  Mean of frames 0, 60 and 120. The mask covers the lit source pixels only (3.9 % of the frame; the tron footage is mostly black).

### Options between c and d (not measured yet)

Most of d's cost is 25 tiles × 8 steps on the GPU (about 8 s per tile-step), plus about 12 min of CPU work at 3840² (composite, resize, encode). Estimates below scale those two figures. None of these options has been run.

| option | change from d | est. GPU | est. wall incl. b | est. cost | risk |
|---|---|---|---|---|---|
| d-lite | Start TiledFusion from the VAE-encoded c instead of noise: re-noise to σ 0.725, 2–3 steps, keep the refine-details guide | 7–10 min | 29–33 min | $1.30–1.50 | Less added detail; TiledFusion's support for a non-empty start latent is unchecked |
| d at 2880² | Same graph at a smaller target, 16 tiles | ~17 min | ~35 min | ~$1.55 | Less resolution than d |
| d with 25 % overlap | 16 tiles instead of 25 | ~17 min | ~40 min | ~$1.80 | Tile seams, more flicker |
| refine-details at 2176² | Replace stage 2's plain re-noise with the refine-details IC-LoRA guided by the 2176² composite, no tiling | 1–4 min | 12–15 min | $0.55–0.70 | Output stays 2176²; VRAM at 2176² with the reference tokens is unchecked |
| faster CPU steps | Composite in larger chunks or on the GPU; faster encode | 0 | saves ~5 min on any 3840² run | saves ~$0.20 | None on quality |

d-lite and refine-details at 2176² look like the best bets. The second one also fixes the stage-2 raw problem at the root.

### Where b's 10.5 min goes

From the 1 s GPU log of the b25 run (`runpod-abc-2026-11-24/ltx25/logs/b25.vram.csv`):

| time in run | what | length | GPU busy |
|---|---|---|---|
| 0–90 s | load Gemma-4, VAE and LTX-2.5 bf16 from disk, text encode | 90 s | no |
| 91–139 s | stage 1 sampling (8 steps, 42 s) and decode | 48 s | yes |
| 139–299 s | CPU: stage-1 composite, two 1088² mp4 encodes, lanczos ×2, re-composite at 2176² | 160 s | no |
| 306–405 s | VAE encode 2176², stage 2 sampling (2 steps, 24 s), tiled decode | 100 s | yes |
| 405–630 s | CPU: 2176² composite (chunk=1) and two 2176² mp4 encodes | 225 s | no |

Sampling is 66 s of 630 s. CPU post-processing is 385 s (61 %), and loading is 90 s. d shows the same pattern: 223 s of loading and ~6 min of CPU work at 3840² after the last decode.

### A faster c (estimates, not measured)

Same graph and same output, so quality should match c exactly:

| change | saves |
|---|---|
| Composite on the GPU, or in large chunks, instead of CPU chunk=1 | most of 385 s |
| Save only `s2comp`; drop `s1raw`, `s1comp` and `s2raw` (3 of 4 encodes) | part of 385 s |
| NVENC instead of libx264 for the last encode | part of 385 s |
| Keep one warm worker so the models stay loaded between clips | 90 s per clip after the first |

Expected: ~4.5–5 min for the first clip and ~3–3.5 min for each later clip, against 10.5 min now. The floor is the ~150 s of GPU work.

### refine-details at 2176² against c

| | c (b25 s2 comp) | refine-details at 2176² (expected) |
|---|---|---|
| stage-2 sampling | 2 steps × 12.2 s = 24 s | 3–8 steps × ~25–45 s = 1.5–6 min. Reference tokens double the sequence; d ran ~7.4 s per step on a 1280² tile with the reference |
| wall, current pipeline | 10.5 min | ~12–16 min |
| wall, with the faster pipeline above | ~3–3.5 min warm | ~5–9 min warm |
| source area, raw | regenerated; people hallucinated (19.3 dB) | stays on the source, like d raw (26.35 dB) |
| outpaint detail | baseline | sharper edges and LED shapes, but capped at 2176² pixels, so below d |
| risks | none new | d's faint grain, blue sparkle in dark areas and higher outpaint flicker may carry over |

Expected headset ranking: d comp > refine-details 2176² comp ≥ c comp. The raw output would become usable on its own; the comp output gains less, because comp already hides the stage-2 source error.

### Serving a 15 s reel (estimates, not measured)

Assumptions:
- A 15 s reel runs as 3 chunks of 5 s (121 frames each).
- One warm worker keeps the models loaded, so loading is not paid per reel.
- Price: one RTX PRO 6000 at $2.69/h.
- Chunk overlap for temporal continuity is not included; add ~10–20 %. Continuity across chunks is untested.

Memory: "measured" values come from `runpod-abc-2026-11-24/ltx25/resources.md`; the rest are estimates. The min GPU and min pod RAM leave ~10–20 % headroom over the peak. Container RAM ran ~30–40 GB above process RSS (page cache), which is why the min pod RAM sits well above the process peak. fp8 halves the 2.5 weights (~44 GB to ~22 GB), which lowers both VRAM and RAM.

"fast" = composite on the GPU, save only the comp output, NVENC encode. "fast+" = fast, plus fp8 weights for 2.5 and larger VAE tiles (untested on quality).

| option | quality | per 5 s chunk | wall per input second | 15 s reel, 1 GPU | cost per 15 s reel | 15 s reel, 3 GPUs in parallel | VRAM peak (min GPU) | RAM: process peak (min pod RAM) |
|---|---|---|---|---|---|---|---|---|
| d comp, current | best | ~44 min | ~525 s | ~2.2 h | ~$5.90 | ~44 min | 73 GB measured (80 GB) | 138 GB measured (192 GB) |
| d comp, fast | best | ~30 min | ~360 s | ~90 min | ~$4.00 | ~30 min | ~73 GB (80 GB) | ~125–138 GB (160 GB) |
| refine-details 2176² comp, current | ≥ c | 10.5–14.5 min | 125–175 s | 32–44 min | $1.40–1.95 | 11–15 min | ~75–90 GB, unchecked (96 GB) | ~120 GB (160 GB) |
| refine-details 2176² comp, fast | ≥ c | 5–9 min | 60–110 s | 15–27 min | $0.70–1.20 | 5–9 min | ~75–90 GB, unchecked (96 GB) | ~105–120 GB (128–160 GB) |
| c comp (b25 s2 comp), current | c | 9 min | ~108 s | ~27 min | ~$1.20 | ~9 min | 73 GB measured (80 GB) | 118 GB measured (160 GB) |
| **c comp, fast** | **c, same graph** | **~3 min** | **~35–40 s** | **~9–10 min** | **~$0.40–0.45** | **~3 min** | **~73 GB (80 GB)** | **~105–118 GB (128–160 GB)** |
| c comp, fast+ | c if fp8 holds | 1.5–2 min | 18–24 s | 4.5–6 min | $0.20–0.27 | 1.5–2 min | ~50–55 GB (64 GB) | ~85–95 GB (128 GB) |

These estimates were too optimistic for the fast and refine-details rows. See the measured numbers below.

### Fast, fp8 and refine-details measured on an 80 GB H100 (2026-11-24)

Same 5 s tron clip (121 frames, 5.04 s), one H100 80 GB on runai. Scripts, logs and outputs are in `runpod-abc-runai-2026-11-24/` (not committed). Every quality number is against the original c (`b25_s2comp_00001.mp4` from the RTX PRO 6000 run).

Differences from the plan:
- **Encode:** the H100 has no NVENC, so "fast" encodes with libx264 `-preset veryfast` at crf 17.
- **fp8:** there is no fp8 LTX-2.5 file, so fp8 means casting bf16 to `fp8_e4m3fn_fast` at load.
- **refine-details at 2176²:** runs d's full 8-step schedule from an empty latent.
- **Models** load from NFS.
- **Cold vs warm:** a cold run starts a fresh ComfyUI. A warm run is the same graph on the same worker, with models and text encode cached.

| run | cold: boot + wall | warm wall | wall per input s (warm / cold) | GPU busy | VRAM peak (cold / warm) | RAM peak (RSS) |
|---|---|---|---|---|---|---|
| c, current graph (H100 rerun) | 81 + 597 s | not run | — / 134 s | 187 s | 74.1 GB | 108 GB |
| c fast | 35 + 444 s | 325 s | 64 / 95 s | 190 s | 76.3 / 59.3 GB | 136 GB |
| **c fast+ (fp8)** | **17 + 422 s** | **311 s** | **62 / 87 s** | 174 s | **78.1** / 54.2 GB | 134 GB |
| refine-details 2176², fast | 17 + 823 s | 720 s | 143 / 167 s | 603 s | 76.3 / 66.0 GB | 135 GB |
| d fast (3840²) | 33 + 2315 s | not run | — / 466 s; 600 s incl. c | — | 75.3 GB | 138 GB |

- **Everything fits in 80 GB.** c fast+ cold is the tightest, at 78.1 GB.
- **"fast" cut c by 26–46 %, not to ~3 min.** Removing the CPU composite and three of the four encodes took GPU-idle time from ~410 s down to ~135 s. But GPU work at 2176² is ~190 s on the H100, not the ~150 s assumed above. A warm c fast+ chunk takes 5.2 min, and a 15 s reel takes ~16 min on one GPU.
- **fp8 changes little over c fast.**
  - **Wall time:** 5 % faster cold (422 vs 444 s) and 4 % faster warm (311 vs 325 s). GPU busy time is 174 vs 190 s.
  - **VRAM peak:** 5 GB lower warm (54.2 vs 59.3 GB) but 1.8 GB higher cold (78.1 vs 76.3 GB). The cold peak is likely the 1024 px VAE tiles, which fast+ also changed.
  - **RAM peak:** about the same (105 / 134 GB vs 107 / 136 GB). The bf16 file is loaded and then cast, and Gemma stays bf16.
  - **Minimum card size: not measured.** These peaks are not minimums, because ComfyUI's dynamic VRAM loading keeps as much as fits. Finding the smallest card needs a run with `--reserve-vram`.
- **refine-details at 2176² takes 57 s per step × 8 steps**, which is the top of the "1–4 min" estimate above.

| run | outpaint detail | outpaint flicker | headset sharpness | warp error | seam ΔE | PSNR / SSIM vs c |
|---|---|---|---|---|---|---|
| c (RTX PRO 6000, reference) | 0.484 | 0.388 | 408 | 3.04 | 1.67 | — |
| c rerun on H100, same seed | 0.440 | 0.332 | 374 | 3.17 | 2.09 | 21.1 dB / 0.835 |
| c fast | 0.396 | 0.331 | 387 | 3.08 | 2.14 | 21.2 dB / 0.850 |
| c fast+ (fp8) | 0.431 | 0.365 | 370 | 3.04 | 1.98 | 21.6 dB / 0.850 |
| refine-details 2176², fast | 0.517 | 0.491 | 696 | 3.29 | 2.44 | 20.8 dB / 0.726 |
| d fast (3840²) | 0.704 | 0.460 | 725 | 3.16 | 2.01 | 28.8 dB / 0.880 |

How the columns were measured:
- **Detail and flicker:** method of `ltx25/compare_quality.py`, at 3840². The outpaint area is everything outside a geometric footage mask, because the b25L0 control was not rerun.
- **Headset sharpness, warp error and seam ΔE:** mean over the five 90° views, method of `abc/qa/metrics_geo15.py`.
- **PSNR / SSIM:** at 2176² against the reference.

Findings:
- **The same graph and seed give a different video on another GPU** (21 dB, SSIM 0.835). So PSNR against c measures drift, not quality. d scores highest only because it refines that exact file.
- **c fast and c fast+ match c.** Every metric is inside the reference-vs-rerun spread. fp8 shows no loss.
- **refine-details at 2176² is 1.7× sharper but the least stable result.** Outpaint flicker is +27–48 % over the c runs, and warp error and seam ΔE are the worst measured. It also adds small rainbow flare dots in the front, up and down views. It does not reach the expected "≥ c" in the headset; it trades stability for sharpness.
- **d fast is the sharpest** (1.8× c, native 3840²), with flicker +19 % over c.
- **d fast and refine-details fast both show a faint grid.** It is visible in playback in dark, flat areas such as the sky, and it is static across frames. A single brightened frame hides it; the 121-frame average of the high-pass image (`compare/grid_*.jpg`) shows it clearly. The column-step profile has a peak at a 448 px stride: 6.2 for d and 5.0 for refine-details, against 3.6–4.1 at other strides. c fast and c fast+ have no such peak (3.0–4.0 at every stride). 448 px is the stride of the guide's tiled VAE encode (`LTXAddVideoICLoRAGuide`: `use_tiled_encode`, 512 px tiles, 64 px overlap). Both refine-details graphs encode their reference video this way and c does not, so the likely cause is tile seams in the reference latent that the IC-LoRA copies into the output. This is not confirmed. Next test: rerun refine-details with `use_tiled_encode` off, or with larger tiles and more overlap.

### Round 2: GPU upscale, VRAM floors, grid fix, rdlite and dlite (H100 80 GB, 2026-11-25)

Same clip, card and method as the round above. New runs (graphs in `scripts/vr-outpaint/runai/build_runai.py`; `job_candidates.sh` reruns the picks below; both as of commit 614819e):
- **cfast2 / cfastp2:** cfast / c fast+ with the 2176² upscale on the GPU (bicubic instead of CPU lanczos).
- **cfastp2s:** cfastp2 with cfast's 512 px VAE tiles instead of 1024.
- **rdnt / rdt512o256:** refine-details at 2176² with the guide encoded untiled, or tiled at 512 px with 256 px overlap (the node's maximum).
- **rdlite:** c's own stage 2 (encode the 2176² composite, re-noise to σ 0.725, 2 steps), sampled with the refine-details LoRA and an untiled guide instead of the outpaint LoRA.
- **dlite:** d started from the VAE-encoded c instead of an empty latent, re-noised to σ 0.725, 2 steps, untiled guide.
- **VRAM caps:** `VROP_VRAM_CAP_GB=N` limits the process to N GB to stand in for a smaller card. nvidia-smi reads ~2 GB over the cap (CUDA context).

| run | cold: boot + wall | warm wall | wall per input s (warm / cold) | VRAM peak (cold / warm) |
|---|---|---|---|---|
| cfast2 | 44 + 426 s | 331 s | 66 / 93 s | 76.3 / 59.3 GB |
| cfastp2 | 19 + 421 s | 312 s | 62 / 87 s | 78.1 / 54.2 GB |
| **cfastp2s** | **18 + 420 s** | not run | — / 87 s | 26.4 GB at a 24 GB cap |
| rdnt | 52 + 838 s | not run | — / 177 s | 76.3 GB |
| rdt512o256 | 18 + 810 s | not run | — / 164 s | 76.3 GB |
| rdlite | 62 + 812 s | 524 s | 104 / 173 s | 76.4 / 66.0 GB |
| dlite (3840²) | 60 + 1056 s | not run | — / 221 s; ~310 s incl. a cold c fast+ | 75.3 GB (RSS 137 GB) |

Minimum card size (cold, one run each):

| graph | cap | wall | result |
|---|---|---|---|
| cfast2 (bf16) | 48 GB | 440 s | ok |
| cfastp2 (fp8, 1024 tiles) | 48 GB | 547 s | ok, +30 % |
| cfastp2 | 32 / 24 GB | — | out of memory in the stage-1 VAE decode (1024 tiles) |
| cfastp2s (fp8, 512 tiles) | 32 GB | 450 s | ok |
| **cfastp2s** | **24 GB** | **420 s** | **ok, full speed** |
| cfastp2s | 16 GB | 1021 s | ok; the GPU composite runs out of VRAM and falls back to the CPU composite |
| cfastp2s | 12 GB | 1376 s | ok, CPU composite |

Every capped run is the same video within run-to-run noise. PSNR over 5 frames:

| pair | PSNR |
|---|---|
| cfast2 at 48 GB vs uncapped | 27.7 dB |
| cfastp2 at 48 GB vs uncapped | 29.3 dB |
| cfastp2s at 32 / 16 / 12 GB vs at 24 GB | 26.4 / 26.2 / 26.1 dB |
| cfastp2s vs cfastp2 (tile size only) | 27.4 dB |
| cfast2 vs cfast (GPU vs CPU upscale) | 25.9 dB |
| noise floor: cfast vs the H100 c rerun (same graph) | 25.8 dB |

Quality, same columns as the round above (`compare/metrics.json`; round 1 kept in `metrics_round1.json`). The grid column is the column-step peak at the 448 px stride, against a random-stride baseline of ~2.0–2.2:

| run | outpaint detail | outpaint flicker | headset sharpness | warp error | seam ΔE | grid @448 |
|---|---|---|---|---|---|---|
| c (reference) | 0.484 | 0.388 | 408 | 3.04 | 1.67 | — |
| c fast (round 1) | 0.396 | 0.331 | 387 | 3.08 | 2.14 | 3.2 |
| cfast2 | 0.388 | 0.343 | 379 | 3.21 | 2.22 | — |
| cfastp2 | 0.391 | 0.432 | 334 | 3.11 | 1.95 | — |
| **cfastp2s** | 0.412 | 0.370 | 348 | 3.13 | 1.98 | 3.4 (flat, no peak) |
| refine-details fast (round 1) | 0.517 | 0.491 | 696 | 3.29 | 2.44 | 5.0 |
| rdnt (untiled guide) | 0.505 | 0.484 | 731 | 3.32 | 2.17 | 2.8 |
| **rdt512o256** | 0.520 | 0.388 | **782** | 3.14 | 2.26 | 2.8 |
| rdlite | 0.489 | 0.348 | 593 | 3.23 | 2.40 | 2.6 |
| d fast (round 1) | 0.704 | 0.460 | 725 | 3.16 | 2.01 | 6.2 |
| dlite | 0.685 | 0.488 | 606 | 3.43 | 2.56 | 3.2 |

Findings:
- **The GPU upscale saves nothing.** cfast2 vs cfast: 426 vs 444 s cold, 331 vs 325 s warm. The lanczos upscale was not the bottleneck.
- **c fast+ fits a 24 GB card at full speed once the VAE tiles stay at 512.** The 1024 px tiles from round 1 caused the cold 78 GB peak and the OOM below 48 GB, and they bring no speed gain. Below 24 GB it still runs, but the composite falls back to the CPU (2.4× slower at 16 GB, 3.3× at 12 GB). RAM is unchanged (~105–135 GB RSS), so a small card still needs a 128–160 GB host.
- **The grid is the tiled guide encode, confirmed.** Untiled and 512/256 both drop the 448 px peak to the baseline (5.0 → 2.8). With dlite's untiled guide, d's peak falls from 6.2 to 3.2. In the round above, d and refine-details were the only runs with a grid.
- **rdt512o256 is the sharpest 2176² result, and as steady as c in this run** (flicker 0.388, warp error 3.14). rdnt has the same graph with an untiled guide, but flickers like round-1 refine-details (0.484). Each is a single run, so the flicker gap may be seed noise. Like every refine-details-at-2176² run, it regenerates the outpaint from an empty latent: the scene layout differs from c (e.g. a tower appears in the right view of rdnt and rdlite), and blue flare dots remain in the front view.
- **rdlite costs 1.7× c fast+ warm (524 vs 312 s)**, with ~1.5× c's sharpness (593 vs 370–408) and c-level flicker. It sits between c and full refine-details.
- **dlite is 2.2× faster than d fast (1056 vs 2315 s) and keeps d's resolution**, but loses some of d's gain: headset sharpness 606 vs 725, with the worst warp error (3.43) and seam ΔE (2.56) of all runs. It keeps c's layout, because it refines c rather than regenerating it.
- **Two kinds of hang, both now handled.** One cluster node ran ~8× slower on the CPU (slow boot, `grid_sample` stuck). On another node, the CPU tile blend in the VAE decode (`comfy/utils.py` `tiled_scale_multidim`) stalled at 0 % GPU for over 20 min. The container reports 256 CPUs and has no CPU quota file, so torch likely oversubscribed its threads. With `OMP_NUM_THREADS=16 MKL_NUM_THREADS=16` every decode passed. The runner now times out a hung prompt (`VROP_TIMEOUT_S`) and dumps its stacks.

**Two candidates** (flat-screen metrics; not yet checked in the Quest):
- **cfastp2s: the cheap pick.** c quality, ~18 min per 15 s reel on one GPU, runs on a 24 GB card.
- **rdt512o256: the quality pick.** Sharpest 2176² result, no grid, ~38 min per 15 s reel on an 80 GB card. d fast is sharper still at 3840², but at ~130 min per reel it is not a candidate.

15 s reel = 3 × 5 s chunks on one worker (one cold, two warm). The warm times for cfastp2s and rdt512o256 are taken from cfastp2 and rdfast, the same graphs with other tile settings.

Verdict:

| pick | run | cold wall | min card | why |
|---|---|---|---|---|
| default | **cfastp2s** (c fast+, 512 tiles) | ~440 s | 24 GB | c quality, 24 GB card at full speed |
| sharper at 2176² | **rdt512o256** | ~830 s | 80 GB (not capped) | sharpest 2176², no grid, c-level flicker in this run; regenerates the outpaint |
| cheaper 2176² sharpening | rdlite | ~875 s cold, 524 s warm | 80 GB (not capped) | 1.5× c's sharpness at 1.7× c's warm cost |
| 4K | d fast, or dlite for half the time | 2350 / 1115 s on top of c | 80 GB | d is still the sharpest; dlite trades sharpness and stability for time |

### Round 3: fast stack, 3840² detail paste and seam colour match (H100 80 GB, 2026-11-25 to 26)

Same clip, card and method as round 2, starting from cfastp2s. The nodes are in `scripts/vr-outpaint/runai/vrop_fast.py`, the graphs in `build_runai.py`, and `job_baselines.sh` runs the two baselines below, all as of commit 614819e (the current scripts run the round-16 baselines). Changes, in order:
- **GPU glue (`_g`).** The projection and the VAE tile blend run on the GPU (`RectilinearToEquirectGPU`, `VAEDecodeTiledGPU`, `VAEEncodeTiledGPU`). The tiled encode's memory estimate is now per tile. The stock estimate covers the whole video (~92 GB at 121 × 2176²), which evicted the sampler model before stage 2 and cost ~46 s to re-stage.
- **Triton backend** (`--enable-triton-backend`). torch 2.8 cu128 makes ComfyUI v0.44 switch off comfy-kitchen's CUDA backend, so the VAE decoder's attention ran the eager fallback. The triton `rms_rope_` is called on 65535-token slices, its grid limit.
- **cuDNN-first SDPA** (`--use-pytorch-cross-attention`, `VROP_SDPA_CUDNN=1`). It is 1.6× faster than flash and sage1 at the stage-2 shapes on the H100.
- **`SourcePasteSave` as the final save (`_gq`).** It upscales the 2176² composite to 3840² on the GPU and adds the source detail the composite lacks at that size: `up(C) + up(m)·(S₃₈₄₀ − up(S₂₁₇₆))`, where m is the composite's feathered source weight. This is the composite's own blend with the source at 3840², so the seam does not move. Frames go to libx264 in chunks: one encode, and no float video on the CPU.
- **Seam colour match (`seam_match`, `_gqs`).** See below.
- **Tried and dropped:**
  - source-anchored stage 2 (`_ga`): worse warp error and seam;
  - the stock composite at 3840² (`c4k`) and the 3840² source pasted over the upscaled composite (`_gp`): both blend twice and make the seam worse;
  - a 3-step stage 2 (`_g3p`, `_g3q`): see the findings.

The stock `EquirectSourceComposite` matches the surround to the source with one gain and offset per channel for the whole clip. Over the clip, the generated surround still drifts against the source by −0.16 to +0.26 in log gain (−15 % to +30 %). This shows as a darker or lighter box around the footage in some frames, and cfastp2s has it too.

`seam_match` corrects that drift per frame, at 480² (all distances below are px at 3840²):
1. It measures a per-channel log gain, `log((S_in + 0.03) / (C_out + 0.03))`. S_in is the source's colour in a 40 px band just inside the footage border, and C_out is the composite's colour in a 40 px band just outside it. Both use a normalized gaussian blur (σ 48 px), and the gain is spread along the border.
2. It splits the gain in two:
   - **the shared drift**, its mean along the border: averaged over 25 frames, clamped to ±0.5, and applied with a 1200 px falloff into the outpaint;
   - **the local rest**: clamped to ±0.7, averaged over 9 frames, and applied with a 320 px falloff.
3. It applies both to the outpaint only, as a multiplier, `out · exp(…·(1 − m))`.

Three design notes:
- An additive offset tinted near-black content (+10/255 red on the legs at f120), so the correction is a gain.
- The shared part is smoothed before it is split off. Otherwise the local part inherits the unsmoothed drift, and warp error rose 4 %.
- The parameters were tuned offline with a prototype that re-encoded the output, and re-encoding alone adds flicker. The node runs inside the save, so it has no second encode.

Timing. GPU busy is the seconds at ≥ 50 % GPU use in `vram.csv`. Compare GPU-busy time rather than wall time: wall time swings with the host's CPU and storage.

| run | cold: boot + wall | warm wall | GPU busy (cold / warm) | VRAM peak (cold / warm) | RAM peak, RSS (cold / warm) |
|---|---|---|---|---|---|
| cfastp2s (rerun) | 33 + 457 s | 319 s | 182 / 182 s | 64.2 / 39.9 GB | 104 / 133 GB |
| + GPU glue | — | 290 s | — / 186 s | 41.5 GB | 213 GB |
| + per-tile encode estimate | 43 + 375 s | 248 s | 188 / 190 s | 65.9 GB | 120 / 159 GB |
| + triton backend | 49 + 363 s | 184 s | 131 / 137 s | 64.8 GB | 117 / 158 GB |
| + cuDNN SDPA + 3840² detail paste = cfastp2s_gq | 49 + 344 s | 190 s | 114 / 114 s | 64.7 / 66.4 GB | 121 / 162 GB |
| **cfastp2s_gqs** (gq + seam_match) | 38 + 488 s | 325 s | 121 / 116 s | 64.7 / 66.4 GB | 118 / 158 GB |
| cfastp2s_gqs at a 24 GB cap | 38 + 296 s | — | 119 s | 26.2 GB | 94 GB |
| cfastp2s_gq at a 24 GB cap | 17 + 359 s | — | 115 s | 26.2 GB | 97 GB |
| cfastp2s_gq at a 32 GB cap | 234 + 1030 s | — | 112 s | 34.2 GB | 121 GB |
| cfastp2s_gq at a 16 GB cap | out of memory in the stage-2 decode | | | | |

- **The gqs uncapped wall time is the host, not seam_match.**
  - **Paste step:** it took 196 s cold and 148 s warm, with the GPU at 0 % for 184 of the last 200 s. The same code took 17 s at the 24 GB cap, and gq's paste took 23 s.
  - **Other nodes:** every GPU node ran at its usual speed on that host (stage-2 decode 46 s).
  - **The capped job:** its warm prompt also ran 2–3.5× slower on every CPU-side node. On the same host, the 2K cfastp2s (no seam_match) took 144 + 840 s for 188 s of GPU work, against 18 + 420 s for the same 188 s in round 2.
  - **Same-host A/B:** `SourcePasteSave` alone on one host, on a 2176² composite, alternating off / on / off / on: 19.7 / 19.1 / 18.1 / 17.8 s. The x264 CPU time was ~37 s each time. `seam_match`'s own measurement takes 1.6 s warm, and its peak GPU memory is +1.7 GB. It adds no measurable time.
- **The 32 GB cap result is slow storage.** The first run in a fresh pod read the weights for ~400 s. Its GPU-busy time is the same as the other gq runs.

Quality, same columns as round 2. Source detail is mean |Laplacian| in the footage at 3840²; the 2176² runs are upscaled for it.

| run | source detail | outpaint detail | outpaint flicker | headset sharpness | warp error | seam ΔE |
|---|---|---|---|---|---|---|
| c (reference) | 2.74 | 0.484 | 0.388 | 408 | 3.04 | 1.67 |
| cfastp2s (rerun) | 2.70 | 0.380 | 0.388 | 290 | 2.97 | 1.78 |
| + triton backend (2176²) | 2.68 | 0.379 | 0.331 | 331 | 3.07 | 2.19 |
| anchored stage 2 (`_ga`) | 2.70 | 0.414 | 0.394 | 429 | 3.43 | 2.27 |
| stock composite at 3840² (`c4k`) | 3.15 | 0.571 | 0.497 | 387 | 3.35 | 2.79 |
| 3840² source pasted over (`_gp`) | 3.14 | 0.459 | 0.338 | 351 | 3.18 | 3.08 |
| 3-step stage 2, detail paste (`_g3q`) | 3.11 | 0.442 | 0.328 | 295 | 2.39 | 2.15 |
| cfastp2s_gq | 3.10 | 0.459 | 0.338 | 351 | 3.18 | 2.10 |
| cfastp2s_gq + offline prototype (second encode) | 3.13 | 0.482 | 0.396 | 349 | 3.18 | 1.66 |
| **cfastp2s_gqs** | 3.10 | 0.457 | 0.373 | 339 | 3.14 | **1.61** |

The node against the prototype. Both run offline on the same 2176² composite, an earlier fast-stack run with the triton backend switched on for the VAE only:

| run | outpaint flicker | warp error | seam ΔE | border step ΔE |
|---|---|---|---|---|
| seam_match off | 0.358 | 3.12 | 1.95 | 9.68 |
| prototype (second encode) | 0.458 | 3.16 | 1.74 | 7.75 |
| **seam_match on** | 0.420 | 3.12 | **1.71** | **7.64** |

- **The node matches the prototype.** PSNR between their frames is 44–46 dB. The prototype also shifts every frame by about −1/255 through its second encode, and the node does not.
- **The outpaint flicker rise is slow drift, not flicker.** The flicker column is one frame pair (f60/f61), and that pair hardly moves (mean difference 0.35, against 3.2 for the clip). Over all 120 pairs, the outpaint frame difference rises 0.1 % (3.233 → 3.236). The second difference, which measures frame-to-frame jitter, is unchanged (2.772 → 2.774). The gain follows the source's drift.

Findings:
- **The fast stack cuts GPU time by 37 %.**
  - **gq:** 190 s warm and 344 s cold, against 319 s and 457 s for cfastp2s.
  - **GPU busy:** 114 s against 182 s. The triton backend and cuDNN SDPA save the most.
  - **Output:** 3840², where the source keeps its detail (+15 % over the upscaled 2176²).
  - **Other metrics:** outpaint, warp error and flicker stay within rerun noise.
  - **15 s reel:** about 12 min on one GPU (1 cold and 2 warm chunks), against ~18 min.
- **seam_match gives the best seam measured.** On runai, seam ΔE is 1.61, against 2.10 for gq, 1.78–1.98 for cfastp2s and 1.67 for c. Warp error is 3.14, against 3.18 for gq. It adds no GPU time.
  - **What is left:** a faint box edge at the bottom in the brightest frames, where the gain reaches its clamp.
  - **Deeper fix:** a per-frame `tone_match` in the composite itself, not tried yet.
- **The 3-step stage 2 (`_g3q`) is rejected on review**, despite its warp error. It re-noises from σ 0.909, which regenerates source content: the Tron-suit figure becomes a man in a plain jacket by f120. It also shows a darker box around the source.
- **Minimum card for gq / gqs: 24 GB, at full speed** (26.2 GB peak including the CUDA context).
  - **At 16 GB** it runs out of memory in `VAEDecodeTiledGPU`, which keeps the whole stage-2 output on the GPU. cfastp2s survives 16 GB through the slow CPU composite.
  - **RAM:** 94–121 GB cold and ~160 GB for a warm second chunk in the same process. Plan 128 GB per worker, or 160+ GB to keep ComfyUI warm across chunks.
- **Still blocked:**
  - a cu130 torch, for comfy-kitchen's CUDA backend: the driver is 575 and it needs ≥ 580;
  - SageAttention 2.2, which needs a prebuilt binary and has not been approved.

**Baselines:**

| baseline | run | output | cold / warm wall | GPU busy | min card | RAM |
|---|---|---|---|---|---|---|
| **4K and general** | **cfastp2s_gqs**: the fast stack + `SourcePasteSave` with `seam_match` | 3840² | ~300–345 s / ~190 s | ~115–120 s | 24 GB | 128 GB |
| **2K** | **cfastp2s** (round 2) | 2176² | ~420–457 s / ~319 s | ~182–194 s | 24 GB, or 16 GB with the CPU composite fallback | 128 GB |

The gqs wall times above are from the hosts without the slow paste step; on the slow host it was 488 s cold and 325 s warm. Neither baseline has been checked in the Quest yet.

### Correction: the 24 GB card claims (2026-11-30)

The "24 GB card" results in rounds 2 and 3 were measured with `VROP_VRAM_CAP_GB=24` on the 80 GB H100, not on a 24 GB card.
- **What the cap limits:** PyTorch's own allocations only. The CUDA context, library kernels and allocator slack sit on top of it: +2.2 to +3.2 GiB over the cap across all capped runs.
- **What it measured:** a whole-GPU peak (nvidia-smi) of 26.0–26.4 GiB for cfastp2s, gq, gqs and gqf, and 27.1 GiB for gqf8 / gqf8me (rounds 10–15). A real 24 GB card leaves about 23.5 GiB, so none of these graphs is shown to fit one.
- **32 GB:** likely (~4.7 GiB headroom), but only emulated.
- **Units:** the runner's "GB" values are GiB.
- **To claim an N GB card:** run at a cap of about N − 3.5, or on the card, and check that the whole-GPU peak stays under N − 0.5.

### Rounds 4–8: a second clip, the fused stage-2 glue, encode fixes (H100 80 GB, 2026-11-26 to 27)

Starting from cfastp2s_gqs, with a second clip: `igreel.mp4`, cockpit footage framed by the dark cockpit, with a halo arch across its top edge. Each profile renders two samples per clip: cold (frames 0..120, fresh ComfyUI) and warm `_w` (frames 1..121, the same ComfyUI). Outputs are in `runpod-abc-runai-2026-11-24/out/<run>/` and `out/<run>_ig/` (not committed).

Scoring (scripts in the run folder, not committed):
- **Views:** five flat 90° views per run (front, ±50° yaw and pitch), with warp error, jitter, flicker, sharpness, detail, halo and seam on each.
- **Per metric:** 100·ln(base/x) where lower is better, or 100·ln(x/base) where higher is better. The base is cfastp2s_gqs on the same clip and frames. Each metric is clipped to ±50.
- **Q:** weights warp 1, jitter 1, seam 1 (igreel 0.5), the rest 0.5; the mean over the two clips.
- **Noise:** generation is not bit-reproducible (repeats are ~30 dB PSNR apart). One run's Q has an sd of 2.5 (16 repeat pairs), so Q gaps under ~5 are a tie.
- **A scoring bug, fixed in round 14:** the view cache was keyed on a label prefix, so two runs whose labels shared it got the first run's view metrics. Rounds 5–13 were rescored.

Kept, in order:
- **gqs2** = gqs + `pin_geo` (GeoCalib on the clip's frame 0 for every chunk, so all chunks share one geometry) + `drop_pre` (the bypassed image-to-video branch removed; the guide takes the empty latent). Q +3.3, 191 s warm / 490 s cold.
- **gqf** = gqs2 with the stage-2 glue fused into two nodes:
  - `Stage2Bridge`: decode → bicubic upscale → composite → encode;
  - `DecodePasteSave`: decode → composite → `SourcePasteSave`.

  The 2176² videos stay on the GPU instead of being cached on the CPU between nodes, and the yuv420 conversion runs on the GPU. Q +8.6, 131.6 s warm / 251 s cold (r8, with the colour-biased encode of rounds 6–13).
- **x264 `-threads 16`.** x264's auto threads (~128 frame threads on the 256-CPU pods) buffered most of the clip and left a 41–50 s GPU-idle tail. Warm gqf went from ~160 to 130–138 s.
- **Seam gain "ec".** `seam_match` now keeps the raw render's own step across the footage border, so a real content edge there is not matched away. On igreel, the old gain clipped that edge to a white rim. Checked offline on both clips.
- **The LTX VAE encode estimate capped at 8 GB.** The stock estimate is 21 GB for the 121 × 1088² guide, and the measured peak is 4.7 GB. Under the 24 GB cap, the stock estimate unloaded the transformer, a ~75 s re-init per new clip.

Tried and dropped:
- **The sparse guide, sg2 / sg4** (r5): the guide's latent cells more than 2 / 4 cells from the footage dropped. 160 / 162 s warm against gqs2's 191 s, and Q +4.2 / +3.0, but igreel −0.6 / −2.1, with −21 / −24 % on its motion metrics and more halo. **Overturned on 2026-11-30:** the motion deficit was the scorer rewarding black, and sg2 matches the igreel source better than the dense guide (see "Review" below).
- **1120 px VAE tiles** (gqfb): solid green output, i.e. all-zero or NaN frames. Cause not found.
- **`--fast autotune`:** no gain, and an illegal memory access in `Stage2Bridge`.
- **comfy-kitchen on cu130:** the LTX VAE does not use its kernels.
- **refine-details at 3840²** (r4): 2 steps (rdA) Q +1.7 at ~270 s warm; the last step only (rdC) +0.8 at 237 s. Both lose on igreel (−1.8 / −2.0).
- **A 5-step stage 1** (gqs2s5): a dark frame, excluded.

### Rounds 9–15: the merged fp8 transformer, 768 px tiles, a tiled na3d kernel (H100 80 GB, 2026-11-27 to 29)

Kept, in order:
- **gqf8** = gqf on the transformer with the IC-LoRA merged in (`fp8merge.py`, `job_merge.sh`). The merged weights are stored in the dtypes `fp8_e4m3fn_fast` holds them in: a 21 GB read instead of 42 GB, and no LoRA patch per weight. The rounding is stochastic and its random bits depend on the GPU model, so merge on the GPU model that runs the graph.
- **gqf8m** = gqf8 with 768 px VAE tiles (512 before) on `Stage2Bridge` and the output decode. **gqf8me** has them on `Stage2Bridge` only: the variant for the 24 GB cap.
- **The colour fix (r14c).** The GPU yuv420 frames went to ffmpeg untagged, so it read them as BT.601 and re-matrixed them to BT.709. The gqf* encodes of rounds 6–13 are colour-shifted ("biased" below). The frames are now tagged BT.709, TV range.
- **A tiled Triton na3d in the VAE decoder** (`VROP_NA3D_TILE=1`, r15): one program per 4×4×4 box of queries, against the union of their windows. The stock kernel runs 16 queries along a row per program, each re-reading its window. It is 6.7–7× faster at the decoder's last stage. Same host, warm: 119.4 → 93.3 s; `Stage2Bridge` 14.3 → 9.1 s; the 4K output 42.4 → 21.3 s.
- **fp64 tone_match sums** (r15): 0.87 → 0.08 s per node.

Invalid: r12c, r12d and cap24r12c ran a damaged merged checkpoint. A full `$HOME` quota left zero-filled blocks instead of an error, and 1117 modules differed from a clean merge. `job_merge.sh` now checks the free space first, and `fp8merge.py` checks at the end that the file is fully written.

Ranking (2026-11-29): Q against cfastp2s_gqs; s per 5 s chunk. "~" marks an estimate: cold minus ~110 s of boot, or for the 2K outputs the 4K run minus the 21.3 s 4K output plus the 18.7 s 2K output. "Biased" marks the colour-shifted encode of rounds 6–13.

| class | profile | Q | tron / igreel | warm / cold s |
|---|---|---|---|---|
| 4K | gqf8me, 24 GB cap, r12a–13 (biased) | +11.1 | +11.2 / +11.0 | 129.6 / 211 |
| 4K | gqf8, r10b–11 (biased) | +10.7 | +10.8 / +10.6 | 128.6 / 213 |
| 4K | gqf8m after the colour fix, r14c + r15b | +9.5 | +6.6 / +12.4 | 121.0 / 199 |
| 4K | gqf8m + a cached text encode, r13d (biased) | +9.3 | +6.3 / +12.2 | ~121.5 / 168 |
| 4K | gqf8me + na3d kernel, 24 GB cap, r15c | +9.0 | +7.1 / +10.9 | 97.9 / 172 |
| 4K | gqf8m, r12a–13 (biased) | +8.9 | +9.5 / +8.4 | 121.5 / 217 |
| 4K | gqf, r8 (biased) | +8.6 | +6.1 / +11.1 | 131.6 / 251 |
| 4K | **gqf8m + na3d kernel, r15a** | +7.8 | +8.1 / +7.5 | **93.3 / 168** |
| 4K | sg2, r5 | +4.2 | +9.1 / −0.6 | 160 / – |
| 4K | gqs2, r4–5 | +3.3 | +4.2 / +2.5 | 191 / 490 |
| 4K | sg4, r5 | +3.0 | +8.1 / −2.1 | 162 / – |
| 4K | rdA, r4 | +1.7 | +5.2 / −1.8 | ~270 / – |
| 4K | d fast, round 1 | +1.5 | +1.5 / – | ~2205 / 2315 |
| 4K | rdC, r4 | +0.8 | +3.6 / −2.0 | 237 / – |
| 4K | **cfastp2s_gqs** (round-3 4K baseline) | 0 | 0 / 0 | 190 / 345 |
| 4K | dlite, round 2 | −1.8 | −1.8 / – | ~946 / 1056 |
| 2K | **gqf8m 2K output + na3d kernel, r15a** | +7.1 | +8.2 / +5.9 | ~91 / – |
| 2K | gqf8m 2K output, r12a (biased) | +6.5 | +9.5 / +3.5 | ~119 / – |
| 2K | gqf8me 2K output + na3d kernel, 24 GB cap, r15c | +6.1 | +7.1 / +5.1 | ~94 / – |
| 2K | **cfastp2s** (round-3 2K baseline) | +3.7 | −4.4 / +11.7 | 180.3 / 300 |
| 2K | c, round 1 (RTX PRO 6000) | +1.7 | +1.7 / – | ~487 / 597 |
| 2K | rdlite, round 2 | −0.3 | −0.3 / – | 524.1 / 812 |
| 2K | c fast, round 1 | −0.7 | −0.7 / – | 324.5 / 444 |
| 2K | rdt512o256, round 2 | −1.5 | −1.5 / – | ~700 / 810 |
| 2K | c fast+, round 1 | −1.8 | −1.8 / – | 310.5 / 422 |
| 2K | rdfast, round 1 | −5.3 | −5.3 / – | 720.2 / 823 |

The 2K rows use the same scale, so each pays a detail penalty against the 4K reference: compare them with each other. The round 1–2 rows are tron only, one run each.

Findings:
- **The whole gqf family is one tie** (+7.8 to +11.1).
  - **Gains:** steadier motion (+10 to +18 on tron's temporal metrics), and the seam and bright-rim fixes on igreel.
  - **Losses, on igreel only:** ~20 % less fine detail and up to ~25 % more halo.
  - **So speed decided:** the round-15 pick was r15a, at 93.3 s warm / 168 s cold against the old 4K baseline's 190 / 345. Its 2K output took ~91 s against 180 s.
- **Where r15a's 93 s goes:** stage-1 sampling 33 s, stage-2 sampling 22 s, the 4K decode + paste + encode 21 s, `Stage2Bridge` 9 s, the rest 7 s.
- **4K keeps the source at 21.3 px/°**, against 12.1 px/° at 2K.
- **r15a was withdrawn on review** (below).

### Review: the igreel black band and the scoring blind spots (2026-11-30)

On review, every r15 pick, gqs2 and both old baselines put a black band left of and above the igreel source. The scores had missed it.
- **Cause:** the black is in the raw render, not the paste. It is the IC-LoRA guide's black fill (the projection's fill value 0) continued by the model next to the footage. igreel's left edge is dark: L* 22 in the source, 0.2–0.4 just outside it in the render. The band shrinks with a sparser guide: 256+ px dense, ~100 px with sg4, mostly gone with sg2. Tron shows no band.
- **Per-side seam ΔE**, left / top: r15a 58 / 69, the old 4K baseline 58 / 66, sg2 33 / 51. The source's own change over the same distance is 17 / 79.
- **Why the scores missed it:**
  - the seam metric is a mean over the whole ring around the source, so one black side is diluted by three good ones, and igreel's seam weight was 0.5;
  - warp, jitter and flicker are means over the generated area, where pure black scores ~0, so a black band reads as steadier. With pixels below 8 excluded, sg2 is 8 % (warp) and 11 % (jitter) better than the dense guide on igreel, not 21 % worse;
  - Q is relative to the old baseline, which has the same band, so a flaw every profile shares scores 0;
  - round 16 showed that Q and the border ΔE also reward smear.
- **Checks used from round 16 on:**
  - the per-side seam band: ΔE and L* on the source's extended tangent plane, out to 300 px past each edge, against the source's own change at the same spacing;
  - the black share of the scored views, and warp / jitter with black excluded;
  - the generated-area sharpness against the old 4K baseline (= 100);
  - stills of all 4 sides and of the full frame, for every clip.

  Q now only ranks profiles that pass the stills.

### Round 16: guide fill and sparse margin, the new baselines (H100 80 GB, 2026-11-30)

All on the r15a stack (gqf8m + the na3d kernel), with 2 samples per profile where possible. Variants:
- **sparse margin 0 / 1 / 2** (`ICLoRAGuideSparsify`): drops the guide's latent cells (32 px at stage 1) more than `margin` cells from the footage, so stage 1 attends over fewer tokens;
- **edge fill** (+ sparse 0 or 2): the guide's outpaint area filled with the footage's edge colours instead of black;
- **a negative prompt** against black borders, on the dense guide.

Columns:
- c = the cold sample (frames 0..120), w = the warm one (frames 1..121).
- Border ΔE: per side (left / top / right / bottom), from the seam band above.
- Black share: of the scored views.
- Sharpness: of the generated area, with the old 4K baseline at 100.
- Q: the round-15 score, rebuilt with warm runs against the round-3 warm baseline. It rewards black and smear.

Runs are in `runpod-abc-runai-2026-11-24/out/` (not committed), with an `_ig` folder for igreel.

| # | profile | real content next to the source? (stills, 4 sides) | igreel border ΔE | tron border ΔE | black share ig / tron | sharpness ig / tron | Q tron / ig → mean | warm · cold s, tron / ig | VRAM peak cold / warm | RAM peak | runs |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | **sparse 2** (gqf8ms2, the 4K baseline) | tron: yes, 2 of 2. igreel: **w yes** (the cockpit side, mirror and halo continue), with a sawtooth edge along the halo arch; **c no: a black band left of the source**, though above and below are real | c 58/65/24/2 · w 18/54/15/2 | c 10/10/12/14 · w 9/11/11/13 | c 23 · w 21 % / c 3 · w 2 % | 101 / 96 | +4.8 / +1.0 → +2.9 | 71.2 / 76.3 · 174.8 / 156.7 | 69.8–71.5 / 61.0–61.2 GiB | 60 GiB (96 GB host) | r16a |
| 2 | **sparse 2, 2K output** (gqf8ms2_2k_w, the 2K baseline) | #1's w sample at 2176²: tron yes, igreel yes (the same halo edge) | 18/54/15/2 | 9/10/11/13 | 21 % / 2 % | 91 / 94 | +9.4 / −2.6 → +3.4 | ~68.6 / 73.7 · ~172.2 / 154.1 | ~70 / ~61 GiB | 60 GiB | r16a |
| 3 | sparse 2, old stack (sg2) | tron: yes. igreel: yes, but darker at the left seam (L* 12 at 0–32 px out, against the source's 22) and the same sawtooth on the halo; 1 sample per clip | 33/51/15/2 | 9/8/13/11 | 16 % / 2 % | 106 / 92 | +9.1 / −0.6 → +4.2 | 160.4 / 343.1 (igreel on a slow host) · – | 64.7 GiB warm | 117 GiB (192 GB host) | r5 |
| 4 | dense guide (gqf8m, the withdrawn r15 pick) | tron: yes, 3 of 3. igreel: **no: a black band left of and above the source, 3 of 3** | c 58/68/13/2 · w 58/69/15/2 · w 59/69/15/2 | c 11/11/12/14 · w 10/10/13/13 · w 9/9/13/13 | c 39 · w 40 · w 39 % / c 5 · w 1 · w 6 % | 73 / 97 | +7.9 / +5.7 → +6.8 | 93.3 / 93.3 · 168.1 / 157.6; on #1's host 96.4 / 95.3 | 69.7–69.8 / 61.0–61.7 GiB | 60 GiB | r15a, r16a |
| 5 | dense + negative prompt (gqf8mn_w) | as #4: tron yes, igreel **no (black band)**; the prompt changed nothing | 59/69/15/2 | 11/10/13/13 | 40 % / 1 % | 71 / 83 | +10.0 / +5.1 → +7.5 | 96.2 / 122.7 (busy host; re-encodes the text each run) · – | 72.1–72.2 GiB warm | 61 GiB | r16b |
| 6 | old 4K baseline (cfastp2s_gqs) | tron: yes. igreel: **no: the same black band, 2 of 2** | c 58/64/17/3 · w 58/66/23/3 | c 11/8/13/12 · w 9/9/14/11 | c 36 · w 39 % / c 1 · w 20 % | 100 / 100 | 0 / 0 → 0 (reference) | 190 · 345 | 66.4 GiB | 192 GB host | T1j4k, IG4k |
| 7 | old 2K baseline (cfastp2s) | tron: yes. igreel: **no: the same black band** | 58/67/21/4 | 11/11/14/14 | 40 % / 0 % | 76 / 104 | −1.5 / +11.7 → +5.1 | 180.3 · 300 | 64.2 GiB | 128–192 GB host | T1j2k, IG2k |
| 8 | sparse 1 (gqf8ms1_w) | tron: **no: a black ring right around the source**, real content only beyond it. igreel: partly (content left and top, darker, sawtooth; a dark seam on the right) | 40/54/24/2 | 29/42/27/16 | 20 % / 14 % | 103 / 58 | +1.7 / −1.1 → +0.3 | 72.5 / 76.7 · – | 61.0–61.2 GiB warm | 60 GiB | r16a |
| 9 | edge fill + sparse 0 (gqf8mf0) | **no: the whole generated area is a smooth smear of the edge colours**, both clips, both samples | c 17/40/14/3 · w 18/41/15/3 | c 10/7/11/11 · w 10/7/11/11 | 0 % / 0 % | 38 / 6 | +5.5 / +9.8 → +7.7 | 80.3 / 90.2 · 204.2 / 174.4 (busy host) | 69.7–73.8 / 61.0–61.1 GiB | 61 GiB | r16b |
| 10 | edge fill + sparse 2 (gqf8mf2_w) | **no: the same smear**, and on tron ghost copies of the source at the far left and right | 17/40/15/3 | 10/7/11/11 | 0 % / 0 % | 34 / 50 | −2.0 / −19.7 → −10.9 | 74.2 / 96.2 (busy host) · – | 61.0–61.1 GiB warm | 61 GiB | r16b |
| 11 | sparse 0 (gqf8ms0_w) | **no: black next to the source on both clips** (left, above and right; on tron below too) | 59/85/48/3 | 29/46/30/25 | 48 % / 43 % | 90 / 39 | +10.4 / +7.2 → +8.8 | 71.5 / 75.3 · – | 61.0–61.2 GiB warm | 60 GiB | r16a |

#2's times are estimates: #1 minus the 21.3 s 4K output plus the 18.7 s 2K output.

Findings:
- **The LoRA continues whatever fills the guide's outpaint area.** A black fill gives the black band on dark-edged footage (igreel), and an edge-colour fill gives smear.
- **Sparse 2 matches the source best, and is 20–26 % faster than dense** on the same host (71.2 / 76.3 s warm against 96.4 / 95.3 s), because stage 1 attends over fewer tokens.
  - Tron is real in 2 of 2 samples.
  - On igreel, w is real, with a sawtooth edge along the generated halo arch where the kept guide cells end. c has the black band left of the source again, though its top and bottom are real.
  - So the outcome flips between two samples 1 frame apart.
- **Fewer guide cells give black even on tron:** sparse 1 leaves a black ring right around the tron source, and sparse 0 leaves black next to the source on both clips. Sparse 0 still gets the best Q (+8.8).
- **Edge fill is a smear:** no structure in the whole generated area on both clips (sharpness 6–50 against ~100), plus ghost copies of the source on tron with sparse 2. Its border ΔE and Q look good, which is why the stills decide.
- **The negative prompt changes nothing**, and it re-encodes the text each run.
- **Dense r15a and both old baselines have the igreel band in every sample**, so r15a inherited it rather than introduced it.

**Baselines (set on 2026-11-30):** 4K = gqf8ms2 (r16a), 2K = gqf8ms2_2k_w (its 2176² output). On review, gqf8ms2_w looks good but a bit unstable.
- **Scripts:** `scripts/vr-outpaint/runai/` builds and runs only these two (see its README).
- **Not committed:** the experimental nodes of rounds 4–16 that the baselines do not use (the GPU IC-LoRA guide node, edge fill, the cached text encode), the profiler, the experimental builder and the scoring scripts. The round 1–3 nodes and builders are in commit 614819e.
- **Known flaws:** the igreel black band in 1 of 2 samples, the halo sawtooth and the instability.

Ideas for round 17:
- a seed sweep, for sparse 2's black-band rate;
- a black detector with a reseed after stage 1;
- lifting the footage's dark edges in the guide only (the source is pasted back anyway);
- a lower guide strength;
- a feathered sparse margin against the sawtooth;
- a run on a real 32 GB or 24 GB card.

### Rounds 17–21: the igreel band, a 360° stage 1, the new baselines (H100 80 GB, 2026-11-30 to 12-01)

Round 17: the baseline, repeated.
- **The committed scripts reproduce it.** Tron s668: 8 runs on frames 0..120, 3 `_w` and 3 `_2k_w`, all clean. Seam ΔE (left / right / top / bottom) is ≈ 10/12/10/14, against the source's own 6/9/12/8.
- **The same seed can still flip between runs.**
- **The igreel band is pure black guide tokens copied through:** luma 0.0–0.3, ending on a latent-cell line.
- **On igreel frames 0..120 the band shows in 9 of 9 seeds,** so reseeding or best-of-N cannot fix it. On igreel frames 1..121 it shows in 1 of 3. Tron is clean in 16 of 19.
- **"A bit unstable"** is the sparse-2 halo stopping at the ring-2 guide edge: a crawling sawtooth (strip |dI| 6.1, dense 2.1).
- **Rejected** (black share 0.44–0.79, baseline 0.02–0.07):
  - lifting the guide's footage edge toward white: a pale rim inside a black box;
  - feathered guide rings at partial strength: big black boxes.

Round 18:
- **Rejected:**
  - a guide snapped to whole footage cells (no mixed token), sparse margin 0 or 2: igreel dark rim in 8 of 8;
  - igreel guide frame 0 replaced by frame 1: black left in 2 of 2.
- **The official example's layout** (360 × 180° 2560 × 1280 canvas, circular VAE, wrapped noise, per-step roll, stage 1 only):
  - the only layout without the band (igreel 2 of 2);
  - but 356–420 s, 78.8 GiB, and only 1280² for the front.
- **CachedTextEncode** (the text conditioning cached on disk; a hit never loads the text encoder) does not change the speed:
  - RAM 55–62 → 31–35 GiB;
  - VRAM 61–74 → 50.5 GiB;
  - a 32 GB cap fits (37.3 GiB whole GPU);
  - a 24 GB cap runs out of memory in the output decode.

Round 19: the hybrid, which fixes the band.
- **The layout:** stage 1 runs on a 360 × 180° W × W/2 canvas, then `LatentCropW` keeps the middle half of the latent columns (the front 180°). The baseline's Stage2Bridge / DecodePasteSave then run unchanged, with their own 180° projection. No roll, wrapped noise or circular VAE is needed: the wrap seam is cropped away. The front half of the 360° projection equals the 180° one to 1e-4.
- **W = 2176** keeps the baseline's 6.04 px/°. **W = 1536** gives 4.27 px/°.
- **igreel frames 0..120:** edge-strip luma (0–0.5 cell out, source edge ~55) is 0.1–1.9 for the baseline in 4 of 4, and 50–52 for every hybrid in 12 of 12.
- **Tron:** the hybrids are at the baseline's seam level (ΔE 9–15 per side). h1536s2 invents a city skyline (plausible, a bit softer).
- **Warm time** (same host): h1536s2 73–79 s (the baseline's), h2176s2 102–114 s; dense guide h1536d 90–92 s, h2176d 155–156 s.

Round 20: seeds 2–5, `_w` and `_2k_w`, both clips.
- **Band-free in 22 of 22 hybrid igreel runs.**
- **Border sharpness on tron** (Laplacian variance outside the source): baseline 2.6, h2176s2 2.3–3.0, h1536s2 1.9–2.6 (~15 % softer).
- **Tron black share:** baseline 0.04–0.07, h2176s2 0.04–0.07, h1536s2 0.10–0.14.

Round 21:
- **A 32 GB cap fits both hybrids at 4K:** 37.2–37.3 GiB whole GPU; h2176s2 108–120 s.
- **A 24 GB cap runs out of memory** in out_comp2's VAE decode, even with the 2176² output (stages 1 and 2 fit).
- **h1792s2 (84–90 s) is rejected:** the igreel s668 dark bar comes back, s2 has a pale box line, and tron is darker (black 0.06–0.18) at h1536's sharpness.

**Baselines (set on 2026-12-01):**

| baseline | 4K (3840²) | 2K (2176²) | warm s, tron / igreel (4K · 2K) |
|---|---|---|---|
| quality | h2176s2_w | h2176s2_2k_w | 103.3 / 110.2 · 100.2 / 107.2 |
| speed | h1536s2_w | h1536s2_2k_w | 75.3 / 77.5 · 71.1 / 73.6 |

- All four use the cached text conditioning. VRAM peak 50.5 GiB whole GPU (37.3 GiB at a 32 GB cap); RAM peak 31 GiB on the first prompt, 42 GiB warm.
- `scripts/vr-outpaint/runai/` builds and runs them.
- **Not committed:** the round 17–18 experiment nodes (guide feather, edge lift, cell snap, frame copy) and the round 17–21 builders and job scripts.
- **Known flaw:** the halo sawtooth at the ring-2 guide edge has not been re-measured on the hybrids.
- **Next:** smaller decode tiles for the 24 GB card.

### Rounds 22–24: 24 GB decode tiles, the 15 s clip in one pass (H100 80 GB, 2026-12-01 to 02)

Round 22: smaller VAE decode tiles in `out_comp2` and `s2b` (tile 512 px, temporal 64 / overlap 16, "t51264").
- **A 24 GB cap now fits every 2K variant on both clips.** Whole-GPU peak 26.0 GiB (tile or temporal alone: 27.0–27.1), so a real 24 GB card needs a ~20 GB cap.
- **Uncapped 4K h2176s2_w:** 43.2 GiB (was 50.5), `out_comp2` 23–27 s (was 21.5), sharpness 2.5–2.7 (the seed range), no tile seams in the stills.

Round 23: a 20 GB cap (a real 24 GB card) with t51264.
- **Every run fits:** whole-GPU peak 21.75–22.0 GiB.
- 2K: h1536s2 133 s, h2176s2 119 s. 4K: h1536s2 97–106 s, h2176s2_w 150 s (the 4K paste in `out_comp2` 38–49 s, the rest unchanged).
- A 24 GB cap at 4K: 25.8–26.0 GiB, 122–131 s.
- **Open:** a faint vertical line right of the igreel halo in the capped h1536s2 stills, not yet compared with uncapped.

Round 24: the 15 s tron clip (361 frames, 24 fps).
- **5 s chunks give hard cuts.** 3 chunks (frames 0..120, 120..240, 240..360), same seed and geometry: each chunk invents its own surroundings (a city, then an arena) around the source, which covers only ~5 % of the 180° frame. Jump ratio at the joins (the frame difference over the generated area, against the median of the 20 frames around it): 15–47.
- **One pass has no cut:** frames 0..360 through both stages, so stage 1 makes one world for the whole clip. Jump ratio at frames 121 / 241: 1.02–1.03 / 1.11–1.16; the clip's top jumps are the source's own cuts. Sharpness matches the chunks, with no decay over the 15 s; all 4 borders filled at every frame.

| run | GPU | time | VRAM peak, whole GPU | RAM peak |
|---|---|---|---|---|
| 3 × 5 s chunks, h1536s2 4K | 20 GB cap | 3 × 120–160 s | 22.0 GiB | 32 GB |
| 3 × 5 s chunks, h1536s2 4K | uncapped | 3 × 83–90 s | 43.3 GiB | 73 GB |
| one pass, h1536s2 2K (`h1536s2_15s_2k`) | uncapped | 360–405 s (stage 1 86–108, stage 2 156, output 72) | 53.5 GiB | 39 GB |
| one pass, its 4K output (`h1536s2_15s`) | uncapped | +83 s | 57.3 GiB | 39 GB |
| one pass, h2176s2 2K (`h2176s2_15s_2k`) | uncapped | 498 s (stage 1 207) | 54.1 GiB | 73 GB |
| one pass, h1536s2 2K | 20 GB cap | out of memory in stage 2 (stage 1 and `s2b` fit) | — | — |

- `build_runai.py` (`one_pass`) and `job_onepass.sh` build and run the three one-pass prompts.
- **Not run (the jobs were stopped):** stage 1 in one pass, then stage 2 in overlapping windows of 16 latent frames (overlap 6, one noise for the whole clip, cross-faded), the 24 GB path for 15 s.

### Round 25: serving hardware and the 4K encode (RunPod, 2026-12-04 to 06)

- **Serving benchmark:** the three one-pass prompts on RunPod H100 80 GB, RTX PRO 6000 96 GB and L40S 48 GB, with costs per clip across providers: see `vr-outpaint-inference-runpod.md`. The RunPod H100 matches runai: `h1536s2_15s_2k` 363 s, `h2176s2_15s_2k` 495 s. The PRO 6000 is 1.5–1.8× slower, the L40S 2.5–2.9× slower (it fits in 44 GiB).
- **The 4K save is HEVC now (`433c8744`).** `SourcePasteSave` wrote 3840² as H.264, which needs level 6.0: macOS VideoToolbox (and likely headset decoders) shows green blocks with no playback error. Saves above 4096 × 2304 now use HEVC tagged `hvc1` (`hevc_nvenc` where the GPU has NVENC, else `libx265 -preset fast`, same crf). On the RunPod H100 the 4K save took 87.9 s (H.264: +83 s); the file is 11.7 MB (6.2 Mbps) and decodes in hardware with no errors. 2176² saves stay H.264 (level 5.0).

## 360° estimates

| Case | Canvas, frames | Tokens | VRAM | System RAM |
|---|---|---|---|---|
| Example workflow | 2560×1280, 145 | ~122k | ~33–36 GB | 96 GB realistic, 128 GB comfortable |
| IC-LoRA training size | 1920×960, 121 | ~58k | ~29–31 GB | 64 GB floor, 96 GB comfortable |
| 15 s reel, one pass | 2176×1088, 361 | ~213k | ~41–45 GB | 128 GB min, 192 GB comfortable (~3× time) |
| 15 s reel, 3 × 5 s chunks | 2176×1088, ~121 each | ~70k each | ~31–33 GB | 64–96 GB |

- On a 24 GB card, use fp8 Gemma plus offload, or GGUF.
- The example workflow has no chunk handover. Joining the chunks would be our own work.
- Detail is limited. At 2176 px wide, a 90° shot would span only about 544 px. The measured tron footage spans only ~48° (~293 px), because GeoCalib sets the focal length. Keeping a full 1920 px source needs a canvas about 7680 px wide.

## 180° options (15 s, "1080p" target)

The IC-LoRA was trained only on full 2:1 360° video (1920×960, 121 frames, 24 fps).

| Option | Canvas | Detail | Footage spans | Tokens | VRAM | RAM |
|---|---|---|---|---|---|---|
| **A** 180° direct, small | 1088×1088 | ~6 px/° | ~293 px (measured, ~48°) | ~106k | 48 GB card works (measured) | ~86 GB peak (measured), 128 GB host |
| **B** 180° direct, large | 1536×1536 | ~8.5 px/° | ~414 px (measured, ~48°) | ~212k | 86.6 GB peak on 96 GB (measured); 15 s output broken | ~124 GB peak (measured), 192 GB host |
| **C** 360° then crop front half | 2176×1088 → 1088×1088 | ~6 px/° | ~293 px (measured, ~48°) | ~213k | ~41–45 GB | 128 GB |

### Option A and option B (180° direct)

- A square 180° canvas is out of distribution for the IC-LoRA, so quality is unknown until tested.
- Set `RectilinearToEquirect` to 180/180 on a square canvas.
- Turn off the seam tools, because a 180° frame does not wrap:
  - `EquirectPerStepRoll`
  - `EquirectCircularVAE`
  - `EquirectWrappedNoise`
  - `wrap_w`
- B is sharper, but costs as much as a full 360° run.

### Option C (360° then crop)

- Stays inside the IC-LoRA training distribution, so it is the safe-quality fallback.
- It costs the same as a 360° run, and the back half of the canvas is thrown away.
- The Domemaster README says that cropping from a full 2:1 equirect is useful when the LoRA does better on full 2:1.

### All three options

- The source needs an upscale and a paste-back with `EquirectSourceComposite`.
- At ~6 px/° the footage looks soft in a Quest 3, which shows about 25 px/°.

## How 180° output differs from our square extend

| | Square extend (today) | 180° direct |
|---|---|---|
| Output | 1080×1080 flat MP4 | 1088×1088 equirect MP4, VR180 mono |
| Real footage share of pixels | ~56% | ~4% on the tron clip (curved patch ~293 × ~172 px) |
| Model invents | Top/bottom bands (sides for 9:16) | Everything out to 90° each way, including ceiling and floor |
| Geometry | Normal perspective | Lines bow, top and bottom rows stretch toward the poles; correct only on a hemisphere |
| In the headset | Flat window, ~50° of view | Surrounds the viewer over 180°, footage in the middle ~90° |
| Compute | fal API | Self-hosted GPU |

```
Square extend                          180° direct
input 16:9      output 1:1 flat        input 16:9      output 1:1 equirect
+---------+     +-----------+          +---------+     +-----------+
| footage | --> | generated |          | footage | --> | generated |
+---------+     |  footage  |          +---------+     |   (~~~)   |  <- curved patch,
                | generated |                          | generated |     ~half width
                +-----------+                          +-----------+
```

## Recommended next steps

1. Ask Burgstall Labs Oy for commercial licence terms for the IC-LoRA and both node packs. Without it, stop here.
2. Done 2026-11-24: the example workflow and options A, B and C ran on a 96 GB card. See "Measured on a 96 GB card".
3. Judge the outputs in a Quest 3, not on a flat screen. The flat-screen comparison favours B among the 180° options (see "Quality comparison"). Look for warped or repeated content in the invented regions, and for the bent horizon in A.
4. Pick the option from that review. B led at 5 s, but its 15 s single pass came out broken (see "15 s runs"). Rerun B15 with another seed before ruling it out. A15 works; C is the in-distribution fallback.
5. Decide on 15 s handling. A in one pass runs on a 48 GB card with a 128 GB RAM host. B in one pass needs a 192 GB RAM host and failed once. The other route is 3 × 5 s chunks with our own handover.
6. Scope the player work: equirect hemisphere rendering in the WebXR reel player, and a flag on the reel record for the projection type.
7. For 4K, run d-lite and refine-details at 2176² on the same 5 s clip and judge them against d and c in the Quest (see "Options between c and d"). Done 2026-11-24 for refine-details at 2176², c fast, c fast+ and d fast (see "Fast, fp8 and refine-details measured on an 80 GB H100"). Use c fast+ as the default. Done 2026-11-25 for d-lite, rdlite, the grid fix and the VRAM floors (see "Round 2"). The default is now c fast+ with 512 VAE tiles (cfastp2s, 24 GB card). Done 2026-11-26 for the fast stack and the seam colour match (see "Round 3"). The baselines are now cfastp2s_gqs for 4K and in general (3840², ~190 s warm, 24 GB card) and cfastp2s for 2K. Still open: the Quest review of cfastp2s_gqs, cfastp2s, rdt512o256, rdlite, dlite and d fast, a second seed for rdt512o256's flicker, and a per-frame tone_match in the composite for the faint box edge left in the brightest frames. Done 2026-11-26 to 30 for rounds 4–16 (see "Rounds 4–8" to "Round 16"): the baselines are now gqf8ms2 for 4K (3840², ~71–76 s warm, 80 GB card) and its 2176² output gqf8ms2_2k_w for 2K, and the 24 GB claims above are emulated only (see "Correction: the 24 GB card claims"). Still open: the igreel black band in 1 of 2 sparse-2 samples, the halo sawtooth and the instability (round 17), the Quest review, and a run on a real 32 or 24 GB card.
