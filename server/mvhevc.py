"""Apple spatial video (MV-HEVC) staged with a full-width side-by-side copy.

iPhone 15 Pro and later and Apple Vision Pro record spatial video as one
MV-HEVC stream holding two views, one per eye. Players and the 2D pipeline
decode only the base view, so such an upload also gets one H.264 frame of
left | right, twice the eye's width (3840x1080 for 1080p eyes). The upload
dialog's stereo detection reads that copy and proposes SBS; the original
stays the 2D source for every path that is not 3D.

Needs ffmpeg 7.1 or later: multilayer HEVC decoding, ffprobe's
view_pos_available field and the ``vpos:`` view specifier. With an older
ffmpeg, or anything unexpected, slow or unsupported, there is no SBS copy and
the upload is an ordinary 2D video.
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
import threading
import time
from pathlib import Path

from pipeline.stereo_detect import probe_metadata
from server import media as SM

logger = logging.getLogger(__name__)

_NO_WINDOW = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

# Upload is one synchronous request and Cloudflare drops it at 100 s. The
# whole request gets 70 s, of which the probes after the conversion keep 10.
REQUEST_BUDGET_S = 70
AFTER_CONVERT_S = 10
# 30 s of 1920x1080 30 fps eyes took 13.8 to 21.3 s over four runs in the
# production image (ffmpeg 7.1.5) pinned to four vCPUs of Docker on an Apple
# M1 Pro; the slowest is about 88 M eye pixels a second. Production has four
# Haswell vCPUs, assumed (not measured) to do half that. A clip that would
# not fit the time left at that rate, over about 42 s of 1080p30, stays 2D.
EYE_PIXELS_PER_SECOND = 44_000_000
# One conversion at a time: two 30 s 1080p clips at once took 68.9 s each on
# four vCPUs, and three all timed out. While one runs, an upload stays 2D.
_SLOT = threading.BoundedSemaphore(1)
# x264 otherwise starts 1.5 threads per core; production has four vCPUs.
THREADS = min(4, os.cpu_count() or 1)
# A conversion .part older than this was left by a process that died.
PART_MAX_AGE_S = 600
# 8-bit 4:2:0 only: an HDR or 10-bit source would need tone mapping (untested).
_PIX_FMTS = {"yuv420p", "yuvj420p"}

FILTER = (
    "[0:v:0:vpos:left][0:v:0:vpos:right]hstack=inputs=2,"
    # The views carry Stereo 3D and Spherical Mapping (rectilinear) side
    # data; probe_metadata would read any Spherical Mapping as 360/VR180.
    "sidedata=mode=delete:type=STEREO3D,sidedata=mode=delete:type=SPHERICAL[v]"
)


def _probe(path: str) -> dict:
    cmd = ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=15, creationflags=_NO_WINDOW)
        return json.loads(p.stdout or "{}") if p.returncode == 0 else {}
    except (OSError, subprocess.SubprocessError, ValueError):
        return {}


def _first_video(data: dict) -> dict:
    return next((s for s in data.get("streams") or [] if s.get("codec_type") == "video"), {})


def spatial_probe(path: str) -> dict | None:
    """ffprobe's streams and format for an MV-HEVC file with a left and a right view, else None."""
    data = _probe(path)
    video = _first_video(data)
    # AVStereo3DView positions of the views: 1 is left, 2 is right.
    positions = set(str(video.get("view_pos_available") or "").split(","))
    if video.get("codec_name") != "hevc" or not {"1", "2"} <= positions:
        return None
    return data


def _skip_reason(video: dict, fmt: dict, seconds: float) -> str | None:
    if video.get("pix_fmt") not in _PIX_FMTS:
        return f"pix_fmt {video.get('pix_fmt')}"
    if any(side.get("rotation") for side in video.get("side_data_list") or []):
        return "rotated"
    try:
        num, _, den = str(video.get("avg_frame_rate") or "0").partition("/")
        fps = float(num) / float(den or 1)
        duration = float(video.get("duration") or fmt.get("duration") or 0)
    except (ValueError, ZeroDivisionError):
        fps = duration = 0.0
    eye_pixels = int(video.get("width") or 0) * int(video.get("height") or 0) * fps * duration
    if not eye_pixels or eye_pixels > EYE_PIXELS_PER_SECOND * seconds:
        return "over the time budget"
    return None


