"""The Extend+ worker: contract v1 (spec §5.4). One JSON job in, one JSON report out, files over presigned URLs.

Usage: handler.py job.json   (the CLI test mode: prints the report; file:// URLs work for the source and outputs)

run_job: download the source, normalise it (media.normalise), render h1536s2_15s_2k then h1536s2_15s in one warm
ComfyUI (the second reuses the first's latents, only its 3840² save runs), mux the source audio back, encode the
2048² preview and the poster, PUT poster, preview, then master last. It never raises: an error is
{"ok": false, "error_code", "retryable", "detail"}.
Env: VROP_RUN (the run folder: build_runai.py, comfy/, venv/, input/; default /opt/vrop/run), VROP_BUNDLE,
VROP_GPU_CLASS, VROP_MODEL_SOURCES (default "local,r2"), VROP_MODELS_DIR (default <VROP_RUN>/comfy/models),
VROP_WORKER_VERSION (the image digest), and the VROP_MODELS_R2_* creds (models.py)."""
import atexit, contextlib, json, os, shutil, signal, subprocess, sys, tempfile, time, urllib.request as u, uuid
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import media, models  # noqa: E402

RUN = Path(os.environ.get("VROP_RUN", "/opt/vrop/run"))
MODELS_DIR = Path(os.environ.get("VROP_MODELS_DIR", RUN / "comfy" / "models"))
WORK = Path(tempfile.gettempdir()) / "vrop-work"
URL = "http://127.0.0.1:8189"
PROMPTS = ("h1536s2_15s_both",)  # one decode saved twice: the 2176² output, then the 3840² master
MAX_TRIM_S = 15.0
RETRYABLE = {"SOURCE_UNREADABLE": False, "SOURCE_TOO_LONG": False, "MODEL_LOAD": True, "OOM": True,
             "UPLOAD_FAILED": True, "RENDER_FAILED": False, "ENCODE_FAILED": False, "DEADLINE": False}
# job_onepass.sh's settings (the measured RunPod / runai run)
COMFY_ENV = {"OMP_NUM_THREADS": "16", "MKL_NUM_THREADS": "16", "VROP_NODE_TIMES": "1", "VROP_NA3D_TILE": "1",
             "VROP_COMFY_ARGS": "--enable-triton-backend --cache-ram 10 100000",
             "VROP_ATTN": "--use-pytorch-cross-attention", "VROP_SDPA_CUDNN": "1"}
MODELS = {}  # the first boot's {"source", "seconds"}; later jobs on the warm worker report "warm", 0
_comfy = None
_gpu = None


class JobError(Exception):
    def __init__(self, code, detail):
        super().__init__(detail)
        self.code = code


class RenderError(Exception):
    pass


class DeadlineExceeded(Exception):
    pass


def _get(path):
    return json.load(u.urlopen(URL + path, timeout=10))


def _stop():
    """ComfyUI down with this process (the CLI runs one job per process): it must not keep the port and the VRAM."""
    if _comfy and _comfy.poll() is None:
        _comfy.terminate()
        try:
            _comfy.wait(30)
        except subprocess.TimeoutExpired:
            _comfy.kill()
            _comfy.wait()


def _boot():
    """The bundle (once per process), then ComfyUI on 127.0.0.1:8189 unless it is already up (kept warm)."""
    global _comfy
    if _comfy and _comfy.poll() is None:
        return
    if not MODELS:
        try:
            MODELS.update(models.ensure_models(os.environ["VROP_BUNDLE"], os.environ["VROP_GPU_CLASS"], MODELS_DIR,
                                               os.environ.get("VROP_MODEL_SOURCES", "local,r2")))
        except Exception as e:
            raise models.ModelLoadError(repr(e)) from e
    env = {**COMFY_ENV, **os.environ}
    env.setdefault("VROP_TE_CACHE", str(MODELS_DIR / "te_cache"))
    (RUN / "logs").mkdir(exist_ok=True)
    Path("/tmp/comfy-worker-user").mkdir(parents=True, exist_ok=True)  # ComfyUI refuses a --user-directory not there
    log = open(RUN / "logs" / "worker.comfy.log", "a")
    _comfy = subprocess.Popen([str(RUN / "venv/bin/python"), "main.py", "--listen", "127.0.0.1", "--port", "8189",
                               *env["VROP_ATTN"].split(), "--input-directory", str(RUN / "input"),
                               "--output-directory", str(RUN / "out" / "worker"), "--temp-directory", "/tmp/comfy-worker",
                               "--user-directory", "/tmp/comfy-worker-user", *env["VROP_COMFY_ARGS"].split()],
                              cwd=RUN / "comfy", env=env, stdout=log, stderr=subprocess.STDOUT)
    atexit.register(_stop)
    for _ in range(600):
        if _comfy.poll() is not None:
            raise models.ModelLoadError(f"ComfyUI exited with {_comfy.returncode}, see {RUN}/logs/worker.comfy.log")
        try:
            _get("/object_info/KSamplerSelect")
            return
        except Exception:
            time.sleep(1)
    raise models.ModelLoadError("ComfyUI did not start in 600 s")


