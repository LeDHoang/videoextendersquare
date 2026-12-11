# ECHO Extend+: "seconds, near costless, keep quality" — founder / product-strategy view

Date: 2026-12-11. Research only. No paid jobs run, no repo files edited.
Labels: **[M]** = measured in the repo docs. **[E]** = my estimate, not measured. **[V]** = vendor claim.

## 0. Bottom line

- The ask as stated ("4K 180/360 video diffusion in seconds, near $0, same quality") cannot be met in 2026 with one GPU. Section 6 gives the numbers.
- The ask can be met for the *first impression*: an "Instant" tier that shows a 180° result in the headset about 10–30 s after upload, for about $0.02–0.10 per clip [E]. Full video diffusion (Extend+) then arrives minutes later as an upgrade.
- Single highest-leverage bet: **Instant = keyframe panorama from an Apache-licensed image model, plus the composite done live in the WebXR player.** Run it on every upload. This turns Extend+ into an upsell that the user has already previewed in the headset.
- Instant is a **hypothesis**, not a proven product. The repo's own headset reviews show that what looks fine on a flat screen can fail in the Quest. Gate it on a 2-week Quest A/B (section 7).
- Extend+ is under-priced. At 100 credits it earns ~$0.85–0.91 net against a $0.74–0.93 GPU cost [M, `credits-review-extend-plus.md`]. Move it to 200 credits and cut its cost to ≤$0.40 per clip.

## 1. Where the time and money go today (from repo docs)

H100 speed preset, 15 s clip, 4K output: **451 s** [M, `vr-outpaint-inference-runpod.md`].

| Part | H100 seconds | What it is |
|---|---|---|
| Stage 1 sampling, 1536² | 74 | diffusion |
| Stage 2 (`s2b` + `sca2`), 2176² | 27 + 159 | diffusion |
| Composite + 2K save | 72 | CPU composite + encode |
| 4K HEVC save (libx265) | 88 | CPU encode, upscale |
| Other (load, encode text, etc.) | ~31 | |

- About **160 s of the 451 s (35%) is not diffusion.** It is CPU composite plus libx264/libx265 encode.
- H100 has **no NVENC**. NVENC is an option only on L40S, PRO 6000 and 4090-class cards.
- The "4K" output is 2176² diffusion upscaled to 3840². It is not native 4K diffusion.
- Cost: $0.74 at $5.89/h serverless flex, $0.93 with a 2 min cold start [M]. Cold-start plan target: 25–40 s billed [E, `extend-plus-cold-start-plan.md`].
- The earliest useful pixel from the current graph is stage 1, ~75–110 s after the job starts on a warm worker [E from M]. So even a "progressive" preview from Extend+ comes in 1–2 min, **not seconds**.

## 2. Perception: what the headset lets us cut — and what it does not

Facts:
- Quest 3 shows ~25 px/°. 3840² over 180° = ~21 px/°. 2176² = ~12 px/°. 1536² = ~8.5 px/°.
- The source patch is small. On the tron clip GeoCalib places the footage at ~48°×28°, which is ~4% of the 180° canvas [M]. **The invented region is nearly the whole experience.**
- **Quest 3 has no eye tracking** (Quest Pro does). Gaze-contingent foveated *generation* is impossible on the target device. Any "foveation" must be **content-locked** (the centre sharp, the generated area cheap), not gaze-locked.
- People turn their heads. Fremerey et al., via the survey sources:
  - ~90% of viewing time is within ±30° of the equator.
  - Only ~50% of time is within ±30° of centre horizontally.
  - Vrtigo: 50% of viewers never look beyond 165°.
  
  Sources: https://arxiv.org/pdf/1905.03823 , https://medium.com/vrtigo-blog/do-people-view-all-360-f60b858059fe
- **Consequence:** about half the time the user looks *directly* at generated pixels. "Periphery is low acuity" holds only while the head points at the source.
- Repo evidence against cutting quality there:
  - `d` (3840² refine) looked like a modest gain on a flat screen but was "clearly the best" in the Quest [M].
  - fal outputs matched method A on metrics but looked far worse in the headset [M].

