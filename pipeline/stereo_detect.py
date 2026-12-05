"""Detect full side-by-side (SBS) and full top-bottom (TB) stereoscopic media.

A stereo post keeps one image per eye, each 1:1, 16:9 or 9:16
(STEREO_FRAME_SHAPES):

* ``sbs`` — left eye in the left half: a 2:1, 32:9 or 9:8 frame.
* ``tb``  — left eye in the top half: a 1:2, 9:32 or 8:9 frame.

By shape, detection proposes 2:1, 32:9, 1:2 and 9:32. Other frames 0.4 to
4.8 wide are proposed only when the content pass finds two eyes in them
(ANY_EYE_SBS / ANY_EYE_TB): a half SBS or TB, or eyes of another shape.

Detection runs in two passes:

1. Container metadata: the ffprobe "Stereo 3D" stream side data (MP4 ``st3d``),
   the Matroska/WebM ``stereo_mode`` tag or the Windows Media
   ``StereoscopicLayout`` attribute. Inverted layouts (right eye
   first) are not supported: they never count as detected and skip the
   content pass. Spherical files (360 / VR180: "Spherical Mapping" side
   data, a projection tag, or GPano XMP on stills) count as stereo only when
   their metadata declares the layout (a VR180 3D video); otherwise they are
   rejected without the content pass, since a 2:1 panorama is one picture,
   not a pair of eyes.
2. Content: the two eye halves of a stereo pair show the same scene with a
   small horizontal disparity, while the halves of an ordinary 2:1 / 1:2 frame
   show different parts of it. Each half is reduced to a small high-passed
   grayscale patch and compared under a few horizontal shifts. A match that
   is only ever best at shift 0 has no parallax: the halves are one picture
   twice (a duplicated or re-graded split screen), not two eyes.

Only Pillow + ffmpeg/ffprobe are needed.
"""

from __future__ import annotations

import io
import json
import math
import re
import subprocess
import sys
from statistics import median

from PIL import Image, ImageChops, ImageFilter, ImageOps, ImageStat

from pipeline.spherical_mesh import mesh_projection
from pipeline.utils import ASPECT_TOLERANCE, parse_aspect

STEREO_LAYOUTS = ("mono", "sbs", "tb")

# (layout, eye shape) -> tolerance on the eye's aspect. Square eyes stay an
# exact 2:1 / 1:2 frame; the other shapes absorb coded sizes such as 1088.
STEREO_FRAME_SHAPES = {
    ("sbs", "1:1"): 0.0,
    ("sbs", "16:9"): ASPECT_TOLERANCE,
    ("sbs", "9:16"): ASPECT_TOLERANCE,  # 9:8 frame: manual only
    ("tb", "1:1"): 0.0,
    ("tb", "16:9"): ASPECT_TOLERANCE,  # 8:9 frame: manual only
    ("tb", "9:16"): ASPECT_TOLERANCE,
}
# The shapes detection may propose on its own.
_AUTO_SHAPES = (("sbs", "1:1"), ("sbs", "16:9"), ("tb", "1:1"), ("tb", "9:16"))

