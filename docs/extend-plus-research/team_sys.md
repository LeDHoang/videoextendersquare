# Extend+ render pipeline: systems / infra review

Scope: code reading and existing logs only. Nothing was run. Code root:
`.claude/worktrees/stripe-ready-pricing/scripts/vr-outpaint/` (paths below are relative to it).
Trace evidence: `.claude/worktrees/vr-outpaint-inference/runpod_results/h100/logs/onepass/` (RunPod H100 SXM, 361-frame
tron clip, 2026-12-06; `*.vram.csv` = nvidia-smi memory + GPU utilisation at 1 Hz, `onepass.comfy.log` = per-node times).
The Modal run (353 frames) has near-identical node times (out_comp2 68.7 / 88.5 s vs 71.8 / 87.8 s on RunPod), so the
RunPod trace is used to split the output node. That split is inferred, not measured inside the node.

Prices used (modal.com/pricing, read 2026-12-11): H100 $0.001192/s, physical core (2 vCPU) $0.0000131/s,
memory $0.00000222/GiB-s, billed on the HIGHER of request and actual use. The worker requests cpu=10, memory=98304 MiB
(`modal/vrop_modal.py:175`), so one container-second costs 0.001192 + 0.000131 + 0.000213 = **$0.001536/s all-in**.
The measured warm job (416 s) costs about **$0.64** (GPU $0.50, CPU $0.054, RAM $0.089). Other Modal GPUs:
L4 $0.000206/s, A10 $0.000275/s, L40S $0.000553/s, RTX PRO 6000 $0.000942/s, H200 $0.001386/s, B200 $0.002081/s.

## Bottom line

- The biggest systems lever is a plain bug-level waste: **the second prompt re-runs the whole VAE decode**. About 60 s
  of the 157 s "non-diffusion" time is a duplicate. Fix: one node that decodes once and saves both sizes. About
  -60 s and -$0.09 per clip, under a day, checkable bit-for-bit.
- The rest of the 157 s is mostly GPU-saturated VAE decode, not CPU work. **Only about 25-33 s (the paste plus the
  CPU encoder tail) can move off the GPU.** A split pipeline to a CPU or L4/L40S container saves little money: the
  decode costs the same on an L40S as on the H100, and it cannot run on a CPU.
- Second-biggest lever needs no code: `scaledown_window=60` (`modal/vrop_modal.py:176`) bills up to 60 s idle after
  each job, about $0.09 per isolated job, more than a cold start costs ($0.055).
- **Seconds-scale is not reachable with systems work.** The two samplers (sca 67 s + sca2 149 s = 216 s) are the floor
  on one H100. With all systems levers the render lands near 320-350 s. Going lower needs model-side changes (fewer
  stage-2 tokens or steps, faster/sparse attention) or multi-GPU sequence parallelism (cuts latency, not cost).
- Realistic warm cost after the cheap levers: about **$0.45-0.50 per clip** on Modal (from $0.64).

## Q1. What out_comp2 does, and what is GPU vs CPU

`out_comp2` is `DecodePasteSave` (built by `runai/build_runai.py:90-91`, class at `runai/vrop_fast.py:649-680`).
In order:

1. **VAE decode** of the stage-2 latent at 2176², tiles 512 px / 64 frames / overlap 16 (`vrop_fast.py:663`, `_decode`
   at `vrop_fast.py:396-406`, tile settings from `build_runai.py:154`). GPU, output kept on the GPU in fp32:
   353 x 2176² x 3 x 4 B = about 20 GB.
2. **Seam-match raw copy**: area downscale of the decode to 480² (`vrop_fast.py:670-673`). GPU, small.
3. **Composite** in place (`_composite_`, `vrop_fast.py:332-393`): a whole-clip tone_match pass (fp64 sums), a
   whole-clip tone_equalize mean, then the feathered blend with the source re-projected per chunk. GPU.
