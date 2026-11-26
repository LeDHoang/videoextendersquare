"""EquirectSourceComposite on the GPU, for the "fast" outpaint runs.

The stock node works on generated.device (CPU after VAE decode) with chunks of
8 Mpx, i.e. one frame at a time at 2176². This wrapper moves `generated` to the
GPU (the node moves source and mask chunks to generated.device itself), raises
the chunk to 64 Mpx and returns the result on the CPU. Same math, same output.

ImageScaleGPU: ImageScale on the GPU in 16-frame chunks. lanczos (CPU/PIL only)
becomes bicubic, clamped to [0, 1].

RectilinearToEquirectGPU: the stock projection (runs on image.device, the CPU
after video load) on the GPU in frame chunks, letterbox detected once on frame 0
as the stock node does. Returns on the CPU.

VAEDecodeTiledGPU / VAEEncodeTiledGPU: the stock tiled nodes with the VAE's
output_device (the CPU) switched to the GPU for the call, so the tile blend runs
there (the LTX-2.5 diffusion VAE does not own its tiling). Returns on the CPU.
The encode's memory estimate is per tile (stock: whole video), so it no longer
evicts the sampler model before stage 2.

LatentSourceAnchor: noise_mask 0 on the latent cells that lie fully inside the
source. LTX samples those at timestep 0 and holds them at the input latent, so the
outpaint is denoised next to the clean source.

SourcePasteSave: the final composite upscaled on the GPU (bicubic) to
equirect_width², plus the source detail it lacks there (the source re-projected at
equirect_width² minus the upscaled source at the composite's resolution), weighted
by the composite's feathered mask (paste_feather_px = the composite's feather_px).
That is the composite's own blend with the source at equirect_width²: the seam is
unchanged and the source keeps more of its resolution than at 2176². In frame
chunks, as uint8 into libx264 (VHS's h264veryfast-mp4 settings); no full float
video is built on the CPU.
seam_match (default on): the outpaint is multiplied by a per-channel gain that
matches its colour to the source along the footage border, per frame (the stock
tone_match is one gain for the whole clip, so the surround drifts darker / brighter
than the source over the clip). See SourcePasteSave._seam_gain.

VROP_VRAM_CAP_GB=N caps this process's CUDA allocations at N GB (hard OOM above),
to emulate a smaller card. Pair it with --reserve-vram so ComfyUI plans for N GB.

VROP_NODE_TIMES=1 logs "VROP_NODE <id> <seconds>" after each executed node.

--enable-triton-backend: comfy_kitchen.rms_rope_ (the LTX-2.5 VAE decoder's q/k
norm + RoPE) is called on token slices of 65535, the triton kernel's grid limit.
VROP_TRITON_VAE=1 (without --enable-triton-backend): triton only inside
VAEDecodeTiledGPU (na3d, rms_rope_), the sampler keeps the eager kernels.

VROP_SDPA_CUDNN=1 (with VROP_ATTN= in the runner, i.e. without --use-sage-attention):
cuDNN first in ComfyUI's SDPA backend priority (stock: flash first). On the H100
it is 1.6x faster than flash and sage1 at the stage-2 shapes (bench/bench_attn.py).

SIGUSR1 dumps all Python stacks to stderr (the runner sends it on timeout).
"""
import contextlib
import faulthandler
import logging
import os
import queue
import signal
import subprocess
import sys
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

_TRITON_VAE = os.environ.get("VROP_TRITON_VAE") == "1"
if "--enable-triton-backend" in sys.argv or _TRITON_VAE:
    import comfy_kitchen
    _rms_rope_ = comfy_kitchen.rms_rope_

    def _chunked_rms_rope_(q, k, freqs_cis, *args, **kwargs):
        # the triton kernel's grid is (batch, heads, tokens) and CUDA caps the 3rd grid dim at 65535
        for i in range(0, q.shape[1], 65535):
            _rms_rope_(q[:, i:i + 65535], k[:, i:i + 65535], freqs_cis[:, i:i + 65535], *args, **kwargs)
        return q, k

    comfy_kitchen.rms_rope_ = _chunked_rms_rope_

if os.environ.get("VROP_SDPA_CUDNN") == "1":
    import comfy.ops
    from torch.nn.attention import SDPBackend
    comfy.ops.SDPA_BACKEND_PRIORITY.remove(SDPBackend.CUDNN_ATTENTION)
    comfy.ops.SDPA_BACKEND_PRIORITY.insert(0, SDPBackend.CUDNN_ATTENTION)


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