# Edge length of each eye patch the content check compares (the short side
# for 16:9 / 9:16 eyes, whose patch keeps the eye's shape).
PATCH = 128
EYE_PATCHES = {"1:1": (PATCH, PATCH), "16:9": (228, PATCH), "9:16": (PATCH, 228)}
# A video frame or photo this wide (w / h) that is not one of the shapes
# above may still be a full SBS pair with eyes of any shape (vertical reels
# made 3D come out near 1:1), a half SBS, or a half TB (two eyes squeezed to
# half height, tried on the same frames when no SBS pair is found): the
# content check runs on it too, and reports the pair only when found: at
# least two frames, each a match, with a small one-way offset (_parallax).
# 2026-12-04 calibration on local files: every full SBS (eyes 0.55-2.1) and
# half SBS found; 0 of 105 flat 1.2-4.8 clips and 0 of 258 flat 0.95-1.2
# clips taken for 3D. Most positives came from one 2D-to-3D tool;
# camera-shot pairs of odd shapes are not proven.
# A photo has one frame: its eyes are compared whole and in three bands,
# which must all hold enough detail and all match (84 stereo stills from
# those clips: 70 found; 0 of 1840 flat project photos taken for 3D).
ANY_EYE_SBS = (0.95, 4.8)
# A taller frame (w / h) that is not one of the shapes above: checked as a
# full TB pair of eyes of its own shape (16:9 eyes make an 8:9 frame).
# 2026-12-04: 24/24 such full TB clips found; 0 of 83 flat clips and 0 of
# 112 flat photos 0.4-0.95 wide taken for 3D.
ANY_EYE_TB = (0.4, 0.95)
# Horizontal shifts (in patch pixels) tried when aligning the two eyes.
MAX_SHIFT = 12
# Content score at or above which a candidate counts as stereo. Calibrated
# on real 7680x3840 SBS reels (0.81-0.98) against ordinary 2:1 / 1:2 crops
# and stretches (0.00-0.33) and a synthetic test pattern (0.64). Split-screen
# edits (scripts/dev/experiment_stereo_threshold.py, 2026-10-18): two clips
# 0.01-0.17, mirrored 0.27-0.36, zoomed 0.18-0.33, the same clip 0.2-2 s
# apart 0.00-0.71; a duplicate (0.97-0.98) or re-graded copy (0.83-0.89)
# scores like stereo but always aligns at shift 0, which the guard catches.
CONTENT_THRESHOLD = 0.72
# A high-passed patch flatter than this (stddev) carries no usable detail.
MIN_DETAIL = 2.0
# A raw dual-fisheye eye: its corners (outside the image circle) are flat
# black, no brighter than FISHEYE_BLACK and no noisier than FISHEYE_FLAT
# (stddev), and the middle of at least three sides, just inside the edge, is
# FISHEYE_LIT brighter than the brightest corner. Patches and the inset are
# this share of the eye's shorter side. Calibrated on a real stacked
# dual-fisheye clip (2026-12-04): corners 8.6-9.1, sides 14-220 (dark
# clothing and floor at some).
FISHEYE_BLACK = 16
FISHEYE_FLAT = 4.0
FISHEYE_LIT = 12
FISHEYE_PATCH = 0.06
# The picture's rim, traced from the frame edge inwards along 16 rays, must
# be a circle that fills its eye: the rims the frame does not cut off within
# FISHEYE_ROUND of their median (the radius), those it cuts off no further
# out than that, and the radius within FISHEYE_FILL of half the eye's
# shorter side. Calibrated 2026-12-04 (four shortest rims dropped): the
# stacked circles spread 2-5% at radius 1.01-1.04; Quest headset recordings
# (lens-shaped eyes, rounded squares) 13-31% at 1.09-1.13; a letterboxed
# clip's "circle" has radius 1.47-1.58. Canon RF circles have radius 0.98.
FISHEYE_ROUND = 0.08
# A dim lens bezel ring round the circle (Insta360 ONE X2 raw: grey up to
# ~0.15 of the radius past the picture on the diagonals) lengthens the rays
# traced at FISHEYE_LIT; the rim is traced again this far above black.
FISHEYE_BEZEL = 40
FISHEYE_FILL = (0.9, 1.1)
FISHEYE_RAYS = 16
# Two circles whose middles (the inner B2B_INNER of each circle's square)
# match below B2B_MISMATCH hold different scenes: a back-to-back 360°
# camera, not a 3D pair. The middles are compared over shifts up to
# B2B_MAX_SHIFT patch pixels, since the crop magnifies a 3D pair's parallax.
# Measured 2026-12-05: synthetic back-to-back frames 0.08-0.13 (circles
# filling, at 0.9 of or clipped by their half, 2:1 and 16:9); the real
# stacked VR180 pair (Q360) 0.78; synthetic 3D pairs of a 256 px eye 0.92-0.98
# at 6-30 px apart (up to ~22° on a 190° lens), 0.35 at 40 px (~30°, nearer
# than a real pair is shot); 0.39 at 20 px with the stereo pass's MAX_SHIFT.
B2B_INNER = 0.6
B2B_MISMATCH = 0.25
B2B_MAX_SHIFT = 28
# Two image circles whose middles match at least this well hold one scene
# seen by two eyes: a dual-fisheye 3D camera whose frame the content pass
# missed (a Canon R5 + RF 5.2 mm still, 3:2 with black around its circles:
# 0.73; its content score 0.675 is under CONTENT_THRESHOLD). Back-to-back
# 360° circles match below B2B_MISMATCH.
DUAL_FISHEYE_MATCH = 0.5

_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0

_METADATA_TYPES = {
    "side by side": "sbs",
    "sidebyside": "sbs",
    "top and bottom": "tb",
    "topbottom": "tb",
    "top_bottom": "tb",
}
_MKV_STEREO_MODES = {
    "left_right": "sbs",
    "1": "sbs",
    "top_bottom": "tb",
    "3": "tb",
}
# Matroska right-eye-first modes (by name and StereoMode number).
_MKV_INVERTED_MODES = {"right_left", "11", "bottom_top", "2"}
_MKV_INVERTED_LAYOUTS = {"right_left": "sbs", "11": "sbs", "bottom_top": "tb", "2": "tb"}
# Windows Media (ASF) StereoscopicLayout: (layout, right eye first).
_ASF_LAYOUTS = {
    "sidebysidelf": ("sbs", False),
    "sidebysiderf": ("sbs", True),
    "overunderlt": ("tb", False),
    "overunderrt": ("tb", True),
}


def _frame_holds(layout: str, eye: str, w: int, h: int) -> bool:
    """True when a w x h frame holds two *eye*-shaped eyes in *layout*."""
    tolerance = STEREO_FRAME_SHAPES[(layout, eye)]
    if tolerance == 0.0:
        num, den = (int(n) for n in eye.split(":"))
        return w * den == 2 * h * num if layout == "sbs" else 2 * w * den == h * num
    eye_w, eye_h = (w / 2, h) if layout == "sbs" else (w, h / 2)
    return abs((eye_w / eye_h) / parse_aspect(eye) - 1) <= tolerance


def frame_eye_shape(layout: str, width: int | None, height: int | None) -> str | None:
    """The eye shape ("1:1" / "16:9" / "9:16") a frame holds in *layout*, else None."""
    try:
        w, h = int(width or 0), int(height or 0)
    except (TypeError, ValueError):
        return None
    if w <= 0 or h <= 0:
        return None
    for frame_layout, eye in STEREO_FRAME_SHAPES:
        if frame_layout == layout and _frame_holds(layout, eye, w, h):
            return eye
    return None


def candidate_layout(width: int | None, height: int | None) -> str | None:
    """Return the stereo layout a 2:1 / 32:9 / 1:2 / 9:32 frame could be, else None."""
    for layout, eye in _AUTO_SHAPES:
        if frame_eye_shape(layout, width, height) == eye:
            return layout
    return None


def layout_matches(layout: str, width: int | None, height: int | None) -> bool:
    """True when a frame of width x height can hold the given stereo layout."""
    if layout == "mono":
        return True
    return frame_eye_shape(layout, width, height) is not None


