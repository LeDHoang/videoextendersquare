# Extend+ optimization plan (2026-12-11)

Goal from the founder: Extend+ (phone video to 180°/360°) in seconds, near-zero GPU cost, minimal VRAM, same quality.
This plan merges four research reports (ML, systems, GPU cost, product) and today's Modal measurements. Labels:
**measured** = from our runs; **estimate** = FLOP model or price arithmetic, not run yet; **paper** = the authors' figure.

## 0. The short answer

- **Full-quality 4K video diffusion of a 15 s clip in seconds is not possible in 2026 on any GPU budget we have.**
  Diffusion alone is ~1.1e17 FLOPs per clip (estimate); native 4K would be 25+ min on one H100. More GPUs per clip cut
  the diffusion part only: 8 GPUs still leave ~80–95 s of decode, paste and encode (estimate).
- **What is reachable:**

| Step | Wall time (H100, warm) | GPU cost per clip | Quality risk | Effort |
|---|---|---|---|---|
| Today (measured, Modal) | 416 s | $0.65 Modal / $0.51 RunPod pod | — | — |
| A1. Decode once (done, measured) | **341 s** (cold 377 s) | **~$0.52 Modal** | none: warm output byte-identical | done |
| A. + the other free fixes | ~325–335 s | ~$0.48 Modal | none | ~1 day |
| B. Fewer/cheaper stage-2 tokens, no retrain | ~180–230 s | ~$0.28–0.35 Modal | needs A/B | ~1–2 weeks |
| C. Own LoRA + step distillation (retrain) | ~110–135 s | ~$0.17–0.21 Modal | needs A/B | 1–2 months |
| Any of A–C on one always-on RTX PRO 6000 (community) | ×1.48 slower | fixed ~$1,234/month: ~$0.29 per clip only when full (~130–140 clips/day at today's speed); ~$0.41 at 100/day; worse than serverless below ~55/day | none | days |
| "Instant" tier (new, separate product) | ~10–30 s to headset | ~$0.02–0.10 | different look, untested | ~2 weeks prototype |

- **"Feels like seconds"** comes from the product, not the GPU: Instant preview on every upload, then a paid Extend+
  render in the background with a notification.

## 1. Blocker before any of this ships: the LoRA licence

`runai/job_merge.sh:3` says the 360-outpaint IC-LoRA licence is non-commercial (the founder report names it PolyForm
Noncommercial, and the same for the node packs). Selling Extend+ with it is not allowed as it stands.
- Now: email the author for commercial terms.
- Fallback: train our own outpaint LoRA on our own 360° video data. Step C needs that training anyway, so it removes
  the blocker and buys speed at once.
- Instant (section 5) avoids this LoRA. Its own models are reported Apache-2.0, but the 360-outpaint add-on's licence is
  unconfirmed: check it before building on it.

## 2. Where the 416 s goes (measured, Modal H100 warm, 353 frames)

| Node | What it is | Seconds |
|---|---|---|
| load, r2e, guide, nag, geo | load source, reference encode, guides | ~13 |
| `sca` | stage 1 sampler: 8 steps, 1536×768 canvas, ~56k tokens, 61% attention (estimate) | 67 |
| `s2b` | stage-2 bridge: decode, upscale to 2176², re-encode | 23 |
| `sca2` | stage 2 sampler: 2 steps (0.725, 0.4219, 0), 2176², ~208k tokens, 85% attention (estimate) | 149 |
| `out_comp2` (2K prompt) | `DecodePasteSave`: tiled VAE decode, composite, seam match, paste, save 2176² | 69 |
| `out_comp2` (4K prompt) | the **same decode and composite again**, then paste at 3840² + libx265 on CPU | 89 |

Attention is ~79% of diffusion FLOPs (estimate, matches 4 runs at 485–580 effective TFLOPS). Peak VRAM 53.5–57.3 GiB
uncapped, 44 GiB capped (measured on L40S).

## 3. Step A: free fixes (no quality change)

1. **Decode once, save both sizes. Done and measured 2026-12-11.** The 4K prompt reused the latents but ran
   `DecodePasteSave` again (`runai/build_runai.py:154`), so the full 2176² decode and composite ran twice. Now one
   prompt, `h1536s2_15s_both`: `DecodePasteSave` with `also_size=3840` decodes once and calls `save()` at 2176² and
   3840² (`runai/vrop_fast.py`, `worker/handler.py` `PROMPTS`). Modal H100, tron 15 s, 353 frames:

   | | Before | After |
   |---|---|---|
   | Warm wall | 419.7 s | **341.1 s** (−78.6 s, −19%) |
   | Cold wall | 456.1 s | **377.0 s** |
   | `out_comp2` total | 68.7 + 88.5 = 157.2 s | **86.4 s** |
   | Warm cost at $5.53/h | $0.64 | **$0.52** |

   The warm run's master and preview are byte-identical (md5) to the warm run before the change. Cold first jobs
   differed from warm ones before the change too, so they were not compared byte for byte.
2. **Idle window.** `scaledown_window=60` in `modal/vrop_modal.py` bills up to $0.09 after a lone job, more than a cold
   start ($0.055). Use 10–20 s while traffic is sparse.
3. **RAM request.** Measured ComfyUI peak (VmHWM): 61.2 GiB on the cold job, 73.8 GiB on the second job in the same
   container. 96 GiB → 80 GiB saves only ~$0.01 per clip; not worth the OOM risk until the peak is understood.
4. **x265 preset / prompt build at boot / no 1 s polling** (`worker/handler.py:104`, `:118-131`): −8 to −15 s
   (estimate).
5. Cold-start work already done today: 61 s → 36 s extra on a cold job (measured).

Not worth it: a split CPU encode pool (only ~25–33 s can leave the GPU, ~$0.02 per clip), batching 2 clips (GPU already
99% busy, 44 GiB each).

## 4. Step B: fewer stage-2 tokens or steps (no retrain, needs a quality A/B)

| Lever | Expected | Risk |
|---|---|---|
| Stage 2 in 1 step (`0.725, 0`) | `sca2` 149 → ~75 s | softer detail |
| Stage 2 at 1792² (source still pasted at 3840²) | 2 steps 74 s, 1 step 37 s | periphery softer |
| Stage 2 in windows of 16 latent frames, overlap 6 (planned, never run) | ~96 s; likely fits a 24 GB card | seams at window joins |
| FP8 attention (SageAttention2-8b, never tested here) | attention 1.3–1.5× (paper); stage 1 ~51–56 s | small |
| Drop pole rows from stage 2 | a few % | poles are rarely looked at |

Not worth it: NVFP4 weights (~1.1× speed, VRAM only), feature caching at 8/2 distilled steps (5-step stage 1 already
gave a dark frame), ring-only generation (<10%, the source is ~5% of the canvas), FlashVSR instead of stage 2 (~90 s on
A100, paper), smaller backbone (attention cost follows layers × width; needs a LoRA retrain), SageAttention3 FP4
(reported quality drop).

Minimal VRAM: weight block-swap costs ~0.85 s per step over PCIe (estimate), so weights can live in RAM. Activations set
the peak; windowed stage 2 is the lever that could bring a 15 s clip under 24 GB.

## 5. Instant tier (the "seconds" product)

- Per shot, outpaint 1 frame to a 2048×1024 180° panorama with FLUX.2 klein 4B (Apache-2.0) + a 360-outpaint add-on
  (tagged Apache-2.0; licence to confirm).
- The WebXR player composites the live source video on top, feathers the edge, and matches the panorama's light and
  colour per frame. No server video encode.
- ~10–30 s to headset, ~$0.02–0.10 per clip (estimate). Runs on every upload; "make it move" upsells to Extend+.
- Known weak spots: visible seam next to a still backdrop, walking camera (not just panning) breaks a still panorama,
  scene cuts need one panorama per shot, background people stay frozen.
- Peripheral-detail shortcuts only half hold: Quest 3 has no eye tracking and viewers spend ~50% of the time outside
  ±30° of centre. The repo's own headset tests found 4K refine clearly best. Cheap areas: top/bottom, the back half for
  360°, lighting.

## 6. Where to run it (prices read 2026-12-11)

Cost per clip at today's 416 s, scaled by our 12-06 benchmark (PRO 6000 1.48× slower, L40S 2.70× slower). GPU only,
except Modal, which includes its CPU and RAM charges (GPU only on Modal: ~$0.50):

| | H100 | RTX PRO 6000 |
|---|---|---|
| Modal | $0.65 | — |
| RunPod Serverless | $0.68 | $0.63 |
| RunPod pod secure / community | $0.51 / $0.31 | $0.46 / $0.29 |
| Vast median | $0.33 | $0.26 |

- One always-on PRO 6000 (RunPod community ~$1,234/month) beats RunPod Serverless above ~55–64 clips/day and tops out
  at ~130–140 clips/day at today's speed; step B roughly doubles that.
- Recommended shape: one always-on box for base load, overflow to serverless on the same GPU class (one fp8 bundle).
  The fp8 bundle is per GPU class, so a PRO 6000 bundle must be built.
- B200 shortens the wait (~4.5 min vs 7) but is not cheaper per clip at the 1.2–1.6× speed we found.
- Credits: RunPod new-customer credits do not apply (existing account); AWS Activate $1–5K self-funded, more via an
  accelerator; Google AI tier up to $350K; Modal "thousands", unpublished. "Near costless" lasts only as long as credits.

## 7. Money

- Today Extend+ is quoted at 100 credits: `core/models.py` `VIDEO_EXTEND_PLUS` price_usd 0.74 × `PRICE_MULTIPLIER`
  1.35 at $0.01 a credit. After Stripe's US card fee the packs net $0.0087–0.0091 a credit (`server/billing/stripe_service.py`
  packs, `pack_economics.py` fees), so 100 credits net ~$0.87–0.91, against a measured $0.65 (Modal warm) to
  ~$0.74–0.93 (serverless H100 incl. cold start, estimate). Margin is thin.
