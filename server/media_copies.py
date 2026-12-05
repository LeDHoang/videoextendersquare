"""The media worker's one ffmpeg pass: every copy of a video from one decode.

One run decodes the original once and splits it into
  headset  <stem>-2k.mp4      geometry unchanged, at most 2048² px per eye,
                              long side at most 4096, square pixels
  flat     <stem>-mono.mp4    one eye (the left, per the effective eye
                              order), shown shape, short side 1080
  grid     <stem>-explore.mp4 muted Explore tile, from the 2D branch
  poster   <stem>-poster.jpg  one frame of the grid tile, cut from it after
                              the pass (poster_command): a branch that waits
                              for its frame makes ffmpeg hold every branch's
                              frames until then (+620 MB on an 8K source)
All H.264 High, yuv420p, faststart; the two playable copies carry AAC.
Spec: docs/superpowers/specs/2026-12-05-media-pipeline-rethink-design.md §3.
"""
from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path

from server import media as SM
from server import mvhevc
from server.media import SILENT_AUDIO_INPUT, explore_poster_path, explore_preview_path, mono_sibling_path, tile_size, vr2k_path, vr2k_size
from server.social.geometry import effective_eye_order

HEADSET_LONG_SIDE = 4096
FLAT_SHORT_SIDE = 1080
GRID_SHORT_SIDE = 720
THREADS = 2

_X264 = ["-c:v", "libx264", "-profile:v", "high", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-threads", str(THREADS)]
# The 4096 px headset encoder held ~750 MB of frames at veryfast's defaults
# (frame threads + a 10-frame lookahead); these hold ~300 MB fewer.
_HEADSET_X264 = ["-x264-params", "sliced-threads=1:rc-lookahead=5"]


@dataclass(frozen=True)
class CopySource:
    src: Path
    width: int          # shown frame (rotation applied; an MV-HEVC file: both views side by side)
    height: int
    sar: Fraction
    duration: float
    has_audio: bool
    layout: str         # "mono" | "sbs" | "tb"
    projection: str
    half: bool | None
    geometry: dict | None
    mvhevc: bool


def copy_paths(src: Path, layout: str = "mono") -> dict[str, Path]:
    """Where the copies go. A stereo post's grid clip and poster sit beside
    its 2D copy, where the feed reads them (server/social/services.py)."""
    s = str(src)
    flat = mono_sibling_path(s).with_suffix(".mp4")
    grid_of = str(flat) if layout in ("sbs", "tb") else s
    return {
        "headset": vr2k_path(s),
        "flat": flat,
        "grid": explore_preview_path(grid_of),
        "poster": explore_poster_path(grid_of),
    }


def _even(n: float) -> int:
    n = int(round(n))
    return max(2, n - n % 2)


def _headset_size(width: int, height: int, layout: str) -> tuple[int, int]:
    w, h = vr2k_size(width, height, layout if layout in ("sbs", "tb") else None)
    if max(w, h) > HEADSET_LONG_SIDE:
        k = HEADSET_LONG_SIDE / max(w, h)
        w, h = _even(w * k), _even(h * k)
    return w, h


def _flat_size(width: int, height: int) -> tuple[int, int]:
    short = min(width, height)
    if short <= FLAT_SHORT_SIDE:
        return _even(width), _even(height)
    k = FLAT_SHORT_SIDE / short
    return _even(width * k), _even(height * k)


def _eye_crop(layout: str, order: str) -> str:
    if layout == "sbs":
        return "crop=iw/2:ih:iw/2:0" if order == "rl" else "crop=iw/2:ih:0:0"
    return "crop=iw:ih/2:0:ih/2" if order == "rl" else "crop=iw:ih/2:0:0"


def copies_command(s: CopySource, parts: dict[str, Path]) -> list[str]:
    """The ffmpeg argv that writes every copy of *s* to *parts* (copy_paths keys)."""
    width = _even(s.width * s.sar) if s.sar != 1 else s.width
    height = s.height
    stereo = s.layout in ("sbs", "tb")
    hw, hh = _headset_size(width, height, s.layout)
    if stereo:
        eye_w, eye_h = SM.left_eye_size(s.layout, width, height, s.projection, s.half)
        crop = _eye_crop(s.layout, effective_eye_order(s.geometry, s.projection, s.layout)) + ","
    else:
        eye_w, eye_h, crop = width, height, ""
    fw, fh = _flat_size(eye_w, eye_h)
    gw, gh = tile_size(eye_w, eye_h, GRID_SHORT_SIDE)

    source = f"{mvhevc.FILTER.replace('[v]', '')}," if s.mvhevc else "[0:v:0]"
    graph = (
        f"{source}split=2[h][f];"
        f"[h]scale={hw}:{hh},setsar=1[hv];"
        f"[f]{crop}scale={fw}:{fh},setsar=1,split=2[fv][g];"
        f"[g]scale={gw}:{gh},setsar=1[gv]"
    )
    if s.has_audio:
        audio_in, audio = [], ["-map", "0:a:0?"]
    else:
        audio_in, audio = SILENT_AUDIO_INPUT, ["-map", "1:a", "-shortest"]
    aac = ["-c:a", "aac", "-b:a", "160k"]
    return [
        "ffmpeg", "-y", "-hide_banner", "-v", "error",
        "-threads", str(THREADS), "-i", str(s.src), *audio_in,
        "-filter_threads", "1", "-filter_complex", graph,
        "-map", "[hv]", *audio, *_X264, *_HEADSET_X264, "-crf", "21", "-maxrate", "12M", "-bufsize", "24M", *aac,
        "-movflags", "+faststart", "-f", "mp4", str(parts["headset"]),
        "-map", "[fv]", *audio, *_X264, "-crf", "23", "-maxrate", "3M", "-bufsize", "6M", *aac,
        "-movflags", "+faststart", "-f", "mp4", str(parts["flat"]),
        "-map", "[gv]", "-an", *_X264, "-crf", "28", "-movflags", "+faststart", "-f", "mp4", str(parts["grid"]),
    ]


def poster_command(s: CopySource, grid: Path, poster: Path) -> list[str]:
    """The ffmpeg argv that cuts the poster from the finished grid clip: at
    1 s, or a shorter clip's middle."""
    poster_at = min(1.0, s.duration / 2) if s.duration else 0.0
    return [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-ss", f"{poster_at:g}", "-i", str(grid),
        "-frames:v", "1", "-q:v", "5", "-f", "mjpeg", str(poster),
    ]
