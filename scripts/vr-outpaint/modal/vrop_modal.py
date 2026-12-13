"""Extend+ worker on Modal: a cold-start test against the RunPod numbers (docs/extend-plus-cold-start-plan.md).

Runs the same worker code as the RunPod image (worker/handler.py, contract v1), with the model bundle baked into the
image and ComfyUI started in @modal.enter. No R2: the bf16 sources come from Hugging Face into the Modal Volume
vrop-weights, and the H100 bundle is built on a Modal H100 (the fp8 merge's rounding depends on the GPU model).

One-time, in order (from scripts/vr-outpaint):
  modal secret create vrop-hf HF_TOKEN=...          # Lightricks/LTX-2.5 is gated
  modal run modal/vrop_modal.py::fetch_raw          # ~75 GB from Hugging Face into vrop-weights/raw (CPU only)
  modal run modal/vrop_modal.py::build_bundle       # fp8 merge + cached text encode on an H100 -> vrop-weights/bundles
Test (the first call is a cold start, the rest are warm):
  modal run modal/vrop_modal.py::test --clip <path to a clip> --runs 2
  modal volume get vrop-out <job_id>/master.mp4 .
"""
import time
from pathlib import Path

import modal

_T0 = time.time()  # the container's process start: the billed boot begins about here

BUNDLE, GPU_CLASS = "2026-12-11", "h100"
HERE = Path(__file__).resolve().parent.parent  # scripts/vr-outpaint
SRC = "/opt/vrop/scripts/vr-outpaint"
RUN = "/opt/vrop/run"
MODELS = f"{RUN}/comfy/models"
RAW = [  # runai/setup_env.sh's list: (repo, file, models subdir for local_dir)
    ("Lightricks/LTX-2.5", "diffusion_models/ltx-2.5-22b-distilled-transformer-bf16.safetensors", ""),
    ("Lightricks/LTX-2.5", "text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors", ""),
    ("Lightricks/LTX-2.5", "vae/ltx-2.5-video-vae-bf16.safetensors", ""),
    ("Lightricks/LTX-2.5", "vae/ltx-2.5-audio-vae-bf16.safetensors", ""),
    ("Lightricks/LTX-2.5-22b-IC-LoRA-Refine-Details", "ltx-2.5-22b-ic-lora-refine-details-1.0.safetensors", "loras/ltx-2"),
    ("TheBurgstall/VR-360-Outpaint-LTX2.3-IC-LoRA", "360vroutpaint_v2_step07000.safetensors", "loras/ltx-2"),
]

app = modal.App("vrop-extend-plus")
build_app = modal.App("vrop-extend-plus-build")  # its own app: running it never builds the worker image
weights = modal.Volume.from_name("vrop-weights", create_if_missing=True, version=2)
out = modal.Volume.from_name("vrop-out", create_if_missing=True, version=2)
# A running job's stage and progress, keyed by its FunctionCall id: server/extend_plus/backends/modal.py reads it.
progress = modal.Dict.from_name("vrop-extend-plus-progress", create_if_missing=True)

# worker/Dockerfile without the bundle: the same base, apt packages and setup_env.sh (minus its model download)
base = (
    modal.Image.from_registry("nvidia/cuda:12.8.1-runtime-ubuntu24.04", add_python="3.12")
    .apt_install("ca-certificates", "curl", "git", "ffmpeg", "build-essential")
    .add_local_dir(HERE / "runai", f"{SRC}/runai", copy=True)
    .add_local_dir(HERE / "ltx25", f"{SRC}/ltx25", copy=True)
    .run_commands(
        f"B={RUN} && mkdir -p $B/input && cp {SRC}/runai/* $B/ && touch /opt/vrop/.env"
        " && sed '/^\\$PY - <<PYEOF/,/^PYEOF/d' $B/setup_env.sh > $B/setup_nodl.sh && sh $B/setup_nodl.sh"
        " && $B/.uv/uv pip install -p $B/venv/bin/python boto3"
        ' && $B/venv/bin/python -c "from geocalib import GeoCalib; GeoCalib(weights=\'pinhole\')"'
        " && rm -rf $B/.uvcache /opt/vrop/.env"
    )
    .add_local_dir(HERE / "worker", f"{SRC}/worker", copy=True)
    .env({"VROP_RUN": RUN, "PYTHONUNBUFFERED": "1"})
)