def _is_sbs(path: str, eye: dict) -> bool:
    """Both eyes side by side, declared SBS, with nothing that reads as 360/VR180."""
    out = _first_video(_probe(path))
    meta = probe_metadata(path)
    return (
        out.get("width") == 2 * int(eye["width"]) and out.get("height") == int(eye["height"])
        and meta["layout"] == "sbs" and not meta["spherical"] and not meta["inverted"]
    )


def _keep_2d(path: str, reason: str) -> tuple[None, str]:
    logger.warning("Spatial video %s stays 2D: %s", path, reason)
    return None, f"2d: {reason}"


def _convert(path: str, data: dict, seconds: float) -> tuple[str | None, str]:
    video = _first_video(data)
    src = Path(path)
    dest = src.with_name(f"{src.stem}-sbs.mp4")
    part = dest.with_name(f".{dest.name}.part")
    audio = next((s for s in data["streams"] if s.get("codec_type") == "audio" and s.get("codec_name")), None)
    audio_args = ["-map", f"0:{audio['index']}", "-c:a", "aac", "-b:a", "192k"] if audio else []
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", path,
        "-filter_complex", FILTER, "-map", "[v]", *audio_args,
        "-c:v", "libx264", "-crf", "20", "-preset", "veryfast", "-maxrate", "20M", "-bufsize", "40M",
        "-pix_fmt", "yuv420p", "-threads", str(THREADS),
        # Drop the source's tags (device, GPS) and declare the layout:
        # probe_metadata reads stereo_mode, so the dialog proposes SBS even
        # when the parallax is too small for its content check.
        "-map_metadata", "-1", "-metadata", "stereo_mode=left_right",
        "-movflags", "+faststart+use_metadata_tags",
        "-f", "mp4", str(part),
    ]
    try:
        try:
            p = subprocess.run(cmd, capture_output=True, text=True, errors="replace",
                               timeout=seconds, creationflags=_NO_WINDOW)
        except (OSError, subprocess.SubprocessError) as ex:
            return _keep_2d(path, type(ex).__name__)
        if p.returncode != 0:
            return _keep_2d(path, f"ffmpeg exit {p.returncode}: {p.stderr.strip()[-200:]}")
        if not _is_sbs(str(part), video):
            return _keep_2d(path, "unexpected output")
        # The upload cap and the staging ceiling were checked on the original
        # only; the copy is held beside it until the stage expires.
        if part.stat().st_size > SM.max_video_upload_bytes():
            return _keep_2d(path, "over the upload size limit")
        if SM.staged_bytes() > SM.staged_bytes_max():
            return _keep_2d(path, "staging storage is full")
        os.replace(part, dest)
    except OSError as ex:
        return _keep_2d(path, str(ex))
    finally:
        part.unlink(missing_ok=True)
    return str(dest), "sbs"


def stage_as_sbs(path: str, started: float | None = None) -> tuple[str | None, str | None]:
    """Add a left | right H.264 copy beside an Apple spatial video upload.

    *started* is the request's time.monotonic() start: the conversion gets
    what is left of REQUEST_BUDGET_S. Returns (SBS path, outcome): (None,
    None) for any other upload; ("<stem>-sbs.mp4", "sbs") once converted; or
    (None, "2d: <reason>"). The original is never changed.
    """
    begun = time.monotonic() if started is None else started
    data = spatial_probe(path)
    if data is None:
        return None, None
    seconds = begun + REQUEST_BUDGET_S - AFTER_CONVERT_S - time.monotonic()
    reason = _skip_reason(_first_video(data), data.get("format") or {}, seconds)
    if reason:
        return _keep_2d(path, reason)
    if not _SLOT.acquire(blocking=False):
        return _keep_2d(path, "another conversion is running")
    try:
        return _convert(path, data, seconds)
    finally:
        _SLOT.release()


def sweep_part_files(directory: Path | None = None) -> int:
    """Remove conversion .part files a dead process left in staging; returns the count."""
    cutoff = time.time() - PART_MAX_AGE_S
    removed = 0
    for part in (directory or SM.staging_dir()).glob(".*-sbs.mp4.part"):
        try:
            if part.stat().st_mtime < cutoff:
                part.unlink()
                removed += 1
        except OSError:
            pass
    return removed