- Either raise the price (200 credits = price_usd ~1.48, nets ~$1.74–1.82), or reach ≤$0.40 per clip before launch:
  A + B on serverless, or A + B on a PRO 6000 box only once it runs above ~100 clips/day. A box alone at early volume
  does not get there (~$0.41 at 100/day, fixed cost).
- Never start a full Extend+ render speculatively before the user asks: at today's cost it cannot reach a 60% margin.
  Pre-warming the GPU on quote (~$0.06 if they leave) is fine.

## 8. Experiments, in order (each ~1 H100-day or less, ~$5–25 on a pod)

1. ~~A1 decode-once~~: done (section 3).
2. **B-arms** on tron, igreel and two new phone clips, 3 seeds each:
   - B1: A1 + stage 2 in 1 step.
   - B2: windowed stage 2, uncapped and at a 20 GB cap.
   - B3: stage 2 at 1792², or drop pole rows; FP8 attention as an add-on arm.
   Gate each arm on the repo's checks (four-side stills, per-side seam colour difference, black share, sharpness,
   frame-jump at window joins, Q gaps under 5 = tie), then periphery LPIPS/DISTS against a baseline-repeat noise floor,
   VBench-style flicker, and a blind A/B in a Quest 3.
3. **Instant prototype** on the 5 `marketing/inputdemovid` clips (≤$10 pod), Quest A/B against current Extend+ outputs.
4. **PRO 6000 bundle + always-on box** once A and the winning B arm are in.