def _bake():
    """The bundle from the volume into the image (ensure_models' copy: source, hashed), the stubs left for the start."""
    import json, sys
    sys.path.insert(0, f"{SRC}/worker")
    import models
    print(models.ensure_models(BUNDLE, GPU_CLASS, Path(MODELS), "copy:/vol"), flush=True)
    for s in json.loads((Path(MODELS) / "manifest.json").read_text()).get("stubs", []):
        (Path(MODELS) / s["path"]).unlink()


def _warm():
    """One 1 s render (17 frames, as publish_bundle) on this GPU class at build time, so the image holds the compiled Triton kernels
    (TRITON_CACHE_DIR): a cold worker loads them instead of compiling."""
    import subprocess, sys
    sys.path.insert(0, f"{SRC}/worker")
    import handler
    clip = Path(RUN) / "input" / "warm.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:d=1", "-c:v", "libx264",
                    "-pix_fmt", "yuv420p", str(clip)], check=True)
    t = time.time()
    try:
        for p in handler.render(clip.name, 17, 1800):
            p.unlink()
    finally:
        handler._stop()
        clip.unlink()
    n = sum(1 for _ in Path(CACHE, "triton").rglob("*") if _.is_file())
    print(f"warm render {time.time() - t:.0f} s, {n} files in the Triton cache", flush=True)


CACHE = "/opt/vrop/cache"
worker_image = (
    base.run_function(_bake, volumes={"/vol": weights})
    .env({"VROP_BUNDLE": BUNDLE, "VROP_GPU_CLASS": GPU_CLASS, "VROP_MODEL_SOURCES": "local",
          "TRITON_CACHE_DIR": f"{CACHE}/triton", "TORCHINDUCTOR_CACHE_DIR": f"{CACHE}/inductor"})
    .run_function(_warm, gpu="H100!", cpu=10, memory=98304, timeout=1800)
)


def _prefetch() -> float:
    """Every bundle file read once (16 threads, 256 MiB ranges) so the load into VRAM reads the page cache, not the
    image's lazily loaded files. Runs while ComfyUI imports."""
    import json, os
    from concurrent.futures import ThreadPoolExecutor
    t = time.time()
    m = json.loads((Path(MODELS) / "manifest.json").read_text())
    part = 256 << 20
    jobs = [(f["path"], a, min(part, f["bytes"] - a)) for f in m["files"] for a in range(0, f["bytes"], part)]

    def rd(j):
        fd = os.open(Path(MODELS) / j[0], os.O_RDONLY)
        try:
            off, end = j[1], j[1] + j[2]
            while off < end:
                n = len(os.pread(fd, min(16 << 20, end - off), off))
                if not n:
                    break
                off += n
        finally:
            os.close(fd)

    with ThreadPoolExecutor(16) as ex:
        list(ex.map(rd, jobs))
    return round(time.time() - t, 1)


@build_app.function(image=modal.Image.debian_slim().pip_install("huggingface_hub[hf_xet]"),
              secrets=[modal.Secret.from_name("vrop-hf")], volumes={"/vol": weights}, cpu=8, timeout=4 * 3600)
def fetch_raw():
    """The bf16 sources into vrop-weights/raw/models (skips files already there)."""
    import os
    from huggingface_hub import hf_hub_download
    os.environ["HF_XET_HIGH_PERFORMANCE"] = "1"
    for repo, f, sub in RAW:
        d = Path("/vol/raw/models") / sub
        if (d / f).exists():
            print("have", d / f, flush=True)
            continue
        t = time.time()
        p = hf_hub_download(repo, f, local_dir=str(d))
        print(f"OK {p} {Path(p).stat().st_size / 1e9:.1f} GB {time.time() - t:.0f} s", flush=True)
    weights.commit()