4. **Save** (`SourcePasteSave.save`, `vrop_fast.py:539-608`):
   - seam gain at 480² (`_seam_gain`, `vrop_fast.py:497-537`), cv2 masks on the CPU, the rest on the GPU, smoothed
     over 25 / 9 frames (whole-clip);
   - per 8-frame chunk: the source projected at 2176² and at the output size, bicubic upscale of the composite, detail
     add, seam gain, BT.709 yuv420p conversion on the GPU (`_yuv420`, `vrop_fast.py:291-297`), copy to the CPU
     (`vrop_fast.py:585-596`);
   - a writer thread with a 2-chunk queue pipes the frames to ffmpeg (`vrop_fast.py:554-574`): libx264 veryfast
     16 threads at 2176², libx265 preset fast pools=16 at 3840² (no NVENC on the H100; `_video_codec`,
     `vrop_fast.py:304-318`). **This encode is the only CPU-bound part.** The 2-chunk queue means the GPU loop stalls
     whenever the encoder is slower than the paste.

There is no equirect remap of the latent here beyond the source re-projection; the output is already 180° equirect.

Split from the 1 Hz trace (`h1536s2_15s_2k.vram.csv` rows 291-363, `h1536s2_15s.vram.csv`):

| prompt | out_comp2 | GPU 89-99 % busy (decode + composite + start of paste) | low-utilisation tail (paste waiting on encoder + ffmpeg flush) |
|---|---|---|---|
| 1 (2176², x264) | 71.8 s | about 63 s | about 8 s (util 28-67 %) |
| 2 (3840², x265) | 87.8 s | about 62 s | about 25 s (util 0-60 %, mostly < 15 %) |