## 9. Decisions for the founder

1. Email the LoRA author now, or start our own LoRA training plan.
2. Price: 200 credits now, or hold until cost ≤ $0.40.
3. Go on the B-arms (~$25 on a pod or Modal).
4. Go on the Instant prototype (≤$10).

## 10. What was checked

- **Checked in code by the lead (this session):** the double decode (`runai/build_runai.py:154` and `out2k`, both
  prompts decode with the same 512 px / 64-frame tiles; `_composite_` and `_seam_gain` work at the decode's own size,
  and `save()` does not modify its input, so one decode serves both sizes); stage 1 = 8 steps, stage 2 = 2 steps
  (`ltx25/build_prompts25.py:110`, `:139`); the LoRA licence comment (`runai/job_merge.sh:3`); the credit maths above.
- **Measured:** node times, cold/warm totals (Modal, today); VRAM 44 / 53.5–57.3 GiB and the PRO 6000 / L40S speed ratios
  (earlier RunPod runs, as recorded in the repo docs, not re-run).
- **Not checked by the lead:** every web price and credit-program figure, the model licences in section 5, paper
  speedups, the FLOP splits, the head-turn statistic, the 105 s cold-start estimate for other platforms.

The four team reports, with their source URLs: `docs/extend-plus-research/team_{ml,sys,cost,founder}.md`.

Sources: the four team reports, `runai/build_runai.py`, `runai/vrop_fast.py`,
`ltx25/build_prompts25.py:139`, `runai/job_merge.sh:3`, `modal/vrop_modal.py`, `docs/extend-plus-cold-start-plan.md`.