@build_app.function(image=base, gpu="H100!", cpu=10, memory=131072, volumes={"/vol": weights}, timeout=2 * 3600)
def build_bundle():
    """publish_bundle.py on this H100 with the sources copied to local disk, written to vrop-weights/bundles."""
    import shutil, subprocess
    from concurrent.futures import ThreadPoolExecutor
    raw = Path("/vol/raw/models")
    files = [p for p in raw.rglob("*.safetensors")]
    assert len(files) == len(RAW), f"{len(files)} sources in {raw}, want {len(RAW)}: run fetch_raw first"
    t = time.time()

    def cp(p):
        d = Path(MODELS) / p.relative_to(raw)
        d.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(p, d)

    list(ThreadPoolExecutor(len(files)).map(cp, files))
    print(f"sources copied in {time.time() - t:.0f} s", flush=True)
    fp8 = "diffusion_models/ltx-2.5-22b-distilled-360vroutpaint-fp8.safetensors"
    kept = Path(f"/vol/merged/{GPU_CLASS}/{fp8}")  # a merge from an earlier failed build: publish_bundle skips it
    if kept.exists():
        shutil.copyfile(kept, Path(MODELS) / fp8)
    try:
        subprocess.run(["python", f"{SRC}/worker/publish_bundle.py", "--gpu-class", GPU_CLASS, "--bundle", BUNDLE,
                        "--run", RUN, "--dest", "/vol"], check=True)
    finally:
        log = Path(RUN) / "logs" / "worker.comfy.log"
        if log.exists():
            print("--- worker.comfy.log (tail) ---\n" + "\n".join(log.read_text(errors="replace").splitlines()[-60:]))
        if not kept.exists() and (Path(MODELS) / fp8).exists():
            kept.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(Path(MODELS) / fp8, kept)
        weights.commit()


# Where each stage of a job sits in its progress (the render is the long middle).
_SPAN = {"starting": (0.0, 0.0), "download": (0.0, 0.04), "normalise": (0.04, 0.06), "render": (0.06, 0.94),
         "encode": (0.94, 0.97), "upload": (0.97, 1.0)}
# Seconds of the render's long nodes for a 15 s clip (361 frames) on the H100, 2026-12-10; any other node counts 2.
_NODE_S = {"sca": 70.0, "s2b": 23.0, "sca2": 150.0, "out_comp2": 100.0}


class _Progress:
    """The running job's stage and fraction, written to `progress` under its FunctionCall id at most every 2 s
    (and on each stage change). Only ever moves forward."""

    def __init__(self, key: str):
        import threading
        self.key, self.stage, self.frac, self.sent = key, "starting", 0.0, 0.0
        self.lock = threading.Lock()

    def set(self, stage: str, inner: float = 0.0) -> None:
        a, b = _SPAN[stage]
        frac = a + (b - a) * max(0.0, min(1.0, inner))
        with self.lock:
            changed = stage != self.stage
            self.stage, self.frac = stage, max(self.frac, frac)
            now = time.time()
            if not changed and now - self.sent < 2:
                return
            self.sent = now
            entry = {"stage": self.stage, "progress": round(self.frac, 3), "at": now}
        try:
            progress.put(self.key, entry)
        except Exception:
            pass  # progress is a nicety: never fail a job over it

    def close(self) -> None:
        try:
            progress.pop(self.key, None)
        except Exception:
            pass


def _watch_render(handler, track: "_Progress", frames: int):
    """Follow the render in ComfyUI's log (VROP_NODE_TIMES: "VROP_NODE <id> <seconds>" after each node) and turn it
    into the render's share of the job: done nodes by their expected seconds, plus the time since the last one,
    capped short of the next. Returns a stop function."""
    import json, threading
    stop = threading.Event()
    scale = frames / 361
    log = Path(RUN) / "logs" / "worker.comfy.log"
    offset = log.stat().st_size if log.exists() else 0

    def weight(node):
        return _NODE_S.get(node, 2.0) * scale

    def total():
        try:
            return sum(weight(n) for name in handler.PROMPTS
                       for n in json.loads((Path(RUN) / "prompts" / f"{name}.json").read_text()))
        except Exception:
            return None  # the prompts are written at the render's start

    def run():
        nonlocal offset
        done, last, whole = 0.0, time.time(), None
        while not stop.wait(1):
            try:
                whole = whole or total()
                with open(log, errors="replace") as f:
                    f.seek(offset)
                    chunk = f.read()
                    offset = f.tell()
                for line in chunk.splitlines():
                    if "VROP_NODE" in line:
                        done += weight(line[line.index("VROP_NODE"):].split()[1])
                        last = time.time()
                if whole:
                    running = min(time.time() - last, 0.95 * max(0.0, whole - done))
                    track.set("render", min(1.0, (done + running) / whole))
            except Exception:
                pass  # progress is a nicety: the stages still move

    threading.Thread(target=run, daemon=True).start()
    return stop.set


