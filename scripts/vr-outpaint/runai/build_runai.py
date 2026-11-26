"""Build the runai experiment prompts from the committed builders (scripts/vr-outpaint/ltx25).

  b25        c baseline, unchanged b25 graph (c = b25_s2comp)
  cfast      b25 + GPU composite, only s2comp saved, x264 veryfast (no NVENC on H100). cfast_w: same on frames 1..121 (warm timing)
  cfastp     cfast + LTX-2.5 weights cast to fp8 (fp8_e4m3fn_fast) + 1024 VAE tiles. cfastp_w: warm
  rdfast     cfast stage 1, stage 2 = refine-details IC-LoRA at 2176² guided by the 2176² composite. rdfast_w: warm
  dfast      d (3840² TiledFusion + refine-details) from b25_s2comp, GPU composite, only comp saved, x264 veryfast
"""
import copy, json, os, subprocess, sys

B = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(B)
P = f"{B}/prompts"
os.makedirs(P, exist_ok=True)
subprocess.run([sys.executable, f"{REPO}/scripts/vr-outpaint/ltx25/build_prompts25.py", P], check=True)
subprocess.run([sys.executable, f"{REPO}/scripts/vr-outpaint/ltx25/build_d.py", P, "b25_s2comp_00001.mp4", "1280"], check=True)
b25 = json.load(open(f"{P}/b25.json"))
d = json.load(open(f"{P}/d.json"))
for f in ("a23", "b25L0"):
    os.remove(f"{P}/{f}.json")


def encode_fast(node, prefix, mbps):
    """H100 has no NVENC, so the fast encode is libx264 -preset veryfast at the baseline's crf 17
    (video_formats/h264veryfast-mp4.json in our VHS install). mbps is unused."""
    node["inputs"].update({"filename_prefix": prefix, "format": "video/h264veryfast-mp4"})


def fast(p, keep, prefix, mbps):
    """GPU composites, fast encode on the kept output, drop the other outputs."""
    p = copy.deepcopy(p)
    for k, n in list(p.items()):
        if n["class_type"] == "VHS_VideoCombine" and k != keep:
            del p[k]
        elif n["class_type"] == "EquirectSourceComposite":
            n["class_type"] = "EquirectSourceCompositeGPU"
    encode_fast(p[keep], prefix, mbps)
    return p


def warm(p, prefix):
    """Same graph on frames 1..121: the loaders and text encode stay cached, everything else re-runs."""
    p = copy.deepcopy(p)
    p["load"]["inputs"]["skip_first_frames"] = 1
    for n in p.values():
        if n["class_type"] in ("VHS_VideoCombine", "SourcePasteSave"):
            n["inputs"]["filename_prefix"] = prefix
    return p


def fp8(p):
    p = copy.deepcopy(p)
    p["unet"]["inputs"]["weight_dtype"] = "fp8_e4m3fn_fast"
    for n in p.values():
        if n["class_type"] in ("VAEDecodeTiled", "VAEEncodeTiled"):
            n["inputs"]["tile_size"] = 1024
    return p


