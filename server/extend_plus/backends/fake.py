"""In-memory GPU backend for tests and local staging. Makes its fixture media with ffmpeg."""
from __future__ import annotations

import copy
import hashlib
import json
import math
import shutil
import subprocess
import tempfile
import threading
import urllib.request
import uuid
from pathlib import Path

from .base import BackendError, RemoteState, RemoteStatus

_CACHE_DIR = Path(tempfile.gettempdir()) / "extend_plus_fake_fixtures"
_cache_lock = threading.Lock()

# bframes=0: with B-frames, ffmpeg's mp4 muxer fails now and then on a one-frame x265 stream.
_HEVC = ["-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hvc1",
         "-x265-params", "log-level=error:bframes=0"]
_H264 = ["-c:v", "libx264", "-preset", "ultrafast"]


def _frames_for(trim_duration: float) -> int:
    return min(361, 8 * ((int(trim_duration * 24) - 1) // 8) + 1)


def _make(name: str, frames: int, size: int, vcodec: list[str]) -> Path:
    """Build one fixture file (once per name and frame count) and return its path."""
    path = _CACHE_DIR / f"{name}_{frames}.{'jpg' if name == 'poster' else 'mp4'}"
    with _cache_lock:
        if path.exists():
            return path
        _CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"part_{uuid.uuid4().hex}_{path.name}")
        cmd = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
               f"testsrc=size={size}x{size}:rate=24"]
        if name == "poster":
            subprocess.run(cmd + ["-frames:v", "1", "-q:v", "5", str(tmp)], check=True, capture_output=True)
        else:
            # One encoded frame, repeated by stream copy: x265 at 3840x3840 holds about
            # 240 MiB per frame, and the gpu-dispatcher runs under mem_limit 512m.
            one = path.with_name(f"part_{uuid.uuid4().hex}_one.mp4")
            subprocess.run(cmd + ["-frames:v", "1", "-pix_fmt", "yuv420p", *vcodec, "-an", str(one)],
                           check=True, capture_output=True)
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-stream_loop", "-1", "-i", str(one),
                            "-c", "copy", "-frames:v", str(frames), str(tmp)], check=True, capture_output=True)
            one.unlink()
        tmp.rename(path)
    return path


def _source(url: str, work: Path) -> tuple[Path | None, float | None, bool]:
    """(local copy, duration, has audio) of the job's source; (None, None, False) when it is no readable video."""
    path = work / "source"
    try:
        with urllib.request.urlopen(url, timeout=60) as resp, path.open("wb") as out:
            shutil.copyfileobj(resp, out)
        info = json.loads(subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", str(path)],
            capture_output=True, text=True, timeout=60, check=True).stdout)
        duration = float(info["format"]["duration"])
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        return None, None, False
    return path, duration, any(s.get("codec_type") == "audio" for s in info.get("streams") or ())


def _with_audio(video: Path, source: Path, trim_start: float, seconds: float, dst: Path, hvc1: bool) -> Path:
    """*video* with the source's audio from *trim_start*, as the worker muxes it (the video stream copied)."""
    tag = ["-tag:v", "hvc1"] if hvc1 else []  # stream copy alone may drop the hvc1 tag
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(video), "-ss", str(trim_start), "-t", str(seconds),
                    "-i", str(source), "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", *tag, "-c:a", "aac",
                    "-t", str(seconds), str(dst)], check=True, capture_output=True)
    return dst


def _put(url: str, data: bytes, content_type: str) -> None:
    req = urllib.request.Request(url, data=data, method="PUT",
                                 headers={"Content-Type": content_type})
    with urllib.request.urlopen(req, timeout=60):
        pass


