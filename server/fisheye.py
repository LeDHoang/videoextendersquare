"""Turn a raw dual-fisheye VR180 frame into a standard 180° side-by-side frame.

Dual-fisheye lenses (Canon RF 5.2mm F2.8 L Dual Fisheye on an EOS R5/R5 C/R6 II)
record both eyes as two image circles side by side on one sensor. The lens
optics swap them: the circle on the RIGHT half of the frame is the LEFT eye
(Canon EOS VR system info; Paul Bourke, "Canon RF dual fisheye"). Each circle
covers 190° (Canon spec) and spans about 4010 px of an 8192 px frame, i.e.
0.979 of a half (Bourke). The lens is close to an equidistant fisheye, which is
the model ffmpeg's v360 "fisheye" input uses.

Some cameras stack the two circles instead, top over bottom, in a tall frame
(a "Q360" camera, 3840x7680: each circle about 3920 px, wider than the frame,
so its sides are clipped). There the top circle is the left eye: near things
sit further right in it than in the bottom one (measured on that sample,
2026-12-04). Its lens is not identified, so the same 190° field of view is
assumed.

The conversion crops a square around each circle, remaps it with v360 to a
half-equirect eye, and stacks the eyes the way the frame held them:
left-then-right for side-by-side circles, top-over-bottom for stacked ones.
The result plays like any equirect180 + sbs (or tb) upload.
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
CIRCLE_TB = 1.021
"""Image-circle diameter as a share of half the height of a stacked frame (Q360 sample: 3920 / 3840)."""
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


def layout_of(width: int, height: int) -> str:
    """"sbs" for circles side by side (a wide frame), "tb" for stacked ones (a tall frame)."""
    return "sbs" if width > height else "tb"


def _geometry(width: int, height: int, circle: float | None, eye_max: int) -> tuple[int, int, int, int, float]:
    """(crop side, crop x, crop y, output eye side, circle diameter) for a frame.

    x and y place the crop within the first half: the left half of a
    side-by-side frame, the top half of a stacked one.
    """
    sbs = layout_of(width, height) == "sbs"
    half, across = (width // 2, height) if sbs else (height // 2, width)
    if circle is None:
        circle = CIRCLE if sbs else CIRCLE_TB
    diameter = circle * half
    side = _even(min(round(diameter), across))
    x, y = ((half - side) // 2, (height - side) // 2) if sbs else ((width - side) // 2, (half - side) // 2)
    return side, x, y, _even(min(eye_max, side)), diameter


def output_size(width: int, height: int, *, circle: float | None = None, eye_max: int = EYE_MAX) -> tuple[int, int]:
    """Width and height of the 180° frame a dual-fisheye frame becomes: side-by-side
    eyes for side-by-side circles, stacked eyes for stacked ones."""
    eye = _geometry(width, height, circle, eye_max)[3]
    return (2 * eye, eye) if layout_of(width, height) == "sbs" else (eye, 2 * eye)


def filter_graph(width: int, height: int, *, fov: float = FOV, circle: float | None = None, eye_max: int = EYE_MAX) -> str:
    """ffmpeg filter_complex that maps input 0's dual-fisheye video to ``[v]``."""
    side, x, y, eye, diameter = _geometry(width, height, circle, eye_max)
    # A frame that clips the circle gives a crop narrower than the circle,
    # which then spans less than the lens's full field of view.
    if side < round(diameter):
        fov = round(fov * side / diameter, 2)
    remap = f"v360=input=fisheye:output=hequirect:ih_fov={fov}:iv_fov={fov}:w={eye}:h={eye}"
    if layout_of(width, height) == "tb":
        half = height // 2
        return (
            f"[0:v]split[a][b];"
            f"[a]crop={side}:{side}:{x}:{y},{remap}[top];"
            f"[b]crop={side}:{side}:{x}:{half + y},{remap}[bottom];"
            # Stacked circles: the top one is the left eye, so they stay in order.
            f"[top][bottom]vstack,setsar=1[v]"
        )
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
    """Write the 180° conversion of the dual-fisheye video *src* to *dst* (see filter_graph).

    HEVC (hvc1) CRF 20, faststart MP4, audio re-encoded to AAC when present.
    *cancelled* is polled about once a second; when it returns True ffmpeg is
    killed and Cancelled is raised. Raises RuntimeError when the input cannot
    be probed or ffmpeg fails.
    """
    info = SM.probe_media_info(str(src)) or {}
    width, height = info.get("width"), info.get("height")
    if not width or not height or width == height:
        raise RuntimeError(f"not a dual-fisheye frame (two circles side by side or stacked): {width}x{height}")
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