def eye_size(layout: str, width: int, height: int) -> tuple[int, int]:
    """Pixel size of one eye for a stereo layout (the full frame for mono)."""
    if layout == "sbs":
        return width // 2, height
    if layout == "tb":
        return width, height // 2
    return width, height


def probe_metadata(src: str) -> dict:
    """Stereo/projection facts the container declares for its first video stream.

    Returns ``{"layout", "inverted", "spherical", "projection", "swapped",
    "cubemap"}``: layout is "sbs" / "tb" (or None), inverted is True when a
    right-eye-first layout is declared, spherical is True for 360 / VR180
    projection metadata, and projection is the playable kind the "Spherical
    Mapping" side data names ("equirect360" / "equirect180", see
    ``_side_data_projection``) or None. swapped is the layout of a
    right-eye-first file ("sbs" / "tb", else None) and cubemap is True for
    YouTube's equi-angular cubemap 360: the stage turns both into files the
    player shows. YouTube's mesh projection, which ffprobe does not read, is
    named by its mesh (``spherical_mesh``). A plain cubemap (``cbmp``) is
    spherical with no playable projection. Unreadable files report nothing.
    """
    found = {"layout": None, "inverted": False, "spherical": False, "projection": None, "swapped": None, "cubemap": False}
    cmd = [
        "ffprobe", "-v", "error", "-select_streams", "v:0",
        "-show_streams", "-show_format", "-of", "json", src,
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=15,
                           creationflags=_NO_WINDOW)
        if p.returncode != 0:
            return found
        data = json.loads(p.stdout or "{}")
    except (OSError, subprocess.SubprocessError, ValueError):
        return found
    streams = data.get("streams") or []
    if not streams:
        return found
    stream = streams[0]

    for side in stream.get("side_data_list") or []:
        side_type = str(side.get("side_data_type", "")).strip().lower()
        if side_type == "spherical mapping":
            found["spherical"] = True
            found["projection"] = _side_data_projection(side, stream.get("width"))
            continue
        if side_type != "stereo 3d":
            continue
        layout = _METADATA_TYPES.get(str(side.get("type", "")).strip().lower())
        if _truthy(side.get("inverted")):
            found["inverted"] = True
            found["swapped"] = found["swapped"] or layout
        elif layout and not found["layout"]:
            found["layout"] = layout

    if not found["spherical"]:
        mesh = mesh_projection(src)
        if mesh:
            found["spherical"] = True
            found["cubemap"] = mesh == "eac"
            found["projection"] = None if mesh == "eac" else mesh

    tags = {}
    for source in ((data.get("format") or {}).get("tags") or {}, stream.get("tags") or {}):
        tags.update({str(k).strip().lower(): str(v).strip().lower() for k, v in source.items()})
    if any(_is_projection_tag(k, v) for k, v in tags.items()):
        found["spherical"] = True
    mode = tags.get("stereo_mode", "")
    asf_layout, asf_swapped = _ASF_LAYOUTS.get(tags.get("stereoscopiclayout", ""), (None, False))
    if mode in _MKV_INVERTED_MODES:
        found["inverted"] = True
        found["swapped"] = found["swapped"] or _MKV_INVERTED_LAYOUTS[mode]
    elif asf_swapped:
        found["inverted"] = True
        found["swapped"] = found["swapped"] or asf_layout
    elif not found["layout"]:
        found["layout"] = _MKV_STEREO_MODES.get(mode) or asf_layout
    if found["inverted"]:
        found["layout"] = None
    return found


def _side_data_projection(side: dict, width) -> str | None:
    """Playable projection for one ffprobe "Spherical Mapping" entry.

    "equirectangular" is a full 360 x 180 panorama. VR180 files declare
    "tiled equirectangular" with half the horizontal span cropped away
    (ffprobe prints the crop as bound_left / bound_right pixels), or Apple's
    "half equirectangular". Partial panoramas, cubemaps and fisheye frames
    have no player path, so they report None.
    """
    name = str(side.get("projection", "")).strip().lower()
    if name == "equirectangular":
        return "equirect360"
    if name == "half equirectangular":
        return "equirect180"
    if name != "tiled equirectangular":
        return None
    try:
        width = int(width)
        cropped = int(side.get("bound_left", 0)) + int(side.get("bound_right", 0))
    except (TypeError, ValueError):
        return None
    if width <= 0 or cropped < 0:
        return None
    shown = width / (width + cropped)
    if shown >= 0.95:
        return "equirect360"
    if abs(shown - 0.5) <= 0.05:
        return "equirect180"
    return None


def detect_projection(src: str) -> dict:
    """Projection a staged video declares: ``{"projection", "method"}``.

    projection is "equirect360" / "equirect180" from container metadata,
    else "flat". method is "metadata" when the container names a playable
    projection, "unsupported" for spherical metadata the player cannot show
    (cubemap, fisheye, partial panorama, a bare projection tag), else None.
    Outpainted panoramas carry no metadata, so the upload form lets the
    user pick the projection by hand.
    """
    meta = probe_metadata(src)
    if meta["projection"]:
        return {"projection": meta["projection"], "method": "metadata"}
    return {"projection": "flat", "method": "unsupported" if meta["spherical"] else None}


def _is_projection_tag(key: str, value: str) -> bool:
    """True for container tags declaring a 360 / VR180 projection."""
    if not value or value in {"0", "false", "no", "none", "flat", "rectangular"}:
        return False
    return "projection" in key or "spherical" in key


def metadata_layout(src: str) -> str | None:
    """Read the stereo layout declared by the container, if any.

    Returns "sbs" / "tb", or None when nothing (or an inverted layout) is
    declared or ffprobe cannot read the file.
    """
    return probe_metadata(src)["layout"]