What the perception facts *do* allow:

1. **Poles are cheap.** In equirect, rows near top and bottom are oversampled ~1/cos(lat), and viewers rarely look there. The poles can be lower resolution or static (sky, ceiling, floor) with little visible loss. Saves pixels, not wall time, unless the generator works in cubemap or variable-res space.
2. **Back hemisphere (360°) is cheap.** For 360°, the back 180° is seen rarely (Vrtigo). Static or low-fps content there is defensible. 180° remains the right default product.
3. **Temporal: periphery at low fps or static is OK only if lighting tracks the source.**
   - The eye notices brightness and colour changes in the periphery far more than detail.
   - A static backdrop whose brightness and colour follow the source frame-by-frame reads as "alive" at ~zero cost. This matters for concerts, which are our demo content.
   - A static backdrop with constant lighting reads as a photo.
4. **"Instant preview then refine" is sound UX.** The risk is the preview's *quality*, not the idea.
5. **Keyframe pano + depth reprojection.**
   - This works when the camera rotates: track rotation, keep the panorama world-locked, move the source patch.
   - It breaks on camera translation (parallax) and at scene cuts (the panorama is wrong after a cut).
   - Cheap mitigation: one panorama per shot (detect cuts), and cross-fade.
6. **Stitch before you invent.**
   - Many phone clips pan. A classic mosaic of the clip's own frames gives *real* pixels over a wider field than one frame.
   - Outpaint only the rest. This is cheaper and more faithful than outpainting from one keyframe.

## 3. Model survey (2025–2026): what is usable for a commercial product

Licence column is the tag found on the page. "Governs" is what actually decides commercial use. Nothing here is legal advice. Read each LICENSE file before shipping.

### Image (Instant tier candidates)

| Model | What | Tag found | Governs / caveat | Fit |
|---|---|---|---|---|
| FLUX.2 [klein] 4B — https://huggingface.co/black-forest-labs/FLUX.2-klein-4B | 4B image gen/edit | Apache-2.0 | Apache-2.0 per BFL (https://bfl.ai/blog/flux2-klein-towards-interactive-visual-intelligence). 9B klein is **non-commercial** | Best base for Instant |
| nomadoor 360 ERP outpaint LoRA, 4B — https://huggingface.co/nomadoor/flux-2-klein-4B-360-erp-outpaint-lora | Place views on a 2:1 ERP canvas, outpaint to 360 | apache-2.0 | Needs the **base** (non-distilled) 4B, so BFL's "<0.5 s" [V] does **not** apply. 2048×1024. Seams "still difficult". Mostly realistic scenery | **Top candidate.** 180° use is out of its training set; test it |
| nomadoor 9B version — https://huggingface.co/nomadoor/flux-2-klein-9B-360-erp-outpaint-lora | same | flux-non-commercial-v2.1 | **Not commercial** | No |
| Qwen-Image-Edit-2511 — https://huggingface.co/Qwen/Qwen-Image-Edit-2511 ; Lightning 4-step LoRA https://huggingface.co/lightx2v/Qwen-Image-Edit-2511-Lightning | 20B edit, 4-step distill | Apache-2.0 (base) | Lightning LoRA licence not confirmed. 20B, so heavier than klein 4B | Backup |
| Qwen 360 Diffusion (ProGamerGov) — https://huggingface.co/ProGamerGov/qwen-360-diffusion | text-to-360 LoRA, 2048×1024 | MIT (citation metadata) | Text-to-pano, **not** outpaint from our frame | Weak fit |
| "360 Panorama Maker" for Qwen-Image Edit — https://civitai.com/models/2976898 | 1–3 photos to 360 ERP | not checked | CivitAI. Licence unknown | Check |
| DiT360 (Insta360, CVPR 2026) — https://github.com/Insta360-Research-Team/DiT360 | pano gen + mask in/outpaint, 1024×2048 | MIT (code and weights tag) | Weights are a **FLUX.1-dev fine-tune**, so the FLUX.1-dev non-commercial licence likely governs. ~37 GB VRAM | Not commercial without BFL licence |
| HunyuanWorld 1.0 — https://huggingface.co/tencent/HunyuanWorld-1 | text/image to pano/3D world | Tencent HunyuanWorld community licence | Excludes **EU, UK, South Korea**. Separate licence above **1M MAU** (https://cgworld.jp/flashnews/01-202508-HunyuanWorld.html). FLUX-based | Risky |
| LayerPano3D FLUX pano LoRA — https://huggingface.co/ysmikey/Layerpano3D-FLUX-Panorama-LoRA | FLUX.1-dev LoRA | not checked | FLUX.1-dev base, likely non-commercial | No |

