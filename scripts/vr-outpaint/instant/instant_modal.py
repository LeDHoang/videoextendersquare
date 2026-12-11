"""Instant tier prototype on Modal: one keyframe -> 360 ERP panorama (FLUX.2 klein base 4B + nomadoor 360 ERP
outpaint LoRA, both Apache-2.0), then the front 180° with the source video pasted on top, its light matched per frame.

Usage (from scripts/vr-outpaint):
  modal run instant/instant_modal.py::fetch                 # weights to the vrop-weights volume (CPU, once)
  modal run instant/instant_modal.py::proto --clip CLIP --out DIR [--seconds 5.0417]

Settings follow the LoRA's reference ComfyUI workflow: base model (not distilled), LoRA 0.9, 20 euler steps, cfg 5,
2048x1024, the source projected from a pinhole view onto a #00ff00 canvas. Placement: yaw 0, pitch 0, roll 0, FOV
from GeoCalib on the keyframe. In production the composite runs in the player; here it is baked to an mp4 to look at.
"""
import io, json, math, os, subprocess, time
from pathlib import Path

import modal

app = modal.App("vrop-instant-proto")
weights = modal.Volume.from_name("vrop-weights", version=2)
W_DIR = "/vol/instant"
BASE, LORA = "black-forest-labs/FLUX.2-klein-base-4B", "nomadoor/flux-2-klein-4B-360-erp-outpaint-lora"
LORA_FILE = "flux-2-klein-4B-360-erp-outpaint-lora_V1.safetensors"
TRIGGER = ("Fill the green spaces according to the image. Outpaint as a seamless 360 equirectangular panorama (2:1). "
           "Keep the horizon level. Match left and right edges.")
NEG = "text, worst quality, blurry, ugly"
OUT = 2176  # the side of the 180° output, as the c_comp demo clips

image = (modal.Image.debian_slim(python_version="3.12").apt_install("ffmpeg", "git")
         .pip_install("torch==2.8.0", "torchvision", "transformers>=4.56", "accelerate", "safetensors", "peft",
                      "sentencepiece", "huggingface_hub[hf_xet]", "opencv-python-headless", "pillow", "numpy")
         .pip_install("git+https://github.com/huggingface/diffusers", "git+https://github.com/cvg/GeoCalib")
         .env({"HF_HUB_CACHE": f"{W_DIR}/hf"}))


def erp_maps(w, h, f, out_w, out_h, lon0, lon1):
    """cv2.remap maps from an ERP (lon lon0..lon1, lat 90..-90 degrees) of out_w x out_h to a pinhole image w x h with
    focal f px, looking along +z (lon 0, lat 0). Pixels behind the camera map outside."""
    import numpy as np
    lon = np.radians(np.linspace(lon0, lon1, out_w, endpoint=False) + (lon1 - lon0) / out_w / 2)
    lat = np.radians(90 - (np.arange(out_h) + 0.5) * 180 / out_h)
    lon, lat = np.meshgrid(lon, lat)
    x, y, z = np.cos(lat) * np.sin(lon), -np.sin(lat), np.cos(lat) * np.cos(lon)
    zs = np.where(z > 1e-6, z, np.nan)
    u, v = f * x / zs + w / 2 - 0.5, f * y / zs + h / 2 - 0.5
    return np.nan_to_num(u, nan=-1e4).astype(np.float32), np.nan_to_num(v, nan=-1e4).astype(np.float32)


@app.function(image=image, volumes={"/vol": weights}, cpu=8, timeout=3600)
def fetch():
    from huggingface_hub import hf_hub_download, snapshot_download
    t = time.time()
    snapshot_download(BASE)
    hf_hub_download(LORA, LORA_FILE)
    weights.commit()
    print(f"weights in {time.time() - t:.0f} s", flush=True)