def _hook(handler) -> dict:
    """Wrap the handler's steps so each one marks the running job's stage. Returns the slot holding that job's
    _Progress (one job at a time per container)."""
    slot = {"track": None}

    def mark(module, name, stage):
        fn = getattr(module, name)

        def wrapped(*args, **kwargs):
            if slot["track"]:
                slot["track"].set(stage)
            return fn(*args, **kwargs)
        setattr(module, name, wrapped)

    mark(handler.media, "download", "download")
    mark(handler.media, "normalise", "normalise")
    mark(handler.media, "mux_audio", "encode")
    mark(handler.media, "put_file", "upload")
    render = handler.render

    def tracked_render(video, frames, timeout):
        track = slot["track"]
        if not track:
            return render(video, frames, timeout)
        track.set("render")
        stop = _watch_render(handler, track, frames)
        try:
            return render(video, frames, timeout)
        finally:
            stop()
    handler.render = tracked_render
    return slot


class _Jobs:
    """The job methods both worker classes share; each class's enter sets handler, boot_s, comfy_s, prefetch_s, jobs."""
    @modal.method()
    def run(self, clip: bytes, trim_start: float = 0.0, trim_duration: float = 15.0) -> dict:
        return self._job(clip, trim_start, trim_duration)

    def _job(self, clip: bytes, trim_start: float, trim_duration: float) -> dict:
        import uuid
        jid = uuid.uuid4().hex[:12]
        src = Path(f"/tmp/{jid}.mp4")
        src.write_bytes(clip)
        (Path("/out") / jid).mkdir(parents=True)
        names = {"master": ("master.mp4", "video/mp4"), "preview": ("preview.mp4", "video/mp4"),
                 "poster": ("poster.jpg", "image/jpeg")}
        job = {"contract": 1, "job_id": jid, "preset": "speed_4k",
               "source": {"url": f"file://{src}", "trim_start": trim_start, "trim_duration": trim_duration},
               "outputs": {k: {"put_url": f"file:///out/{jid}/{n}", "content_type": c} for k, (n, c) in names.items()},
               "deadline_s": 1800}
        log = Path(RUN) / "logs" / "worker.comfy.log"
        start = log.stat().st_size if log.exists() else 0
        report = self.handler.run_job(job)
        out.commit()
        self.jobs += 1
        with open(log, errors="replace") as f:  # VROP_NODE_TIMES: "VROP_NODE <id> <seconds>" per executed node
            f.seek(start)
            nodes = [ln[ln.index("VROP_NODE"):].split()[1:3] for ln in f if "VROP_NODE" in ln]
        try:  # peak RAM of the ComfyUI process (VmHWM), to size the memory request
            hwm = next(ln.split()[1] for ln in open(f"/proc/{self.handler._comfy.pid}/status") if ln.startswith("VmHWM"))
            comfy_peak_gib = round(int(hwm) / 2 ** 20, 1)
        except Exception:
            comfy_peak_gib = None
        return {"job_id": jid, "container_job": self.jobs, "boot_s": self.boot_s, "comfy_s": self.comfy_s,
                "prefetch_s": self.prefetch_s, "nodes": nodes, "comfy_peak_gib": comfy_peak_gib, **report}
    @modal.method()
    def job(self, job: dict) -> dict:
        """The app's entry (server/extend_plus/backends/modal.py): one contract v1 job with presigned R2 URLs in and
        out; returns the worker report (ok False for a failed job, a raise only on a crash)."""
        t = time.time()
        cold = self.jobs == 0
        self.jobs += 1
        idle_before = t - (getattr(self, "last_end", None) or self.ready)
        key = modal.current_function_call_id()
        track = _Progress(key) if key and getattr(self, "slot", None) is not None else None
        if track:
            self.slot["track"] = track
            track.set("starting")
        try:
            report = self.handler.run_job(job)
        finally:
            if track:
                self.slot["track"] = None
                track.close()
        # What Modal bills around this job, for the app's cost record: a cold container's boot (process
        # start to ready), the idle time since the container was ready or its last job ended, and the job
        # itself. The idle tail after the container's last job the app adds (scaledown_window).
        self.last_end = time.time()
        report["container"] = {"cold": cold, "boot_s": round(self.ready - self.t0, 1) if cold else 0.0,
                               "idle_before_s": round(idle_before, 1), "job_s": round(self.last_end - t, 1)}
        return report

    @modal.method()
    def cases(self) -> list:
        """The 49-frame crash: render() called direct with more frames than the clip has, then the same frame counts
        through run_job, which caps frames to the normalised clip."""
        import subprocess, media

        def clip(seconds):
            p = Path(RUN) / "input" / f"ft{seconds}.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=s=1280x720:r=24:d={seconds}",
                            "-c:v", "libx264", "-pix_fmt", "yuv420p", str(p)], check=True)
            return p
        res = []
        for seconds, frames in [(2, 49), (3, 49)]:  # 48 and 72 source frames
            p, t = clip(seconds), time.time()
            try:
                for o in self.handler.render(p.name, frames, 1800):
                    o.unlink()
                r = "ok"
            except Exception as e:
                r = f"{type(e).__name__}: {str(e)[:300]}"
            res.append({"case": f"render direct, {seconds} s clip ({seconds * 24} frames), ask {frames}", "result": r,
                        "s": round(time.time() - t, 1)})
        for seconds, trim in [(2, 2.1), (3, 2.1)]:
            t = time.time()
            r = self._job(clip(seconds).read_bytes(), 0.0, trim)
            res.append({"case": f"run_job, {seconds} s clip, trim {trim} s (frames_for {media.frames_for(trim)})",
                        "result": "ok" if r.get("ok") else f"{r.get('error_code')}: {(r.get('detail') or '')[:300]}",
                        "master": (r.get("outputs") or {}).get("master"), "s": round(time.time() - t, 1)})
        return res


