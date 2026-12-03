"""Any SBS/TB frame in any projection: the 64x64-per-eye rule, the half-width guess and the 2D left eye's shape."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest
from fastapi import HTTPException
from PIL import Image

from pipeline.utils import eye_aspect, stereo_half_width
from server import media
from server.routers.uploads import check_stereo_frame
from server.social.services import post_aspect

VECTORS = json.loads((Path(__file__).parent / "fixtures" / "eye_aspect_vectors.json").read_text())

needs_ffmpeg = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
    reason="ffmpeg/ffprobe are required to build and probe sample media",
)


def _size(path) -> tuple[int, int]:
    info = media.probe_media_info(str(path))
    return info["width"], info["height"]


def _clip(path: Path, size: str) -> Path:
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"testsrc=s={size}:d=0.4:r=10",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)],
        check=True,
    )
    return path


# ─── The publish rule ──────────────────────────────────────────────────────


@pytest.mark.parametrize("projection", ["flat", "equirect180", "equirect360"])
@pytest.mark.parametrize(("layout", "width", "height"), [
    ("sbs", 1920, 1080), ("tb", 1920, 1080), ("sbs", 1080, 1920), ("tb", 1080, 1920),
    ("sbs", 2048, 1024), ("tb", 1024, 1024), ("sbs", 4096, 1024), ("sbs", 1440, 1080),
    ("sbs", 128, 64), ("tb", 64, 128),
])
def test_any_stereo_frame_with_64_per_eye_passes(layout, width, height, projection):
    check_stereo_frame(layout, projection, width, height)


@pytest.mark.parametrize("projection", ["flat", "equirect180", "equirect360"])
@pytest.mark.parametrize(("layout", "width", "height", "detail"), [
    ("sbs", 126, 64, "64x64 per eye"),
    ("sbs", 128, 63, "64x64 per eye"),
    ("tb", 64, 126, "64x64 per eye"),
    ("tb", 63, 128, "64x64 per eye"),
    ("sbs", None, 1080, "frame size"),
    ("tb", 1920, 0, "frame size"),
])
def test_a_stereo_eye_under_64_or_unknown_is_rejected(layout, width, height, detail, projection):
    with pytest.raises(HTTPException) as caught:
        check_stereo_frame(layout, projection, width, height)
    assert caught.value.status_code == 422
    assert detail in caught.value.detail


def test_mono_frames_are_not_checked():
    check_stereo_frame("mono", "flat", 10, 10)
    check_stereo_frame("mono", "equirect360", None, None)


# ─── The half-width guess ──────────────────────────────────────────────────


@pytest.mark.parametrize("case", VECTORS["cases"], ids=lambda c: c["note"])
def test_eye_aspect_vectors(case):
    got = eye_aspect(case["w"], case["h"], case["layout"], case["projection"], case.get("half"))
    assert got == pytest.approx(case["aspect"], abs=1e-4)


@pytest.mark.parametrize(("width", "height", "layout", "projection", "half"), [
    (1920, 1080, "sbs", "flat", True),
    (1920, 1080, "tb", "flat", True),
    (1080, 1920, "sbs", "flat", True),
    (1910, 1080, "sbs", "flat", True),     # within 1% of 16:9
    (1880, 1080, "sbs", "flat", False),    # 2% off
    (1920, 1080, "mono", "flat", False),
    (1920, 1080, "sbs", "equirect180", False),
    (1920, 1080, "tb", "equirect360", False),
    (3840, 1080, "sbs", "flat", False),
    (2048, 1024, "sbs", "flat", False),
    (2160, 1920, "sbs", "flat", False),
    (1920, 2160, "tb", "flat", False),
    (1024, 1024, "tb", "flat", False),
    (0, 1080, "sbs", "flat", False),
])
def test_stereo_half_width(width, height, layout, projection, half):
    assert stereo_half_width(width, height, layout, projection) is half


def test_post_aspect_follows_the_projection():
    assert post_aspect(1920, 1080, "sbs") == round(16 / 9, 4)
    assert post_aspect(1920, 1080, "sbs", "flat") == round(16 / 9, 4)
    assert post_aspect(3840, 1080, "sbs", "flat") == round(16 / 9, 4)
    assert post_aspect(2048, 1024, "sbs", "flat") == 1.0
    assert post_aspect(1920, 1080, "sbs", "equirect180") == 1.0
    assert post_aspect(4096, 4096, "tb", "equirect360") == 2.0
    # A missing projection (legacy rows) is flat.
    assert post_aspect(1920, 1080, "tb", None) == round(16 / 9, 4)
    assert post_aspect(1920, 1080, "mono", "equirect360") == round(16 / 9, 4)


# ─── The 2D left eye ───────────────────────────────────────────────────────


@pytest.mark.parametrize("case", VECTORS["left_eye"], ids=lambda c: c["note"])
def test_left_eye_size(case):
    eye = media.left_eye_size(case["layout"], case["w"], case["h"], case["projection"], case.get("half"))
    assert list(eye) == case["eye"]


@needs_ffmpeg
@pytest.mark.parametrize(("layout", "size", "projection", "eye"), [
    ("sbs", "256x144", "flat", (256, 144)),
    ("tb", "256x144", "flat", (256, 144)),
    ("sbs", "640x180", "flat", (320, 180)),
    ("sbs", "640x180", "equirect180", (320, 320)),
    ("sbs", "256x144", "equirect360", (288, 144)),
])
def test_left_eye_video_is_stretched_to_its_shown_shape(tmp_path, layout, size, projection, eye):
    src = _clip(tmp_path / "pair.mp4", size)
    mono = media.make_left_eye_rendition(str(src), layout, projection)
    assert mono and _size(mono) == eye
    poster = media.make_explore_poster(mono, height=72)
    width, height = _size(poster)
    assert abs((width / height) / (eye[0] / eye[1]) - 1) <= 0.02


@pytest.mark.parametrize(("layout", "size", "projection", "eye"), [
    ("sbs", (256, 144), "flat", (256, 144)),
    ("tb", (144, 256), "flat", (144, 256)),
    ("sbs", (640, 180), "flat", (320, 180)),
])
def test_left_eye_still_is_stretched_to_its_shown_shape(tmp_path, layout, size, projection, eye):
    src = tmp_path / "pair.png"
    Image.new("RGB", size, (30, 30, 220)).save(src)
    with Image.open(media.make_left_eye_rendition(str(src), layout, projection)) as img:
        assert img.size == eye


@needs_ffmpeg
def test_a_cached_left_eye_of_another_shape_rebuilds(tmp_path):
    src = _clip(tmp_path / "pair.mp4", "256x144")
    mono = Path(media.make_left_eye_rendition(str(src), "sbs", "flat"))
    assert _size(mono) == (256, 144)
    before = mono.stat().st_mtime_ns
    assert media.make_left_eye_rendition(str(src), "sbs", "flat") == str(mono)
    assert mono.stat().st_mtime_ns == before
    # The same file on a 180° sphere shows the eye 1:1: the fresh 16:9 file is stale.
    os.utime(mono, ns=(before + 10**9, before + 10**9))
    assert _size(media.make_left_eye_rendition(str(src), "sbs", "equirect180")) == (144, 144)


def test_a_forced_left_eye_rebuild_takes_the_new_crop(tmp_path):
    src = tmp_path / "pair.png"
    img = Image.new("RGB", (256, 144), (30, 30, 220))
    img.paste(Image.new("RGB", (128, 144), (220, 30, 30)), (0, 0))
    img.save(src)

    def right_edge(path):
        with Image.open(path) as eye:
            return eye.convert("RGB").getpixel((eye.width - 4, eye.height // 2))

    mono = media.make_left_eye_rendition(str(src), "sbs", "flat")
    assert right_edge(mono) == (220, 30, 30)
    # Without force the same-shape SBS crop is kept; a view edit forces the TB crop.
    assert right_edge(media.make_left_eye_rendition(str(src), "tb", "flat")) == (220, 30, 30)
    assert right_edge(media.make_left_eye_rendition(str(src), "tb", "flat", force=True)) == (30, 30, 220)


@needs_ffmpeg
@pytest.mark.parametrize(("size", "projection", "aspect"), [
    ("256x144", "flat", 16 / 9),        # half-SBS: the eye back at 16:9
    ("640x180", "equirect180", 1.0),    # a 180° eye is 1:1
    ("640x180", "flat", 16 / 9),        # full width: the 320x180 eye as cropped
])
def test_a_cropped_grid_poster_shows_the_eye_at_its_shown_shape(tmp_path, size, projection, aspect):
    src = _clip(tmp_path / "pair.mp4", size)
    poster = media.make_explore_poster(str(src), height=72, crop=media.left_eye_crop("sbs"), projection=projection)
    width, height = _size(poster)
    assert abs((width / height) / aspect - 1) <= 0.02
