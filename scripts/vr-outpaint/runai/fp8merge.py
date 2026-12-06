"""The LTX-2.5 transformer with the IC-LoRA merged in, in the dtypes ComfyUI's dynamic VRAM loader gives
UNETLoader(fp8_e4m3fn_fast) + the LoRA, so a cold process reads 21 GB instead of 42 GB and applies no LoRA patch
(cwd = the ComfyUI root).
Each LoRA'd weight takes fp8_linear's path: the fp8 cast, the patch in lora_compute_dtype (fp16 on an H100), stochastic
rounding back to fp8 seeded by the module name, with the runai fast stack's --enable-triton-backend (comfy_kitchen's
stochastic rounding). Its random bits depend on the GPU model, so merge on the GPU model that runs it.
comfy-cast modules of at most 16 KB in the file (the q / k norms) stay in the file's dtype: the dynamic loader
force-loads them as they are.
Usage: fp8merge.py UNET LORA OUT"""
import json, os, struct, sys, time
unet, lora_path, out = sys.argv[1:4]
sys.argv = [sys.argv[0], "--enable-triton-backend"]
sys.path.insert(0, ".")
import comfy.options
comfy.options.enable_args_parsing()
import torch
import comfy.float, comfy.lora, comfy.sd, comfy.utils
import comfy.model_management as mm
from safetensors import safe_open
from safetensors.torch import save_file

t0 = time.time()
model = comfy.sd.load_diffusion_model(unet, model_options={"dtype": torch.float8_e4m3fn, "fp8_optimizations": True},
                                      disable_dynamic=True)
model, _ = comfy.sd.load_lora_for_models(model, None, comfy.utils.load_torch_file(lora_path, safe_load=True), 1.0, 0)
print(f"loaded in {time.time() - t0:.0f} s, {len(model.patches)} patched weights", flush=True)
held = model.model.state_dict()
with open(unet, "rb") as f:
    header = json.loads(f.read(struct.unpack("<Q", f.read(8))[0]))
meta = header.pop("__metadata__", None)
dev = mm.get_torch_device()
ct = mm.lora_compute_dtype(dev)
print(f"{torch.cuda.get_device_name(dev)}, patch dtype {ct}", flush=True)
keys = [k for k in header if k.removeprefix("model.") in held]
print(f"{len(keys)} of {len(header)} file keys held, held only: {sorted(set(held) - {k.removeprefix('model.') for k in keys})}",
      flush=True)
# ModelPatcherDynamic.load's rule: module_mem (its tensors in the file's dtypes) <= 16 KB
nbytes = {k.removeprefix("model."): v["data_offsets"][1] - v["data_offsets"][0] for k, v in header.items()}
small = set()
for n, m in model.model.named_modules():
    if hasattr(m, "comfy_cast_weights"):
        ks = [f"{n}.{p}" for p in m.state_dict()]
        if sum(nbytes[k] if k in nbytes else held[k].nbytes for k in ks) <= 16 * 1024:
            small.update(ks)
assert not small & set(model.patches), sorted(small & set(model.patches))
print(f"{len(small & set(nbytes))} tensors of small comfy-cast modules kept in the file's dtype, "
      f"{sum(nbytes[k] for k in small & set(nbytes)) // 1024} KB", flush=True)
sd, n_patched = {}, 0
with safe_open(unet, "pt") as f:
    for k in keys:
        key = k.removeprefix("model.")
        w = held[key]
        if key in small:
            w = f.get_tensor(k)
        elif key in model.patches:
            x = w.to(dev).to(ct)
            x = comfy.lora.calculate_weight(model.patches[key], x, key, intermediate_dtype=ct)
            w = comfy.float.stochastic_rounding(x, w.dtype, seed=comfy.utils.string_to_seed(key.rsplit(".", 1)[0])).cpu()
            n_patched += 1
        sd[k] = w.contiguous()
assert n_patched == len(model.patches), (n_patched, len(model.patches))
dtypes = {}
for v in sd.values():
    dtypes[str(v.dtype)] = dtypes.get(str(v.dtype), 0) + v.numel() * v.element_size()
print("dtypes (GB):", {d: round(b / 1e9, 2) for d, b in dtypes.items()}, flush=True)
save_file(sd, out, metadata=meta)
st = os.stat(out)  # a full quota left holes in it with no error (round 12c)
assert st.st_blocks * 512 >= st.st_size, f"{out}: {st.st_blocks * 512} of {st.st_size} bytes written"
print(f"wrote {out} in {time.time() - t0:.0f} s", flush=True)
