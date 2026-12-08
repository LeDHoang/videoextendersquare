"""scripts/vr-outpaint/worker: the Extend+ GPU worker (contract v1), without a GPU or ComfyUI."""

from __future__ import annotations

import hashlib
import http.server
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

WORKER = Path(__file__).resolve().parents[1] / "scripts" / "vr-outpaint" / "worker"


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, WORKER / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod  # handler imports media and models by name
    spec.loader.exec_module(mod)
    return mod


media = _load("media")
models = _load("models")
handler = _load("handler")

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
                                  reason="ffmpeg not on PATH")


def _clip(path: Path, seconds: float, fps: int, audio: bool, size: str = "160x90") -> Path:
    args = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=s={size}:r={fps}:d={seconds}"]
    if audio:
        args += ["-f", "lavfi", "-i", f"sine=f=440:d={seconds}", "-c:a", "aac"]
    subprocess.run(args + ["-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)], check=True)
    return path


def _probe(path: Path) -> dict:
    out = subprocess.run(["ffprobe", "-v", "error", "-count_packets", "-show_streams", "-of", "json", str(path)],
                         check=True, capture_output=True, text=True).stdout
    return json.loads(out)


def _streams(path: Path, kind: str) -> list[dict]:
    return [s for s in _probe(path)["streams"] if s["codec_type"] == kind]


def test_frames_for():
    assert media.frames_for(15) == 353
    assert media.frames_for(10) == 233
    assert media.frames_for(1) == 17
    assert media.frames_for(20) == 361


@needs_ffmpeg
def test_normalise_trims_to_24fps(tmp_path):
    src = _clip(tmp_path / "src.mp4", 3, 30, audio=True)
    n = media.normalise(src, tmp_path / "norm.mp4", 0.5, 2.0)
    assert n == 48
    (v,) = _streams(tmp_path / "norm.mp4", "video")
    assert v["r_frame_rate"] == "24/1"
    assert int(v["nb_read_packets"]) == 48
    assert _streams(tmp_path / "norm.mp4", "audio") == []


@needs_ffmpeg
def test_mux_audio_keeps_audio(tmp_path):
    src = _clip(tmp_path / "src.mp4", 3, 24, audio=True)
    video = _clip(tmp_path / "render.mp4", 1, 24, audio=False)
    assert media.mux_audio(video, src, 0.5, 1.0, tmp_path / "out.mp4") is True
    (a,) = _streams(tmp_path / "out.mp4", "audio")
    assert a["codec_name"] == "aac"
    (v,) = _streams(tmp_path / "out.mp4", "video")
    assert int(v["nb_read_packets"]) == 24  # video stream copied as is


@needs_ffmpeg
def test_mux_audio_skips_silent_source(tmp_path):
    src = _clip(tmp_path / "src.mp4", 3, 24, audio=False)
    video = _clip(tmp_path / "render.mp4", 1, 24, audio=False)
    assert media.mux_audio(video, src, 0.5, 1.0, tmp_path / "out.mp4") is False
    assert _streams(tmp_path / "out.mp4", "audio") == []
    assert (tmp_path / "out.mp4").read_bytes() == video.read_bytes()


# --- model bundle ---------------------------------------------------------------------------------------------


class FakeR2:
    """get_object with Range, as boto3's S3 client returns it."""

    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.ranged = 0

    def get_object(self, Bucket, Key, Range=None):
        assert Bucket == "vrop-models"
        data = self.objects[Key]
        if Range:
            self.ranged += 1
            a, b = Range.removeprefix("bytes=").split("-")
            data = data[int(a):int(b) + 1]
        return {"Body": io.BytesIO(data), "ContentLength": len(data)}


TE = "text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors"


def _publish(r2: FakeR2, files: dict[str, bytes]) -> dict:
    prefix = "bundles/v1/h100/"
    manifest = {"bundle": "v1", "gpu_class": "h100",
                "files": [{"path": p, "bytes": len(d), "sha256": hashlib.sha256(d).hexdigest()} for p, d in files.items()],
                "stubs": [{"path": TE, "bytes": 12345, "mtime_ns": 1_700_000_000_123_456_789}]}
    for p, d in files.items():
        r2.objects[prefix + p] = d
    r2.objects[prefix + "manifest.json"] = json.dumps(manifest).encode()
    return manifest


def test_ensure_models_prefers_local_then_copy_then_r2(tmp_path, monkeypatch):
    r2 = FakeR2()
    files = {"diffusion_models/fp8.safetensors": os.urandom(300_000), "vae/video.safetensors": os.urandom(70_000),
             "te_cache/abc.pt": b"cond"}
    _publish(r2, files)
    monkeypatch.setattr(models, "_r2_client", lambda: r2)
    monkeypatch.setattr(models, "PART_BYTES", 64 * 1024)  # several ranged GETs per file
    cache = tmp_path / "volume"
    cache.mkdir()
    sources = f"local,copy:{cache},r2"

    # nothing local, nothing in the cache: r2, then written back to the copy: cache
    dest = tmp_path / "models"
    r = models.ensure_models("v1", "h100", dest, sources)
    assert r["source"] == "r2" and r["seconds"] >= 0
    assert r2.ranged > len(files)
    for p, d in files.items():
        assert (dest / p).read_bytes() == d
        assert (cache / "bundles/v1/h100" / p).read_bytes() == d
    assert (cache / "bundles/v1/h100/manifest.json").exists()
    st = (dest / TE).stat()  # the text-encoder stub keeps the cached encode's key (size, mtime)
    assert st.st_size == 12345 and st.st_mtime_ns == 1_700_000_000_123_456_789

    assert not (cache / "bundles/v1/h100" / TE).exists()  # stubs only in dest, never in a cache

    # the same dest again: its manifest matches, and a lost stub (or its mtime) is made again
    (dest / TE).unlink()
    assert models.ensure_models("v1", "h100", dest, sources)["source"] == "local"
    assert (dest / TE).stat().st_mtime_ns == 1_700_000_000_123_456_789
    # another bundle version does not match the local manifest
    with pytest.raises(models.ModelLoadError):
        models.ensure_models("v2", "h100", dest, "local")

    # files but no manifest (a cut-off download) fall through to the cache
    (dest / "manifest.json").unlink()
    assert models.ensure_models("v1", "h100", dest, sources)["source"] == f"copy:{cache}"
    assert (dest / "manifest.json").exists()

    # a corrupt file in the cache is rejected: r2, which heals the cache
    dest2 = tmp_path / "models2"
    bad = cache / "bundles/v1/h100/vae/video.safetensors"
    bad.write_bytes(b"x" * len(files["vae/video.safetensors"]))
    r2.ranged = 0
    assert models.ensure_models("v1", "h100", dest2, sources)["source"] == "r2"
    assert bad.read_bytes() == files["vae/video.safetensors"]

    # a corrupt download is rejected too, and no source left is MODEL_LOAD
    r2.objects["bundles/v1/h100/vae/video.safetensors"] = b"y" * len(files["vae/video.safetensors"])
    with pytest.raises(models.ModelLoadError):
        models.ensure_models("v1", "h100", tmp_path / "models3", "r2")
    assert not (tmp_path / "models3/manifest.json").exists()


# --- run_job ---------------------------------------------------------------------------------------------------


class _Server:
    """GET serves `files`; PUT answers `put_status` and keeps the body in `puts` (in order)."""

    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.put_status = 200
        self.puts: list[tuple[str, str, bytes]] = []
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                body = outer.files.get(self.path.split("?")[0])
                self.send_response(200 if body is not None else 404)
                self.send_header("Content-Length", str(len(body or b"")))
                self.end_headers()
                self.wfile.write(body or b"")

            def do_PUT(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                outer.puts.append((self.path.split("?")[0], self.headers["Content-Type"], body))
                self.send_response(outer.put_status)
                self.send_header("Content-Length", "0")
                self.end_headers()

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.httpd.server_port}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()


@pytest.fixture
def server():
    s = _Server()
    yield s
    s.httpd.shutdown()


def _job(url: str, trim_duration: float = 1.0) -> dict:
    out = lambda n, ct: {"put_url": f"{url}/out/{n}?X-Amz-Signature=secret", "content_type": ct}
    return {"contract": 1, "job_id": "abc123def456", "preset": "speed_4k",
            "source": {"url": f"{url}/src.mp4?X-Amz-Signature=secret", "trim_start": 0.0, "trim_duration": trim_duration},
            "outputs": {"master": out("master.mp4", "video/mp4"), "preview": out("preview.mp4", "video/mp4"),
                        "poster": out("poster.jpg", "image/jpeg")},
            "deadline_s": 1800}


@pytest.fixture
def fake_render(tmp_path, monkeypatch):
    """render() stub: small clips standing in for the 2176² and 3840² outputs (frames as asked)."""
    calls = []

    def render(video, frames, timeout):
        calls.append((video, frames))
        out = []
        for name in ("r2k", "r4k"):
            p = tmp_path / f"{name}.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=128x128:r=24",
                            "-frames:v", str(frames), "-c:v", "libx264", "-pix_fmt", "yuv420p", str(p)], check=True)
            out.append(p)
        handler.MODELS.update(source="local", seconds=0.0)
        return tuple(out)

    monkeypatch.setattr(handler, "render", render)
    monkeypatch.setattr(handler, "WORK", tmp_path / "work")
    monkeypatch.setattr(handler, "RUN", tmp_path / "run")
    monkeypatch.setattr(media, "RETRY_DELAY", 0)
    return calls


