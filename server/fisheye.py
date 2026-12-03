"""Turn a raw dual-fisheye VR180 frame into a standard 180° side-by-side frame.

Dual-fisheye lenses (Canon RF 5.2mm F2.8 L Dual Fisheye on an EOS R5/R5 C/R6 II)
record both eyes as two image circles side by side on one sensor. The lens
optics swap them: the circle on the RIGHT half of the frame is the LEFT eye
(Canon EOS VR system info; Paul Bourke, "Canon RF dual fisheye"). Each circle
covers 190° (Canon spec) and spans about 4010 px of an 8192 px frame, i.e.
0.979 of a half (Bourke). The lens is close to an equidistant fisheye, which is
the model ffmpeg's v360 "fisheye" input uses.

The conversion crops a square around each circle, remaps it with v360 to a
half-equirect eye, and stacks the eyes left-then-right. The result plays like
any equirect180 + sbs upload.
"""

from __future__ import annotations

import subprocess
import time
from collections.abc import Callable
from pathlib import Path

from server import media as SM

FOV = 190
"""Field of view of one image circle, degrees (Canon RF 5.2mm spec)."""
CIRCLE = 0.979
"""Image-circle diameter as a share of half the frame width (Bourke: 4010 / 4096)."""
EYE_MAX = 2880
"""Largest output eye, px square. 2 x 2880 x 2880 is the common VR180 delivery size."""


def raw_path(dest: Path) -> Path:
    """Hidden sibling that holds the raw dual-fisheye upload until it is converted.

    The leading dot keeps it out of the media scan; it is not a ``.part`` file,
    so the startup part sweep leaves it for the boot requeue.
    """
    dest = Path(dest)
    return dest.with_name(f".{dest.stem}.fisheye")


def tries_path(raw: Path) -> Path:
    """Hidden sibling of *raw* that counts its conversion attempts."""
    raw = Path(raw)
    return raw.with_name(f"{raw.name}.tries")


def _even(value: int) -> int:
    return value - value % 2


def _geometry(width: int, height: int, circle: float, eye_max: int) -> tuple[int, int, int, int]:
    """(crop side, crop x within a half, crop y, output eye side) for a frame."""
    half = width // 2
    side = _even(min(round(circle * half), height))
    return side, (half - side) // 2, (height - side) // 2, _even(min(eye_max, side))


def output_size(width: int, height: int, *, circle: float = CIRCLE, eye_max: int = EYE_MAX) -> tuple[int, int]:
    """Width and height of the side-by-side frame a dual-fisheye frame becomes."""
    eye = _geometry(width, height, circle, eye_max)[3]
    return 2 * eye, eye


def filter_graph(width: int, height: int, *, fov: float = FOV, circle: float = CIRCLE, eye_max: int = EYE_MAX) -> str:
    """ffmpeg filter_complex that maps input 0's dual-fisheye video to ``[v]``."""
    side, x, y, eye = _geometry(width, height, circle, eye_max)
    remap = f"v360=input=fisheye:output=hequirect:ih_fov={fov}:iv_fov={fov}:w={eye}:h={eye}"
    half = width // 2
    return (
        f"[0:v]split[a][b];"
        f"[a]crop={side}:{side}:{x}:{y},{remap}[sensor_left];"
        f"[b]crop={side}:{side}:{half + x}:{y},{remap}[sensor_right];"
        # The optics swap the eyes: the right circle is the left eye.
        f"[sensor_right][sensor_left]hstack,setsar=1[v]"
    )


class Cancelled(RuntimeError):
    """The conversion was stopped because its upload was withdrawn."""


def convert(src: str | Path, dst: str | Path, *, cancelled: Callable[[], bool] | None = None) -> None:
    """Write the side-by-side conversion of the dual-fisheye video *src* to *dst*.

    HEVC (hvc1) CRF 20, faststart MP4, audio re-encoded to AAC when present.
    *cancelled* is polled about once a second; when it returns True ffmpeg is
    killed and Cancelled is raised. Raises RuntimeError when the input cannot
    be probed or ffmpeg fails.
    """
    info = SM.probe_media_info(str(src)) or {}
    width, height = info.get("width"), info.get("height")
    if not width or not height or width <= height:
        raise RuntimeError(f"not a side-by-side dual-fisheye frame: {width}x{height}")
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", str(src),
        "-filter_complex", filter_graph(width, height), "-map", "[v]", "-map", "0:a?",
        "-c:v", "libx265", "-crf", "20", "-preset", "veryfast",
        "-tag:v", "hvc1", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        "-c:a", "aac", "-b:a", "192k",
        "-f", "mp4", str(dst),
    ]
    # Measured on 8 cores for an 8192x4320 source: 4.1 fps on a synthetic
    # test pattern, 0.92 fps in a second run. Plan for the slower figure,
    # about 33 s per second of 30 fps footage: allow 60 s per second of
    # footage on top of a fixed margin.
    deadline = time.monotonic() + 900 + 60 * (info.get("duration_ms") or 0) // 1000
    try:
        proc = subprocess.Popen(
            cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, creationflags=SM._NO_WINDOW,
        )
    except OSError as exc:
        raise RuntimeError(f"ffmpeg did not start: {exc}") from exc
    while True:
        try:
            _out, err = proc.communicate(timeout=1)
            break
        except subprocess.TimeoutExpired:
            stop = cancelled is not None and cancelled()
            if stop or time.monotonic() > deadline:
                proc.kill()
                proc.communicate()
                if stop:
                    raise Cancelled("dual-fisheye conversion withdrawn") from None
                raise RuntimeError("ffmpeg did not finish in time") from None
    if proc.returncode != 0 or not Path(dst).exists() or Path(dst).stat().st_size == 0:
        tail = err.decode(errors="replace")[-500:] if err else ""
        raise RuntimeError(f"ffmpeg fisheye conversion failed ({proc.returncode}): {tail}")
