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

A circular fisheye lens on an ordinary camera records one circle in the
middle of the frame (any frame shape). Its size is measured from the frame
(stereo_detect.circle_radius); the lens is not known, so it is taken as 180°,
the common circular fisheye: the circle's rim then meets the edge of the 180°
view, with no black band and nothing cut off.

A back-to-back 360° camera (Ricoh Theta, Insta360, Samsung Gear 360 raw
files) records two circles of different scenes, side by side or stacked,
each lens facing away from the other ("360" here). Each circle is measured
from the frame. Their lenses differ from camera to camera (each real file
below fits at 188-198° across its crop), so the field of view is fitted per
file (fit_fov): the one at which the two lenses agree best where they
overlap, about the seam. Where no fit stands out, 190° is taken.
Two ffmpeg v360 passes join them into one 360° equirect picture.
The first circle (left, or top) ends up ahead of the viewer, as in a real
MADV360 camera's own stitch of its raw file. A Ricoh Theta S file holds
its circles at the top of their halves, over a black band, with the lenses
lying on their side: those are cropped from the top and turned upright
(ROLL_TOP). Without the camera's own calibration the join can show a seam,
and near things can double there.

The conversion crops a square around each circle, remaps it with v360 to a
half-equirect eye, and stacks the eyes the way the frame held them:
left-then-right for side-by-side circles, top-over-bottom for stacked ones.
The result plays like any equirect180 + sbs (or tb, or mono) upload; a
back-to-back pair plays like any equirect360 mono one. Photos take the same
filter graph for one frame (convert_image).
"""

from __future__ import annotations

import io
import math
import subprocess
import time
from collections.abc import Callable
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

from pipeline import stereo_detect
from pipeline.utils import open_photo, photo_turn, shown_image_size
from server import insta360
from server import media as SM

FOV = 190
"""Field of view of one image circle, degrees (Canon RF 5.2mm spec)."""
CIRCLE = 0.979
"""Image-circle diameter as a share of half the frame width (Bourke: 4010 / 4096)."""
CIRCLE_TB = 1.021
"""Image-circle diameter as a share of half the height of a stacked frame (Q360 sample: 3920 / 3840)."""
FOV_SINGLE = 180
"""Field of view taken for a single circle, degrees (the common circular fisheye)."""
FOV_360 = 190
"""Field of view taken for each lens of a back-to-back 360° camera, degrees across its crop, when fit_fov finds none (a real MADV360 file fits best at 190-195)."""
FIT_SPANS = range(184, 209)
"""Fields of view, degrees across the crop, that fit_fov tries. Fitted on a
middle frame: Insta360 X5 194-196 (three frames), ONE X2 photo 197, ONE X2
video 189, ONE RS 1-Inch 190, Samsung Gear 360 193, Ricoh Theta S 194."""
SEAM_BLEND = 4
"""Degrees either side of a back-to-back pair's seam over which its two lenses are blended."""
ROLL_TOP = -90
"""v360 roll that sets upright a back-to-back pair whose circles sit at the top of their halves (a Ricoh Theta S file)."""
EYE_MAX = 2880
"""Largest output eye of a video, px square. 2 x 2880 x 2880 is the common VR180 delivery size."""
EYE_MAX_PHOTO = 4096
"""Largest output eye of a photo, px square."""
LAYOUTS = ("sbs", "tb", "mono", "360")
"""Two circles of one scene side by side or stacked, one circle, or two back-to-back circles (either way)."""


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
    """"sbs" for two circles side by side (a wide frame), "tb" for stacked ones (a tall frame)."""
    return "sbs" if width > height else "tb"