### Video (Extend+ / Pro candidates)

| Model | What | Licence / status | Speed | Fit |
|---|---|---|---|---|
| **LTX-2.5 22B + 360 IC-LoRA (current)** | ref-video outpaint | LTX community licence: free under **$10M annual revenue** per https://ltx.io/model/license (threshold wording not confirmed in the licence text). **Burgstall IC-LoRA and node packs are PolyForm Noncommercial and need a commercial licence** (open, gates every paid tier) | 451 s on H100 for 15 s [M] | Keep. Fastest usable path found |
| Matrix-3D (Skywork) — https://github.com/SkyworkAI/Matrix-3D | image to pano video, Wan2.2-5B based | MIT code. Weights licence not stated | **~1 h for 720p on A800** [V] | Too slow |
| Imagine360 (NeurIPS 2025) — https://github.com/YS-IMTech/Imagine360 | perspective video to 360 | Apache-2.0, checkpoints released | Built on SD2.1 / AnimateDiff, low res | Quality below LTX |
| 360DVD — https://github.com/Akaneqwq/360DVD | text-to-360 video adapter | licence not found. AnimateDiff base | low res | No |
| Argus (ICCV 2025) — https://red-fairy.github.io/argus , code github.com/Red-Fairy/argus-code | perspective to 360 video | code licence not stated | not stated | Research only |
| VideoPanda (NVIDIA) — https://research.nvidia.com/labs/toronto-ai/VideoPanda | multi-view attention 360 video | no code or weights found | — | Research only |
| ViewPoint (NeurIPS 2025) — https://arxiv.org/abs/2506.23513 | pano video from perspective model | no code or licence found | — | Research only |
| 4K4DGen (ICLR 2025) — https://arxiv.org/abs/2406.13527 | animate a static pano, 4096×2048 | code and licence not confirmed | — | Idea source for "animate the Instant pano" |
| CubeComposer (CVPR 2026) — https://arxiv.org/abs/2603.04291 | perspective video to **native 4K 360**, cubemap autoregressive | no code or licence found | not reported | **Watch.** Closest to our product |
| 360Anything (ECCV 2026) — https://arxiv.org/abs/2601.16192 | image and video to 360, geometry-free | no code found (paper CC-BY) | — | Watch |
| MoVerse — https://arxiv.org/pdf/2606.13376 ; OmniRoam — https://arxiv.org/html/2603.30045v1 | streaming / real-time pano world models (MoVerse 8 FPS on a 4090 [V]) | not checked | real-time, low res | World models, not our task |

Verdict:
- **No published video model is a faster path to our quality than LTX-2.5 plus the 360 LoRA.**
- The speed win comes from product architecture (Instant tier, client composite), pipeline engineering, and price. It does not come from swapping models.
- Track CubeComposer and 360Anything for a code release.

Support models for Instant:
- Video Depth Anything **Small** is Apache-2.0. Base and Large are CC-BY-NC.
- GeoCalib (already used) estimates FOV.

## 4. Tiered product