def image_is_spherical(src: str) -> bool:
    """True when a still carries photo-sphere / VR180 (GPano) XMP."""
    try:
        with Image.open(src) as img:
            xmp = img.info.get("xmp") or img.info.get("XML:com.adobe.xmp") or b""
    except (OSError, ValueError):
        return False
    if isinstance(xmp, str):
        xmp = xmp.encode("utf-8", "ignore")
    return b"GPano:ProjectionType" in xmp or b"GPano:UsePanoramaViewer" in xmp


def _gpano_field(xmp: bytes, name: str) -> str | None:
    """A GPano field from XMP, written as an attribute or as an element."""
    found = re.search(rb'GPano:' + name.encode() + rb'\s*=\s*"([^"]*)"', xmp) or re.search(
        rb'<GPano:' + name.encode() + rb'>([^<]*)<', xmp
    )
    return found.group(1).decode("utf-8", "ignore").strip() if found else None


def detect_image_projection(src: str) -> dict:
    """Projection a staged still declares: ``{"projection", "method"}``.

    Like detect_projection for videos, from Photo Sphere / VR180 (GPano)
    XMP: an equirectangular still covering the whole sphere is
    "equirect360", one covering half its width and all its height is
    "equirect180". Other GPano stills (partial or cylindrical panoramas)
    give method "unsupported"; a still without GPano is flat, method None.
    """
    try:
        with Image.open(src) as img:
            xmp = img.info.get("xmp") or img.info.get("XML:com.adobe.xmp") or b""
            width, height = img.size
    except (OSError, ValueError):
        return {"projection": "flat", "method": None}
    if isinstance(xmp, str):
        xmp = xmp.encode("utf-8", "ignore")
    if b"GPano:" not in xmp:
        return {"projection": "flat", "method": None}
    unsupported = {"projection": "flat", "method": "unsupported"}
    # VR180 cameras (e.g. Lenovo Mirage) leave ProjectionType out; the
    # pixel fields below still say what the frame covers.
    if (_gpano_field(xmp, "ProjectionType") or "equirectangular").lower() != "equirectangular":
        return unsupported
    try:
        full_w, full_h, crop_w, crop_h = (
            float(_gpano_field(xmp, key) or 0) for key in (
                "FullPanoWidthPixels", "FullPanoHeightPixels",
                "CroppedAreaImageWidthPixels", "CroppedAreaImageHeightPixels",
            )
        )
    except ValueError:
        return unsupported
    if not (full_w and full_h and crop_w and crop_h):
        # No pixel fields: a whole sphere is a 2:1 frame.
        return {"projection": "equirect360", "method": "metadata"} if abs(width - 2 * height) <= 0.01 * width else unsupported
    if abs(crop_h - full_h) > 0.01 * full_h:
        return unsupported
    if abs(crop_w - full_w) <= 0.01 * full_w:
        return {"projection": "equirect360", "method": "metadata"}
    if abs(2 * crop_w - full_w) <= 0.01 * full_w:
        return {"projection": "equirect180", "method": "metadata"}
    return unsupported


def _truthy(value) -> bool:
    return str(value).strip().lower() in {"1", "true", "yes"}


def eye_halves(image: Image.Image, layout: str) -> tuple[Image.Image, Image.Image]:
    """Split a stereo frame into (left eye, right eye)."""
    w, h = image.size
    if layout == "sbs":
        half = w // 2
        return image.crop((0, 0, half, h)), image.crop((half, 0, half * 2, h))
    if layout == "tb":
        half = h // 2
        return image.crop((0, 0, w, half)), image.crop((0, half, w, half * 2))
    raise ValueError(f"not a stereo layout: {layout!r}")


def _detail_patch(eye: Image.Image, size: tuple[int, int] = (PATCH, PATCH)) -> Image.Image:
    """Small grayscale patch with the low frequencies removed.

    Removing the blur keeps edges/texture (what two eyes share) and drops
    broad gradients (sky above ground), which the two halves of an ordinary
    wide frame also share.
    """
    gray = ImageOps.grayscale(eye).resize(size, Image.BILINEAR)
    blur = gray.filter(ImageFilter.GaussianBlur(4))
    detail = ImageChops.subtract(gray, blur, scale=1.0, offset=128)
    # A light blur on top tolerates sub-pixel disparity between the eyes.
    return detail.filter(ImageFilter.GaussianBlur(1.2))


def _shift_diff(a: Image.Image, b: Image.Image, shift: int) -> float:
    """Mean absolute difference of a vs b moved `shift` pixels to the right."""
    w, h = a.size
    if shift >= 0:
        a_box = (shift, 0, w, h)
        b_box = (0, 0, w - shift, h)
    else:
        a_box = (0, 0, w + shift, h)
        b_box = (-shift, 0, w, h)
    diff = ImageChops.difference(a.crop(a_box), b.crop(b_box))
    return ImageStat.Stat(diff).mean[0]


def _patch_size(eye: str | float) -> tuple[int, int]:
    """The patch of an eye shape ("1:1" / "16:9" / "9:16") or of an eye aspect (w / h)."""
    if isinstance(eye, str):
        return EYE_PATCHES[eye]
    aspect = min(2.4, max(0.5, eye))
    return (round(PATCH * aspect), PATCH) if aspect >= 1 else (PATCH, round(PATCH / aspect))


def _parallax(shifts: list[int]) -> bool:
    """True when the eyes line up at a small horizontal offset, the same way in every frame.

    Required of frames that are not a known 3D shape (ANY_EYE_SBS) only.

    Real parallax: a few patch pixels, one direction. A shift of 0 everywhere
    is one picture twice; one at the edge of the search, or flipping between
    frames, is two unrelated halves that happen to share texture.
    """
    moved = [shift for shift in shifts if shift]
    return bool(moved) and all(abs(shift) < MAX_SHIFT for shift in shifts) and len({shift > 0 for shift in moved}) == 1


