"""The two eyes of a 3D frame for a Cloud AI upscale: split, join and the match check.

A cloud upscaler sees one picture at a time, so a 3D frame is upscaled one
eye per call. Each call may invent different detail; ``check_eyes`` fails a
result whose eyes no longer match each other as the source eyes did.
"""

from __future__ import annotations

from PIL import Image, ImageChops, ImageStat

from pipeline.stereo_detect import eye_size

# Size of the grayscale copies compared: fine detail an upscaler adds is
# averaged out, a changed picture is not.
CHECK_SIZE = (64, 64)
# Mean difference (0-255) a result may add, per eye and between the eyes, on
# those copies. A faithful upscale adds under 2; one eye brightened by 25
# levels, swapped or replaced is over it (tests/test_stereo_eyes.py).
EYE_DRIFT_LIMIT = 20.0


class EyesDrift(RuntimeError):
    """The upscaled eyes no longer match: the 3D would not line up."""


def split(frame: Image.Image, layout: str) -> tuple[Image.Image, Image.Image]:
    """(left, right) eyes of an "sbs" (left | right) or "tb" (top / bottom) frame."""
    width, height = eye_size(layout, *frame.size)
    x, y = (width, 0) if layout == "sbs" else (0, height)
    return frame.crop((0, 0, width, height)), frame.crop((x, y, x + width, y + height))


def join(left: Image.Image, right: Image.Image, layout: str, size: tuple[int, int]) -> Image.Image:
    """One frame in *layout* from two eyes, both scaled to *size* (width, height)."""
    width, height = size
    frame = Image.new("RGB", (2 * width, height) if layout == "sbs" else (width, 2 * height))
    frame.paste(left.convert("RGB").resize(size, Image.Resampling.LANCZOS), (0, 0))
    frame.paste(right.convert("RGB").resize(size, Image.Resampling.LANCZOS), (width, 0) if layout == "sbs" else (0, height))
    return frame


def _gray(eye: Image.Image) -> Image.Image:
    return eye.convert("L").resize(CHECK_SIZE, Image.Resampling.BOX)


def _difference(a: Image.Image, b: Image.Image) -> float:
    return ImageStat.Stat(ImageChops.difference(a, b)).mean[0]


def eye_drift(source: Image.Image, upscaled: Image.Image, layout: str) -> dict[str, float]:
    """How far each upscaled eye moved from its source eye, and how far the
    eyes moved apart compared with the source eyes."""
    src_left, src_right = (_gray(eye) for eye in split(source, layout))
    up_left, up_right = (_gray(eye) for eye in split(upscaled, layout))
    return {
        "left": _difference(up_left, src_left),
        "right": _difference(up_right, src_right),
        "between": abs(_difference(up_left, up_right) - _difference(src_left, src_right)),
    }


def check_eyes(source: Image.Image, upscaled: Image.Image, layout: str) -> None:
    """Raise EyesDrift when the upscaled eyes drift past EYE_DRIFT_LIMIT."""
    drift = eye_drift(source, upscaled, layout)
    worst = max(drift, key=drift.get)
    if drift[worst] > EYE_DRIFT_LIMIT:
        where = "between the eyes" if worst == "between" else f"in the {worst} eye"
        raise EyesDrift(
            f"Cloud AI upscale changed the two 3D eyes differently ({drift[worst]:.0f} levels {where}, "
            f"limit {EYE_DRIFT_LIMIT:.0f}), so they would not line up in the headset."
        )