# gpu "H100", not "H100!": Modal may run it on an H200 at the H100 price, more capacity for the same cost. The
# H100 bundle and image run there as they are (tested on SIT 2026-12-13: 41 frames, render 53.7 s, outputs valid).
# max_containers: the dispatcher's SX_EXTEND_PLUS_MAX_RUNNING (3), a backstop for a run it lost track of (a lost
# submit reply). Raise both together: a job over the cap waits on Modal and fails as NO_CAPACITY after 30 min.
@app.cls(image=worker_image, gpu="H100", cpu=10, memory=98304, volumes={"/out": out}, timeout=1800,
         scaledown_window=30, max_containers=3)  # scaledown: about one cold boot; idling longer rarely pays
class Worker(_Jobs):
    @modal.enter()
    def boot(self):
        """ComfyUI up before the first job (the bundle is already on local disk): its time is the cold start's."""
        import sys
        from concurrent.futures import ThreadPoolExecutor
        t = time.time()
        sys.path.insert(0, f"{SRC}/worker")
        import handler
        with ThreadPoolExecutor(1) as ex:
            pre = ex.submit(_prefetch)
            handler._boot()
            self.comfy_s = round(time.time() - t, 1)
            self.prefetch_s = pre.result()
        self.handler, self.boot_s, self.jobs = handler, round(time.time() - t, 1), 0
        self.slot = _hook(handler)
        self.t0, self.ready = _T0, time.time()


@app.cls(image=worker_image, gpu="H100!", cpu=10, memory=98304, volumes={"/out": out}, timeout=1800,
         scaledown_window=2, enable_memory_snapshot=True, experimental_options={"enable_gpu_snapshot": True})
