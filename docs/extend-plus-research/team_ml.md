# Extend+ ML speed and cost: where the time goes, and what can move it (2026-12-11)

Scope: research only. Nothing was run on a GPU. Labels used below:
- **M** = measured (the brief's Modal H100 job, or the repo doc `docs/vr-outpaint-180-360-next-steps.md`).
- **E** = my estimate.
- **V** = a vendor or author claim that I did not verify.

## 0. Short answer

- **"Seconds-scale and near-zero GPU cost" is not reachable with a 22B model at today's token counts.** Diffusion alone is about 1.1e17 FLOPs per 15 s clip (E). That is about 60 s on one H100 even at the full FP8 peak.
- **No retraining (about 1–2 weeks):** about 180–230 s per clip on one H100 (E), $0.28–0.35 at $5.53/h. Today: 416 s, $0.64 (M).
- **With training (fine-tunes for sparse attention or step distillation, plus a 12 fps periphery):** about 110–135 s (E), $0.17–0.21.
- **More GPUs cut only the diffusion part of wall time.** Sequence parallelism over N GPUs (E; no benchmark retrieved) divides the transformer time by roughly N. The decode, paste and encode (~70–80 s in tier 2) do not shrink with it. So even 8 GPUs give about 75–90 s wall time, not seconds, at the same or higher cost per clip. Real seconds-scale would also need the output path parallelised (per-chunk decode and encode across GPUs).
- **The biggest single cost is stage 2's self-attention:** about 208k tokens over 2 steps, 149 s, of which 85% is attention.
- **Licence blocker (from the repo):** the merged 360vroutpaint IC-LoRA is non-commercial (comment in `runai/job_merge.sh`). Every retraining lever below also needs our own 360° training data, which would remove the blocker at the same time.

## 1. What each node does (from the code), and its time

Graph: `ltx25/build_prompts25.py` builds b25. `runai/build_runai.py` then applies `drop_pre`, `pin_geo`, `gpu_fuse`, `merged`, 768 px tiles, `sparse(2)`, `cached_te`, `hybrid(1536)` and `one_pass(353)`.

The worker (`worker/handler.py`, `PROMPTS`) runs `h1536s2_15s_2k`, then `h1536s2_15s`, in one warm ComfyUI. The second prompt reuses every cached node except `out_comp2`.

| node | what it does | s (M) |
|---|---|---|
| load | `VHS_LoadVideo`, 353 frames at 24 fps | 3.0 |
| r2e | `RectilinearToEquirectGPU`: footage onto a 360×180° 1536×768 canvas (focal length from GeoCalib on frame 0), plus the outpaint mask | 3.1 |
| guide | `LTXAddVideoICLoRAGuide`: VAE-encodes the projected video as the IC-LoRA reference, appended after the video latent | 4.4 |
| sparse | `ICLoRAGuideSparsify`: guide cells more than 2 latent cells from the footage get noise_mask −1 and are dropped before the transformer | <1 |
| sca | **Stage 1.** LTX-2.5 22B distilled, fp8 with the LoRA merged in, NAG, cfg 1. `euler_ancestral`, **8 steps**, sigmas 1.0, .994, .988, .981, .975, .909, .725, .422, 0. 1536×768 latent plus the sparse guide, with an empty audio latent alongside | 67.1 |
| cropg / crop | `LTXVCropGuides`, then `LatentCropW`: keeps the front 180° (latent columns 12..35) | <1 |
| s2b | `Stage2Bridge`: tiled decode (LTX-2.5 CausalDiffusionVAE, 512 px / 64-frame tiles) of 768² × 353, bicubic up to 2176², composite with the source at 2176², tiled VAE encode | 23.2 |
| sca2 | **Stage 2.** The same model, `euler`, **2 steps** (re-noise to 0.725, then 0.4219, then 0), on the 2176² 180° latent, with no guide tokens | 149.0 |
| out_comp2 (2K prompt) | `DecodePasteSave`: tiled decode at 2176², composite, seam gain, `SourcePasteSave` at 2176², GPU yuv420, libx264 veryfast | 68.7 |
| out_comp2 (4K prompt) | **The same decode again** (its inputs differ, so ComfyUI does not reuse it), then the paste at 3840² and libx265 `-preset fast` | 88.5 |

The 4K output re-decodes the same latents, as the table shows. The doc's round 25 says swapping H.264 for HEVC at 3840² cost about 5 s (87.9 s against ~83 s). That only bounds the codec swap, measured across hosts. The job's own bound: the 4K `out_comp2` is 88.5 − 68.7 ≈ 20 s more than the 2K one, for the 3840² paste plus libx265 together. So the CPU encode is at most ~20 s of the job (unmeasured): a GPU-idle probe during `out_comp2` would settle it, and NVENC (L40S, PRO 6000) is worth at most that. The decode, which both prompts run, is the larger part; my estimate is 40–55 s of each `out_comp2`.

## 2. Q1: where the diffusion time goes

Model assumptions:
- 48 blocks, 32 heads × 128 = 4096 wide (HF config of LTX-2 / LTX-2.3-distilled; I assume 2.5 is the same width).
- A video stream of about 14B parameters (LTX-2 paper), so linear FLOPs ≈ 2 × 14e9 per token per step.
- Self-attention FLOPs = 4·N²·d per layer.
- Latent: 32×32 spatial, 8× temporal (`LatentCropW` uses W // 32). 353 frames → 45 latent frames.
- Guide: about 99 kept cells per latent frame. This assumes the tron footage at ~48° × 27° plus the 2-cell margin on the 48×24 grid. Not measured.
- Text cross-attention and NAG (text tokens about 1k or fewer) and the audio stream (about 375 audio tokens) are under 1% of FLOPs, so they are left out.

| pass | tokens N | steps | FLOPs | attention share | measured s | effective TFLOPS |
|---|---|---|---|---|---|---|
| stage 1, 15 s job | 51,840 video + ~4,455 guide = 56,295 | 8 | 3.25e16 | 61% | 67.1 | 485 |
| stage 2, 15 s job | 68 × 68 × 45 = 208,080 | 2 | 7.98e16 | 85% | 149.0 | 535 |
| r15a stage 1 (5 s, 1088², dense guide; doc) | 36,992 | 8 | 1.69e16 | 51% | 33 | 512 |
| r15a stage 2 (5 s, 2176²; doc) | 73,984 | 2 | 1.28e16 | 68% | 22 | 580 |

The two-term model fits four measured points, with attention shares from 51% to 85%, at 485–580 effective TFLOPS. That is about 50% of the H100's 989 dense BF16 TFLOPS: FP8 linear layers plus BF16 cuDNN SDPA (`VROP_SDPA_CUDNN`). So the model can be trusted for the lever estimates below.

What follows from it:
- **Time per step:** stage 1 is 8.4 s per step, stage 2 is 74.5 s per step.
- **Stage 2 is quadratic in its tokens.** Its tokens are 3.7× stage 1's, so each of its steps costs 9× as much.
- **Attention is 79% of all diffusion FLOPs.** Levers that speed up only the linear layers (weight quantisation, a smaller FFN) are capped near 1.1× on stage 2 and 1.3× on stage 1 (Amdahl).
- **Frames:** attention is quadratic in clip length. A 5 s clip is about 6× cheaper than a 15 s one in stage 2, not 3×.
- **Resolution:** stage-2 attention goes with (width)⁴.

## 3. Q2: model-side levers, ranked

Times are for the 15 s job on one H100. Stage times come from the calibrated model at about 530 TFLOPS (E) unless marked M.

| # | lever | what changes | expected (E) | quality risk | training? |
|---|---|---|---|---|---|
| 0 | **One decode for both outputs** (glue, not ML) | `DecodePasteSave` writes the 3840² master and a 2048² preview from one decode | −40 to −55 s per job | none (same pixels) | no |
| 1 | **Stage 2 in 1 step** | sig2 `0.725, 0` (or `0.4219, 0`) | sca2 149 → ~75 s | medium: less detail, possible softness. The 2.5 model is distilled for 8 steps, and the 2-step refine is the official recipe | no |
| 2 | **Stage 2 at a lower resolution**, the source pasted at 3840² as today | r2e2 at 1792² (12.1 → 10 px/°) or 1536² (8.5 px/°) | 2 steps: 74 s / 43 s; 1 step: 37 s / 21 s | medium. The generated surround is already soft: round 20 found h1536's border 15% softer. The source keeps 21.3 px/° through the paste. h1792 was rejected for stage 1 (dark bar), not tested for stage 2 | no |
| 3 | **Windowed or sparse self-attention in stage 2** | (a) stage 2 in temporal windows of 16 latent frames, overlap 6 (the team's planned, never-run round-24 job): 4 windows; (b) a static local or radial mask (Radial Attention; sliding-tile style) | (a) 150 → ~96 s, and likely fits a 24 GB card (E: 5 s chunks of this size fit at a 20 GB cap, but the 15 s output decode was never reached there); (b) attention 2–4× faster → stage 2 86–54 s | low to medium. Stage 2 starts at sigma 0.725 from stage 1's layout, so long-range structure is already fixed; watch for flicker at window joins. Radial reports 1.9× at default length and 3.7× at 500 frames (V). SVG2 reports 1.89–2.3× end to end on H100, training-free (V) | no for (a) and a static mask; a LoRA fine-tune helps (b) |
| 4 | **FP8 attention on Hopper** | SageAttention2-8b or FA3/cuDNN FP8 in place of BF16 cuDNN SDPA (sage1 was 1.6× slower than cuDNN in the repo bench; sage2-8b was not tested) | attention kernel 1.3–1.5× → stage 1 67 → 51–56 s, stage 2 149 → 102–115 s | low to medium. The SageAttention2 authors call it lossless on video models and say FA3-fp8 degrades (V) | no |
| 5 | **Skip pole rows in stage 2** | token-drop latent rows above 60° latitude (noise_mask −1, as ICLoRAGuideSparsify does; check that LTXV drops main-latent tokens, not only guide tokens). They are already oversampled at least 2× horizontally by the equirect | stage 2 150 → ~74 s (2 steps) | medium: a softer floor and ceiling, and a band edge to feather | no |
| 6 | **Feature caching on stage 1** | reuse block outputs across the 4 near-identical sigmas (1.0 → 0.975), e.g. FirstBlockCache or MagCache-style | 2–3 of 8 steps skipped → stage 1 67 → 42–50 s | medium to high: the repo's 5-step stage 1 gave a dark frame. Caching does nothing for stage 2 (2 steps) | calibration only |
| 7 | **Step distillation of stage 1 to 4 steps** (rCM / DMD2-style) | needs the dev transformer, the LoRA and 360° data | stage 1 67 → ~31 s | medium. rCM reports 2–4 steps matching DMD2 on Wan 14B (V) | yes: multi-GPU-days, plus our own data |
| 8 | **12 fps periphery plus interpolation** | stages 1 and 2 on 177 frames (23 latent frames), the periphery interpolated ×2 (RIFE 4.x, or LTX-2.5's x2 latent temporal upscaler before stage 2), the source pasted at 24 fps | stage 1 67 → ~22 s, stage 2 150 → ~45 s | high: the surround must follow the source's camera motion. A 12 fps periphery against a 24 fps centre will tear at the seam on fast pans. RIFE 4K ×2 is about 15–30 fps on a 3090/4090 (V, forum numbers) | maybe the LoRA (trained at 24 fps) |
| 9 | **NVFP4 weights (Blackwell only)** | 21 GB → ~11–12 GB | only the linear layers: stage 2 ~1.1×, stage 1 ~1.3×. A VRAM lever, not a speed lever. NVIDIA's "up to 3×" is a marketing claim for a different mix (V). The H100 has no FP4 | low to medium | no (community LTX-2.5 NVFP4 checkpoints exist; ours needs the LoRA merged, then re-quantised) |
| 10 | **SageAttention3 FP4 attention (Blackwell)** | FP4 for both attention matmuls | up to ~5× over FA2 on a 5090 (V) | **high:** Attn-QAT reports a significant quality drop on Wan 14B (V) | no, or QAT |
| 11 | **Periphery-only / "keep the source, generate only the ring"** | drop the footage tokens | **No real gain.** The footage is about 5% of the 180° canvas (doc, tron), so attention saves under 10% | – | – |
| 12 | **A smaller backbone** (LTXV 0.9.8 2B / 13B distilled, the older LTX-Video family) | swap the transformer and VAE | attention cost scales with layers × width, not parameter count. A "13B" at the same 48 × 4096 saves almost nothing in attention; a 2B-class model saves about 3–4× (E) | large: world consistency over 15 s is the product, and these models use another latent space | yes: the IC-LoRA retrained from scratch |
| 13b | **A video SR model in place of stage 2** (FlashVSR, one step) | stage 1's 768² front, decoded, then 4× SR | FlashVSR's own figure is ~17 fps at 768×1408 on an A100 (V), ~18 Mpx/s. 353 frames at 2176² is 1.67 Gpx, so ~90 s on an A100 (maybe ~50–60 s on an H100, E). No cheaper than rows 1–2, and it would invent detail with no 360° prior | medium to high | no |
| 13 | **A deeper-compression VAE** (DC-VideoGen 64× spatial) | tokens ÷4, so attention ÷16 | DC-VideoGen reports up to 14.8× lower latency, ~10 H100-days to adapt Wan 14B (V) | high: a research bet | yes |

Already tried in the repo, not re-proposed:
- a 5-step stage 1 (dark frame);
- h1792 for stage 1 (dark bar, darker tron);
- `--fast autotune` (no gain, plus a crash);
- refine-details at 3840² (slower, loses on igreel);
- 5 s chunks (a hard cut every 5 s);
- the edge-colour guide fill (smear);
- sparse margin 0 or 1 (black).

## 4. Q3: minimal VRAM

Measured (doc, rounds 21–25):
- **Uncapped peak, 15 s in one pass:** 53.5 GiB for the 2K prompt, 57.3 GiB with the 4K output.
- **L40S 48 GB:** fits at 44 GiB, 2.5–2.9× slower than the H100. **RTX PRO 6000 96 GB:** 1.5–1.8× slower, but it has NVENC and FP4.
- **At a 20 GB cap (≈ a real 24 GB card):** 5 s chunks fit at 22 GiB. The 15 s one-pass stage 1 and s2b fit, but **stage 2 runs out of memory.** The cap under-reads the whole-GPU peak by 2–3 GiB.

What would make 15 s fit on 24 GB:
1. **Windowed stage 2** (lever 3a). Each window is about 74k tokens, the size of the 5 s chunk that already fits at 20 GB. Stage 1 stays in one pass, so there are no hard cuts. This is the one change that unlocks 24 GB cards.
2. **Block swap / weight streaming.** About 21 GB of weights per step over PCIe 4 at ~25 GB/s takes ~0.85 s, against 8.4 s (stage 1) and 74.5 s (stage 2) per step. That is under 10% slower even without overlap (E), because the job is compute-bound. Activations, not weights, set the peak. A stage-2 hidden state is 208k × 4096 × 2 B = 1.7 GB, and the FFN intermediate is several times that, so chunk the FFN over tokens.
3. **Smaller weights.** NVFP4 halves them on Blackwell. Dropping the unused audio stream (~5B params, E) saves VRAM but no compute.

Speed on smaller cards (E, compute-bound, against H100 BF16 tensor throughput):
- RTX 4090 / 5090: about 3–5× slower, so ~15–25 min per clip.
- L4: about 8×.

Cost per 15 s clip from `docs/vr-outpaint-inference-runpod.md` (M times × list prices): RunPod pod H100 $0.55, RTX PRO 6000 $0.50 (9% cheaper, ~11 min against ~7.5 min), L40S $0.37; RunPod Serverless $0.74 / $0.68 / $0.64; Vast.ai marketplace $0.19–0.39. Slower cards save on price per clip, not on wait. 24 GB cards have no measured price per clip.

## 5. Stacked estimate for the whole job (H100, $5.53/h)

| tier | stage 1 | s2b | stage 2 | outputs | other | total | $/clip |
|---|---|---|---|---|---|---|---|
| today (M) | 67 | 23 | 149 | 157 | ~20 | 416 | 0.64 |
| tier 0: one decode | 67 | 23 | 149 | ~105 | ~20 | ~365 | 0.56 |
| tier 1, no retrain: + FP8 attention, stage 2 at 1792² in 1 step (or 2176² windowed + 1 step), s2b at 1792² | ~52 | ~17 | ~30–50 | ~80–95 | ~15 | **~195–230** | **0.30–0.35** |
| tier 1 + stage-1 cache (2 steps skipped) | ~40 | ~17 | ~30–50 | ~80–95 | ~15 | ~180–215 | 0.28–0.33 |
| tier 2, training: stage 1 distilled to 4 steps, sparse-attention fine-tune, 12 fps periphery | ~15–20 | ~12 | ~15–25 | ~60–70 | ~10 | **~110–135** | **0.17–0.21** |

The outputs (decode at 2176², 1.67 Gpx a clip, plus the 3840² paste, 5.2 Gpx a clip) become the floor once diffusion shrinks. A lighter decoder for the preview, or decoding the master at 1792², is the next lever there. The CPU encoder is at most ~20 s of it (see §1).

Wall time with N-GPU sequence parallelism (E) ≈ the non-diffusion floor + diffusion / N. For tier 2 on 8 GPUs: ~75–90 s + ~40 s / 8 ≈ 80–95 s. That is not seconds-scale while the output path stays on one GPU.

## 6. Q4: three A/B experiments (no retraining; about 1 H100-day each)

All three run on the hybrid 1536 one-pass graph. Clips: tron and igreel, plus 2 new phone clips (one 9:16 vertical, one fast handheld pan). 3 seeds each. The baseline is run twice to measure the noise floor: repeats are ~30 dB PSNR apart, and Q gaps under 5 are ties.

- **A: glue plus a 1-step stage 2.** `DecodePasteSave` emits the 3840² master and the 2048² preview from one decode, and sig2 is `0.725, 0`. Arm A2 uses `0.4219, 0`. Expected: 416 → ~290 s.
- **B: windowed stage 2.** 16 latent frames, overlap 6, one shared noise for the whole clip, linear cross-fade in latent space. Run uncapped and at a 20 GB cap. Expected: stage 2 150 → ~96 s, and the first 15 s run that fits 24 GB. Arm B2 adds A's 1 step (~48 s).
- **C: a cheaper periphery.** Stage 2 at 1792² (C1), or at 2176² with the pole rows (|lat| > 60°) token-dropped (C2). The source is pasted at 3840² as today. Expected: stage 2 ~74 s (2 steps). A cheap add-on arm, D: FP8 attention (SageAttention2-8b) on the winning arm.

Gates (the repo's own, from round 16 on). A variant must pass these before any score counts:
- stills of all 4 sides and the full frame;
- per-side seam ΔE out to 300 px against the source's own change;
- black share of the scored views;
- generated-area sharpness (old 4K baseline = 100);
- warp, jitter and flicker with black excluded;
- for B, the jump ratio at window joins at or below the one-pass's 1.02–1.16.

Added metrics:
- **Periphery LPIPS and DISTS** against the baseline, in two bands (0–300 px off the source, and the far field). Pass if within 1.2× the baseline-vs-baseline repeat LPIPS.
- **VBench-style temporal flicker and motion smoothness** on the 5 flat 90° views.
- **A blind 2AFC in a Quest 3:** ≥5 raters × the 4 clips × 2 seeds. Pass if the variant is "same or better" in ≥45% of pairs with a CI that excludes clearly worse.

Decision: ship the fastest arm that passes the gates and the headset A/B.

## Sources (retrieved 2026-12-11)

- LTX-2 paper (14B video + 5B audio streams): https://arxiv.org/html/2601.03233
- LTX-2.3 distilled transformer config (48 layers, 32 × 128 heads, gated attention): https://huggingface.co/FastVideo/LTX-2.3-Distilled-Diffusers/blob/main/transformer/config.json
- LTX-2.5 model card (distilled 8 steps, temporal / spatial latent upscalers): https://huggingface.co/Lightricks/LTX-2.5
- LTX-2 x2 temporal upscaler: https://huggingface.co/Lightricks/LTX-2/blob/main/README.md
- NVFP4 for LTX in ComfyUI: https://blog.comfy.org/p/new-comfyui-optimizations-for-nvidia ; https://huggingface.co/Lightricks/LTX-2.5/discussions/16 ; https://huggingface.co/rockerBOO/ltx-2.5-nvfp4-convrot
- SageAttention2: https://arxiv.org/html/2411.10958v7
- SageAttention3: https://arxiv.org/html/2505.11594v3
- Attn-QAT (Sage3 quality drop): https://arxiv.org/pdf/2603.00040
- Radial Attention: https://arxiv.org/abs/2506.19852
- Sparse VideoGen2: https://arxiv.org/abs/2505.18875
- TurboDiffusion (rCM + SLA + W8A8, 100–200× on Wan, V): https://arxiv.org/abs/2512.16093v1
- rCM: https://arxiv.org/html/2510.08431v2
- MagCache: https://arxiv.org/html/2506.09045v1
- Diffusers cache docs (FirstBlockCache, TaylorSeer): https://huggingface.co/docs/diffusers/optimization/cache
- Region-Adaptive Sampling: https://arxiv.org/abs/2502.10389
- DC-VideoGen: https://arxiv.org/abs/2509.25182
- FlashVSR (one-step VSR, ~17 fps at 768×1408 on an A100, V): https://arxiv.org/html/2510.12747v1
- RIFE 4K throughput (forum / guide numbers, V): https://docs.clore.ai/guides/video-processing/rife-interpolation
- NVENC engine counts (L40S 3, RTX PRO 6000 4): https://developer.nvidia.com/video-encode-decode-support-matrix
- ComfyUI LTX block swap nodes: https://comfy.icu/extension/lovemachine100__ComfyUI-JITBlockSwap