def test_run_job_bad_source_is_not_retryable(server, fake_render):
    server.files["/src.mp4"] = b"this is not a video\n"
    r = handler.run_job(_job(server.url))
    assert r["ok"] is False
    assert r["error_code"] == "SOURCE_UNREADABLE" and r["retryable"] is False
    assert "secret" not in json.dumps(r)
    assert fake_render == [] and server.puts == []
    assert isinstance(r["timings"]["total"], float)  # a failed run is billed too: the daily ceiling counts it


@needs_ffmpeg
def test_run_job_upload_failure_is_retryable(server, fake_render, tmp_path):
    server.files["/src.mp4"] = _clip(tmp_path / "src.mp4", 2, 30, audio=True).read_bytes()
    server.put_status = 500
    r = handler.run_job(_job(server.url))
    assert r["ok"] is False
    assert r["error_code"] == "UPLOAD_FAILED" and r["retryable"] is True
    assert "secret" not in json.dumps(r)
    assert len(server.puts) == 3  # three tries of the first file, then it gives up


@needs_ffmpeg
def test_run_job_success_reports_files_and_puts_master_last(server, fake_render, tmp_path):
    server.files["/src.mp4"] = _clip(tmp_path / "src.mp4", 2, 30, audio=True).read_bytes()
    r = handler.run_job(_job(server.url))
    assert r["ok"] is True, r
    assert fake_render[0][1] == 17
    assert [p for p, _, _ in server.puts][-1] == "/out/master.mp4"
    puts = {p: (ct, body) for p, ct, body in server.puts}
    assert puts["/out/poster.jpg"][0] == "image/jpeg"
    for name, path in (("master", "/out/master.mp4"), ("preview", "/out/preview.mp4"), ("poster", "/out/poster.jpg")):
        f = r["files"][name]
        body = puts[path][1]
        assert f["bytes"] == len(body) and f["sha256"] == hashlib.sha256(body).hexdigest()
    assert r["files"]["master"]["frames"] == 17 and r["files"]["master"]["audio"] is True
    assert r["files"]["preview"]["width"] == r["files"]["preview"]["height"] == 2048
    assert r["files"]["preview"]["codec"] == "h264" and r["files"]["preview"]["audio"] is True
    assert r["files"]["poster"]["codec"] == "mjpeg" and r["files"]["poster"]["audio"] is False
    assert {"download", "model_source", "model_load", "render", "encode", "upload"} <= set(r["timings"])
    assert not (tmp_path / "work").exists() or not any((tmp_path / "work").iterdir())  # job files cleaned up