def _geometry(width: int, height: int, layout: str, circle: float | None, eye_max: int) -> tuple[int, int, int, int, float]:
    """(crop side, crop x, crop y, output eye side, circle diameter) for a frame.

    x and y place the crop within the first half: the left half of a
    side-by-side frame, the top half of a stacked one, the whole of a
    single-circle frame. *circle* is the circle's diameter as a share of
    that half's height (sbs) or width (tb), or of the frame's shorter side
    (mono).
    """
    if layout == "mono":
        across = min(width, height)
        diameter = (1.0 if circle is None else circle) * across
        side = _even(across)
        return side, (width - side) // 2, (height - side) // 2, _even(min(eye_max, side)), diameter
    sbs = layout == "sbs"
    half, across = (width // 2, height) if sbs else (height // 2, width)
    if circle is None:
        circle = CIRCLE if sbs else CIRCLE_TB
    diameter = circle * half
    side = _even(min(round(diameter), across))
    x, y = ((half - side) // 2, (height - side) // 2) if sbs else ((width - side) // 2, (half - side) // 2)
    return side, x, y, _even(min(eye_max, side)), diameter


def _arrangement(width: int, height: int, layout: str) -> str:
    """How the circles sit in the frame: "sbs", "tb" or "mono" (one)."""
    return layout_of(width, height) if layout == "360" else layout


def output_size(
    width: int, height: int, *, layout: str | None = None, circle: float | None = None, eye_max: int = EYE_MAX,
) -> tuple[int, int]:
    """Width and height of the frame a fisheye frame becomes: side-by-side
    eyes for side-by-side circles, stacked eyes for stacked ones, one square
    eye for a single circle, a 2:1 360° picture (one circle side tall) for a
    back-to-back pair. *layout* defaults to the frame's shape (layout_of)."""
    layout = layout or layout_of(width, height)
    if layout == "360" and circle is None:
        circle = 1.0
    eye = _geometry(width, height, _arrangement(width, height, layout), circle, eye_max)[3]
    return {"sbs": (2 * eye, eye), "tb": (eye, 2 * eye), "mono": (eye, eye), "360": (2 * eye, eye)}[layout]


def filter_graph(
    width: int, height: int, *, layout: str | None = None, fov: float | None = None,
    circle: float | None = None, eye_max: int = EYE_MAX, top: bool = False,
    level: tuple[float, float] | None = None,
) -> str:
    """ffmpeg filter_complex that maps input 0's fisheye picture to ``[v]``.
    *top*: a back-to-back pair's circles sit at the top of their halves
    (circles_on_top). *level*: (pitch, roll) that turn a back-to-back
    pair's 360° picture level (insta360.level_angles)."""
    layout = layout or layout_of(width, height)
    if fov is None:
        fov = {"mono": FOV_SINGLE, "360": FOV_360}.get(layout, FOV)
    if layout == "360" and circle is None:
        # An unmeasured back-to-back circle is taken to fill its half.
        circle = 1.0
    side, x, y, eye, diameter = _geometry(width, height, _arrangement(width, height, layout), circle, eye_max)
    # The crop spans the lens's field of view scaled by crop / circle: less
    # when the frame clips the circle, more when a black ring surrounds it.
    # A back-to-back pair's field of view is taken across its crop already.
    if layout == "mono" or (layout != "360" and side < round(diameter)):
        fov = round(fov * side / diameter, 2)
    if layout == "360":
        # Each circle becomes a whole 360° picture of its own: the first
        # ahead of the viewer, the second turned to face behind. A fixed
        # mask then blends them across SEAM_BLEND degrees either side of the
        # seam, where both lenses see the scene.
        (crop_first, lens_ahead), (crop_second, lens_behind), seam, turns = _steps_360(width, height, fov, side, x, y, eye, top, level)
        return (
            seam
            + f"[0:v]format=yuv444p,split[a][b];"
            f"[a]{crop_first}[first];"
            f"[b]{crop_second}[second];"
            f"[first]{lens_ahead}[ahead];"
            f"[second]{lens_behind}[behind];"
            f"[behind][ahead][seam]maskedmerge,"
            + "".join(f"{turn}," for turn in turns)
            + "setsar=1[v]"
        )
    remap = f"v360=input=fisheye:output=hequirect:ih_fov={fov}:iv_fov={fov}:w={eye}:h={eye}"
    if layout == "mono":
        return f"[0:v]crop={side}:{side}:{x}:{y},{remap},setsar=1[v]"
    if layout == "tb":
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


def _steps_360(
    width: int, height: int, fov: float, side: int, x: int, y: int, eye: int, top: bool,
    level: tuple[float, float] | None,
) -> tuple[tuple[str, str], tuple[str, str], str, list[str]]:
    """The filters of filter_graph's 360° picture: (crop, v360) for the lens
    ahead and for the one behind, the ``[seam]`` mask source, then the turns
    (each a v360) that set the merged picture upright and level."""
    (x, y), second = _pair_crops(width, height, side, x, y, top)
    lens = f"v360=input=fisheye:output=equirect:ih_fov={fov}:iv_fov={fov}"
    turns = [f"v360=input=equirect:output=equirect:roll={ROLL_TOP}:w={2 * eye}:h={eye}"] if top and width > height else []
    if level:
        turns.append(f"v360=input=equirect:output=equirect:pitch={level[0]:.3f}:roll={level[1]:.3f}:rorder=rpy:w={2 * eye}:h={eye}")
    return (
        (f"crop={side}:{side}:{x}:{y}", f"{lens}:w={2 * eye}:h={eye}"),
        (f"crop={side}:{side}:{second[0]}:{second[1]}", f"{lens}:yaw=180:w={2 * eye}:h={eye}"),
        _seam_mask(2 * eye, eye, min(SEAM_BLEND, fov / 2 - 90)),
        turns,
    )


def passes_360(
    width: int, height: int, *, fov: float | None = None, circle: float | None = None,
    eye_max: int = EYE_MAX, top: bool = False, level: tuple[float, float] | None = None,
) -> list[tuple[tuple[int, ...], str]]:
    """filter_graph's 360° picture as ffmpeg runs of one v360 each, for a
    photo: each v360 holds a lookup table the size of its picture (about
    0.7 GB at 6000 x 3000), too many for one run on a small server.

    One (inputs, graph) per run, in order. Input -1 is the photo; input k
    the picture run k made. Each graph maps its inputs to ``[v]``.
    """
    fov = FOV_360 if fov is None else fov
    side, x, y, eye, _ = _geometry(width, height, layout_of(width, height), 1.0 if circle is None else circle, eye_max)
    (crop_first, lens_ahead), (crop_second, lens_behind), seam, turns = _steps_360(width, height, fov, side, x, y, eye, top, level)
    runs = [
        ((-1,), f"[0:v]format=yuv444p,{crop_first},{lens_ahead}[v]"),
        ((-1,), f"[0:v]format=yuv444p,{crop_second},{lens_behind}[v]"),
        ((1, 0), seam + "[0:v][1:v][seam]maskedmerge[v]"),
    ]
    runs += [((len(runs) + k - 1,), f"[0:v]{turn}[v]") for k, turn in enumerate(turns)]
    inputs, graph = runs[-1]
    runs[-1] = (inputs, graph.removesuffix("[v]") + ",setsar=1[v]")
    return runs


def _pair_crops(
    width: int, height: int, side: int, x: int, y: int, top: bool,
) -> tuple[tuple[int, int], tuple[int, int]]:
    """Top-left corners of a back-to-back pair's two crops of *side*, from
    the first's (*x*, *y*) within its half (_geometry). *top*: circles at the
    top of side-by-side halves (circles_on_top), cropped from the top."""
    if top and width > height:
        y = (width // 2 - side) // 2
    return (x, y), ((width // 2 + x, y) if width > height else (x, height // 2 + y))


def fit_fov(frame: Image.Image, circle: float | None = None, top: bool = False) -> float | None:
    """The field of view, degrees across each crop, at which a back-to-back
    pair's two lenses agree best on *frame*, of FIT_SPANS: compared on a ring
    2° either side of the seam, where both see the scene. Only the closer
    three quarters of the ring's differences count, so near things that
    double there (parallax) do not pull the fit. Pixels dark at any span are left out.
    None when too little of the ring is lit, or when no span stands out from
    both ends of the range (a flat or blank frame)."""
    width, height = frame.size
    side, x, y, _, _ = _geometry(width, height, layout_of(width, height), 1.0 if circle is None else circle, 10**6)
    grey = np.asarray(frame.convert("L"), np.float32)
    lenses = [grey[top_y:top_y + side, left:left + side] for left, top_y in _pair_crops(width, height, side, x, y, top)]
    # The ring: directions (x right, y up, z ahead) about the seam's great circle.
    along = np.linspace(0, 2 * math.pi, 2048, endpoint=False)[None, :]
    off = np.radians(np.linspace(-2, 2, 9))[:, None]
    ring = np.stack(np.broadcast_arrays(np.cos(off) * np.cos(along), np.cos(off) * np.sin(along), np.sin(off)), -1).reshape(-1, 3)
    seen = []
    for lens, view in zip(lenses, (ring, ring * (-1, 1, -1))):  # the second lens faces behind
        angle = np.arccos(np.clip(view[:, 2], -1, 1))
        across = np.hypot(view[:, 0], view[:, 1])
        for span in FIT_SPANS:
            r = angle / math.radians(span / 2) * side / 2
            seen.append(_bilinear(lens, side / 2 + r * view[:, 0] / across - 0.5, side / 2 - r * view[:, 1] / across - 0.5))
    first, second = np.array(seen[:len(FIT_SPANS)]), np.array(seen[len(FIT_SPANS):])
    lit = ((first > 25) & (second > 25)).all(0)
    if lit.sum() < 500:
        return None
    gaps = np.sort(np.abs(first - second)[:, lit], 1)
    score = gaps[:, : gaps.shape[1] * 3 // 4].mean(1)
    best = int(np.argmin(score))
    if best in (0, len(score) - 1) or score[best] > 0.8 * min(score[0], score[-1]):
        return None
    return float(FIT_SPANS[best])


def _bilinear(img: np.ndarray, u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """*img* sampled at pixel coordinates (*u*, *v*), clamped to its edges."""
    h, w = img.shape
    x0 = np.clip(np.floor(u).astype(int), 0, w - 2)
    y0 = np.clip(np.floor(v).astype(int), 0, h - 2)
    fx, fy = np.clip(u - x0, 0, 1), np.clip(v - y0, 0, 1)
    upper = img[y0, x0] * (1 - fx) + img[y0, x0 + 1] * fx
    lower = img[y0 + 1, x0] * (1 - fx) + img[y0 + 1, x0 + 1] * fx
    return upper * (1 - fy) + lower * fy


def _seam_mask(width: int, height: int, blend: float) -> str:
    """A one-frame ``[seam]`` mask for an equirect picture: full where the
    lens ahead is more than *blend* degrees nearer than the one behind,
    empty where it is that much farther, a ramp between (a hard seam when
    *blend* is not above zero)."""
    # Degrees from straight ahead of an equirect pixel.
    off = "180/PI*acos(cos(PI/2-(Y+0.5)/H*PI)*cos((X+0.5)/W*2*PI-PI))"
    weight = f"255*clip(0.5+(90-{off})/{2 * blend:g},0,1)" if blend > 0 else f"255*lt({off},90)"
    # Worked out on one plane and copied to the other two: geq takes seconds
    # per plane on a 6000 x 3000 picture.
    return (
        f"color=c=black:s={width}x{height}:d=1,format=gray,geq=lum='{weight}',split=3[seam0][seam1][seam2];"
        f"[seam0][seam1][seam2]mergeplanes=map0s=0:map0p=0:map1s=1:map1p=0:map2s=2:map2p=0:format=yuv444p[seam];"
    )


def measure_circle(frame: Image.Image) -> float | None:
    """The diameter of the single circle centred in *frame*, as a share of its
    shorter side (filter_graph's *circle* for "mono"), or None when no
    round circle is found there."""
    return stereo_detect.circle_radius(stereo_detect.centre_square(frame))


def frame_circle(frame: Image.Image, layout: str) -> float | None:
    """filter_graph's *circle* measured on *frame*: the single circle ("mono"),
    or the first of a back-to-back pair ("360"), as a share of its half's
    length along the pair. None for the other layouts (their lenses are
    known) and when no round circle is found."""
    if layout == "mono":
        return measure_circle(frame)
    if layout != "360":
        return None
    width, height = frame.size
    arrangement = layout_of(width, height)
    first = stereo_detect.eye_halves(frame, arrangement)[0]
    fit = stereo_detect.circle_square(first)
    share = fit and stereo_detect.circle_radius(fit[0])
    if share is None:
        return None
    half = width / 2 if arrangement == "sbs" else height / 2
    return share * min(first.size) / half


def circles_on_top(frame: Image.Image) -> bool:
    """True when a back-to-back pair's first circle sits at the top of its
    half over a black band (stereo_detect.circle_square), as in a Ricoh
    Theta S file."""
    width, height = frame.size
    fit = stereo_detect.circle_square(stereo_detect.eye_halves(frame, layout_of(width, height))[0])
    return bool(fit and fit[1])


def _check_frame(width: int | None, height: int | None, layout: str) -> None:
    if layout not in LAYOUTS:
        raise RuntimeError(f"unknown fisheye layout: {layout}")
    two_circles = layout != "mono"
    if not width or not height or (two_circles and (width == height or layout_of(width, height) != _arrangement(width, height, layout))):
        raise RuntimeError(f"not a {layout} fisheye frame: {width}x{height}")


def convert_image(
    src: str | Path, dst: str | Path, layout: str, up: tuple[float, float, float] | None = None,
) -> None:
    """Write the 180° (or 360°, for "360") conversion of the fisheye photo
    *src* to *dst* (a JPEG; see filter_graph).

    A 360° picture is levelled with *up* when given, or with the gravity an
    Insta360 raw photo carries (insta360.gravity_up).

    The photo is read upright (EXIF orientation applied). A single circle, or
    the first of a back-to-back pair, is measured first; one that cannot be
    measured is taken to fill its square. Raises RuntimeError when ffmpeg fails.
    Large photos take turns (pipeline.utils.photo_turn).
    """
    # Measured small, as the lens label is (stage_labels.lens_label): the fits
    # give fractions of the frame.
    with open_photo(src, 2048) as img:
        small = img.convert("RGB")
    with Image.open(src) as img:
        size = img.size
    width, height = shown_image_size(src, *size)
    _check_frame(width, height, layout)
    circle = frame_circle(small, layout)
    top = layout == "360" and circles_on_top(small)
    fov = fit_fov(small, circle, top) if layout == "360" else None
    with photo_turn(*size):
        _convert_image(src, dst, layout, up, (width, height), circle, top, fov)


def _convert_image(src, dst, layout, up, size, circle, top, fov) -> None:
    width, height = size
    flat = Path(dst).with_name(f".{Path(dst).stem}.upright.png")
    # A 360° picture is made in runs of one v360 each (passes_360), handing
    # each picture on uncompressed.
    steps = [Path(dst).with_name(f".{Path(dst).stem}.step{k}.nut") for k in range(5)]
    try:
        with Image.open(src) as img:
            ImageOps.exif_transpose(img, in_place=True)
            (img if img.mode == "RGB" else img.convert("RGB")).save(flat)
        del img  # while ffmpeg takes its turn at the memory
        up = up or (insta360.gravity_up(src) if layout == "360" else None)
        level = insta360.level_angles(up) if up and layout == "360" else None
        if layout == "360":
            runs = passes_360(width, height, fov=fov, circle=circle, eye_max=EYE_MAX_PHOTO, top=top, level=level)
        else:
            runs = [((-1,), filter_graph(width, height, layout=layout, circle=circle, eye_max=EYE_MAX_PHOTO))]
        for k, (inputs, graph) in enumerate(runs):
            last = k == len(runs) - 1
            cmd = [
                "ffmpeg", "-y", "-hide_banner", "-v", "error",
                *(arg for i in inputs for arg in ("-i", str(flat if i < 0 else steps[i]))),
                "-filter_complex", graph, "-map", "[v]", "-frames:v", "1",
                *(("-q:v", "2", "-f", "image2", str(dst)) if last else ("-c:v", "rawvideo", "-f", "nut", str(steps[k]))),
            ]
            try:
                proc = subprocess.run(cmd, capture_output=True, timeout=300, creationflags=SM._NO_WINDOW)
            except (OSError, subprocess.SubprocessError) as exc:
                raise RuntimeError(f"ffmpeg fisheye photo conversion did not run: {exc}") from exc
            if proc.returncode != 0:
                break
    finally:
        flat.unlink(missing_ok=True)
        for step in steps:
            step.unlink(missing_ok=True)
    if proc.returncode != 0 or not Path(dst).is_file() or Path(dst).stat().st_size == 0:
        raise RuntimeError(f"ffmpeg fisheye photo conversion failed ({proc.returncode}): {proc.stderr.decode(errors='replace')[-500:]}")


def _middle_frame(src: str | Path, duration_ms: int | None) -> Image.Image | None:
    """A middle frame of the video *src*, at most 2048 px long, or None when
    it cannot be read.

    A keyframe near the middle, decoded on one thread (stereo_detect.GRAB_DECODE) and
    scaled down: a full 10-bit 3840x7680 frame took 2.2 GB on the default
    threads. Circle and fov fits measure in fractions of the frame, so its
    size does not change them.
    """
    seek = ["-ss", f"{(duration_ms or 0) / 2000:.3f}"] if duration_ms else []
    cap = "scale='if(gte(iw,ih),min(2048,iw),-2)':'if(gte(iw,ih),-2,min(2048,ih))'"
    for decode in stereo_detect.GRAB_DECODE:
        cmd = [
            "ffmpeg", "-v", "error", *decode, *seek, "-i", str(src),
            "-frames:v", "1", "-vf", cap, "-pix_fmt", "rgb24", "-f", "image2pipe", "-vcodec", "png", "-",
        ]
        try:
            proc = subprocess.run(cmd, capture_output=True, timeout=60, creationflags=SM._NO_WINDOW)
            if proc.returncode != 0 or not proc.stdout:
                continue
            with Image.open(io.BytesIO(proc.stdout)) as img:
                return img.convert("RGB")
        except (OSError, subprocess.SubprocessError):
            continue
    return None


class Cancelled(RuntimeError):
    """The conversion was stopped because its upload was withdrawn."""


def convert(
    src: str | Path, dst: str | Path, *, layout: str | None = None, cancelled: Callable[[], bool] | None = None,
) -> None:
    """Write the 180° (or 360°, for "360") conversion of the fisheye video
    *src* to *dst* (see filter_graph).

    *layout* is "sbs", "tb", "mono" (one circle) or "360" (a back-to-back
    pair); it defaults to the frame's shape, two circles of one scene side
    by side or stacked.

    HEVC (hvc1) CRF 20, faststart MP4, audio re-encoded to AAC when present.
    A 360° picture is levelled by the gravity an Insta360 file carries
    (insta360.gravity_up), as a whole.

    *cancelled* is polled about once a second; when it returns True ffmpeg is
    killed and Cancelled is raised. Raises RuntimeError when the input cannot
    be probed or ffmpeg fails.
    """
    info = SM.probe_media_info(str(src)) or {}
    width, height = info.get("width"), info.get("height")
    _check_frame(width, height, layout or layout_of(width or 0, height or 0))
    layout = layout or layout_of(width, height)
    frame = _middle_frame(src, info.get("duration_ms")) if layout in ("mono", "360") else None
    circle = frame_circle(frame, layout) if frame else None
    top = layout == "360" and frame is not None and circles_on_top(frame)
    up = insta360.gravity_up(src) if layout == "360" else None
    level = insta360.level_angles(up) if up else None
    fov = fit_fov(frame, circle, top) if layout == "360" and frame is not None else None
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", str(src),
        "-filter_complex", filter_graph(width, height, layout=layout, fov=fov, circle=circle, top=top, level=level),
        "-map", "[v]", "-map", "0:a?",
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
