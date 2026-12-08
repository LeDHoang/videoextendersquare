"""Subprocess tool discovery and HEVC encoder probing, shared by the FastAPI
server, the Streamlit fallback, and the pipeline workers.

These were duplicated (and had started to drift) between
`pipeline/video_worker.py`, `ui/health.py`, and `server/routers/health.py`.
This module is the single source of truth; callers import from here instead
of each re-implementing PATH probing or encoder candidates.
"""

from __future__ import annotations

import glob
import os
import shutil
import subprocess
import threading

_NO_WINDOW = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

# HEVC encoder candidates, best-first. Single source of truth — the pipeline
# (video_worker) encodes with the winner, and the health probes smoke-test the
# same list so the reported encoder always matches what a render will use.
# Bitrate raised to 24 Mbps for VR-grade crispness on a ~4m Quest 3S screen —
# the previous 14 Mbps target left 4K masters (e.g. Travis 5.8, Tron 11.4)
# visibly soft/banded when viewed up-close in immersive WebXR. Quest 3S panel
# is ~1832px/eye so 4K is ~2× oversampled; the gains here are bitrate, not px.
# libx265 keeps CRF quality control under a VBV ceiling (capped CRF): x265's
# vbv-maxrate/vbv-bufsize (kbps) bound the peaks at the hardware encoders'
# 26 Mbps, so playback buffering can rely on a bounded bitrate.
HEVC_CANDIDATES: list[tuple[str, list[str]]] = [
    ("hevc_videotoolbox", ["-b:v", "24M", "-maxrate", "26M", "-bufsize", "48M", "-pix_fmt", "yuv420p", "-tag:v", "hvc1", "-movflags", "+faststart"]),
    ("hevc_nvenc", ["-preset", "slow", "-rc", "vbr", "-b:v", "24M", "-maxrate", "26M", "-bufsize", "48M", "-movflags", "+faststart"]),
    ("hevc_qsv", ["-b:v", "24M", "-maxrate", "26M", "-bufsize", "48M", "-movflags", "+faststart"]),
    ("libx265", ["-crf", "20", "-preset", "medium", "-x265-params", "vbv-maxrate=26000:vbv-bufsize=48000", "-tag:v", "hvc1", "-movflags", "+faststart"]),
]


def _candidate_dirs() -> list[str]:
    """Directories that might contain ffmpeg/ffprobe, in priority order."""
    cands: list[str] = []

    for var in ("SX_FFMPEG_DIR", "FFMPEG_DIR"):
        val = os.environ.get(var)
        if val:
            cands.append(val)

    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA", "")
        if local:
            pattern = os.path.join(
                local, "Microsoft", "WinGet", "Packages", "Gyan.FFmpeg*", "**", "bin"
            )
            cands.extend(sorted(glob.glob(pattern, recursive=True), reverse=True))
        cands += [r"C:\ffmpeg\bin", r"C:\Program Files\ffmpeg\bin"]
    else:
        cands += ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]

    return [c for c in cands if c and os.path.isdir(c)]


def ensure_ffmpeg_on_path() -> str | None:
    """Prepend a directory containing both ffmpeg and ffprobe to PATH.

    Returns the ffmpeg directory added, or None. Idempotent.
    """
    if shutil.which("ffmpeg") and shutil.which("ffprobe"):
        return None

    exe = ".exe" if os.name == "nt" else ""
    for d in _candidate_dirs():
        if os.path.isfile(os.path.join(d, f"ffmpeg{exe}")) and os.path.isfile(
            os.path.join(d, f"ffprobe{exe}")
        ):
            os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")
            return d
    return None


def run(args: list[str], timeout: int = 20) -> subprocess.CompletedProcess | None:
    try:
        return subprocess.run(
            args, capture_output=True, text=True, timeout=timeout,
            creationflags=_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return None


# Every master (fast, fal and studio paths) fits inside these sizes: the long
# side is capped at 4096 in either orientation (pipeline.utils.MASTER_LONG_CAP).
SMOKE_ENCODE_SIZES = ("4096x2048", "2048x4096")


def smoke_encode(name: str, opts: list[str], sizes: tuple[str, ...] = SMOKE_ENCODE_SIZES) -> bool:
    """Encode one frame at each largest master size to /dev/null. Presence in
    -encoders is NOT enough: hevc_nvenc lists fine but dies on 'Cannot load
    nvcuda.dll' with no NVIDIA GPU. A tiny frame is not enough either:
    hardware encoders have per-chip resolution/level limits that 64x64 never
    reaches. Both orientations are tried, since a chip's width and height
    limits can differ. Every size must pass.
    """
    for size in sizes:
        p = run([
            "ffmpeg", "-hide_banner", "-v", "error",
            "-f", "lavfi", "-i", f"testsrc=d=0.1:s={size}",
            "-c:v", name, *opts, "-frames:v", "1", "-f", "null", "-",
        ], timeout=40)
        if not (p and p.returncode == 0):
            return False
    return True


# Cached per-process, guarded by a lock so concurrent jobs can't all spawn the
# same 4-way ffmpeg smoke-test at once. Pre-warmed once at startup by the
# FastAPI lifespan (see server/app.py).
_ENCODER_CACHE: tuple[str, list[str]] | None = None
_ENCODER_LOCK = threading.Lock()


def _thread_opts(name: str) -> list[str]:
    """Encoder thread cap from SX_FFMPEG_THREADS (unset: ffmpeg's default).

    libx265 sizes its own thread pools, so it also needs ``pools=N``.
    """
    try:
        threads = int(os.environ.get("SX_FFMPEG_THREADS", ""))
    except ValueError:
        return []
    if threads < 1:
        return []
    opts = ["-threads", str(threads)]
    if name == "libx265":
        opts += ["-x265-params", f"pools={threads}"]
    return opts


def pick_encoder() -> tuple[str, list[str]]:
    """Return (name, opts) for a working HEVC encoder, cached per process."""
    global _ENCODER_CACHE
    if _ENCODER_CACHE:
        name, opts = _ENCODER_CACHE
        return name, opts + _thread_opts(name)

    with _ENCODER_LOCK:
        if _ENCODER_CACHE:
            name, opts = _ENCODER_CACHE
            return name, opts + _thread_opts(name)

        listed = run(["ffmpeg", "-hide_banner", "-encoders"]).stdout or ""

        for name, opts in HEVC_CANDIDATES:
            if name not in listed:
                continue
            if smoke_encode(name, opts):
                _ENCODER_CACHE = (name, opts)
                return name, opts + _thread_opts(name)

        raise RuntimeError(
            "No working HEVC encoder found (tried: "
            + ", ".join(n for n, _ in HEVC_CANDIDATES) + ")"
        )
