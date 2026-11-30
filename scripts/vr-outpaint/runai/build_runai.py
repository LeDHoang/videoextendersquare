"""Build the runai baseline prompts from the committed builders (scripts/vr-outpaint/ltx25).

Usage: build_runai.py [VIDEO [SUFFIX]]   VIDEO in input/ (default tron15s.mp4), SUFFIX on the prompt names (e.g. _ig)

  gqf8ms2        the 3840² baseline on frames 0..120: b25 (c) on the IC-LoRA-merged fp8 transformer, the GPU glue nodes
                 of vrop_fast.py, 768 px VAE tiles, the sparse guide (margin 2) and SourcePasteSave's seam colour match
  gqf8ms2_w      the same on frames 1..121 (warm: run after gqf8ms2 in one ComfyUI)
  gqf8ms2_2k_w   gqf8ms2_w's 2176² output (the 2K baseline): run after gqf8ms2_w, it reuses its latents
What each step changes and what it was measured against: docs/vr-outpaint-180-360-next-steps.md, rounds 3-16.
"""
import copy, json, os, subprocess, sys

B = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(B)
P = f"{B}/prompts"
VIDEO = sys.argv[1] if len(sys.argv) > 1 else "tron15s.mp4"
SUF = sys.argv[2] if len(sys.argv) > 2 else ""
os.makedirs(P, exist_ok=True)
subprocess.run([sys.executable, f"{REPO}/scripts/vr-outpaint/ltx25/build_prompts25.py", P], check=True)
b25 = json.load(open(f"{P}/b25.json"))
for f in ("a23", "b25L0"):
    os.remove(f"{P}/{f}.json")


def warm(p, prefix):
    """Same graph on frames 1..121: the loaders and text encode stay cached, everything else re-runs."""
    p = copy.deepcopy(p)
    p["load"]["inputs"]["skip_first_frames"] = 1
    p["out_comp2"]["inputs"]["filename_prefix"] = prefix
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


def drop_pre(p):
    """pre and i2v feed nothing: i2v is bypassed and returns its latent, so the guide takes the empty latent."""
    p = copy.deepcopy(p)
    del p["pre"], p["i2v"]
    p["guide"]["inputs"]["latent"] = ["empty", 0]
    return p


def pin_geo(p):
    """GeoCalib on the clip's frame 0 for every chunk (warm() shifts `load` only), so all chunks share one geometry."""
    p = copy.deepcopy(p)
    p["loadcal"] = copy.deepcopy(p["load"])
    p["loadcal"]["inputs"].update({"frame_load_cap": 1, "skip_first_frames": 0})
    p["geo"]["inputs"]["image"] = ["loadcal", 0]
    return p


def gpu_fuse(p):
    """dec -> up -> comp2in (r2e2) -> enc2 as one Stage2Bridge, dec2 -> comp2 -> out_comp2 as one DecodePasteSave:
    the same output, the 2176² videos kept on the GPU instead of cached on the CPU between nodes."""
    p = copy.deepcopy(p)
    dec, up, r2e, c1, enc, d2, c2, out = (p[k]["inputs"] for k in ("dec", "up", "r2e2", "comp2in", "enc2", "dec2", "comp2",
                                                                    "out_comp2"))
    # the fused nodes' fixed choices: no wrap, bicubic to r2e2's size, one VAE tiling, one source projection
    assert not c1["wrap_w"] and not c2["wrap_w"] and up["upscale_method"] in ("lanczos", "bicubic") and up["crop"] == "disabled"
    assert (up["width"], up["height"], dec["tile_size"], dec["overlap"], c2["feather_px"]) == (
        r2e["equirect_width"], r2e["equirect_height"], enc["tile_size"], enc["overlap"], out["paste_feather_px"])
    assert all(out[k] == v for k, v in r2e.items() if not k.startswith("equirect_"))
    tone = lambda c: {"tone_match": c["tone_match"], "tone_equalize": c["tone_equalize"]}
    p["s2b"] = {"class_type": "Stage2Bridge", "inputs": {
        **r2e, "vae": dec["vae"], "samples": dec["samples"], **tone(c1), "composite_feather_px": c1["feather_px"],
        "tile_size": dec["tile_size"], "overlap": dec["overlap"], "decode_temporal_size": dec["temporal_size"],
        "decode_temporal_overlap": dec["temporal_overlap"], "encode_temporal_size": enc["temporal_size"],
        "encode_temporal_overlap": enc["temporal_overlap"]}}
    p["cat2"]["inputs"]["video_latent"] = ["s2b", 0]
    p["out_comp2"] = {"class_type": "DecodePasteSave", "inputs": {
        **{k: v for k, v in out.items() if k != "composited"}, **d2, **tone(c2)}}
    for k in ("dec", "comp", "up", "r2e2", "comp2in", "enc2", "dec2", "comp2"):
        del p[k]
    return p


def merged(p):
    """The transformer with the IC-LoRA merged in, in the dtypes UNETLoader's fp8_e4m3fn_fast holds it in (fp8merge.py,
    job_merge.sh): a 21 GB read instead of 42 GB and no LoRA patch per weight."""
    p = copy.deepcopy(p)
    p["unet"]["inputs"]["unet_name"] = "ltx-2.5-22b-distilled-360vroutpaint-fp8.safetensors"
    del p["lora"]
    p["nag"]["inputs"]["model"] = ["unet", 0]
    return p


def big_tiles(p, size):
    p = copy.deepcopy(p)
    p["s2b"]["inputs"]["tile_size"] = p["out_comp2"]["inputs"]["tile_size"] = size
    return p


def sparse(p, margin):
    """Stage 1 without the guide tokens more than margin latent cells from the footage (ICLoRAGuideSparsify)."""
    p = copy.deepcopy(p)
    p["sparse"] = {"class_type": "ICLoRAGuideSparsify", "inputs": {
        "positive": ["guide", 0], "latent": ["guide", 2], "outpaint_mask": ["r2e", 1], "margin_cells": margin}}
    p["cat"]["inputs"]["video_latent"] = ["sparse", 0]
    return p


# b25 with only the 2176² composite saved, fp8 weights and the GPU projection, then the steps above
p = copy.deepcopy(b25)
for k, n in list(p.items()):
    if n["class_type"] == "VHS_VideoCombine" and k != "out_comp2":
        del p[k]
    elif n["class_type"] == "RectilinearToEquirect":
        n["class_type"] = "RectilinearToEquirectGPU"
p["unet"]["inputs"]["weight_dtype"] = "fp8_e4m3fn_fast"
p = paste(p, "out_comp2", "gqf8ms2_comp", seam_match=True)
p = sparse(big_tiles(merged(gpu_fuse(pin_geo(drop_pre(p)))), 768), 2)
runs = {"gqf8ms2": p, "gqf8ms2_w": warm(p, "gqf8ms2_w_comp")}
runs["gqf8ms2_2k_w"] = copy.deepcopy(runs["gqf8ms2_w"])
runs["gqf8ms2_2k_w"]["out_comp2"]["inputs"].update({"equirect_width": 2176, "equirect_height": 2176,
                                                     "filename_prefix": "gqf8ms2_2k_w_comp"})
for k, v in runs.items():
    for n in ("load", "loadcal"):
        v[n]["inputs"]["video"] = VIDEO
    json.dump(v, open(f"{P}/{k}{SUF}.json", "w"), indent=1)
print("built", [k + SUF for k in runs])