class EquirectSourceCompositeGPU:
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("composited",)
    FUNCTION = "composite"
    CATEGORY = "360/projection"

    @classmethod
    def INPUT_TYPES(cls):
        return _base().INPUT_TYPES()

    def composite(self, generated, **kwargs):
        dev = mm.get_torch_device()
        mm.free_memory(generated.numel() * 4 * 2 + 8 * 1024 ** 3, dev)  # generated + out (fp32) + chunk headroom
        node = _base()()
        node._MAX_CHUNK_PIXELS = 64 * 1024 * 1024
        try:
            out = node.composite(generated.to(dev, torch.float32), **kwargs)[0].cpu()
        except torch.OutOfMemoryError:  # small cards (VROP_VRAM_CAP_GB <= 16): the stock CPU path
            mm.soft_empty_cache()
            logging.warning("EquirectSourceCompositeGPU: out of VRAM, compositing on the CPU")
            out = _base()().composite(generated, **kwargs)[0]
        mm.soft_empty_cache()
        return (out,)


class ImageScaleGPU:
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "upscale"
    CATEGORY = "image/upscaling"

    @classmethod
    def INPUT_TYPES(cls):
        import nodes
        return nodes.NODE_CLASS_MAPPINGS["ImageScale"].INPUT_TYPES()

    def upscale(self, image, upscale_method, width, height, crop):
        dev = mm.get_torch_device()
        method = "bicubic" if upscale_method == "lanczos" else upscale_method
        out = []
        for i in range(0, image.shape[0], 16):
            x = image[i:i + 16].to(dev).movedim(-1, 1)
            out.append(comfy.utils.common_upscale(x, width, height, method, crop).movedim(1, -1).clamp(0, 1).cpu())
        return (torch.cat(out),)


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


class VAEDecodeTiledGPU:
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "decode"
    CATEGORY = "latent"

    @classmethod
    def INPUT_TYPES(cls):
        return _base("VAEDecodeTiled").INPUT_TYPES()

    def decode(self, vae, samples, **kwargs):
        dev = mm.get_torch_device()
        s = samples["samples"]
        px = max(1, s.shape[2] * 8 - 7) * s.shape[3] * s.shape[4] * 32 * 32
        mm.free_memory(px * 4 * 4 + 4 * 1024 ** 3, dev)  # out (3 ch) + blend weights (1 ch), fp32, + headroom
        prev, vae.output_device = vae.output_device, dev
        if _TRITON_VAE:
            comfy_kitchen.enable_backend("triton")
        try:
            with comfy_kitchen.use_backend("triton") if _TRITON_VAE else contextlib.nullcontext():
                out = _base("VAEDecodeTiled")().decode(vae, samples, **kwargs)[0].cpu()
        finally:
            vae.output_device = prev
            if _TRITON_VAE:
                comfy_kitchen.disable_backend("triton")
        mm.soft_empty_cache()
        return (out,)


class VAEEncodeTiledGPU:
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "encode"
    CATEGORY = "latent"

    @classmethod
    def INPUT_TYPES(cls):
        return _base("VAEEncodeTiled").INPUT_TYPES()

    def encode(self, vae, pixels, **kwargs):
        dev = mm.get_torch_device()
        mm.free_memory(pixels.numel() * 4 + 4 * 1024 ** 3, dev)
        prev, vae.output_device = vae.output_device, dev
        est, ts, tt = vae.memory_used_encode, kwargs["tile_size"], kwargs["temporal_size"]
        # VAE.encode_tiled estimates memory for the whole video (~92 GB at 121 x 2176²), which evicts the sampler
        # model and costs ~46 s to re-stage at stage 2. Estimate one tile, as decode_tiled does.
        vae.memory_used_encode = lambda shape, dtype: est((*shape[:2], min(shape[2], tt), min(shape[3], ts), min(shape[4], ts)), dtype)
        try:
            out = _base("VAEEncodeTiled")().encode(vae, pixels.to(dev), **kwargs)[0]
        finally:
            vae.output_device = prev
            vae.memory_used_encode = est
        mm.soft_empty_cache()
        return ({k: v.cpu() if torch.is_tensor(v) else v for k, v in out.items()},)