def refine_details(p):
    """Replace b25's stage 2 (plain re-noise to 0.725, 2 steps) with the refine-details IC-LoRA at 2176²,
    following d's graph (empty latent, full 8-step schedule) without tiling."""
    p = copy.deepcopy(p)
    for k in ("enc2", "cat2", "guider2", "noise2", "samp2", "sig2", "sca2", "sep2", "dec2", "comp2", "out_comp2"):
        del p[k]
    W2 = p["up"]["inputs"]["width"]
    p.update({
        "lora_rd": {"class_type": "LTXICLoRALoaderModelOnly", "inputs": {
            "model": ["unet", 0], "lora_name": "ltx-2/ltx-2.5-22b-ic-lora-refine-details-1.0.safetensors",
            "strength_model": 1.0}},
        "pos_rd": copy.deepcopy(d["pos"]),
        "neg_rd": copy.deepcopy(d["neg"]),
        "cond_rd": {"class_type": "LTXVConditioning", "inputs": {
            "positive": ["pos_rd", 0], "negative": ["neg_rd", 0], "frame_rate": 24}},
        "empty_rd": {"class_type": "EmptyLTXVLatentVideo", "inputs": {
            "width": W2, "height": W2, "length": ["size", 2], "batch_size": 1}},
        "guide_rd": {"class_type": "LTXAddVideoICLoRAGuide", "inputs": {
            "positive": ["cond_rd", 0], "negative": ["cond_rd", 1], "vae": ["vvae", 0], "latent": ["empty_rd", 0],
            "image": ["comp2in", 0], "frame_idx": 0, "strength": 1, "latent_downscale_factor": ["lora_rd", 1],
            "crop": "disabled", "use_tiled_encode": True, "tile_size": 512, "tile_overlap": 64,
            "use_streaming": True, "tile_frames": d["guide"]["inputs"]["tile_frames"]}},
        "cat_rd": {"class_type": "LTXVConcatAVLatent", "inputs": {"video_latent": ["guide_rd", 2], "audio_latent": ["alat", 0]}},
        "guider_rd": {"class_type": "CFGGuider", "inputs": {
            "model": ["lora_rd", 0], "positive": ["guide_rd", 0], "negative": ["guide_rd", 1], "cfg": 1}},
        "noise_rd": {"class_type": "RandomNoise", "inputs": {"noise_seed": 42}},
        "samp_rd": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler"}},
        "sig_rd": copy.deepcopy(d["sig"]),
        "sca_rd": {"class_type": "SamplerCustomAdvanced", "inputs": {
            "noise": ["noise_rd", 0], "guider": ["guider_rd", 0], "sampler": ["samp_rd", 0], "sigmas": ["sig_rd", 0],
            "latent_image": ["cat_rd", 0]}},
        "sep_rd": {"class_type": "LTXVSeparateAVLatent", "inputs": {"av_latent": ["sca_rd", 0]}},
        "cropg_rd": {"class_type": "LTXVCropGuides", "inputs": {
            "positive": ["guide_rd", 0], "negative": ["guide_rd", 1], "latent": ["sep_rd", 0]}},
        "dec_rd": copy.deepcopy(p["dec"]),
        "comp_rd": copy.deepcopy(p["comp2in"]),
        "out_comp_rd": copy.deepcopy(p["out_comp"]),
    })
    p["dec_rd"]["inputs"]["samples"] = ["cropg_rd", 2]
    p["comp_rd"]["inputs"]["generated"] = ["dec_rd", 0]
    p["out_comp_rd"]["inputs"]["images"] = ["comp_rd", 0]
    return p


def gpu_up(p):
    """ImageScale (CPU lanczos) -> ImageScaleGPU (GPU bicubic)."""
    p = copy.deepcopy(p)
    for n in p.values():
        if n["class_type"] == "ImageScale":
            n["class_type"] = "ImageScaleGPU"
    return p


def guide_encode(p, key, tiled, size=512, overlap=64):
    """IC-LoRA guide encode: the node warns that tiled guide encodes imprint a grid."""
    p = copy.deepcopy(p)
    p[key]["inputs"].update({"use_tiled_encode": tiled, "tile_size": size, "tile_overlap": overlap})
    return p


def refine_lite(p):
    """c's stage 2 (encode the 2176² composite, re-noise to 0.725, 2 steps) sampled with the
    refine-details IC-LoRA and its guide (comp2in, untiled encode) instead of the outpaint LoRA."""
    p = copy.deepcopy(p)
    p.update({
        "lora_rd": {"class_type": "LTXICLoRALoaderModelOnly", "inputs": {
            "model": ["unet", 0], "lora_name": "ltx-2/ltx-2.5-22b-ic-lora-refine-details-1.0.safetensors",
            "strength_model": 1.0}},
        "pos_rd": copy.deepcopy(d["pos"]),
        "neg_rd": copy.deepcopy(d["neg"]),
        "cond_rd": {"class_type": "LTXVConditioning", "inputs": {
            "positive": ["pos_rd", 0], "negative": ["neg_rd", 0], "frame_rate": 24}},
        "guide_rl": {"class_type": "LTXAddVideoICLoRAGuide", "inputs": {
            "positive": ["cond_rd", 0], "negative": ["cond_rd", 1], "vae": ["vvae", 0], "latent": ["enc2", 0],
            "image": ["comp2in", 0], "frame_idx": 0, "strength": 1, "latent_downscale_factor": ["lora_rd", 1],
            "crop": "disabled", "use_tiled_encode": False, "tile_size": 512, "tile_overlap": 64,
            "use_streaming": True, "tile_frames": d["guide"]["inputs"]["tile_frames"]}},
        "cropg_rl": {"class_type": "LTXVCropGuides", "inputs": {
            "positive": ["guide_rl", 0], "negative": ["guide_rl", 1], "latent": ["sep2", 0]}},
    })
    p["cat2"]["inputs"]["video_latent"] = ["guide_rl", 2]
    p["guider2"]["inputs"].update({"model": ["lora_rd", 0], "positive": ["guide_rl", 0], "negative": ["guide_rl", 1]})
    p["dec2"]["inputs"]["samples"] = ["cropg_rl", 2]
    return p