class SnapWorker(_Jobs):
    """GPU memory snapshot (alpha, deployed apps only): taken after ComfyUI is up and one 17-frame render has put the
    models in VRAM, so a restored container skips the ComfyUI start and the first job's load."""

    @modal.enter(snap=True)
    def boot(self):
        import subprocess, sys
        t = time.time()
        sys.path.insert(0, f"{SRC}/worker")
        import handler
        handler._boot()
        self.comfy_s = round(time.time() - t, 1)
        clip = Path(RUN) / "input" / "snapwarm.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:d=1", "-c:v",
                        "libx264", "-pix_fmt", "yuv420p", str(clip)], check=True)
        for o in handler.render(clip.name, 17, 1800):
            o.unlink()
        clip.unlink()
        self.handler, self.prefetch_s, self.jobs = handler, 0.0, 0
        self.snap_s, self.snap_end = round(time.time() - t, 1), time.time()

    @modal.enter()
    def after(self):
        """Runs after a restore too: a gap of minutes since the snap phase ended means this container was restored."""
        self.gap_s = round(time.time() - self.snap_end, 1)
        self.restored = self.gap_s > 5
        self.boot_s = 0.0 if self.restored else self.snap_s
        # A restored process keeps the snapshot's _T0 (its import ran at snapshot time): its boot starts here.
        self.t0, self.ready = (time.time() if self.restored else _T0), time.time()

    @modal.method()
    def ping(self, render: bool = True) -> dict:
        """ComfyUI's HTTP server after a restore, then (render) one 17-frame render: proof the GPU state came back."""
        import json, subprocess, urllib.request as u
        r = {"restored": self.restored, "gap_s": self.gap_s, "snap_s": self.snap_s, "comfy_s": self.comfy_s}
        try:
            stats = json.load(u.urlopen(self.handler.URL + "/system_stats", timeout=10))
            r["vram_used_gb"] = round(sum(d["vram_total"] - d["vram_free"] for d in stats["devices"]) / 2**30, 1)
        except Exception as e:
            r["system_stats"] = f"{type(e).__name__}: {e} {getattr(e, 'read', lambda: b'')()[:500]!r}"
        if render:
            clip, t = Path(RUN) / "input" / "ping.mp4", time.time()
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:d=1", "-c:v",
                            "libx264", "-pix_fmt", "yuv420p", str(clip)], check=True)
            try:
                for o in self.handler.render(clip.name, 17, 600):
                    o.unlink()
                r["render"] = f"ok {time.time() - t:.1f} s"
            except Exception as e:
                r["render"] = f"{type(e).__name__}: {str(e)[:300]}"
        log = Path(RUN) / "logs" / "worker.comfy.log"
        if "system_stats" in r or not str(r.get("render", "ok")).startswith("ok"):
            r["comfy_log"] = [ln for ln in log.read_text(errors="replace").splitlines() if "VROP_NODE" not in ln][-25:]
        return r


@app.local_entrypoint()
def test(clip: str, runs: int = 2, trim_duration: float = 15.0):
    data = Path(clip).read_bytes()
    w = Worker()
    for i in range(runs):
        t = time.time()
        r = w.run.remote(data, 0.0, trim_duration)
        wall = round(time.time() - t, 1)
        tm = r.get("timings", {})
        print(f"run {i + 1}: ok={r.get('ok')} job={r['job_id']} container_job={r['container_job']} wall={wall} s "
              f"boot={r['boot_s']} s (comfy {r['comfy_s']} s, prefetch {r['prefetch_s']} s) job_total={tm.get('total')} s "
              f"wait_beyond_job={round(wall - (tm.get('total') or 0), 1)} s")
        print("  timings:", tm, "| error:", r.get("error_code"), (r.get("detail") or "")[:300])
        print("  nodes over 1 s:", [n for n in r["nodes"] if len(n) == 2 and float(n[1]) >= 1.0],
              "| comfy peak RAM GiB:", r.get("comfy_peak_gib"))


@app.local_entrypoint()
def frametest():
    for r in Worker().cases.remote():
        print("CASE", r)