class LatentSourceAnchor:
    RETURN_TYPES = ("LATENT",)
    FUNCTION = "anchor"
    CATEGORY = "latent/inpaint"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"samples": ("LATENT",), "outpaint_mask": ("MASK",)}}

    def anchor(self, samples, outpaint_mask):
        s = samples["samples"]
        m = outpaint_mask.amax(0)[None, None].float()  # the projection is fixed: pool over all frames
        m = torch.nn.functional.adaptive_max_pool2d(m, s.shape[-2:])
        out = dict(samples)
        out["noise_mask"] = (m > 0).float().unsqueeze(2).expand(-1, -1, s.shape[2], -1, -1).contiguous()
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
        return t

    @staticmethod
    def _seam_gain(composited, image, kwargs, dev):
        """Per frame, at 480² (the px below are at 3840²): the log gain log((S_in + 0.03) / (C_out + 0.03)) per channel,
        S_in the source's colour just inside the footage border and C_out the composite's just outside it (normalized
        gaussian blur, sigma 48 px, over two 40 px bands), spread along the border. Split into its mean along the
        border (the shared drift), averaged over 25 frames, clamped to +-0.5, applied with a 1200 px falloff into the
        outpaint, and the local rest, clamped to +-0.7, averaged over 9 frames, with a 320 px falloff.
        Returns the local gain (T, 3, 480, 480), the shared gain (T, 3, 1, 1) and the two falloffs (1, 1, 480, 480)."""
        import cv2
        L, s, e = 480, 3840 / 480, 0.03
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
            gain.append(_gblur(torch.log((si + e) / (co + e)) * band, 2 * sig) / nband)
        gain = torch.cat(gain)
        # smoothed before it is split off, or the border keeps the unsmoothed drift in the local part
        shared = _smooth_frames(gain[:, :, fall[0, 0] > 0.6].mean(2), 25).clamp(-0.5, 0.5)[..., None, None]
        return _smooth_frames((gain - shared).clamp_(-0.7, 0.7), 9), shared, fall, wide

    def save(self, composited, image, paste_feather_px, filename_prefix, crf, seam_match=True, strip_letterbox=True,
             letterbox_threshold=0.06, **kwargs):
        import folder_paths
        base, comp = _base("RectilinearToEquirect"), _base()
        if strip_letterbox and image.shape[0] > 0:
            t, b, l, r = sys.modules[base.__module__]._detect_content_bbox(image[0], float(letterbox_threshold))
            image = image[:, t:b, l:r, :]
        W, H = int(kwargs["equirect_width"]), int(kwargs["equirect_height"])
        out_dir, name, counter, subfolder, _ = folder_paths.get_save_image_path(filename_prefix, folder_paths.get_output_directory())
        path = os.path.join(out_dir, f"{name}_{counter:05}.mp4")
        ffmpeg = next(m.ffmpeg_path for k, m in sys.modules.items() if k.endswith("videohelpersuite.utils"))
        ff = subprocess.Popen([ffmpeg, "-v", "error", "-n", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", "24",
                               "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-crf", str(crf),
                               "-vf", "scale=out_color_matrix=bt709", "-color_range", "tv", "-colorspace", "bt709",
                               "-color_primaries", "bt709", "-color_trc", "bt709", path], stdin=subprocess.PIPE)
        q = queue.Queue(2)
        writer = threading.Thread(target=lambda: [ff.stdin.write(c.numpy().tobytes()) for c in iter(q.get, None)])
        writer.start()
        dev = mm.get_torch_device()
        n = self._CHUNK_FRAMES
        mm.free_memory(n * W * H * 4 * 20, dev)  # one chunk: ~20 fp32 planes of working set
        up = lambda x, method: comfy.utils.common_upscale(x.movedim(-1, 1), W, H, method, "disabled").movedim(1, -1)
        if seam_match:
            gain, shared, fall, wide = self._seam_gain(composited, image, kwargs, dev)
            fall, wide = (F.interpolate(x, size=(H, W), mode="bilinear", align_corners=False) for x in (fall, wide))
        kw2 = {**kwargs, "equirect_width": composited.shape[2], "equirect_height": composited.shape[1]}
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
                    out.mul_(g.addcmul_(shared[i:i + n], wide).movedim(1, -1).mul_(1 - m).exp_())
                q.put(out.mul_(255).add_(0.5).clamp_(0, 255).to(torch.uint8).cpu())  # as VHS tensor_to_bytes
        finally:
            q.put(None)
            writer.join()
            ff.stdin.close()
            ff.wait()
        mm.soft_empty_cache()
        return {"ui": {"gifs": [{"filename": os.path.basename(path), "subfolder": subfolder, "type": "output",
                                 "format": "video/h264-mp4", "fullpath": path}]}}


NODE_CLASS_MAPPINGS = {"EquirectSourceCompositeGPU": EquirectSourceCompositeGPU, "ImageScaleGPU": ImageScaleGPU,
                       "RectilinearToEquirectGPU": RectilinearToEquirectGPU, "VAEDecodeTiledGPU": VAEDecodeTiledGPU,
                       "VAEEncodeTiledGPU": VAEEncodeTiledGPU, "LatentSourceAnchor": LatentSourceAnchor,
                       "SourcePasteSave": SourcePasteSave}