def d_lite(p):
    """d started from the VAE-encoded (upscaled) c instead of an empty latent: re-noise to 0.725, 2 steps.
    TiledFusion builds its canvas as noise_scaling(sigmas[0], noise, latent), so a non-empty start works."""
    p = copy.deepcopy(p)
    p["enc_dl"] = {"class_type": "VAEEncodeTiled", "inputs": {
        "pixels": ["up", 0], "vae": ["vvae", 0], "tile_size": 512, "overlap": 64, "temporal_size": 500, "temporal_overlap": 64}}
    p["guide"]["inputs"]["latent"] = ["enc_dl", 0]
    p["sig"]["inputs"]["sigmas"] = "0.725, 0.421875, 0.0"
    return p


def gpu_glue(p):
    """RectilinearToEquirect and the tiled VAE nodes -> their vrop_fast GPU versions (same math)."""
    p = copy.deepcopy(p)
    for n in p.values():
        if n["class_type"] in ("RectilinearToEquirect", "VAEDecodeTiled", "VAEEncodeTiled"):
            n["class_type"] += "GPU"
    return p


def anchor(p):
    """Stage 2 with the latent cells inside the source held at the encoded composite (timestep 0)."""
    p = copy.deepcopy(p)
    p["anchor2"] = {"class_type": "LatentSourceAnchor", "inputs": {"samples": ["enc2", 0], "outpaint_mask": ["r2e2", 1]}}
    p["cat2"]["inputs"]["video_latent"] = ["anchor2", 0]
    return p


def paste_4k(p, video):
    """No sampling: a 2176² composite upscaled to 3840² with the source pasted at 3840², where the source keeps
    about its native resolution (it is downscaled at 2176²)."""
    p = gpu_glue(gpu_up(p))
    for k in ("unet", "te", "vvae", "lora", "pos", "neg", "cond", "empty", "guide", "samp", "sig", "tf", "dec"):
        del p[k]
    p["src"]["inputs"]["video"] = video
    p["comp"]["inputs"]["generated"] = ["up", 0]
    return p


def paste(p, keep, prefix, size=3840, seam_match=False):
    """The final save -> SourcePasteSave: the composite upscaled to size² with the source re-projected and pasted at size².
    seam_match: the node's per-frame seam colour match (its default; off in the round-3 runs, as measured)."""
    p = copy.deepcopy(p)
    r2e = next(k for k, n in p.items() if n["class_type"].startswith("RectilinearToEquirect")
               and n["inputs"]["equirect_width"] == p["up"]["inputs"]["width"])
    p[keep] = {"class_type": "SourcePasteSave", "inputs": {
        **p[r2e]["inputs"], "equirect_width": size, "equirect_height": size, "composited": p[keep]["inputs"]["images"],
        "paste_feather_px": 12, "filename_prefix": prefix, "crf": 17, "seam_match": seam_match}}
    return p


def s2_steps3(p):
    """Stage 2 on the last 3 steps of stage 1's distilled schedule (from 0.909375) instead of the last 2."""
    p = copy.deepcopy(p)
    p["sig2"]["inputs"]["sigmas"] = "0.909375, 0.725, 0.421875, 0.0"
    return p


runs = {}
runs["cfast"] = fast(b25, "out_comp2", "cfast_s2comp", 8)
runs["cfast_w"] = warm(runs["cfast"], "cfast_w_s2comp")
runs["cfastp"] = fp8(runs["cfast"])
encode_fast(runs["cfastp"]["out_comp2"], "cfastp_s2comp", 8)
runs["cfastp_w"] = warm(runs["cfastp"], "cfastp_w_s2comp")
runs["rdfast"] = fast(refine_details(b25), "out_comp_rd", "rdfast_s2comp", 8)
runs["rdfast_w"] = warm(runs["rdfast"], "rdfast_w_s2comp")
runs["dfast"] = fast(d, "out_comp", "dfast_comp", 25)
# round 2: GPU upscale, grid fix (untiled guide encode), lighter refine-details, VRAM caps (job env)
runs["cfast2"] = gpu_up(runs["cfast"])
encode_fast(runs["cfast2"]["out_comp2"], "cfast2_s2comp", 8)
runs["cfast2_w"] = warm(runs["cfast2"], "cfast2_w_s2comp")
runs["cfastp2"] = gpu_up(runs["cfastp"])
encode_fast(runs["cfastp2"]["out_comp2"], "cfastp2_s2comp", 8)
runs["cfastp2_w"] = warm(runs["cfastp2"], "cfastp2_w_s2comp")
runs["rdnt"] = guide_encode(gpu_up(runs["rdfast"]), "guide_rd", False)
encode_fast(runs["rdnt"]["out_comp_rd"], "rdnt_s2comp", 8)
runs["rdt512o256"] = guide_encode(gpu_up(runs["rdfast"]), "guide_rd", True, 512, 256)  # node max: 512 / 256
encode_fast(runs["rdt512o256"]["out_comp_rd"], "rdt512o256_s2comp", 8)
runs["cfastp2s"] = copy.deepcopy(runs["cfastp2"])  # fp8 weights, cfast's VAE tiles (1024 tiles OOM at 32 GB)
for k, n in runs["cfast2"].items():
    if n["class_type"] in ("VAEDecodeTiled", "VAEEncodeTiled"):
        runs["cfastp2s"][k]["inputs"]["tile_size"] = n["inputs"]["tile_size"]