So of the 157 s (Modal), about 124 s is GPU-saturated decode/composite, and half of that (prompt 2's) is a repeat.
About 33 s is encoder-bound tail where the H100 is billed but mostly idle.

Also non-diffusion: `s2b` (23.2 s), `Stage2Bridge` (`vrop_fast.py:627-646`): decode of the cropped stage-1 latent
(768²), bicubic upscale to 2176², composite, VAE encode at 2176². GPU-bound and on the critical path between the two
samplers, so it cannot move or overlap. Total non-diffusion is about 180 s, not 157 s.

What can move off the GPU: only the encode tail (about 33 s today, about 25 s after the dedup below). The decode
cannot go to a CPU (a GPU at 99 % for 60 s would be tens of minutes on 10 cores).

**Step 0 (cheap, recommended before any change):** add timing logs inside `decode_save` / `save` (decode, composite,
seam gain, paste loop, ffmpeg wait) and run one clip. This turns the inferred split above into a measured one.

## Q2. Split pipeline (GPU does diffusion only; decode/compose/encode elsewhere)

Facts that decide it:
- The stage-2 latent is small: 128 ch x 45 x 68 x 68 bf16 = about 53 MB. Shipping it is cheap.
- The decode is the expensive part, and it is compute-bound. Measured `out_comp2` on the L40S is 162.2 s vs 71.8 s on
  the H100 (`docs/vr-outpaint-inference-runpod.md:34`). At Modal prices: L40S 162.2 x 0.000553 = $0.090, H100
  71.8 x 0.001192 = $0.086. **A wash.** L4 / A10 decode speed is not measured; with roughly 1/8 of the H100's tensor
  throughput they would be slower and likely no cheaper. hevc_nvenc is untested in this repo (`vrop_fast.py:307`,
  `docs/vr-outpaint-inference-runpod.md:74`).
- Streaming does not overlap with generation: the latents exist only when `sca2` ends. Within one clip only the encode
  can overlap the decode, and it already does (the writer thread). Chunked early output is also blocked by whole-clip
  statistics: tone_match / tone_equalize (`vrop_fast.py:351-388`) and the 25-frame seam smoothing
  (`vrop_fast.py:536-537`). Changing them to streaming windows changes the picture.
- Moving only the encode out: the GPU container must hand over raw frames, 3840² yuv420p = 22 MB/frame, about 7.8 GB
  per clip (plus about 2.5 GB at 2176²). At Volume v2's "up to 2.5 GB/s" that is at least 4 s of GPU-container time,
  then about $0.01 of CPU encode in a CPU container. Net saving about 20 s of H100, **about $0.02-0.03 per clip**, plus a
  second cold-start pool, a second idle window and more latency.

Verdict: a split buys H100 capacity (the next clip can start sooner), not cost per clip. Do not build it now.

Cheaper ways to get the same overlap:
- **A (recommended after the dedup):** in-container overlap. The save node hands frames to ffmpeg and returns; the
  handler waits for the files before mux/upload while the next job's prompt runs. Add `@modal.concurrent(max_inputs=2)`
  on the class so a second job can enter. Saves the ~25 s tail **only under back-to-back load**: about $0.038 per clip.
  Needs RAM or local-disk buffering of up to ~10 GB raw frames, or ffmpeg fed from a file. Effort 2-3 days, risk
  medium (two jobs share CPU/RAM; error and preemption handling).
- **B (hours):** a faster x265 preset (`faster` / `veryfast`) or 2 parallel x265 segment encodes then concat. Cuts the
  tail maybe 8-12 s (estimate), about $0.012-0.018. Risk: bitrate / quality at the same crf; recheck headset decode.

## Q3. Is the 2-prompt structure wasteful?

What prompt 2 redoes (evidence: `onepass.comfy.log` lines 132-135 show only `out_comp2` executing in prompt 2):
- NOT redone: text encode (cached on disk, `CachedTextEncode`, `vrop_fast.py:704-742`), model loads, stage 1, s2b,
  stage 2. ComfyUI's cache keeps them because the two prompts differ only in out_comp2's size and prefix
  (`build_runai.py:143-146, 174-175`).
- Redone: **the whole DecodePasteSave**: the 2176² VAE decode, the composite and the seam gain, identical inputs,
  about 60 s of H100 at 99 %.
- Also redone on the CPU: the preview is re-encoded from the 2176² H.264 file (lanczos to 2048², x264 crf 18;
  `worker/media.py:69-72`), a second generation loss.
- Minor per-job overhead: `build_runai.py` runs as a subprocess per job and itself runs `build_prompts25.py` as
  another subprocess and writes 8 graphs (`worker/handler.py:104`, `runai/build_runai.py:29, 177-180`): about 1 s
  (estimate). The handler polls `/history` every 1 s per prompt (`worker/handler.py:118-131`): about 0.5 s lost per
  prompt on average.

Single graph emitting both outputs: yes, straightforward. A `DecodePasteSave` variant (or a `sizes` input) that runs
steps 1-3 once, computes `_seam_gain` once (it is resolution-independent: fixed 480² and 3840-based falloffs,
`vrop_fast.py:508`), then runs the paste loop once per chunk for 2176² and 3840², feeding two ffmpeg pipes.
`save()` does not mutate `composited` (it upscales into new tensors, `vrop_fast.py:592`), so reusing it is safe.
Changes: `vrop_fast.py` (new node or input), `build_runai.py` (one prompt), `handler.py:22, 110-139` (one prompt,
expect 2 output files). Outputs should be bit-identical to today's (same seeds, same ops), which makes it easy to
verify. Peak VRAM about the same (one extra 8-frame 2176² chunk). Optionally emit the 2048² preview directly from the
same loop and drop `encode_preview`'s decode/re-encode (saves ~2-3 s CPU; changes the preview's pixels, so A/B it).

## Q4. VRAM / RAM / CPU

VRAM (measured, `docs/vr-outpaint-inference-runpod.md:37`, `docs/vr-outpaint-180-360-next-steps.md:795-814`):
- H100 75.9 / 78.5 GiB peak, but that is ComfyUI keeping weights resident on a big card, not need.
- The same 15 s one-pass graph fits an L40S at **44.1 GiB whole-GPU peak**. So the floor is a 48 GB card.
- A 20 GB cap (24 GB card) runs out of memory in stage 2 for the 15 s one-pass. 24 GB needs stage 2 in overlapping
  latent windows, which is designed but not built (`docs/vr-outpaint-180-360-next-steps.md`, round 24 "Not run").