class FakeBackend:
    # job_id -> "retryable" | "fatal" | "stuck_queued" | "hang" | "provider_failed"
    #           | "auth" | "refused" | "lost_reply" | "no_upload" | "bad_codec"
    script: dict[str, str] = {}

    def __init__(self, name: str = "fake"):
        self.name = name
        self.min_workers = 0
        self._jobs: dict[str, dict] = {}

    def submit(self, job_id: str, payload: dict) -> str:
        mode = self.script.get(job_id)
        if mode == "auth":
            raise BackendError("fake: unauthorized", auth=True)
        if mode == "refused":
            raise BackendError("fake: 503 from the provider", refused=True)
        remote_id = "fake-" + uuid.uuid4().hex
        self._jobs[remote_id] = {"job_id": job_id, "payload": payload,
                                 "state": RemoteState.QUEUED, "output": None, "error": None}
        if mode == "lost_reply":  # the provider took the run, but its reply never came back
            raise BackendError("fake: read timed out")
        return remote_id

    def status(self, remote_id: str) -> RemoteStatus:
        job = self._jobs.get(remote_id)
        if job is None:
            return RemoteStatus(RemoteState.UNKNOWN)
        mode = self.script.get(job["job_id"])
        if job["state"] == RemoteState.QUEUED and mode != "stuck_queued":
            job["state"] = RemoteState.RUNNING
        elif job["state"] == RemoteState.RUNNING and mode != "hang":
            self._finish(job, mode)
        output = copy.deepcopy(job["output"])
        return RemoteStatus(job["state"], output=output, error=job["error"])

    def cancel(self, remote_id: str) -> None:
        job = self._jobs.get(remote_id)
        if job and job["state"] in (RemoteState.QUEUED, RemoteState.RUNNING):
            job["state"] = RemoteState.CANCELLED

    def set_min_workers(self, n: int) -> None:
        self.min_workers = n

    def _finish(self, job: dict, mode: str | None) -> None:
        if mode == "provider_failed":
            job["state"], job["error"] = RemoteState.FAILED, "fake: provider failed"
        elif mode == "retryable":
            job["state"] = RemoteState.FAILED
            job["output"] = {"ok": False, "error_code": "OOM", "retryable": True,
                             "detail": "fake: out of memory"}
        elif mode == "fatal":
            job["state"] = RemoteState.FAILED
            job["output"] = {"ok": False, "error_code": "SOURCE_UNREADABLE", "retryable": False,
                             "detail": "fake: source unreadable"}
        else:
            try:
                job["output"] = self._succeed(job["payload"], mode)
                job["state"] = RemoteState.SUCCEEDED if job["output"]["ok"] else RemoteState.FAILED
            except OSError as e:  # URLError and HTTPError are OSErrors; keep the URL out of detail
                job["state"] = RemoteState.FAILED
                job["output"] = {"ok": False, "error_code": "UPLOAD_FAILED", "retryable": True,
                                 "detail": f"fake: upload failed ({type(e).__name__})"}

    def _succeed(self, payload: dict, mode: str | None) -> dict:
        with tempfile.TemporaryDirectory() as tmp:
            return self._render(payload, mode, Path(tmp))

    def _render(self, payload: dict, mode: str | None, work: Path) -> dict:
        src = payload["source"]
        trim_start = float(src.get("trim_start") or 0)
        frames = _frames_for(src["trim_duration"])
        # As the worker: no more frames than the trimmed source has, and the source's audio.
        # A source that is no readable video (the tests' placeholder bytes) renders silent at the trim.
        source, duration, audio = _source(src["url"], work)
        if duration is not None:
            frames = min(frames, 8 * ((math.floor((duration - trim_start) * 24) - 1) // 8) + 1)
            if frames < 17:
                return {"ok": False, "error_code": "SOURCE_UNREADABLE", "retryable": False,
                        "detail": "fake: under 1 s after the trim"}
        bad = mode == "bad_codec"
        spec = {
            "master": (_make("master_h264" if bad else "master", frames, 3840,
                             _H264 if bad else _HEVC), 3840, "hevc", frames),
            "preview": (_make("preview", frames, 2048, _H264), 2048, "h264", frames),
            "poster": (_make("poster", 1, 2048, []), 2048, "mjpeg", 1),
        }
        files = {}
        for key in ("preview", "poster", "master"):  # master last, as the real worker does
            path, size, codec, n = spec[key]
            if audio and key != "poster":
                path = _with_audio(path, source, trim_start, frames / 24, work / f"{key}.mp4",
                                   hvc1=key == "master" and not bad)
            data = path.read_bytes()
            out = payload["outputs"][key]
            if mode != "no_upload":
                _put(out["put_url"], data, out["content_type"])
            files[key] = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                          "width": size, "height": size, "frames": n, "codec": codec}
        return {"ok": True, "worker_version": "fake", "gpu": "fake", "files": files,
                "timings": {"download": 0, "load": 0, "render": 0, "encode": 0, "upload": 0}}