encode_fast(runs["cfastp2s"]["out_comp2"], "cfastp2s_s2comp", 8)
runs["rdlite"] = fast(gpu_up(refine_lite(b25)), "out_comp2", "rdlite_s2comp", 8)
runs["rdlite_w"] = warm(runs["rdlite"], "rdlite_w_s2comp")
runs["dlite"] = guide_encode(fast(gpu_up(d_lite(d)), "out_comp", "dlite_comp", 25), "guide", False)
# round 3: GPU glue (projection, VAE tile blend), source-anchored stage 2, 3840² source paste on cfastp2s
runs["cfastp2s_w"] = warm(runs["cfastp2s"], "cfastp2s_w_s2comp")
runs["cfastp2s_g"] = gpu_glue(runs["cfastp2s"])
encode_fast(runs["cfastp2s_g"]["out_comp2"], "cfastp2s_g_s2comp", 8)
runs["cfastp2s_g_w"] = warm(runs["cfastp2s_g"], "cfastp2s_g_w_s2comp")
runs["cfastp2s_ga"] = anchor(runs["cfastp2s_g"])
encode_fast(runs["cfastp2s_ga"]["out_comp2"], "cfastp2s_ga_s2comp", 8)
runs["c4k"] = paste_4k(runs["dfast"], "cfastp2s_s2comp_00001.mp4")
encode_fast(runs["c4k"]["out_comp"], "c4k_comp", 25)
# round 3b: the fused 3840² source paste, and a 3-step stage 2, on cfastp2s_g
runs["cfastp2s_gp"] = paste(runs["cfastp2s_g"], "out_comp2", "cfastp2s_gp_comp")
runs["cfastp2s_gp_w"] = warm(runs["cfastp2s_gp"], "cfastp2s_gp_w_comp")
runs["cfastp2s_g3"] = s2_steps3(runs["cfastp2s_g"])
encode_fast(runs["cfastp2s_g3"]["out_comp2"], "cfastp2s_g3_s2comp", 8)
runs["cfastp2s_g3p"] = paste(runs["cfastp2s_g3"], "out_comp2", "cfastp2s_g3p_comp")
runs["cfastp2s_g3p_w"] = warm(runs["cfastp2s_g3p"], "cfastp2s_g3p_w_comp")
# round 3c: the same graphs with SourcePasteSave as a detail transfer (job f's pasted the 3840² source over the
# upscaled composite, which already holds the 2176² blend: a second, steeper blend and a stronger seam)
runs["cfastp2s_gq"] = paste(runs["cfastp2s_g"], "out_comp2", "cfastp2s_gq_comp")
runs["cfastp2s_gq_w"] = warm(runs["cfastp2s_gq"], "cfastp2s_gq_w_comp")
runs["cfastp2s_g3q"] = paste(runs["cfastp2s_g3"], "out_comp2", "cfastp2s_g3q_comp")
runs["cfastp2s_g3q_w"] = warm(runs["cfastp2s_g3q"], "cfastp2s_g3q_w_comp")
# round 3d: cfastp2s_gq + SourcePasteSave's seam colour match = the 3840² baseline (cfastp2s stays the 2176² one)
runs["cfastp2s_gqs"] = paste(runs["cfastp2s_g"], "out_comp2", "cfastp2s_gqs_comp", seam_match=True)
runs["cfastp2s_gqs_w"] = warm(runs["cfastp2s_gqs"], "cfastp2s_gqs_w_comp")
for k, v in runs.items():
    json.dump(v, open(f"{P}/{k}.json", "w"), indent=1)
print("built b25", list(runs))
