"""EquirectSourceComposite on the GPU, for the "fast" outpaint runs.

The stock node works on generated.device (CPU after VAE decode) with chunks of
8 Mpx, i.e. one frame at a time at 2176². This wrapper moves `generated` to the
GPU (the node moves source and mask chunks to generated.device itself), raises
the chunk to 64 Mpx and returns the result on the CPU. Same math, same output.

ImageScaleGPU: ImageScale on the GPU in 16-frame chunks. lanczos (CPU/PIL only)
becomes bicubic, clamped to [0, 1].

VROP_VRAM_CAP_GB=N caps this process's CUDA allocations at N GB (hard OOM above),
to emulate a smaller card. Pair it with --reserve-vram so ComfyUI plans for N GB.

SIGUSR1 dumps all Python stacks to stderr (the runner sends it on timeout).
"""
import faulthandler
import logging
import os
import signal
import torch
import comfy.model_management as mm
import comfy.utils

faulthandler.register(signal.SIGUSR1, all_threads=True)

if os.environ.get("VROP_VRAM_CAP_GB"):
    _total = torch.cuda.get_device_properties(0).total_memory
    torch.cuda.set_per_process_memory_fraction(min(1.0, float(os.environ["VROP_VRAM_CAP_GB"]) * 1024 ** 3 / _total))


def _base():
    import nodes
    return nodes.NODE_CLASS_MAPPINGS["EquirectSourceComposite"]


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


NODE_CLASS_MAPPINGS = {"EquirectSourceCompositeGPU": EquirectSourceCompositeGPU, "ImageScaleGPU": ImageScaleGPU}
