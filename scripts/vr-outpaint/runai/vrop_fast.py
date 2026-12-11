"""The nodes and patches of the fast VR outpaint baseline on runai (build_runai.py builds its graphs).

RectilinearToEquirectGPU: the stock projection (runs on image.device, the CPU
after video load) on the GPU in frame chunks, letterbox detected once on frame 0
as the stock node does. Returns on the CPU.

ICLoRAGuideSparsify: noise_mask -1 on the IC-LoRA guide frames' latent cells more
than margin_cells from the footage (the guide is black there). LTXV drops the
tokens with a negative mask before the transformer (as the stock guide's
latent_downscale_factor dilation does) and LTXVCropGuides still crops all guide
frames, so stage 1 attends over fewer tokens. A partly dropped guide frame makes
the timesteps per token (has_spatial_mask) instead of per frame.

SourcePasteSave (DecodePasteSave's base, not registered): the final composite upscaled on the GPU (bicubic) to
equirect_width², plus the source detail it lacks there (the source re-projected at
equirect_width² minus the upscaled source at the composite's resolution), weighted
by the composite's feathered mask (paste_feather_px = the composite's feather_px).
That is the composite's own blend with the source at equirect_width²: the seam is
unchanged and the source keeps more of its resolution than at 2176². In frame
chunks, converted to yuv420p (BT.709, TV range) on the GPU and piped into libx264
(-preset veryfast; HEVC above 4096 x 2304, see _video_codec): ffmpeg's own RGB conversion took 6-14 CPU
cores per encode and stalled on a busy host. No full float video is built on the CPU.
seam_match (default on): the outpaint is multiplied by a per-channel gain that
matches its colour to the source along the footage border, per frame (the stock
tone_match is one gain for the whole clip, so the surround drifts darker / brighter
than the source over the clip). Given the raw render (the optional generated input;
DecodePasteSave passes its decode), the gain keeps the render's own step across the
border: a real content edge there is not matched away (it clipped to a white rim).
See SourcePasteSave._seam_gain.

Stage2Bridge: VAEDecodeTiled -> ImageScale (bicubic: lanczos is CPU only) to
equirect_width² -> EquirectSourceComposite with the source projected as
RectilinearToEquirect does -> VAEEncodeTiled, in one node. DecodePasteSave:
VAEDecodeTiled -> EquirectSourceComposite (at the decode's size, feather_px =
paste_feather_px) -> SourcePasteSave. Same output as the node chains (wrap_w off), but the 2176²
videos stay on the GPU (~7 GB each at 121 frames) instead of crossing to the CPU
and being cached there between nodes: the composite runs in place, with the
source projected per chunk. A video with no room next to a step's working set
moves to the CPU, the step then streams it through the GPU in chunks (logged).
also_size > 0: DecodePasteSave also saves the same composite at also_size² (also_prefix): the decode, composite and
seam gain do not depend on the save size, so the second save is the output of a second DecodePasteSave at that size.
The decodes and encodes are the stock tiled ones with the VAE's output_device (the
CPU) switched to the GPU for the call, so the tile blend runs there (the LTX-2.5
diffusion VAE does not own its tiling). The encode's memory estimate is per tile
(stock: whole video), so it no longer evicts the sampler model before stage 2.

LatentCropW: the latent's columns x0..x0 + width - 1 (and its noise mask's). The hybrid baselines crop the front 180°
of the 360° stage-1 latent with it (build_runai.py's hybrid).

CachedTextEncode: CLIPTextEncode with its conditioning cached on disk (VROP_TE_CACHE, default <user dir>/vrop_te_cache),
keyed on the ComfyUI version, the CLIPLoader's inputs, the text encoder file's size / mtime and the text. On a hit the
clip input is never evaluated (lazy), so the text encoder never loads: about half the RAM peak (round 18).

VROP_VRAM_CAP_GB=N caps this process's CUDA allocations at N GB (hard OOM above),
to emulate a smaller card. Pair it with --reserve-vram so ComfyUI plans for N GB.

VROP_NODE_TIMES=1 logs "VROP_NODE <id> <seconds>" after each executed node.

--enable-triton-backend: comfy_kitchen.rms_rope_ (the LTX-2.5 VAE decoder's q/k
norm + RoPE) is called on token slices of 65535, the triton kernel's grid limit.
comfy_kitchen.na3d on runs along T of up to 2^31 elements (its offsets are int32):
VAE tiles above 1024 px (stage 5 at tile/4, 256 channels, 121 frames) no longer
decode to garbage.
VROP_NA3D_TILE=1 (with --enable-triton-backend): na3d is _na3d_tile_kernel, a program per 4x4x4 box of queries against the union of
their windows, swept 2 frames x 1 row of keys per step (stock: 16 queries along a row per program, each re-reading its
window from L2, 18 TFLOPS). On the H100 at the decoder's shapes (bench/na3d_bench.py): stage 5 ([11, 11, 11],
121 x 192² x 4 heads at a 768 px tile) 49 vs 330 ms per call, 6.7-7.0x also at 144² and at odd sizes; stages 1-4
([3, 5, 5], [3, 7, 7]) 3.4-4.6x; the stock kernel's error against an fp32 reference. Int64 offsets: no runs along T.

VROP_SDPA_CUDNN=1 (with VROP_ATTN= in the runner, i.e. without --use-sage-attention):
cuDNN first in ComfyUI's SDPA backend priority (stock: flash first). On the H100
it is 1.6x faster than flash and sage1 at the stage-2 shapes (bench/bench_attn.py).

The LTX-2.5 video VAE's encode estimate is capped at 8 GB. Stock is 80 B per pixel
and frame, 21 GB for the stage-1 guide (121 x 1088²), but the encoder runs frame
chunks: it peaks at 4.7 GB there, 6.2 GB at most measured from 544² to 1536². On a
24 GB card the stock estimate unloads all of LTXAV for the guide, and the sampling
after it re-initialises the model (~75 s per clip); now it is partly offloaded.

SIGUSR1 dumps all Python stacks to stderr (the runner sends it on timeout).
"""
import contextlib
import faulthandler
import hashlib
import json
import logging
import os
import queue
import signal
import subprocess
import sys
import tempfile
import threading
import time
import numpy as np
import torch
import torch.nn.functional as F
import comfy.model_management as mm
import comfy.utils