@app.cls(image=image, gpu="H100!", volumes={"/vol": weights}, timeout=1800, scaledown_window=10)
class Pano:
    @modal.enter()
    def load(self):
        import torch
        from diffusers import Flux2KleinPipeline
        from geocalib import GeoCalib
        from huggingface_hub import hf_hub_download
        t = time.time()
        self.pipe = Flux2KleinPipeline.from_pretrained(BASE, torch_dtype=torch.bfloat16).to("cuda")
        self.pipe.load_lora_weights(hf_hub_download(LORA, LORA_FILE), adapter_name="erp")
        self.pipe.set_adapters(["erp"], [0.9])
        self.geo = GeoCalib().to("cuda")
        self.load_s = round(time.time() - t, 1)
        import inspect
        self.call_args = set(inspect.signature(self.pipe.__call__).parameters)

    @modal.method()
    def run(self, frame_jpg: bytes, seed: int = 12345) -> dict:
        import cv2, numpy as np, torch
        from PIL import Image
        t0 = time.time()
        frame = cv2.imdecode(np.frombuffer(frame_jpg, np.uint8), cv2.IMREAD_COLOR)
        h, w = frame.shape[:2]
        Path("/tmp/k.jpg").write_bytes(frame_jpg)
        try:
            cam = self.geo.calibrate(self.geo.load_image("/tmp/k.jpg").to("cuda"))["camera"]
            vfov = float(cam.vfov.reshape(-1)[0])
        except Exception as e:  # a fixed guess keeps the prototype going; reported
            print("GeoCalib failed:", repr(e), flush=True)
            vfov = math.radians(45)
        f = (h / 2) / math.tan(vfov / 2)
        t1 = time.time()
        mx, my = erp_maps(w, h, f, 2048, 1024, -180, 180)
        ctrl = cv2.remap(frame, mx, my, cv2.INTER_AREA if w > 2048 else cv2.INTER_LINEAR,
                         borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 255, 0))
        kw = dict(prompt=TRIGGER, image=Image.fromarray(ctrl[..., ::-1]), height=1024, width=2048,
                  num_inference_steps=20, guidance_scale=5.0, generator=torch.Generator("cuda").manual_seed(seed))
        if "negative_prompt" in self.call_args:
            kw["negative_prompt"] = NEG
        torch.cuda.synchronize()
        t2 = time.time()
        pano = np.asarray(self.pipe(**kw).images[0])[..., ::-1]
        torch.cuda.synchronize()
        t3 = time.time()
        enc = lambda a: cv2.imencode(".png", a)[1].tobytes()
        return {"control": enc(ctrl), "pano": enc(pano), "f_px": float(f), "w": int(w), "h": int(h), "vfov_deg": float(math.degrees(vfov)),
                "hfov_deg": float(math.degrees(2 * math.atan(w / 2 / f))), "load_s": self.load_s,
                "geocalib_s": round(t1 - t0, 2), "diffusion_s": round(t3 - t2, 2), "total_s": round(t3 - t0, 2),
                "negative_prompt_used": "negative_prompt" in kw, "peak_vram_gib": round(torch.cuda.max_memory_allocated() / 2 ** 30, 1)}