def test_run_job_too_long_and_deadline(server, fake_render, monkeypatch):
    r = handler.run_job(_job(server.url, trim_duration=20))
    assert (r["error_code"], r["retryable"]) == ("SOURCE_TOO_LONG", False)
    job = _job(server.url)
    job["deadline_s"] = 0
    r = handler.run_job(job)
    assert (r["error_code"], r["retryable"]) == ("DEADLINE", False)


@needs_ffmpeg
def test_run_job_deadline_counts_cold_boot(server, tmp_path, monkeypatch):
    """The real render() with a cold boot (bundle download, ComfyUI start) that outlasts deadline_s: DEADLINE, not a
    run past the provider's timeout. No build_runai.py in RUN, so getting past the boot would be RENDER_FAILED."""
    server.files["/src.mp4"] = _clip(tmp_path / "src.mp4", 2, 30, audio=True).read_bytes()
    monkeypatch.setattr(handler, "WORK", tmp_path / "work")
    monkeypatch.setattr(handler, "RUN", tmp_path / "run")
    monkeypatch.setattr(handler, "_boot", lambda: time.sleep(3))
    job = _job(server.url)
    job["deadline_s"] = 2
    r = handler.run_job(job)
    assert (r["error_code"], r["retryable"]) == ("DEADLINE", False), r
    assert "boot" in r["detail"] and server.puts == []