- VAE tiled decode is already on (512 px / 64 frames, round 22). Further VRAM cut available if ever needed: decode
  into bf16 or straight into the composite instead of a 20 GB fp32 buffer (`vrop_fast.py:400-404`). Not needed on H100.
- Weight streaming to a 24 GB card: 21 GB fp8 weights re-streamed every forward pass (10 passes) plus 208k-token
  activations; even if it fit, L4/A10 compute is far slower.

Smaller GPUs do not save money on Modal (GPU-only cost per speed 4K clip, times from
`docs/vr-outpaint-inference-runpod.md:40`): H100 451 s x 0.001192 = **$0.54**, PRO 6000 667 s x 0.000942 = $0.63,
L40S 1218 s x 0.000553 = $0.67. The H100 is the cheapest per clip. B200 ($0.002081/s, 1.75x the H100 price) pays off
only if it is at least 1.75x faster; unmeasured, worth one test for latency. `gpu="H100!"` pins H100; plain "H100"
may land on an H200 at H100 price but the fp8 bundle is built per GPU model (`modal/vrop_modal.py:20, 175`).

RAM (request 96 GiB = $0.089 per 416 s clip, the second-largest line item):
- Measured process peaks elsewhere: 63.8 GB VmHWM on RunPod H100, 39 GB on runai, for the speed prompts. Modal's own
  usage with the stubbed text encoder is **not measured**. `_prefetch` reads the whole bundle into the page cache
  (`modal/vrop_modal.py:96-120`), which may count as container memory.
- Modal bills max(request, use). Lowering the request costs nothing if use is higher, and saves the gap if use is
  lower. Each 16 GiB of request is about $0.015 per clip. Measure the container's peak on one run, then set the request
  just under it. Expected **$0.03-0.045 per clip** if real use is 40-55 GiB. Check that an int `memory=` is a request,
  not a hard limit, on Modal before cutting.

CPU (request 10 physical cores = 20 vCPU = $0.054 per clip):
- Each core is about $0.0055 per clip. Most of the job (diffusion, decode) uses few cores (load average 4-8 on the
  20 vCPU RunPod host, `.ram.csv`). The encoders want many cores for about 25-33 s.
- Break-even: 1 H100-second = 91 core-seconds. Dropping from 10 to 6 cores saves $0.022 per clip, but is lost if the
  x265 tail grows by more than about 18 s. Do not cut cores while the encode runs inside the GPU container; it is a
  wash at best. If Modal lets a container burst above its CPU request and bills use, a low request (4) with burst
  would get both; verify on Modal's docs first.

## Q5. Throughput tricks

- **Batch 2 clips per GPU: reject.** The GPU is at 89-99 % through sca, sca2 and the decode; batching gains a few
  % at most, doubles latency, and the per-clip floor is 44 GiB, so two clips plus shared weights is tight on 80 GB.
- **torch.compile / CUDA graphs: unmeasured, no number claimed.** At 208k tokens a stage-2 step is about 75 s, so
  launch overhead is negligible; CUDA graphs buy nothing. Compile could fuse norm / RoPE / gating / NAG elementwise
  ops. Risks: the frame count varies per clip (up to 45 latent lengths) so shapes must be dynamic or bucketed; compile
  time at cold start (the inductor cache dir is baked, `modal/vrop_modal.py:91`); ComfyUI model patching. Profile one
  sca2 step with torch.profiler first to see the attention share. Effort 3-5 days.
- **Attention is the real sampler lever (model-side, noted for the ML team):** stage 1 is about 56k tokens at
  9.2 s/step; stage 2 about 208k tokens at about 75-79 s/step: 8.6x the time for 3.7x the tokens, so stage 2 is
  dominated by quadratic attention. cuDNN SDPA is already first (`vrop_fast.py:248-252`). FP8 attention (FA3-fp8,
  SageAttention2) or windowed/sparse attention in the refine stage, fewer stage-2 tokens or 1 stage-2 step are the
  only routes toward much lower times. All need quality A/B.