@app.function(image=image, cpu=8, memory=16384, timeout=1800)
def composite(clip: bytes, pano_png: bytes, f_px: float) -> dict:
    """The player's job, baked: the pano's front 180° at OUT², the source frames pasted with a 48 px feather, and the
    pano's colour scaled per frame towards the source's along the footage border (EMA 0.85, gain 0.5..2, full at the
    border, half far from it)."""
    import cv2, numpy as np
    t0 = time.time()
    Path("/tmp/c.mp4").write_bytes(clip)
    p = json.loads(subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                                   "-of", "json", "/tmp/c.mp4"], capture_output=True, text=True).stdout)["streams"][0]
    w, h = p["width"], p["height"]
    pano = cv2.imdecode(np.frombuffer(pano_png, np.uint8), cv2.IMREAD_COLOR)
    front = cv2.resize(pano[:, pano.shape[1] // 4: 3 * pano.shape[1] // 4], (OUT, OUT), interpolation=cv2.INTER_CUBIC)
    front = front.astype(np.float32)
    mx, my = erp_maps(w, h, f_px, OUT, OUT, -90, 90)
    inside = ((mx >= 0) & (mx <= w - 1) & (my >= 0) & (my <= h - 1)).astype(np.uint8)
    dist_in = cv2.distanceTransform(inside, cv2.DIST_L2, 5)
    dist_out = cv2.distanceTransform(1 - inside, cv2.DIST_L2, 5)
    alpha = np.clip(dist_in / 48, 0, 1)[..., None].astype(np.float32)
    band_in, band_out = (dist_in > 4) & (dist_in < 40), (dist_out > 4) & (dist_out < 40)
    weight = (0.5 + 0.5 * np.exp(-dist_out / 300))[..., None].astype(np.float32)
    dec = subprocess.Popen(["ffmpeg", "-v", "error", "-i", "/tmp/c.mp4", "-f", "rawvideo", "-pix_fmt", "bgr24", "-"],
                           stdout=subprocess.PIPE)
    enc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{OUT}x{OUT}",
                            "-r", "24", "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
                            "-pix_fmt", "yuv420p", "/tmp/o.mp4"], stdin=subprocess.PIPE)
    gain, n, poster = None, 0, None
    pano_out = front[band_out].mean(0)
    while (buf := dec.stdout.read(w * h * 3)) and len(buf) == w * h * 3:
        fr = np.frombuffer(buf, np.uint8).reshape(h, w, 3)
        src = cv2.remap(fr, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE).astype(np.float32)
        g = np.clip((src[band_in].mean(0) + 1) / (pano_out + 1), 0.5, 2.0)
        gain = g if gain is None else 0.85 * gain + 0.15 * g
        bg = front * (1 + (gain - 1) * weight)
        out = np.clip(bg * (1 - alpha) + src * alpha, 0, 255).astype(np.uint8)
        enc.stdin.write(out.tobytes())
        if n == 60:
            poster = cv2.imencode(".jpg", out, [cv2.IMWRITE_JPEG_QUALITY, 90])[1].tobytes()
        n += 1
    enc.stdin.close()
    enc.wait()
    dec.wait()
    return {"mp4": Path("/tmp/o.mp4").read_bytes(), "poster": poster, "frames": n, "composite_s": round(time.time() - t0, 1),
            "source_share_pct": round(float(100 * inside.mean()), 1)}


@app.local_entrypoint()
def proto(clip: str, out: str, seconds: float = 121 / 24):
    """The first `seconds` of clip at 24 fps (the c_comp demo span), keyframe = its frame 0."""
    o = Path(out)
    o.mkdir(parents=True, exist_ok=True)
    trim = o / "source_5s.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", clip, "-t", f"{seconds}", "-r", "24", "-an", "-c:v", "libx264",
                    "-crf", "16", "-pix_fmt", "yuv420p", str(trim)], check=True)
    key = subprocess.run(["ffmpeg", "-v", "error", "-i", str(trim), "-frames:v", "1", "-q:v", "2", "-f", "image2pipe",
                          "-vcodec", "mjpeg", "-"], capture_output=True, check=True).stdout
    t = time.time()
    r = Pano().run.remote(key)
    wall = round(time.time() - t, 1)
    for k in ("control", "pano"):
        (o / f"{k}.png").write_bytes(r.pop(k))
    c = composite.remote(trim.read_bytes(), (o / "pano.png").read_bytes(), r["f_px"])
    (o / "instant_180.mp4").write_bytes(c.pop("mp4"))
    (o / "instant_poster.jpg").write_bytes(c.pop("poster"))
    rep = {**r, "pano_wall_s": wall, **c}
    (o / "report.json").write_text(json.dumps(rep, indent=1))
    print(json.dumps(rep, indent=1))