| Tier | How | Output | Latency (user-visible) | Cost per 15 s clip | Price | GM target |
|---|---|---|---|---|---|---|
| **Instant** (free funnel, or 0–10 credits) | See below | Pano 4K WebP + original video; composite in the player. Optional server-baked mp4 for sharing | ~3–5 s low-res preview, ~10–30 s full pano [E] | **~$0.02–0.10** [E]. Upper end = 3 keyframes, serverless. Hosted fal "Image Apps Outpaint" bills ~$0.07 (10 credits) but is not ERP-aware | Free N/day, then 10 credits | n/a (CAC) |
| **Extend+** (current quality) | LTX-2.5 + 360 IC-LoRA, 1536² to 2176² to 4K save | 3840² HEVC video | Today 451 s + cold start. Optimised ~4–5 min warm [E]. 3×5 s parallel chunks ~1.5–2 min [E, continuity untested] | Today $0.74–0.93 [M]. Target ≤ $0.40 [E] | **200 credits ($2.00)** | ≥ 75% |
| **Pro** (later) | `d`: TiledFusion 3840² + refine-details IC-LoRA | native-detail 4K | 30–90 min | ~$4–6 per 15 s [E from M table] | $9.99–14.99 | 50–60% |

How Instant works:
1. Detect shots (cuts).
2. Stitch frames per shot.
3. Project to ERP with GeoCalib FOV.
4. Run klein 4B base + 360 ERP LoRA at 2048×1024, about 1 keyframe per shot.
5. Upscale the pano ×2 with fast SR.
6. **The WebXR player composites live:**
   - pano on the hemisphere;
   - source video as a curved patch with a shader feather;
   - per-frame tone and brightness match of the pano to the source edge;
   - world-locked camera-rotation track.

Pricing anchors:
- fal LTX-2.5 reframe at 1080p = $2.70 per 10 s.
- Luma Ray 3.2 reframe at 1080p = $4.86 [M, credits-review table].
- A 15 s immersive 4K 180° at $2.00 is cheap against those.

Instant latency arithmetic [E]:
- klein 4B base at 2 MP, ~28–50 steps: ~10–20 s on H100, ~2.5× that on L40S.
- A 1024×512 / 12-step preview: ~2–4 s.
- Text conditioning is a fixed prompt: precompute once, drop the text encoder from the hot path.
- No video encode on the server, because the player composites.
- 4K pano WebP ~2–4 MB.

Instant failure modes (must test):
- **Seam.** The box seam is already visible on bright clips with full video diffusion (`vr-outpaint-180-360-next-steps.md` "Known issue"). A static pano next to moving video will be at least as visible.
- **Camera translation.** It breaks a static pano (parallax).
- **Crowds and people.** In the periphery, frozen people look dead. Lighting sync helps; it does not fix this.
- **LoRA training set.** The nomadoor LoRA is trained on 2:1 360 realistic scenery. Use on a 180° crop, on concerts and on night scenes is untested.

Cheap animation options for Instant, ranked by cost:
1. Per-frame global light and colour match. ~0 cost, shader.
2. Subtle flow loop (sky, water, haze) from one optical-flow field. ~seconds.
3. "Animate the pano" with a small video model at low res, in the 4K4DGen style. Minutes, so this is no longer Instant.

## 5. UX that hides latency

What makes "feels like seconds" **true**:
1. **Speculative Instant on upload.** Run it for every flat clip at upload or trim. At ~$0.02–0.10 it can run unconditionally. The user opens the reel in the headset and it is already 180°.
2. **Client-side composite.** No server encode on the critical path. This turns Instant from "~1 min incl. encode/upload" into "~10–30 s".
3. **Progressive pano.** 1K pano in ~3–5 s, swap to 2K/4K in ~10–30 s [E].
4. **Extend+ as an in-headset upgrade.**
   - Show "Make it move — 2 credits, ready in ~5 min" on the Instant result.
   - Notify when done (web push / email / in-app badge on the Quest).
   - The user keeps watching other reels meanwhile.
5. **Pre-warm on quote.** Already in `extend-plus-cold-start-plan.md` step 5. Extend it: open the Extend+ sheet, warm a worker. The ~25–40 s billed cold start is then hidden behind price and trim time.