def render(video: str, frames: int, timeout: float) -> tuple[Path, Path]:
    """video (a file in <RUN>/input) through h1536s2_15s_2k then h1536s2_15s on frames 0..frames-1 in the warm
    ComfyUI: (the 2176² output, the 3840² master), both without audio."""
    end = time.time() + timeout  # before the boot: a cold start (bundle download, ComfyUI start) counts too
    _boot()
    if time.time() >= end:
        raise DeadlineExceeded("deadline passed during the boot")
    subprocess.run([sys.executable, str(RUN / "build_runai.py"), video, "", str(frames)], check=True,
                   capture_output=True)
    if time.time() >= end:
        raise DeadlineExceeded("deadline passed building the prompts")
    out = []
    try:
        for name in PROMPTS:
            prompt = json.load(open(RUN / "prompts" / f"{name}.json"))
            req = u.Request(URL + "/prompt", data=json.dumps({"prompt": prompt}).encode(),
                            headers={"Content-Type": "application/json"})
            try:
                pid = json.load(u.urlopen(req, timeout=30))["prompt_id"]
            except u.HTTPError as e:
                raise RenderError(f"{name}: submit {e.code}: {e.read().decode()[:2000]}")
            while True:
                if time.time() >= end:
                    with contextlib.suppress(Exception):
                        u.urlopen(u.Request(URL + "/interrupt", data=b"", method="POST"), timeout=10).read()
                    raise DeadlineExceeded(f"{name} still running at the deadline")
                if _comfy.poll() is not None:
                    raise RenderError(f"{name}: ComfyUI exited with {_comfy.returncode}")
                try:
                    h = _get(f"/history/{pid}").get(pid)
                except Exception:
                    h = None
                if h and h.get("status", {}).get("status_str") in ("success", "error"):
                    break
                time.sleep(1)
            if h["status"]["status_str"] == "error":
                errs = [m[1] for m in h["status"].get("messages", []) if m[0] == "execution_error"]
                raise RenderError(f"{name}: " + "; ".join(f"{e.get('exception_type')}: {e.get('exception_message')}"
                                                           for e in errs)[:2000])
            files = [g["fullpath"] for o in h.get("outputs", {}).values() for g in o.get("gifs", [])]
            out += map(Path, files)
        if len(out) != 2:
            raise RenderError(f"{len(out)} output files, not 2")
    except BaseException:  # a failed job leaves no output behind
        for p in out:
            p.unlink(missing_ok=True)
        raise
    return out[0], out[1]


def _gpu_name():
    global _gpu
    if _gpu is None:
        try:
            _gpu = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True,
                                  text=True, timeout=10).stdout.strip().splitlines()[0]
        except Exception:
            _gpu = ""
    return _gpu


def _report(path: Path) -> dict:
    p = media.probe(path)
    return {"bytes": path.stat().st_size, "sha256": media.sha256(path), "width": p["width"], "height": p["height"],
            "frames": p["frames"], "codec": p["codec"], "audio": p["audio"]}