- **Pinned memory: low value.** Weights stay in VRAM when warm. Remaining host-device traffic is a few GB per clip
  (`vrop_fast.py:446-447, 423, 586`): about 1-2 s at most.
- **Overlap download/normalise with boot:** warm, normalise is 0.8 s, nothing to gain. Cold, move the first-job VRAM
  load (~15 s) into `@modal.enter` with a load-only warm-up prompt (already planned in
  `docs/extend-plus-cold-start-plan.md`); it shortens user wait, not billed time. GPU memory snapshots (Modal alpha)
  could remove ComfyUI boot (14.7 s) + VRAM load, but ComfyUI is a subprocess with an HTTP server: untested.
- **Idle window:** `scaledown_window=60` (`modal/vrop_modal.py:176`) costs 60 x $0.001536 = $0.092 after the last job
  of each burst, vs $0.055 for a cold start. With sparse traffic set it to about 10-20 s; with steady traffic keep it.
  Verify on Modal's bill that idle time in the window is charged.
- Precompute the prompt template once at boot instead of the per-job `build_runai.py` subprocess, and wait on the
  ComfyUI websocket instead of 1 s polling: about 1-2 s per clip together.

## Levers, ranked

$ per clip at Modal all-in $0.001536/s unless noted. Seconds are H100 container seconds.

| # | lever | seconds saved | $ per clip | effort | risk |
|---|---|---|---|---|---|
| 0 | timing logs inside `decode_save` (measure the split) | 0 | 0 | 0.5 day + 1 run | none |
| 1 | one prompt, decode once, save 2176² + 3840² (`vrop_fast.py:649-680`, `build_runai.py:174-175`, `handler.py:22,110-139`) | about 60 | about 0.09 | 0.5-1 day | low; outputs should match bit-for-bit |
| 2 | `scaledown_window` 60 to 10-20 s (`vrop_modal.py:176`) | up to 40-50 idle s per isolated job | 0.06-0.08 per isolated job | minutes | more cold starts (+36 s wait, $0.055) when gaps exceed the window |
| 3 | memory request down to measured use (`vrop_modal.py:175`) | 0 | 0.03-0.045 (if use is 40-55 GiB) | 0.5 day incl. measure | low if the request is not a hard limit |
| 4 | async encode + `@modal.concurrent(max_inputs=2)` | about 25 under back-to-back load | about 0.038 | 2-3 days | medium |
| 5 | faster x265 preset / parallel segment encode (`vrop_fast.py:317`) | about 8-12 (estimate) | 0.012-0.018 | hours | quality / bitrate |
| 6 | template at boot + websocket wait (`handler.py:104, 118-131`) | about 1-2 | about 0.002 | hours | low |
| 7 | torch.compile on the transformer | unmeasured | unmeasured | 3-5 days | recompiles, cold start |
| 8 | split decode/encode to L40S / L4 / CPU container | about 20 net of H100 time | about 0.02-0.03, or a loss | 1-2 weeks | high; second pool and idle window |
| 9 | smaller GPU (L40S, PRO 6000, L4, A10) | negative | negative on Modal | - | - |
| 10 | batch 2 clips per GPU | about 0 | about 0 | days | VRAM, latency |

With 1 + 3 + 5 + 6 (and 2 for sparse traffic): render about 410 s to about 340 s, warm cost about $0.64 to about
$0.47-0.50 per clip. With 4 under load: about $0.45. Below about 300 s needs the model-side changes above.

## Not checked

- No run was made; every per-step split inside out_comp2 comes from 1 Hz utilisation, not in-node timers.
- Modal-specific RAM use, Modal idle-window billing, Modal CPU burst behaviour, hevc_nvenc speed and output, L4 / A10 /
  B200 speed: all unmeasured.