What does **not** make it feel like seconds:
- **Progressive Extend+ (stage-1 preview first).** The first frames come 1–2 min after start, not seconds.
- **Speculative full Extend+ on every upload.**
  - Break-even: cost per paid clip = C / p, where C = GPU cost and p = conversion from speculation to purchase.
  - At C = $0.40 and $1.75 net per $2.00 sale, keeping GM ≥ 60% (cost ≤ $0.70 per paid clip) needs p ≥ ~57%.
  - At today's C = $0.74 it would need p > 100%, so it can never reach 60% GM.
  - Do not do it. If at all, start stage 1 only when the user opens the Extend+ sheet, and cancel on exit. Billed waste is bounded by elapsed seconds.

## 6. What is not achievable (say it plainly)

- **True 4K 15 s video diffusion in < 10 s on one GPU in 2026: no.**
  - 3840² × 361 frames → latent 120×120×46 ≈ **662k tokens**, ~1.3M with the IC-LoRA reference.
  - Stage 2 at 2176² is ~213k tokens and takes ~159 s on H100 [M].
  - Attention grows ~n², so native 4K is ≥ ~10× that per pass: **~25+ min on one H100** [E].
  - LTX's own best real-time claim is a 10 s clip in 6.8 s on **2× GB200** at an unstated (sub-4K) resolution, and 23.7 s at 1080p via their API [V, https://runpod.io/blog/ltx-2-5-the-open-weights-world-model-built-for-speed-and-how-to-run-it-on-runpod].
- **Extend+ at current quality in < ~1.5 min wall:** not on one GPU. The diffusion floor is ~260 s on H100 [M]. Parallel 5 s chunks on 3 GPUs could reach ~1.5–2 min [E]. Chunk continuity is untested.
- **Gaze-foveated generation on Quest 3:** no eye tracking.
- **"Same quality" from Instant:** no. Instant is a static, lit backdrop. It is a preview or free tier, not Extend+ quality.

## 7. Unit economics and scale

Assumptions:
- Price $2.00 = 200 credits. Net after Stripe ≈ $1.70–1.82 (same fee profiles as `stripe-pricing-review.md`).
- Serverless H100 at $5.89/h, ~15% overhead for cold start and idle.
- Reserved or dedicated H100 at ~$2.2–2.5/h at **60% utilisation**, i.e. ~$3.7–4.2 per busy hour.
- Prices are not verified for 2026 reserved contracts. Ask RunPod sales.

Per clip:

| | GPU s / clip | $ / clip serverless | $ / clip reserved @60% | GM at $2.00 |
|---|---|---|---|---|
| Extend+ today | 451 [M] | $0.85 incl. overhead | $0.47–0.53 | 52% / 71% |
| Extend+ optimised (GPU composite, single save, cached text emb., NVENC on a card that has it or faster x265) | ~300 [E] | $0.56 | $0.31–0.35 | 69% / 81% |
| Extend+ 3×5 s chunks | ~180–200 total [E] | $0.35 | $0.19–0.23 | 81% / 89% |
| Instant (1–3 keyframes) | ~15–60 [E] | $0.02–0.10 | <$0.05 | free tier |

At 1k Extend+ clips/day:
- Today: 451 s → **~125 GPU-h/day**. That is ~5.2 GPUs busy on average, ~9 provisioned at 60% util, ~15 at a 3× evening peak.
- Serverless ≈ $740–850/day, ~$23–26k/mo. Revenue ≈ $1.7–1.8k/day.
- Optimised (~300 s): ~83 GPU-h/day. Reserved base for the average plus serverless for peaks ≈ $350–450/day.
- Instant on, say, 10k uploads/day at ~30 s each: ~83 GPU-h/day too, ~$150–500/day.
  - So Instant is **not** free at scale. Cap it: free N/day, smaller GPU, client composite.
  - Run it on L40S/4090-class cards, not H100.

At 10k Extend+ clips/day:
- Today: ~1,250 GPU-h/day ≈ 52 GPUs busy, ~90 provisioned at 60% util.
- Optimised: ~830 GPU-h/day ≈ 35 busy, ~58 provisioned. At ~$2.2/h reserved ≈ $3.1k/day vs ≈ $17–18k/day net revenue.
- At this scale also:
  - LTX licence: the free tier ends at $10M company revenue. ~$6M/yr from Extend+ alone at 10k/day × $1.75 net, so close.
  - Negotiate the Burgstall IC-LoRA terms per clip, or train our own LoRA.