def run_job(job: dict) -> dict:
    t0 = time.time()
    end = t0 + float(job.get("deadline_s", 1800))
    timings = {}
    work = WORK / f"{job.get('job_id', 'job')}-{uuid.uuid4().hex[:6]}"
    inp = None
    rendered = ()

    def step(name, code, fn, *args):
        """fn(*args) timed as timings[name]; any error becomes JobError(code); the deadline checked before."""
        if time.time() >= end:
            raise JobError("DEADLINE", f"deadline passed before {name}")
        t = time.time()
        try:
            return fn(*args)
        except JobError:
            raise
        except Exception as e:
            raise JobError(code, f"{name}: {e}") from e
        finally:
            timings[name] = round(timings.get(name, 0) + time.time() - t, 1)

    try:
        src, outputs = job["source"], job["outputs"]
        trim_start, trim_duration = float(src.get("trim_start", 0)), float(src["trim_duration"])
        if trim_duration > MAX_TRIM_S + 1e-6:
            raise JobError("SOURCE_TOO_LONG", f"trim_duration {trim_duration} s is over {MAX_TRIM_S} s")
        work.mkdir(parents=True)
        source = work / "source"
        step("download", "SOURCE_UNREADABLE", media.download, src["url"], source)
        norm = work / "norm.mp4"
        n = step("normalise", "SOURCE_UNREADABLE", media.normalise, source, norm, trim_start, trim_duration)
        frames = min(media.frames_for(trim_duration), 8 * ((n - 1) // 8) + 1)
        if frames < 17:
            raise JobError("SOURCE_UNREADABLE", f"{n} frames after the trim, under 1 s")
        inp = RUN / "input" / f"{job['job_id']}-{uuid.uuid4().hex[:6]}.mp4"  # a new name: no cached load from a past job
        inp.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(norm, inp)

        if time.time() >= end:
            raise JobError("DEADLINE", "deadline passed before render")
        warm = bool(MODELS)
        t = time.time()
        try:
            rendered = render(inp.name, frames, end - time.time())
        except DeadlineExceeded as e:
            raise JobError("DEADLINE", str(e))
        except models.ModelLoadError as e:
            raise JobError("MODEL_LOAD", str(e))
        except Exception as e:
            oom = "out of memory" in str(e).lower() or "outofmemory" in str(e).lower()
            raise JobError("OOM" if oom else "RENDER_FAILED", str(e))
        finally:
            timings["render"] = round(time.time() - t, 1)
        timings["model_source"] = "warm" if warm else MODELS.get("source")
        timings["model_load"] = 0.0 if warm else MODELS.get("seconds")
        timings["render"] = round(max(0.0, timings["render"] - timings["model_load"]), 1)  # render() loaded the bundle
        r2k, r4k = rendered

        duration = frames / media.FPS
        files = {"master": work / "master.mp4", "preview": work / "preview.mp4", "poster": work / "poster.jpg"}
        step("encode", "ENCODE_FAILED", media.mux_audio, r4k, source, trim_start, duration, files["master"])
        step("encode", "ENCODE_FAILED", media.encode_preview, r2k, work / "preview_silent.mp4")
        step("encode", "ENCODE_FAILED", media.mux_audio, work / "preview_silent.mp4", source, trim_start, duration,
             files["preview"])
        step("encode", "ENCODE_FAILED", media.encode_poster, files["preview"], files["poster"])
        report = {k: step("encode", "ENCODE_FAILED", _report, p) for k, p in files.items()}
        report["poster"].update(frames=1, audio=False)

        for k in ("poster", "preview", "master"):  # master last: its presence means the attempt is complete
            step("upload", "UPLOAD_FAILED", media.put_file, outputs[k]["put_url"], files[k], outputs[k]["content_type"])
        timings["total"] = round(time.time() - t0, 1)
        return {"ok": True, "worker_version": os.environ.get("VROP_WORKER_VERSION", "dev"), "gpu": _gpu_name(),
                "files": report, "timings": timings}
    except Exception as e:
        code = e.code if isinstance(e, JobError) else "RENDER_FAILED"
        timings["total"] = round(time.time() - t0, 1)  # a failed run is billed too
        return {"ok": False, "error_code": code, "retryable": RETRYABLE[code], "detail": media.redact(e)[:2000],
                "timings": timings}
    finally:
        shutil.rmtree(work, ignore_errors=True)
        for p in (inp, *rendered):
            if p:
                Path(p).unlink(missing_ok=True)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *a: sys.exit(143))
    print(json.dumps(run_job(json.load(open(sys.argv[1]))), indent=1))