faulthandler.register(signal.SIGUSR1, all_threads=True)

if os.environ.get("VROP_VRAM_CAP_GB"):
    _total = torch.cuda.get_device_properties(0).total_memory
    torch.cuda.set_per_process_memory_fraction(min(1.0, float(os.environ["VROP_VRAM_CAP_GB"]) * 1024 ** 3 / _total))

if os.environ.get("VROP_NODE_TIMES"):
    import execution
    _get_output_data = execution.get_output_data

    async def _timed_get_output_data(prompt_id, unique_id, *args, **kwargs):
        t = time.time()
        out = await _get_output_data(prompt_id, unique_id, *args, **kwargs)
        torch.cuda.synchronize()
        logging.info("VROP_NODE %s %.1f", unique_id, time.time() - t)
        return out

    execution.get_output_data = _timed_get_output_data

if "--enable-triton-backend" in sys.argv:
    import comfy_kitchen
    _rms_rope_ = comfy_kitchen.rms_rope_

    def _chunked_rms_rope_(q, k, freqs_cis, *args, **kwargs):
        # the triton kernel's grid is (batch, heads, tokens) and CUDA caps the 3rd grid dim at 65535
        for i in range(0, q.shape[1], 65535):
            _rms_rope_(q[:, i:i + 65535], k[:, i:i + 65535], freqs_cis[:, i:i + 65535], *args, **kwargs)
        return q, k

    comfy_kitchen.rms_rope_ = _chunked_rms_rope_
    _na3d = comfy_kitchen.na3d
    _NA3D_MAX = 2 ** 31

    def _na3d_runs(q, k, v, kernel_size, *args, **kwargs):
        # the triton kernel's offsets are int32: past 2^31 elements it reads and writes out of bounds (1120 px VAE
        # tiles wrote green video). Runs along T of up to 2^31 elements, with kernel_size[0] - 1 frames of halo on
        # both sides, so each query keeps its own window.
        if q.numel() <= _NA3D_MAX:
            return _na3d(q, k, v, kernel_size, *args, **kwargs)
        halo, t = kernel_size[0] - 1, q.shape[1]
        step = _NA3D_MAX // q[:, 0].numel() - 2 * halo  # a frame of every batch item
        out = torch.empty_like(q)
        for a in range(0, t, step):
            s, e = max(a - halo, 0), min(a + step + halo, t)
            out[:, a:a + step] = _na3d(q[:, s:e], k[:, s:e], v[:, s:e], kernel_size, *args, **kwargs)[:, a - s:a - s + step]
        return out

    comfy_kitchen.na3d = _na3d_runs