def pair_match(
    left: Image.Image, right: Image.Image, eye: str | float = "1:1", max_shift: int = MAX_SHIFT,
) -> tuple[float, int] | None:
    """(similarity in [0, 1], best shift) of two eye images; None when too flat.

    1.0 means the right eye is the left eye shifted horizontally; ~0 means
    the two halves are unrelated. The shift is in patch pixels. *eye* is
    the eye's shape, which the patch keeps.
    """
    a = _detail_patch(left, _patch_size(eye))
    b = _detail_patch(right, _patch_size(eye))
    spread = min(ImageStat.Stat(a).stddev[0], ImageStat.Stat(b).stddev[0])
    if spread < MIN_DETAIL:
        return None
    diffs = {s: _shift_diff(a, b, s) for s in range(-max_shift, max_shift + 1)}
    shift = min(diffs, key=diffs.get)
    # E|X - Y| of two independent equal-spread signals is ~1.13 * stddev.
    unrelated = 1.128 * spread
    return max(0.0, min(1.0, 1.0 - diffs[shift] / unrelated)), shift


def pair_score(left: Image.Image, right: Image.Image) -> float | None:
    match = pair_match(left, right)
    return None if match is None else match[0]


def image_match(image: Image.Image, layout: str, eye: str = "1:1") -> tuple[float, int] | None:
    left, right = eye_halves(image.convert("RGB"), layout)
    return pair_match(left, right, eye)


def image_score(image: Image.Image, layout: str, eye: str = "1:1") -> float | None:
    match = image_match(image, layout, eye)
    return None if match is None else match[0]


