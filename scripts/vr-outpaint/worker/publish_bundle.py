"""Build one model bundle and upload it to R2 (spec §5.12). Run on a GPU pod of that class (the fp8 merge's stochastic
rounding depends on the GPU model), in a run folder set up by runai/setup_env.sh with the bf16 sources in comfy/models
(runpod/dl.sh's list).

Usage: publish_bundle.py --gpu-class h100 --bundle 2026-12-06 [--run /opt/vrop/run] [--dest DIR]
  1. the fp8 merge (job_merge.sh) unless the merged transformer is there
  2. the text encode cached: a 1 s test clip through the worker's render (handler.render), so te_cache/ holds the
     encode under the same key a worker computes (the text encoder stub keeps the file's size and mtime)
  3. manifest.json (sizes, sha256, the stub), then the files to bundles/<bundle>/<gpu_class>/ and the manifest last
Writes need R2 creds that can write the bucket: VROP_MODELS_R2_ENDPOINT, VROP_MODELS_R2_ACCESS_KEY_ID,
VROP_MODELS_R2_SECRET_ACCESS_KEY (the workers' token is read-only). A bundle is never overwritten.
--dest DIR writes to DIR/bundles/<bundle>/<gpu_class>/ instead of R2 (a copy:DIR source for ensure_models), no creds."""
import argparse, json, os, shutil, subprocess, sys
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("--gpu-class", required=True)
ap.add_argument("--bundle", required=True)
ap.add_argument("--run", default=os.environ.get("VROP_RUN", "/opt/vrop/run"))
ap.add_argument("--dest")
a = ap.parse_args()
RUN = Path(a.run)
M = RUN / "comfy" / "models"
os.environ["VROP_RUN"] = str(RUN)
os.environ["VROP_MODELS_DIR"] = str(M)
os.environ["VROP_TE_CACHE"] = str(M / "te_cache")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import handler, media, models  # noqa: E402

FP8 = "diffusion_models/ltx-2.5-22b-distilled-360vroutpaint-fp8.safetensors"
VAES = ["vae/ltx-2.5-video-vae-bf16.safetensors", "vae/ltx-2.5-audio-vae-bf16.safetensors"]
TE = "text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors"

pre = models.prefix(a.bundle, a.gpu_class)
if a.dest:
    if (Path(a.dest) / pre / "manifest.json").exists():
        sys.exit(f"{a.dest}/{pre} is already published")
else:
    s3, bucket = models._r2_client(), models.bucket()
    try:
        s3.head_object(Bucket=bucket, Key=pre + "manifest.json")
        sys.exit(f"{pre} is already published")
    except s3.exceptions.ClientError as e:
        if e.response["Error"]["Code"] not in ("404", "NoSuchKey", "NotFound"):
            raise

if not (M / FP8).exists():
    subprocess.run(["sh", str(RUN / "job_merge.sh")], check=True)

shutil.rmtree(M / "te_cache", ignore_errors=True)
clip = RUN / "input" / "publish_te.mp4"
subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:d=1", "-c:v", "libx264",
                "-pix_fmt", "yuv420p", str(clip)], check=True)
handler.MODELS.update(source="publish", seconds=0.0)  # the models are this pod's own: no ensure_models
try:
    for p in handler.render(clip.name, 17, 3600):
        p.unlink()
finally:
    if handler._comfy:
        handler._comfy.terminate()
        handler._comfy.wait(60)
    clip.unlink()
te = sorted(str(p.relative_to(M)) for p in (M / "te_cache").glob("*.pt"))
assert te, "no cached text encode in te_cache/"

st = (M / TE).stat()
manifest = {"bundle": a.bundle, "gpu_class": a.gpu_class,
            "files": [{"path": p, "bytes": (M / p).stat().st_size, "sha256": media.sha256(M / p)} for p in [FP8, *VAES, *te]],
            "stubs": [{"path": TE, "bytes": st.st_size, "mtime_ns": st.st_mtime_ns}]}
(M / "manifest.json").write_text(json.dumps(manifest, indent=1))
print(json.dumps(manifest, indent=1), flush=True)
for f in manifest["files"]:
    if a.dest:
        (Path(a.dest) / pre / f["path"]).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(M / f["path"], Path(a.dest) / pre / f["path"])
    else:
        s3.upload_file(str(M / f["path"]), bucket, pre + f["path"])
    print("uploaded", f["path"], flush=True)
if a.dest:  # last: the bundle is complete
    shutil.copyfile(M / "manifest.json", Path(a.dest) / pre / "manifest.json")
else:
    s3.upload_file(str(M / "manifest.json"), bucket, pre + "manifest.json")
print("PUBLISHED", pre, flush=True)