if "--enable-triton-backend" in sys.argv and os.environ.get("VROP_NA3D_TILE") == "1":
    import triton
    import triton.language as tl

    @triton.jit
    def _na3d_tile_kernel(q_ptr, k_ptr, v_ptr, o_ptr, T, H, W, NH, s_b, s_t, s_h, s_w, s_n, qk_scale,
                          KT: tl.constexpr, KH: tl.constexpr, KW: tl.constexpr,
                          BT: tl.constexpr, BH: tl.constexpr, BW: tl.constexpr, CT: tl.constexpr, BKW: tl.constexpr,
                          D: tl.constexpr, IS_FP32: tl.constexpr):
        # One program: a BT x BH x BW box of queries against the union of their windows, which spans at most
        # BT + KT - 1 planes along T, BH + KH - 1 rows along H and BW + KW - 1 <= BKW keys along W. It is swept CT
        # planes x one row at a time; a key outside a query's own window scores -inf.
        BQ: tl.constexpr = BT * BH * BW
        UH: tl.constexpr = BH + KH - 1
        NIT: tl.constexpr = (BT + KT - 1 + CT - 1) // CT * UH
        NK: tl.constexpr = CT * BKW
        pid = tl.program_id(0)
        nw = tl.cdiv(W, BW)
        nh = tl.cdiv(H, BH)
        t0 = pid // (nw * nh) * BT
        h0 = pid // nw % nh * BH
        w0 = pid % nw * BW
        bn = tl.program_id(1)
        base = (bn // NH).to(tl.int64) * s_b + bn % NH * s_n

        r = tl.arange(0, BQ)
        qt = t0 + r // (BH * BW)
        qh = h0 + r // BW % BH
        qw = w0 + r % BW
        q_ok = (qt < T) & (qh < H) & (qw < W)
        qt = tl.minimum(qt, T - 1)
        qh = tl.minimum(qh, H - 1)
        qw = tl.minimum(qw, W - 1)
        t_lo = tl.minimum(tl.maximum(qt - KT // 2, 0), T - KT)
        h_lo = tl.minimum(tl.maximum(qh - KH // 2, 0), H - KH)
        w_lo = tl.minimum(tl.maximum(qw - KW // 2, 0), W - KW)
        ut = tl.minimum(tl.maximum(t0 - KT // 2, 0), T - KT)
        uh = tl.minimum(tl.maximum(h0 - KH // 2, 0), H - KH)
        uw = tl.minimum(tl.maximum(w0 - KW // 2, 0), W - KW)

        d = tl.arange(0, D)
        q_off = base + qt.to(tl.int64) * s_t + qh * s_h + qw * s_w
        q = tl.load(q_ptr + q_off[:, None] + d[None, :])

        j = tl.arange(0, NK)
        jt = j // BKW
        wk = uw + j % BKW
        w_bias = tl.where((wk[None, :] >= w_lo[:, None]) & (wk[None, :] < w_lo[:, None] + KW), 0.0, float("-inf"))
        kw_off = tl.minimum(wk, W - 1) * s_w  # keys past the edge read the last column, and score -inf

        m_i = tl.full([BQ], -3.0e38, tl.float32)  # finite, so a row without a key yet gets exp2(-inf - m) = 0
        l_i = tl.zeros([BQ], tl.float32)
        acc = tl.zeros([BQ, D], tl.float32)
        for it in range(NIT):
            tk = ut + it // UH * CT
            hk = uh + it % UH
            kv_off = base + tl.minimum(tk + jt, T - 1).to(tl.int64) * s_t + tl.minimum(hk, H - 1) * s_h + kw_off
            k = tl.load(k_ptr + kv_off[None, :] + d[:, None])
            if IS_FP32:
                s = tl.dot(q, k, input_precision="ieee")
            else:
                s = tl.dot(q, k)
            h_ok = (hk >= h_lo) & (hk < h_lo + KH)
            b0 = tl.where(h_ok & (tk >= t_lo) & (tk < t_lo + KT), 0.0, float("-inf"))
            if CT == 1:
                bias = w_bias + b0[:, None]
            else:
                b1 = tl.where(h_ok & (tk + 1 >= t_lo) & (tk + 1 < t_lo + KT), 0.0, float("-inf"))
                bias = w_bias + tl.where(jt[None, :] == 0, b0[:, None], b1[:, None])
            s = s * qk_scale + bias
            m_new = tl.maximum(m_i, tl.max(s, 1))
            alpha = tl.exp2(m_i - m_new)
            p = tl.exp2(s - m_new[:, None])
            l_i = l_i * alpha + tl.sum(p, 1)
            v = tl.load(v_ptr + kv_off[:, None] + d[None, :])
            if IS_FP32:
                acc = acc * alpha[:, None] + tl.dot(p, v, input_precision="ieee")
            else:
                acc = acc * alpha[:, None] + tl.dot(p.to(v.dtype), v)
            m_i = m_new
        o = acc / l_i[:, None]
        tl.store(o_ptr + q_off[:, None] + d[None, :], o.to(o_ptr.dtype.element_ty), mask=q_ok[:, None])

    def _na3d_tile(q, k, v, kernel_size, is_causal=None, scale=None):
        if is_causal is not None or not q.is_cuda:
            return _na3d_runs(q, k, v, kernel_size, is_causal, scale)
        B, T, H, W, NH, D = q.shape
        kt, kh, kw = (min(a, b) for a, b in zip(kernel_size, (T, H, W)))
        q, k, v = q.contiguous(), k.contiguous(), v.contiguous()
        out = torch.empty_like(q)
        # 4 x 4 x 4 query boxes, 2 planes per step, 4 warps, 3 stages: the fastest in bench/na3d_bench.py at stage 5
        grid = (triton.cdiv(T, 4) * triton.cdiv(H, 4) * triton.cdiv(W, 4), B * NH)
        _na3d_tile_kernel[grid](q, k, v, out, T, H, W, NH, *q.stride()[:5],
                                (D ** -0.5 if scale is None else scale) * 1.4426950408889634,  # log2(e): exp2 inside
                                KT=kt, KH=kh, KW=kw, BT=4, BH=4, BW=4, CT=2, BKW=max(16, triton.next_power_of_2(kw + 3)),
                                D=D, IS_FP32=q.dtype == torch.float32, num_warps=4, num_stages=3)
        return out

    comfy_kitchen.na3d = _na3d_tile

if os.environ.get("VROP_SDPA_CUDNN") == "1":
    import comfy.ops
    from torch.nn.attention import SDPBackend
    comfy.ops.SDPA_BACKEND_PRIORITY.remove(SDPBackend.CUDNN_ATTENTION)
    comfy.ops.SDPA_BACKEND_PRIORITY.insert(0, SDPBackend.CUDNN_ATTENTION)

import comfy.sd
_vae_init = comfy.sd.VAE.__init__


def _vae_init_ltx(self, *args, **kwargs):
    _vae_init(self, *args, **kwargs)
    if type(getattr(self, "first_stage_model", None)).__name__ == "CausalDiffusionVAE":
        est = self.memory_used_encode
        self.memory_used_encode = lambda shape, dtype: min(est(shape, dtype), 8 * 1024 ** 3)


comfy.sd.VAE.__init__ = _vae_init_ltx


def _base(name="EquirectSourceComposite"):
    import nodes
    return nodes.NODE_CLASS_MAPPINGS[name]


def _gblur(x, sigma):
    """Separable gaussian blur of (N, C, H, W), replicate edges."""
    r, c = int(3 * sigma), x.shape[1]
    k = torch.exp(-torch.arange(-r, r + 1, device=x.device, dtype=torch.float32) ** 2 / (2 * sigma ** 2))
    k = k / k.sum()
    x = F.conv2d(F.pad(x, [r, r, 0, 0], mode="replicate"), k.view(1, 1, 1, -1).repeat(c, 1, 1, 1), groups=c)
    return F.conv2d(F.pad(x, [0, 0, r, r], mode="replicate"), k.view(1, 1, -1, 1).repeat(c, 1, 1, 1), groups=c)


def _smooth_frames(x, win):
    """Centred moving average of x over dim 0 (frames), replicate ends."""
    y = F.avg_pool1d(F.pad(x.reshape(x.shape[0], -1).T[None], [win // 2] * 2, mode="replicate"), win, 1)
    return y[0].T.reshape(x.shape)


_BT709 = torch.tensor([[0.2126, 0.7152, 0.0722], [-0.114572, -0.385428, 0.5], [0.5, -0.454153, -0.045847]])


def _yuv420(rgb):
    """(N, H, W, 3) RGB in [0, 1] -> (N, H * W * 3 / 2) uint8 yuv420p frames, BT.709 TV range, each chroma sample
    the mean of its 2 x 2 block."""
    yuv = (rgb @ _BT709.to(rgb).T).movedim(-1, 1)
    y = yuv[:, 0].mul(219).add_(16.5)
    c = F.avg_pool2d(yuv[:, 1:], 2).mul_(224).add_(128.5)
    return torch.cat([y.flatten(1), c.flatten(1)], 1).clamp_(0, 255).to(torch.uint8)


_H264_MAX_MBS = 36864  # H.264 level 5.2's frame size limit in 16 x 16 macroblocks (4096 x 2304)
_HEVC_ENCODERS = {}


def _video_codec(ffmpeg, W, H, crf):
    """ffmpeg's codec arguments for a W x H save. Up to H.264 level 5.2's frame size: libx264, as before. Larger
    (3840²): H.264 needs level 6.0, which hardware decoders (macOS VideoToolbox, headsets) fail on with green
    blocks and no error, so HEVC tagged hvc1: hevc_nvenc where this GPU has NVENC (not the H100), else libx265."""
    if -(-W // 16) * -(-H // 16) <= _H264_MAX_MBS:
        return ["-c:v", "libx264", "-threads", "16", "-preset", "veryfast", "-crf", str(crf)]
    if ffmpeg not in _HEVC_ENCODERS:
        probe = [ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=s=256x256:d=0.1", "-frames:v", "1", "-c:v", "hevc_nvenc",
                 "-f", "null", "-"]
        _HEVC_ENCODERS[ffmpeg] = "hevc_nvenc" if subprocess.run(probe, capture_output=True).returncode == 0 else "libx265"
        print(f"[vrop] {W}x{H} save: {_HEVC_ENCODERS[ffmpeg]}", flush=True)
    if _HEVC_ENCODERS[ffmpeg] == "hevc_nvenc":
        return ["-c:v", "hevc_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", str(crf), "-b:v", "0", "-tag:v", "hvc1"]
    return ["-c:v", "libx265", "-preset", "fast", "-crf", str(crf), "-x265-params", "log-level=error:pools=16",
            "-tag:v", "hvc1"]


_COMP_CHUNK_PX = 64 * 1024 * 1024  # _composite_'s chunk (the stock EquirectSourceComposite: 8 Mpx)


def _fits(need, dev):
    """Frees models for need bytes of VRAM and says whether they fit. free_memory and get_free_memory leave out
    --reserve-vram (only load_models_gpu counts it), the reserve that tells ComfyUI a VROP_VRAM_CAP_GB card's size."""
    r = mm.extra_reserved_memory()
    mm.free_memory(need + r, dev)
    return mm.get_free_memory(dev) >= need + r


def _composite_(gen, image, tone_match, composite_feather_px, tone_equalize, strip_letterbox=True,
                letterbox_threshold=0.06, **kwargs):
    """EquirectSourceComposite (wrap_w off) in place on gen (B, H, W, 3), the source projected per chunk from image
    (RectilinearToEquirect inputs, at gen's size) instead of read from a projected video. The stock node's ops in its
    order, without its output copy, so the same output up to the rounding of the tone_match sums (fp64 sums of its
    einsums' products). gen on the CPU: chunks go through the GPU."""
    base, comp, dev = _base("RectilinearToEquirect"), _base(), mm.get_torch_device()
    if strip_letterbox and image.shape[0] > 0:
        t, b, l, r = sys.modules[base.__module__]._detect_content_bbox(image[0], float(letterbox_threshold))
        image = image[:, t:b, l:r, :]
    B, H, W, C = gen.shape
    n = max(1, min(B, _COMP_CHUNK_PX // (H * W)))
    chunks = [(s, min(s + n, B)) for s in range(0, B, n)]
    kw = {**kwargs, "equirect_width": W, "equirect_height": H}
    # project() returns grid_sample's output permuted to channels-last, a view: contiguous like gen's chunks
    src = lambda s, e: base().project(image[s:e].to(dev), strip_letterbox=False, **kw)[0].contiguous()
    one = (1.0 - base().project(image[:1].to(dev), strip_letterbox=False, **kw)[1]).clamp_(0.0, 1.0)  # fixed mask
    content = lambda s, e: one.expand(e - s, H, W).contiguous()
    alpha = beta = gain = None
    if tone_match > 0.0:
        w, sg, ss, sgg, sgs = (torch.zeros(k, device=dev, dtype=torch.float64) for k in ((), C, C, C, C))
        for s, e in chunks:
            c, g, x = content(s, e), gen[s:e].to(dev), src(s, e)
            w.add_(c.sum().to(torch.float64))
            # the stock node's einsum products, summed in fp64: its "bhw,bhwc->c" is a 43 ms cuBLAS gemv per chunk
            cg = g * c[..., None]
            sg.add_(cg.sum((0, 1, 2), dtype=torch.float64))
            ss.add_((x * c[..., None]).sum((0, 1, 2), dtype=torch.float64))
            sgg.add_((cg * g).sum((0, 1, 2), dtype=torch.float64))
            sgs.add_((cg * x).sum((0, 1, 2), dtype=torch.float64))
        del c, g, x, cg
        w = w.clamp(min=1e-6)
        mg, ms = sg / w, ss / w
        var_g = sgg / w - mg * mg
        a = ((sgs / w - mg * ms) / var_g.clamp(min=1e-8)).clamp(0.5, 2.0)
        valid = var_g > 1e-8
        alpha = (1.0 + (torch.where(valid, a, 1.0) - 1.0) * float(tone_match)).to(torch.float32)
        beta = (torch.where(valid, ms - a * mg, 0.0) * float(tone_match)).to(torch.float32)
    corrected = lambda s, e: gen[s:e].to(dev) if alpha is None else gen[s:e].to(dev).mul(alpha).add_(beta).clamp_(0.0, 1.0)
    if tone_equalize > 0.0:
        mean, cmask = torch.zeros((C, H, W), device=dev), torch.zeros((H, W), device=dev)
        for s, e in chunks:
            for f in corrected(s, e):
                mean.add_(f.permute(2, 0, 1))
        for _ in range(B):  # the stock node sums the content mask frame by frame
            cmask.add_(one[0])
        lf = comp._lowpass_equirect(mean.div_(B), wrap_w=False)
        cmask.div_(B)
        row_w = cmask.sum(dim=-1)
        ref = (lf * cmask.unsqueeze(0)).sum(dim=-1) / row_w.clamp(min=1e-6)
        covered = row_w > (0.02 * W)
        if covered.any() and not covered.all():
            i = torch.where(covered)[0]
            ref = ref[:, i[torch.argmin((torch.arange(H, device=dev).unsqueeze(1) - i.unsqueeze(0)).abs(), dim=1)]]
        if covered.any():
            gain = ref.unsqueeze(-1).div(lf.clamp_(min=1e-3)).clamp_(0.5, 2.0).sub_(1.0).mul_(float(tone_equalize)).add_(1.0)
            gain = gain.permute(1, 2, 0).unsqueeze(0)
    for s, e in chunks:
        g = corrected(s, e)
        if gain is not None:
            g.mul_(gain).clamp_(0.0, 1.0)
        gen[s:e] = g.lerp_(src(s, e), comp._feather_content(content(s, e), composite_feather_px, False)).clamp_(0.0, 1.0)


def _decode(vae, samples, **kwargs):
    """VAEDecodeTiled with the VAE's output_device switched to the GPU. Returns on the GPU."""
    dev = mm.get_torch_device()
    s = samples["samples"]
    px = max(1, s.shape[2] * 8 - 7) * s.shape[3] * s.shape[4] * 32 * 32
    mm.free_memory(px * 4 * 4 + 4 * 1024 ** 3, dev)  # out (3 ch) + blend weights (1 ch), fp32, + headroom
    prev, vae.output_device = vae.output_device, dev
    try:
        return _base("VAEDecodeTiled")().decode(vae, samples, **kwargs)[0]
    finally:
        vae.output_device = prev


def _encode(vae, pixels, **kwargs):
    """VAEEncodeTiled with the VAE's output_device switched to the GPU, pixels on the GPU or on the CPU (the stock
    encode moves them tile by tile). Returns on the CPU."""
    dev = mm.get_torch_device()
    prev, vae.output_device = vae.output_device, dev
    est, ts, tt = vae.memory_used_encode, kwargs["tile_size"], kwargs["temporal_size"]
    # VAE.encode_tiled estimates memory for the whole video (~92 GB at 121 x 2176²), which evicts the sampler
    # model and costs ~46 s to re-stage at stage 2. Estimate one tile, as decode_tiled does.
    vae.memory_used_encode = lambda shape, dtype: est((*shape[:2], min(shape[2], tt), min(shape[3], ts), min(shape[4], ts)), dtype)
    try:
        out = _base("VAEEncodeTiled")().encode(vae, pixels, **kwargs)[0]
    finally:
        vae.output_device = prev
        vae.memory_used_encode = est
    return {k: v.cpu() if torch.is_tensor(v) else v for k, v in out.items()}


class RectilinearToEquirectGPU:
    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("equirect_image", "outpaint_mask")
    FUNCTION = "project"
    CATEGORY = "360/projection"

    @classmethod
    def INPUT_TYPES(cls):
        return _base("RectilinearToEquirect").INPUT_TYPES()

    def project(self, image, strip_letterbox=True, letterbox_threshold=0.06, **kwargs):
        base = _base("RectilinearToEquirect")
        if strip_letterbox and image.shape[0] > 0:
            t, b, l, r = sys.modules[base.__module__]._detect_content_bbox(image[0], float(letterbox_threshold))
            image = image[:, t:b, l:r, :]
        dev = mm.get_torch_device()
        n = max(1, 128 * 1024 ** 2 // (int(kwargs["equirect_width"]) * int(kwargs["equirect_height"])))
        outs, masks = [], []
        for i in range(0, image.shape[0], n):
            o, m = base().project(image[i:i + n].to(dev), strip_letterbox=False, **kwargs)
            outs.append(o.cpu())
            masks.append(m.cpu())
        mm.soft_empty_cache()
        return (torch.cat(outs), torch.cat(masks))


class ICLoRAGuideSparsify:
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "sparsify"
    CATEGORY = "Lightricks/IC-LoRA"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"positive": ("CONDITIONING",), "latent": ("LATENT",), "outpaint_mask": ("MASK",),
                             "margin_cells": ("INT", {"default": 2, "min": 0, "max": 16})}}

    def sparsify(self, positive, latent, outpaint_mask, margin_cells):
        from comfy_extras.nodes_lt import get_keyframe_idxs, get_noise_mask
        s = latent["samples"]
        _, k = get_keyframe_idxs(positive, s.shape)  # guide latent frames, appended last (as LTXVCropGuides)
        # the mask must have the latent's exact shape: the sampler resizes it trilinearly, which would blend -1 into kept cells
        m = get_noise_mask(latent).expand(-1, -1, -1, *s.shape[-2:]).clone()
        footage = (1 - outpaint_mask.amin(0))[None, None].float()  # the projection is fixed: OR over all frames
        footage = F.adaptive_max_pool2d(footage, s.shape[-2:])
        keep = F.max_pool2d(footage, 2 * margin_cells + 1, 1, margin_cells) > 0
        m[:, :, s.shape[2] - k:] = torch.where(keep, m[:, :, s.shape[2] - k:], -1.0)
        logging.info("ICLoRAGuideSparsify: %d of %d guide tokens kept", int(keep.sum()) * k, keep.numel() * k)
        out = dict(latent)
        out["noise_mask"] = m
        return (out,)


class SourcePasteSave:
    RETURN_TYPES = ()
    OUTPUT_NODE = True
    FUNCTION = "save"
    CATEGORY = "360/projection"
    _CHUNK_FRAMES = 8

    @classmethod
    def INPUT_TYPES(cls):
        t = _base("RectilinearToEquirect").INPUT_TYPES()
        t["required"] = {"composited": ("IMAGE",), **t["required"], "paste_feather_px": ("INT", {"default": 12}),
                         "filename_prefix": ("STRING", {"default": "paste"}), "crf": ("INT", {"default": 17}),
                         "seam_match": ("BOOLEAN", {"default": True})}
        t["optional"]["generated"] = ("IMAGE",)
        return t

    _SEAM_L = 480

    @staticmethod
    def _seam_gain(composited, image, kwargs, dev, generated=None):
        """Per frame, at 480² (the px below are at 3840²): the log gain log((S_in + 0.03) / (C_out + 0.03)) per channel,
        S_in the source's colour just inside the footage border and C_out the composite's just outside it (normalized
        gaussian blur, sigma 48 px, over two 40 px bands), spread along the border. With the raw render (generated,
        any size), minus its own step across the border log((G_in + 0.03) / (G_out + 0.03)): a real content edge at
        the border (a bright sky over a dark car) is kept instead of matched away, which clipped it to a white rim.
        Split into its mean along the border (the shared drift), averaged over 25 frames, clamped to +-0.5, applied
        with a 1200 px falloff into the outpaint, and the local rest, clamped to +-0.7, averaged over 9 frames, with a
        320 px falloff.
        Returns the local gain (T, 3, 480, 480), the shared gain (T, 3, 1, 1) and the two falloffs (1, 1, 480, 480)."""
        import cv2
        L, s, e = SourcePasteSave._SEAM_L, 3840 / SourcePasteSave._SEAM_L, 0.03
        base = _base("RectilinearToEquirect")
        kwl = {**kwargs, "equirect_width": L, "equirect_height": L}
        inside = (base().project(image[:1].to(dev), strip_letterbox=False, **kwl)[1][0] < 0.5).cpu().numpy().astype(np.uint8)
        b = round(40 / s)
        win = inside & ~cv2.erode(inside, np.ones((2 * b + 1,) * 2, np.uint8)).astype(bool)
        # the outside band starts 2 px (16 px at 3840²) out, past the composite's feather
        wout = cv2.dilate(inside, np.ones((2 * b + 5,) * 2, np.uint8)) & ~cv2.dilate(inside, np.ones((5, 5), np.uint8)).astype(bool)
        d = cv2.distanceTransform(1 - inside, cv2.DIST_L2, 5) * s  # px at 3840² outside the border
        fall, wide = (torch.from_numpy(np.clip(1 - d / r, 0, 1) ** 2).float().to(dev)[None, None] for r in (320, 1200))
        win, wout = (torch.from_numpy(x.astype(np.float32)).to(dev)[None, None] for x in (win, wout))
        sig = 48 / s
        nin, nout = _gblur(win, sig), _gblur(wout, sig)
        band = ((nin > 0.02) & (nout > 0.02)).float()
        nband = _gblur(band, 2 * sig).clamp(min=1e-4)
        gain = []
        for i in range(0, composited.shape[0], 16):
            src = base().project(image[i:i + 16].to(dev), strip_letterbox=False, **kwl)[0].movedim(-1, 1)
            c = F.interpolate(composited[i:i + 16].to(dev).movedim(-1, 1), size=(L, L), mode="area")
            si, co = _gblur(src * win, sig) / nin.clamp(min=1e-4), _gblur(c * wout, sig) / nout.clamp(min=1e-4)
            lg = torch.log((si + e) / (co + e))
            if generated is not None:
                g = F.interpolate(generated[i:i + 16].to(dev).movedim(-1, 1), size=(L, L), mode="area")
                gi, go = _gblur(g * win, sig) / nin.clamp(min=1e-4), _gblur(g * wout, sig) / nout.clamp(min=1e-4)
                lg -= torch.log((gi + e) / (go + e))
            gain.append(_gblur(lg * band, 2 * sig) / nband)
        gain = torch.cat(gain)
        # smoothed before it is split off, or the border keeps the unsmoothed drift in the local part
        shared = _smooth_frames(gain[:, :, fall[0, 0] > 0.6].mean(2), 25).clamp(-0.5, 0.5)[..., None, None]
        return _smooth_frames((gain - shared).clamp_(-0.7, 0.7), 9), shared, fall, wide

    def save(self, composited, image, paste_feather_px, filename_prefix, crf, seam_match=True, strip_letterbox=True,
             letterbox_threshold=0.06, generated=None, **kwargs):
        import folder_paths
        base, comp = _base("RectilinearToEquirect"), _base()
        if strip_letterbox and image.shape[0] > 0:
            t, b, l, r = sys.modules[base.__module__]._detect_content_bbox(image[0], float(letterbox_threshold))
            image = image[:, t:b, l:r, :]
        W, H = int(kwargs["equirect_width"]), int(kwargs["equirect_height"])
        out_dir, name, counter, subfolder, _ = folder_paths.get_save_image_path(filename_prefix, folder_paths.get_output_directory())
        path = os.path.join(out_dir, f"{name}_{counter:05}.mp4")
        ffmpeg = next(m.ffmpeg_path for k, m in sys.modules.items() if k.endswith("videohelpersuite.utils"))
        # -threads 16: x264's auto threads (1.5x the CPUs, ~128 frame threads on a many-core host) buffer most of the clip,
        # and the GPU then sat idle for up to 50 s while the encoder flushed. The tags on the input too: untagged, ffmpeg 9
        # reads the planes as unknown (BT.601) and re-matrixes them to the output's BT.709
        tags = ["-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"]
        ff = subprocess.Popen([ffmpeg, "-v", "error", "-n", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{W}x{H}", "-r", "24",
                               *tags, "-i", "-", *_video_codec(ffmpeg, W, H, crf), *tags, path],
                              stdin=subprocess.PIPE)
        q, err = queue.Queue(2), []

        def write():
            try:
                for c in iter(q.get, None):
                    ff.stdin.write(c.numpy().tobytes())
            except Exception as e:  # e.g. ffmpeg exited: put() raises it instead of blocking on the full queue
                err.append(e)

        def put(c):
            while not err:
                try:
                    return q.put(c, timeout=1)
                except queue.Full:
                    pass
            raise err[0]

        writer = threading.Thread(target=write)
        dev = mm.get_torch_device()
        n = self._CHUNK_FRAMES
        mm.free_memory(n * W * H * 4 * 20, dev)  # one chunk: ~20 fp32 planes of working set
        up = lambda x, method: comfy.utils.common_upscale(x.movedim(-1, 1), W, H, method, "disabled").movedim(1, -1)
        if seam_match:
            gain, shared, fall, wide = self._seam_gain(composited, image, kwargs, dev, generated)
            fall, wide = (F.interpolate(x, size=(H, W), mode="bilinear", align_corners=False) for x in (fall, wide))
        kw2 = {**kwargs, "equirect_width": composited.shape[2], "equirect_height": composited.shape[1]}
        writer.start()  # after the seam gain: if that raises, no writer is left blocked on the queue
        try:
            for i in range(0, composited.shape[0], n):
                img = image[i:i + n].to(dev)
                # the composite's own source and feathered weight m, at its resolution: out = up(composite) +
                # up(m) * (src - up(src2)) is the composite's blend gen * (1 - m) + src * m with src at W x H
                src2, mask2 = base().project(img, strip_letterbox=False, **kw2)
                m = up(comp._feather_content((1.0 - mask2).clamp_(0.0, 1.0), paste_feather_px, False), "bilinear")
                src = base().project(img, strip_letterbox=False, **kwargs)[0].sub_(up(src2, "bicubic"))
                out = up(composited[i:i + n].to(dev), "bicubic").addcmul_(src, m).clamp_(0.0, 1.0)
                if seam_match:  # outpaint only: out * exp((gain * fall + shared * wide) * (1 - m))
                    g = F.interpolate(gain[i:i + n], size=(H, W), mode="bilinear", align_corners=False).mul_(fall)
                    out.mul_(g.addcmul_(shared[i:i + n], wide).movedim(1, -1).mul_(1 - m).exp_()).clamp_(0.0, 1.0)
                put(_yuv420(out).cpu())
        finally:
            if not err:
                put(None)
            writer.join()
            with contextlib.suppress(BrokenPipeError):  # ffmpeg gone: put() raised the writer's error
                ff.stdin.close()
            ff.wait()
        if err or ff.returncode:  # ffmpeg died after the last chunk was queued: the mp4 is truncated
            raise RuntimeError(f"ffmpeg exited with {ff.returncode} writing {path}: {err[0] if err else ''}")
        mm.soft_empty_cache()
        return {"ui": {"gifs": [{"filename": os.path.basename(path), "subfolder": subfolder, "type": "output",
                                 "format": "video/h264-mp4", "fullpath": path}]}}


class Stage2Bridge:
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "bridge"
    CATEGORY = "latent"

    @classmethod
    def INPUT_TYPES(cls):
        t, c = _base("RectilinearToEquirect").INPUT_TYPES(), _base().INPUT_TYPES()["required"]
        d, e = _base("VAEDecodeTiled").INPUT_TYPES()["required"], _base("VAEEncodeTiled").INPUT_TYPES()["required"]
        t["required"] = {"vae": ("VAE",), "samples": ("LATENT",), **t["required"], "tone_match": c["tone_match"],
                         "composite_feather_px": c["feather_px"], "tone_equalize": c["tone_equalize"],
                         "tile_size": e["tile_size"], "overlap": e["overlap"],
                         "decode_temporal_size": d["temporal_size"], "decode_temporal_overlap": d["temporal_overlap"],
                         "encode_temporal_size": e["temporal_size"], "encode_temporal_overlap": e["temporal_overlap"]}
        return t

    def bridge(self, vae, samples, image, tone_match, composite_feather_px, tone_equalize, tile_size, overlap,
               decode_temporal_size, decode_temporal_overlap, encode_temporal_size, encode_temporal_overlap, **kwargs):
        dev = mm.get_torch_device()
        dec = _decode(vae, samples, tile_size=tile_size, overlap=overlap, temporal_size=decode_temporal_size,
                      temporal_overlap=decode_temporal_overlap)
        B, W, H = dec.shape[0], int(kwargs["equirect_width"]), int(kwargs["equirect_height"])
        on_gpu = _fits(B * H * W * 3 * 4 + 8 * 1024 ** 3, dev)  # the upscaled video + the composite's chunks
        if not on_gpu:
            logging.warning("Stage2Bridge: no VRAM for the %s video, staging it on the CPU", (B, H, W, 3))
        gen = torch.empty((B, H, W, 3), device=dev if on_gpu else "cpu")
        for i in range(0, B, 16):  # the graph's ImageScale, lanczos as bicubic
            x = comfy.utils.common_upscale(dec[i:i + 16].movedim(-1, 1), W, H, "bicubic", "disabled")
            gen[i:i + 16] = x.movedim(1, -1).clamp(0, 1)
        del dec, x
        _composite_(gen, image, tone_match, composite_feather_px, tone_equalize, **kwargs)
        out = _encode(vae, gen, tile_size=tile_size, overlap=overlap, temporal_size=encode_temporal_size,
                      temporal_overlap=encode_temporal_overlap)
        del gen
        mm.soft_empty_cache()
        return (out,)


class DecodePasteSave(SourcePasteSave):
    FUNCTION = "decode_save"

    @classmethod
    def INPUT_TYPES(cls):
        t, c = SourcePasteSave.INPUT_TYPES(), _base().INPUT_TYPES()["required"]
        del t["required"]["composited"], t["optional"]["generated"]
        t["required"] = {**_base("VAEDecodeTiled").INPUT_TYPES()["required"], **t["required"],
                         "tone_match": c["tone_match"], "tone_equalize": c["tone_equalize"]}
        t["optional"].update(also_size=("INT", {"default": 0}), also_prefix=("STRING", {"default": "paste"}))
        return t

    def decode_save(self, vae, samples, tile_size, overlap, temporal_size, temporal_overlap, tone_match, tone_equalize,
                    image, paste_feather_px, filename_prefix, crf, seam_match=True, also_size=0, also_prefix="paste",
                    **kwargs):
        dev = mm.get_torch_device()
        gen = _decode(vae, samples, tile_size=tile_size, overlap=overlap, temporal_size=temporal_size,
                      temporal_overlap=temporal_overlap)
        W, H = max(int(kwargs["equirect_width"]), also_size), max(int(kwargs["equirect_height"]), also_size)
        if not _fits(8 * 1024 ** 3, dev):  # the composite's chunks
            logging.warning("DecodePasteSave: no VRAM next to the %s decode, staging it on the CPU", tuple(gen.shape))
            gen = gen.cpu()
        raw = None
        if seam_match:  # the raw render for the seam gain, at its size: the composite overwrites gen
            L = self._SEAM_L
            raw = torch.cat([F.interpolate(gen[i:i + 16].to(dev).movedim(-1, 1), size=(L, L), mode="area").movedim(1, -1)
                             for i in range(0, gen.shape[0], 16)])
        _composite_(gen, image, tone_match, paste_feather_px, tone_equalize, **kwargs)
        # the paste's chunk at W x H: ~30 fp32 planes measured (SourcePasteSave frees for 20)
        if gen.is_cuda and not _fits(self._CHUNK_FRAMES * W * H * 4 * 30, dev):
            logging.warning("DecodePasteSave: no VRAM for the paste next to the %s composite, staging it on the CPU",
                            tuple(gen.shape))
            gen = gen.cpu()
        out = self.save(gen, image, paste_feather_px, filename_prefix, crf, seam_match=seam_match, generated=raw, **kwargs)
        if also_size > 0:  # save() leaves gen and raw unchanged
            out["ui"]["gifs"] += self.save(gen, image, paste_feather_px, also_prefix, crf, seam_match=seam_match,
                                           generated=raw, **{**kwargs, "equirect_width": also_size,
                                                             "equirect_height": also_size})["ui"]["gifs"]
        return out


class LatentCropW:
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "crop"
    CATEGORY = "latent"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"samples": ("LATENT",), "x0": ("INT", {"default": 17, "min": 0, "max": 4096}),
                             "width": ("INT", {"default": 34, "min": 1, "max": 4096})}}

    def crop(self, samples, x0, width):
        s = samples["samples"]
        assert x0 + width <= s.shape[-1], (tuple(s.shape), x0, width)
        out = dict(samples)
        out["samples"] = s[..., x0:x0 + width].contiguous()
        m = samples.get("noise_mask")
        if m is not None and m.shape[-1] == s.shape[-1]:
            out["noise_mask"] = m[..., x0:x0 + width].contiguous()
        return (out,)


class CachedTextEncode:
    RETURN_TYPES = ("CONDITIONING",)
    FUNCTION = "encode"
    CATEGORY = "model/conditioning"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"text": ("STRING", {"multiline": True}), "clip": ("CLIP", {"lazy": True})},
                "hidden": {"dynprompt": "DYNPROMPT", "unique_id": "UNIQUE_ID"}}

    @staticmethod
    def _path(text, dynprompt, unique_id):
        # the key comes from the prompt, not the CLIP object: a hit must not need the clip input
        import comfyui_version
        import folder_paths
        te = dynprompt.get_node(dynprompt.get_node(unique_id)["inputs"]["clip"][0])
        if te["class_type"] != "CLIPLoader":  # any other source (e.g. a LoRA'd clip) is not in the key
            raise ValueError(f"CachedTextEncode: clip must come from a CLIPLoader, not {te['class_type']}")
        st = os.stat(folder_paths.get_full_path_or_raise("text_encoders", te["inputs"]["clip_name"]))
        key = json.dumps([comfyui_version.__version__, te["inputs"], st.st_size, st.st_mtime_ns, text], sort_keys=True)
        d = os.environ.get("VROP_TE_CACHE") or os.path.join(folder_paths.get_user_directory(), "vrop_te_cache")
        return os.path.join(d, hashlib.sha1(key.encode()).hexdigest() + ".pt")

    def check_lazy_status(self, text, dynprompt, unique_id, clip=None):
        return [] if os.path.exists(self._path(text, dynprompt, unique_id)) else ["clip"]

    def encode(self, text, dynprompt, unique_id, clip=None):
        import nodes
        path = self._path(text, dynprompt, unique_id)
        logging.info("CachedTextEncode %s: %s %s", unique_id, "hit" if clip is None else "miss", path)
        if clip is None:
            return (torch.load(path, weights_only=True),)
        cond = nodes.NODE_CLASS_MAPPINGS["CLIPTextEncode"]().encode(clip, text)[0]
        os.makedirs(os.path.dirname(path), exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path))
        with os.fdopen(fd, "wb") as f:
            torch.save(cond, f)
        os.replace(tmp, path)  # atomic: a parallel process never loads a partial file
        return (cond,)


NODE_CLASS_MAPPINGS = {"RectilinearToEquirectGPU": RectilinearToEquirectGPU, "ICLoRAGuideSparsify": ICLoRAGuideSparsify,
                       "Stage2Bridge": Stage2Bridge, "DecodePasteSave": DecodePasteSave,
                       "LatentCropW": LatentCropW, "CachedTextEncode": CachedTextEncode}
