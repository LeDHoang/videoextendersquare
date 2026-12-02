"""Apple spatial video (MV-HEVC) restaged as full-width side-by-side.

iPhone 15 Pro and later and Apple Vision Pro record spatial video as one
MV-HEVC stream holding two views, one per eye. Players and the 2D pipeline
decode only the base view, so such an upload is staged instead as one H.264
frame of left | right, twice the eye's width (3840x1080 for 1080p eyes).
The upload dialog's stereo detection then proposes SBS on its own.

Needs ffmpeg 7.1 or later: multilayer HEVC decoding, ffprobe's
view_pos_available field and the ``vpos:`` view specifier. With an older
ffmpeg, or anything unexpected, slow or unsupported, the original stays an
ordinary 2D video.
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
from pathlib import Path

from pipeline.stereo_detect import probe_metadata

logger = logging.getLogger(__name__)

_NO_WINDOW = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

# Upload is one synchronous request and Cloudflare drops it at 100 s, so the
# conversion gets a hard limit that leaves room for the probes after it.
CONVERT_TIMEOUT_S = 70
# 30 s of 1920x1080 30 fps eyes took 13.8 to 21.3 s over four runs in the
# production image (ffmpeg 7.1.5) pinned to four vCPUs of Docker on an Apple
# M1 Pro; the slowest is about 88 M eye pixels a second. Production has four
# Haswell vCPUs, assumed (not measured) to do half that. A clip that would
# not fit the limit at that rate, over about 49 s of 1080p30, stays 2D at once.
EYE_PIXELS_PER_SECOND = 44_000_000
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


def _skip_reason(video: dict, fmt: dict) -> str | None:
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
    if not eye_pixels or eye_pixels > EYE_PIXELS_PER_SECOND * CONVERT_TIMEOUT_S:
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


def _keep_2d(path: str, reason: str) -> tuple[str, str]:
    logger.warning("Spatial video %s stays 2D: %s", path, reason)
    return path, f"2d: {reason}"


def stage_as_sbs(path: str) -> tuple[str, str | None]:
    """Restage an Apple spatial video upload as left | right H.264.

    Returns (path to stage, outcome): the same path and None for any other
    upload; the new ``<stem>-sbs.mp4`` and "sbs" once converted (the original
    is deleted); or the same path, untouched, and "2d: <reason>".
    """
    data = spatial_probe(path)
    if data is None:
        return path, None
    video = _first_video(data)
    reason = _skip_reason(video, data.get("format") or {})
    if reason:
        return _keep_2d(path, reason)

    src = Path(path)
    dest = src.with_name(f"{src.stem}-sbs.mp4")
    part = dest.with_name(f".{dest.name}.part")
    audio = next((s for s in data["streams"] if s.get("codec_type") == "audio" and s.get("codec_name")), None)
    audio_args = ["-map", f"0:{audio['index']}", "-c:a", "aac", "-b:a", "192k"] if audio else []
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", path,
        "-filter_complex", FILTER, "-map", "[v]", *audio_args,
        "-c:v", "libx264", "-crf", "20", "-preset", "veryfast", "-maxrate", "20M", "-bufsize", "40M",
        "-pix_fmt", "yuv420p",
        # Drop the source's tags (device, GPS) and declare the layout:
        # probe_metadata reads stereo_mode, so the dialog proposes SBS even
        # when the parallax is too small for its content check.
        "-map_metadata", "-1", "-metadata", "stereo_mode=left_right",
        "-movflags", "+faststart+use_metadata_tags",
        "-f", "mp4", str(part),
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, errors="replace",
                           timeout=CONVERT_TIMEOUT_S, creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as ex:
        part.unlink(missing_ok=True)
        return _keep_2d(path, type(ex).__name__)
    if p.returncode != 0:
        part.unlink(missing_ok=True)
        return _keep_2d(path, f"ffmpeg exit {p.returncode}: {p.stderr.strip()[-200:]}")
    if not _is_sbs(str(part), video):
        part.unlink(missing_ok=True)
        return _keep_2d(path, "unexpected output")
    try:
        os.replace(part, dest)
    except OSError as ex:
        part.unlink(missing_ok=True)
        return _keep_2d(path, str(ex))
    src.unlink(missing_ok=True)
    return str(dest), "sbs"
