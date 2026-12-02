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


def convert(src: str | Path, dst: str | Path, *, still: bool = False) -> None:
    """Write the side-by-side conversion of the dual-fisheye file *src* to *dst*.

    Video: HEVC (hvc1) CRF 20, faststart MP4, audio re-encoded to AAC when
    present. Still: one frame, format from *dst*'s extension. Raises
    RuntimeError when the input cannot be probed or ffmpeg fails.
    """
    info = SM.probe_media_info(str(src)) or {}
    width, height = info.get("width"), info.get("height")
    if not width or not height or width < height:
        raise RuntimeError(f"not a side-by-side dual-fisheye frame: {width}x{height}")
    graph = filter_graph(width, height)
    if still:
        out_args = ["-frames:v", "1", "-q:v", "2", str(dst)]
        timeout = 300
    else:
        out_args = [
            "-map", "0:a?",
            "-c:v", "libx265", "-crf", "20", "-preset", "veryfast",
            "-tag:v", "hvc1", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            "-c:a", "aac", "-b:a", "192k",
            "-f", "mp4", str(dst),
        ]
        # About 4 fps at 2880 px per eye on 8 cores: allow a wide margin.
        timeout = 900 + 60 * (info.get("duration_ms") or 0) // 1000
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", str(src),
        "-filter_complex", graph, "-map", "[v]", *out_args,
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=timeout, creationflags=SM._NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError(f"ffmpeg did not finish: {exc}") from exc
    if p.returncode != 0 or not Path(dst).exists() or Path(dst).stat().st_size == 0:
        tail = p.stderr.decode(errors="replace")[-500:] if p.stderr else ""
        raise RuntimeError(f"ffmpeg fisheye conversion failed ({p.returncode}): {tail}")