def _eye_bands(image: Image.Image, layout: str, count: int = 3) -> list[Image.Image]:
    """Each eye cut into *count* horizontal bands; band k of both eyes packed
    back into a stereo frame of its own *layout*."""
    left, right = eye_halves(image, layout)
    w, h = left.size
    frames = []
    for k in range(count):
        box = (0, k * h // count, w, (k + 1) * h // count)
        a, b = left.crop(box), right.crop(box)
        frame = Image.new("RGB", (2 * a.width, a.height) if layout == "sbs" else (a.width, 2 * a.height))
        frame.paste(a, (0, 0))
        frame.paste(b, (a.width, 0) if layout == "sbs" else (0, a.height))
        frames.append(frame)
    return frames


def _wraps_around(frames: list[Image.Image]) -> bool:
    """True when most frames' left and right edges meet like one 360° panorama.

    A 360° equirect frame continues from its right edge to its left one: the
    two edge columns differ about as little as neighbouring columns do. The
    outer edges of an SBS pair are two sides of the view, and differ a lot
    (2026-12-04: panoramas 0.1-1.7 vs 0.3-0.8 between neighbours; 2:1 stereo
    clips 11-65 vs 1.2-3.7). Black (masked) edges decide nothing, nor do
    mostly black ones: two fisheye circles that reach the frame's sides
    touch them at a few rows only.
    """
    votes = 0
    for frame in frames:
        gray = ImageOps.grayscale(frame)
        w, h = gray.size
        if w < 64:
            continue
        column = lambda x: gray.crop((x, 0, x + 1, h))
        left, right = column(0), column(w - 1)
        if min(ImageStat.Stat(left).stddev[0], ImageStat.Stat(right).stddev[0]) < 3:
            continue
        if min(sum(v > FISHEYE_BLACK for v in col.getdata()) for col in (left, right)) * 2 < h:
            continue
        xs = range(10, w - 10, max(1, w // 28))
        inner = sum(ImageStat.Stat(ImageChops.difference(column(x), column(x + 1))).mean[0] for x in xs) / len(xs)
        edge = ImageStat.Stat(ImageChops.difference(left, right)).mean[0]
        votes += edge <= 2 * inner + 1
    return votes * 2 > len(frames)


# How a detection grab decodes: one thread, keyframes only (a 10-bit
# 3840x7680 file took 1.8 GB on the default threads); then, when no keyframe
# follows the seek point (one long GOP), one thread decoding every frame.
GRAB_DECODE = (["-threads", "1", "-skip_frame", "nokey"], ["-threads", "1"])


def _video_frames(src: str, duration: float | None, layout: str, eye: str = "1:1") -> list[Image.Image]:
    """Grab up to three small frames (15/50/85% through the clip)."""
    points = [0.15, 0.5, 0.85] if duration and duration > 0 else [None]
    # Keep twice the eye patch per eye, so each eye still has >= its patch in px.
    pw, ph = _patch_size(eye)
    scale = f"scale={pw * 4}:{ph * 2}" if layout == "sbs" else f"scale={pw * 2}:{ph * 4}"
    frames: list[Image.Image] = []
    for point in points:
        seek = ["-ss", f"{duration * point:.3f}"] if point is not None else []
        for decode in GRAB_DECODE:
            cmd = [
                "ffmpeg", "-v", "error", *decode, *seek, "-i", src,
                "-frames:v", "1", "-vf", scale, "-f", "image2pipe", "-vcodec", "png", "-",
            ]
            try:
                p = subprocess.run(cmd, capture_output=True, timeout=30, creationflags=_NO_WINDOW)
            except (OSError, subprocess.SubprocessError):
                continue
            if p.returncode != 0 or not p.stdout:
                continue
            try:
                frames.append(Image.open(io.BytesIO(p.stdout)).convert("RGB"))
            except OSError:
                continue
            break
    return frames


def _rim(gray: Image.Image, limit: float, angle: float) -> tuple[float, bool]:
    """Where the picture ends along the ray at *angle* from the eye's centre, in
    half its shorter side, and whether the frame's edge cuts it off (lit there)."""
    w, h = gray.size
    cx, cy = (w - 1) / 2, (h - 1) / 2
    dx, dy = math.cos(angle), math.sin(angle)
    edge = int(min(cx / abs(dx) if abs(dx) > 1e-9 else math.inf, cy / abs(dy) if abs(dy) > 1e-9 else math.inf))
    for i in range(edge, -1, -1):
        if gray.getpixel((round(cx + dx * i), round(cy + dy * i))) > limit:
            return i / min(cx, cy), i == edge
    return 0.0, False


def _one_circle(eye: Image.Image) -> bool:
    """True when *eye* is one fisheye image circle: flat black corners, lit
    sides, and a round rim."""
    return circle_radius(eye) is not None


def circle_radius(eye: Image.Image) -> float | None:
    """The radius of the fisheye image circle centred in *eye*, in half its
    shorter side, or None when *eye* is not one (see _one_circle)."""
    gray = ImageOps.grayscale(eye)
    w, h = gray.size
    p = max(2, round(FISHEYE_PATCH * min(w, h)))
    stat = lambda x, y: ImageStat.Stat(gray.crop((x, y, x + p, y + p)))
    corners = [stat(0, 0), stat(w - p, 0), stat(0, h - p), stat(w - p, h - p)]
    black = max(c.mean[0] for c in corners)
    if black > FISHEYE_BLACK or max(c.stddev[0] for c in corners) > FISHEYE_FLAT:
        return None
    sides = [stat((w - p) // 2, p), stat((w - p) // 2, h - 2 * p), stat(p, (h - p) // 2), stat(w - 2 * p, (h - p) // 2)]
    if sum(side.mean[0] >= black + FISHEYE_LIT for side in sides) < 3:
        return None
    soft = gray.filter(ImageFilter.BoxBlur(1))
    for lit in (FISHEYE_LIT, FISHEYE_BEZEL):
        radius = _round_rim(soft, black + lit)
        if radius is not None:
            return radius
    return None


def _round_rim(soft: Image.Image, limit: float) -> float | None:
    """The radius of the rim traced at *limit* when it is round and fills its eye, else None."""
    rims = [_rim(soft, limit, 2 * math.pi * k / FISHEYE_RAYS) for k in range(FISHEYE_RAYS)]
    # Dark picture at the rim only ever shortens a ray: the four shortest are
    # not judged. A lens flare past the rim lengthens one: neither is the longest.
    inside = sorted(r for r, cut in rims if not cut)[4:-1]
    if len(inside) < 4:
        return None
    radius = median(inside)
    round_rim = (
        FISHEYE_FILL[0] <= radius <= FISHEYE_FILL[1]
        and inside[-1] - inside[0] <= FISHEYE_ROUND * radius
        and all(r <= radius * (1 + FISHEYE_ROUND) for r, cut in rims if cut)
    )
    return radius if round_rim else None


def _photo(src: str) -> list[Image.Image]:
    """The photo *src* upright, at most 1024 px on its longer side; none when unreadable."""
    try:
        with Image.open(src) as img:
            frame = ImageOps.exif_transpose(img).convert("RGB")
    except OSError:
        return []
    frame.thumbnail((1024, 1024))
    return [frame]


def _pair_frames(src: str, width: int, height: int, layout: str, duration: float | None, kind: str) -> list[Image.Image]:
    # Sampled at the eye's own shape, so a circle stays round.
    aspect = (width / 2) / height if layout == "sbs" else width / (height / 2)
    return _photo(src) if kind == "image" else _video_frames(src, duration, layout, aspect)


def detect_fisheye(
    src: str, width: int, height: int, layout: str, duration: float | None = None, *, kind: str = "video",
) -> bool:
    """True when a stereo video or photo in *layout* is raw dual-fisheye: both
    eyes are image circles in at least two of the sampled frames (all of them
    when fewer than two were read). A dark scene fails the lit-sides test, so
    it stays a plain flat 3D file."""
    frames = _pair_frames(src, width, height, layout, duration, kind)
    # Each eye's middle square: a Canon still (3:2) has tall eyes, black above and below the circle.
    votes = sum(all(_one_circle(centre_square(eye)) for eye in eye_halves(frame, layout)) for frame in frames)
    return bool(frames) and votes >= min(2, len(frames))


def centre_square(image: Image.Image) -> Image.Image:
    """The square around the middle of *image*, as wide as its shorter side."""
    w, h = image.size
    side = min(w, h)
    x, y = (w - side) // 2, (h - side) // 2
    return image.crop((x, y, x + side, y + side))


def detect_single_fisheye(src: str, width: int, height: int, *, kind: str, duration: float | None = None) -> bool:
    """True when a flat (2D) picture is one fisheye image circle centred in its
    frame, as a circular fisheye lens records it: the square around the
    frame's middle passes the same circle test as a dual-fisheye eye, in at
    least two of the sampled video frames (all of them when fewer were read)."""
    # A video frame is sampled whole at its own shape: two "eyes" side by side of half its width.
    frames = _photo(src) if kind == "image" else _video_frames(src, duration, "sbs", (width / 2) / height)
    votes = sum(_one_circle(centre_square(frame)) for frame in frames)
    return bool(frames) and votes >= min(2, len(frames))


def circle_square(half: Image.Image) -> tuple[Image.Image, bool] | None:
    """The square of one half of a back-to-back frame that holds its image
    circle, and whether it is the half's top square: the centred square,
    else (a half taller than wide) the top square over a flat black band, as
    a Ricoh Theta S records its lenses. None when neither holds a circle."""
    centred = centre_square(half)
    if _one_circle(centred):
        return centred, False
    w, h = half.size
    if h <= w:
        return None
    band = ImageStat.Stat(ImageOps.grayscale(half.crop((0, w, w, h))))
    top = half.crop((0, 0, w, w))
    if band.mean[0] <= FISHEYE_BLACK and band.stddev[0] <= FISHEYE_FLAT and _one_circle(top):
        return top, True
    return None


def _circle_middle(square: Image.Image) -> Image.Image:
    """The middle of the circle in *square*: its inner B2B_INNER."""
    side = square.size[0]
    cut = round(side * (1 - B2B_INNER) / 2)
    return square.crop((cut, cut, side - cut, side - cut))


def detect_back_to_back(src: str, width: int, height: int, *, kind: str, duration: float | None = None) -> bool:
    """True when a picture holds two fisheye image circles of different scenes,
    side by side (a wide frame) or stacked (a tall one), as a back-to-back 360°
    camera records them (Ricoh Theta, Insta360, Samsung Gear 360 raw files):
    both halves hold a circle (circle_square) and the middles of the circles do not
    match (below B2B_MISMATCH), in at least two of the sampled video frames
    (all of them when fewer were read). Too little detail to compare is not
    a mismatch, so a dark 3D dual-fisheye file is never taken for one."""
    if not width or not height or width == height:
        return False
    layout = "sbs" if width > height else "tb"
    frames = _pair_frames(src, width, height, layout, duration, kind)
    votes = 0
    for frame in frames:
        first, second = (circle_square(half) for half in eye_halves(frame, layout))
        # Both circles centred, or both at the top of their halves.
        if first is None or second is None or first[1] != second[1]:
            continue
        match = pair_match(_circle_middle(first[0]), _circle_middle(second[0]), max_shift=B2B_MAX_SHIFT)
        votes += match is not None and match[0] < B2B_MISMATCH
    return bool(frames) and votes >= min(2, len(frames))


def fisheye_pair_stereo(
    src: str, width: int, height: int, stereo: dict, projection: str, *, kind: str, duration: float | None = None,
) -> dict:
    """*stereo*, or a dual-fisheye 3D pair the content pass missed: a flat
    picture whose halves (side by side when wide, stacked when tall) each
    hold an image circle, the middles of the two circles matching
    (DUAL_FISHEYE_MATCH), in at least two of the sampled video frames (all
    of them when fewer were read). Then ``{"candidate", "detected": True,
    "method": "fisheye", "score"}``, so fisheye_verdict converts it to 180° 3D."""
    if stereo["detected"] or projection != "flat" or not width or not height or width == height:
        return stereo
    layout = "sbs" if width > height else "tb"
    frames = _pair_frames(src, width, height, layout, duration, kind)
    scores: list[float] = []
    for frame in frames:
        first, second = (centre_square(eye) for eye in eye_halves(frame, layout))
        if not (_one_circle(first) and _one_circle(second)):
            continue
        match = pair_match(_circle_middle(first), _circle_middle(second), max_shift=B2B_MAX_SHIFT)
        if match is not None and match[0] >= DUAL_FISHEYE_MATCH:
            scores.append(match[0])
    if frames and len(scores) >= min(2, len(frames)):
        return {"candidate": layout, "detected": True, "method": "fisheye", "score": round(median(scores), 3)}
    return stereo


def content_projection(
    src: str, width: int, height: int, stereo: dict, projection: dict, *, kind: str, duration: float | None = None,
) -> dict:
    """*projection*, or 360° read from the picture when no metadata names a
    view: each eye (the whole frame when *stereo* found no pair) is 2:1 and
    its left and right edges meet (_wraps_around), as a 360° panorama's do.
    A panorama resized or re-saved by an app that drops its metadata, and
    3D 360° stills shared without any (two 2:1 panoramas stacked), then
    start on 360°: ``{"projection": "equirect360", "method": "content"}``.
    180° has no such test: its edges are two sides of the view."""
    if projection["projection"] != "flat" or projection["method"] or not width or not height:
        return projection
    layout = stereo["candidate"] if stereo["detected"] else None
    eye_w, eye_h = (width / 2, height) if layout == "sbs" else (width, height / 2) if layout == "tb" else (width, height)
    if abs(eye_w - 2 * eye_h) > 0.02 * eye_w:
        return projection
    if kind == "image":
        frames = _photo(src)
    else:
        frames = _video_frames(src, duration, layout or "sbs", 2.0 if layout else 1.0)
    eyes = [eye_halves(frame, layout)[0] if layout else frame for frame in frames]
    if eyes and _wraps_around(eyes):
        return {"projection": "equirect360", "method": "content"}
    return projection


def fisheye360_verdict(
    src: str, width: int, height: int, stereo: dict, projection: str, *, kind: str, duration: float | None = None,
) -> bool:
    """True when a staged flat upload is a raw back-to-back 360° camera file
    to convert into a 360° picture (detect_back_to_back). A 3D pair (*stereo*
    detected) never is."""
    if projection != "flat" or stereo["detected"]:
        return False
    return detect_back_to_back(src, width, height, kind=kind, duration=duration)


def fisheye_verdict(
    src: str, width: int, height: int, stereo: dict, projection: str, *, kind: str, duration: float | None = None,
) -> bool:
    """True when a staged flat upload is raw fisheye to convert into 180°: two
    image circles holding the same scene (a dual-fisheye VR180 camera; *stereo*
    detected them as a pair), or one circle in the middle of a 2D frame (a
    circular fisheye lens). Two circles of different scenes (a back-to-back
    360° camera) are fisheye360_verdict's."""
    if projection != "flat" or not width or not height:
        return False
    if stereo["detected"]:
        return stereo["candidate"] in ("sbs", "tb") and detect_fisheye(
            src, width, height, stereo["candidate"], duration, kind=kind,
        )
    return detect_single_fisheye(src, width, height, kind=kind, duration=duration)


def detect_stereo(
    src: str,
    width: int | None,
    height: int | None,
    *,
    kind: str,
    duration: float | None = None,
    meta: dict | None = None,
) -> dict:
    """Classify a staged upload.

    Returns ``{"candidate", "detected", "method", "score"}``:

    * candidate — "sbs" for a 2:1 / 32:9 frame, "tb" for 1:2 / 9:32; for
      another frame, the layout the content pass found, else None.
    * detected  — True when metadata or content says the file is stereo.
    * method    — "metadata" / "content" when detected; "spherical" (no
      declared layout) or "inverted" when metadata rules stereo out (no
      content pass);
      "no_parallax" when the halves match but never with a horizontal
      offset (one picture twice); "panorama" when a 2:1 frame's halves
      match but its outer edges meet (a 360° picture); else None.
    * score     — content similarity (median over frames), or None.

    *meta* is the container metadata (probe_metadata) when it was read from
    the file as uploaded, before a remux dropped it.
    """
    candidate = candidate_layout(width, height)
    result = {"candidate": candidate, "detected": False, "method": None, "score": None}
    # Another frame: checked as an SBS pair of eyes of its own shape (a wide
    # one) or a TB pair (a tall one).
    any_eye = (
        candidate is None and bool(width and height)
        and ANY_EYE_TB[0] <= int(width) / int(height) <= ANY_EYE_SBS[1]
    )
    if kind == "video":
        meta = meta or probe_metadata(src)
        # A layout the container declares wins, whatever the frame's shape,
        # on a 360° / 180° file too (YouTube serves stereo 360 as TB frames
        # of any shape, e.g. 3072x2160).
        if meta["layout"] and not meta["inverted"]:
            return {"candidate": meta["layout"], "detected": True, "method": "metadata", "score": None}
    if candidate is None and not any_eye:
        return result
    if any_eye:
        candidate = "sbs" if int(width) / int(height) >= ANY_EYE_SBS[0] else "tb"
        result["candidate"] = candidate

    def finish(found: dict) -> dict:
        # Not a shape that suggests 3D: say nothing unless 3D was found.
        if any_eye and not found["detected"]:
            return {"candidate": None, "detected": False, "method": None, "score": found["score"]}
        return found

    # The content compare runs at the eye's own shape.
    eye = frame_eye_shape(candidate, width, height)
    if any_eye:
        eye = (int(width) / 2) / int(height) if candidate == "sbs" else int(width) / (int(height) / 2)

    if kind == "video":
        if meta["spherical"]:
            # A spherical file is stereo only when its metadata says so.
            if meta["layout"] == candidate:
                result.update(detected=True, method="metadata")
            else:
                result["method"] = "spherical"
            return finish(result)
        if meta["inverted"]:
            result["method"] = "inverted"
            return finish(result)
    elif image_is_spherical(src):
        result["method"] = "spherical"
        return finish(result)

    def compare(layout: str, eye_shape: str | float, frames: list[Image.Image]) -> dict:
        scores: list[float] = []
        shifts: list[int] = []
        if any_eye and kind != "video":
            # One still: its eyes compared whole and in bands, so the
            # multi-frame rule below has several views to agree on.
            frames = [frame for whole in frames for frame in (whole, *_eye_bands(whole, layout))]
        for frame in frames:
            if any_eye and kind != "video":
                fw, fh = frame.size
                eye_shape = (fw / 2) / fh if layout == "sbs" else fw / (fh / 2)
            match = image_match(frame, layout, eye_shape)
            if match is not None:
                scores.append(match[0])
                shifts.append(match[1])
        found = {"candidate": layout, "detected": False, "method": None, "score": None}
        if scores:
            score = round(median(scores), 3)
            found["score"] = score
            # A shape that does not suggest 3D needs more: two frames or more,
            # each a match, at a small one-way offset.
            # A still's whole eyes and every band must score.
            enough = len(scores) == len(frames) if kind != "video" else len(scores) >= 2
            strict = not any_eye or (enough and min(scores) >= CONTENT_THRESHOLD and _parallax(shifts))
            if score >= CONTENT_THRESHOLD:
                # Real eyes differ by parallax somewhere; identical alignment in
                # every frame is a duplicated (or re-graded) split screen.
                if any(shifts) and strict:
                    found.update(detected=True, method="content")
                elif not any(shifts):
                    found["method"] = "no_parallax"
        return found

    try:
        if kind == "video":
            frames = _video_frames(src, duration, candidate, eye)
        else:
            with Image.open(src) as img:
                img.draft("RGB", (PATCH * 4, PATCH * 4))
                # Split the still as shown, like the left-eye crop does.
                frames = [ImageOps.exif_transpose(img).convert("RGB")]
        result = compare(candidate, eye, frames)
        # A 2:1 frame whose left and right edges meet is one 360° panorama
        # (with no metadata to say so), not two eyes.
        if result["detected"] and candidate == "sbs" and eye == "1:1" and _wraps_around(frames):
            result.update(detected=False, method="panorama")
        # Not an SBS pair: the same frames may hold a half top-bottom one,
        # two eyes squeezed to half height (a 16:9 YouTube 3D upload).
        if any_eye and candidate == "sbs" and not result["detected"]:
            stacked = compare("tb", 2 * int(width) / int(height), frames)
            if stacked["detected"]:
                return stacked
    except (OSError, ValueError):
        result = {"candidate": candidate, "detected": False, "method": None, "score": None}
    return finish(result)