Margin rule: price ≥ 5× GPU cost per clip. That covers Stripe (~10%), failed and refunded runs (~5–10%), free credits, storage and egress.

## 8. Roadmap

### Next 2 weeks
1. **Licence.** Email Burgstall Labs Oy for commercial terms on the IC-LoRA and both node packs. It gates Extend+ and Pro. Instant (klein 4B Apache + nomadoor 4B Apache) does **not** depend on it, which is a strategic plus.
2. **Instant prototype, offline.**
   - One pod; budget ≤ $10. Needs the user's go-ahead.
   - klein 4B base + nomadoor 4B LoRA on the 5 `marketing/inputdemovid/` clips: one keyframe per shot, 180° crop.
   - Player-side composite with a feather and per-frame light match in the WebXR player.
3. **Quest A/B (decides the bet).**
   - Instant vs c comp vs d comp on the same 5 clips. Founder + 3–5 users.
   - Kill criteria: Instant must be rated "acceptable preview" on ≥ 3/5 clips, and no one may prefer it over c comp. If it fails, drop Instant to a 2D thumbnail-only preview.
4. **Extend+ cheap wins.** Ship cold-start plan steps 1–4, then:
   - GPU composite;
   - keep only the final save;
   - cached text embeddings.

   Measure: target ≤ 300 s, ≤ $0.45 serverless.
5. **Price.** Extend+ at 200 credits before opening it beyond admins.

### Next 2 months
1. If the A/B passes, ship Instant as the default 180° view on upload: free N/day, progressive 1K to 4K pano, "Make it move" Extend+ upsell, completion notification.
2. Test Extend+ as 3×5 s chunks in parallel (3 GPUs) with overlap handover. Target 1.5–2 min wall, ≤ $0.35.
3. Train our own 180° ERP LoRAs:
   - for klein 4B (Instant);
   - for LTX-2.5 (Extend+), to remove the PolyForm dependency.

   Data licence must be clean. A training run is a few hundred $ of GPU [E].
4. Move base load to reserved GPUs once Extend+ passes ~300 clips/day. Keep serverless for peaks.
5. Re-check CubeComposer and 360Anything for code and licence releases. Native-4K cubemap generation could replace the 2176² to 4K upscale.
6. Pro tier (`d`) only after Extend+ demand is proven.

### Single highest-leverage bet
**Instant tier with the player-side composite.** It moves the first immersive result from ~8 min / $0.74–0.93 to ~10–30 s / ~$0.02–0.10. It needs no licence the team does not already have. It turns every upload into an Extend+ sales demo in the headset. It is a hypothesis until the Quest A/B passes.

## Sources (beyond those inline)
- Repo docs:
  - `docs/vr-outpaint-180-360-next-steps.md`
  - `.claude/worktrees/stripe-ready-pricing/docs/extend-plus-cold-start-plan.md`
  - `.claude/worktrees/stripe-ready-pricing/docs/credits-review-extend-plus.md`
  - `.claude/worktrees/stripe-ready-pricing/docs/stripe-pricing-review.md`
  - `.claude/worktrees/stripe-ready-pricing/docs/extend-plus-gpu-inference.md`
  - `.claude/worktrees/vr-outpaint-inference/docs/vr-outpaint-inference-runpod.md`
- FLUX.2 klein licence: https://venturebeat.com/technology/black-forest-labs-launches-open-source-flux-2-klein-to-generate-ai-images-in
- Video Depth Anything licences: https://gitee.com/chen-chaos/Video-Depth-Anything_iw3
- HY-WorldPlay licence: https://cgworld.jp/flashnews/01-202601-HYWorld15.html
- RunPod serverless pricing page (conflicting numbers seen; repo uses $5.89/h H100): https://www.runpod.io/serverless/gpu-pricing
