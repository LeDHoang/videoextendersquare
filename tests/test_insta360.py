from __future__ import annotations

import math
import struct
import subprocess
from pathlib import Path

import pytest
from PIL import Image, ImageChops, ImageDraw, ImageStat

from server import fisheye, insta360
from server.routers import uploads
from test_fisheye import _back_to_back_frame, _sphere, needs_ffmpeg

# The ONE X2 photo the axes were found on read about this, held still.
X2_ACCEL = (0.5872, -0.2553, 0.7735)


def _trailer(model: bytes = b"Insta360 ONE X2", accel=X2_ACCEL, samples: int = 20) -> bytes:
    """An Insta360 trailer: a name record, IMU samples, then the tail."""
    name = b"\x0a\x0eIXSE05CN8VP88F\x12" + bytes([len(model)]) + model
    imu = b"".join(struct.pack("<Q6d", 8000 + 2 * k, *accel, 0.0, 0.0, 0.0) for k in range(samples))
    body = imu + struct.pack("<HI", 0x300, len(imu)) + name + struct.pack("<HI", 0x101, len(name))
    size = len(body) + 72
    return body + bytes(32) + struct.pack("<II", size, 3) + insta360.MAGIC


def _insp(path: Path, picture: Path | None = None, **trailer) -> Path:
    """A JPEG (*picture*, or a grey square) with an Insta360 trailer after it."""
    img = Image.open(picture).convert("RGB") if picture else Image.new("RGB", (64, 32), "grey")
    img.save(path, "JPEG", quality=95)
    with open(path, "ab") as f:
        f.write(_trailer(**trailer))
    return path


def test_the_one_x2_gravity_is_read_from_its_trailer(tmp_path):
    up = insta360.gravity_up(_insp(tmp_path / "x2.insp"))
    g = math.sqrt(sum(v * v for v in X2_ACCEL))
    x, y, z = (v / g for v in X2_ACCEL)
    assert up == pytest.approx((-x, z, -y))
    assert Image.open(tmp_path / "x2.insp").size == (64, 32)


def test_no_level_without_a_known_camera_held_still(tmp_path):
    plain = tmp_path / "plain.jpg"
    Image.new("RGB", (64, 32)).save(plain)
    assert insta360.gravity_up(plain) is None
    # Another model's IMU axes are not known.
    assert insta360.gravity_up(_insp(tmp_path / "x3.insp", model=b"Insta360 X3")) is None
    # Moving: 2 g.
    assert insta360.gravity_up(_insp(tmp_path / "moving.insp", accel=(0.0, 0.0, 2.0))) is None
    assert insta360.gravity_up(_insp(tmp_path / "none.insp", samples=0)) is None
    # A cut-off trailer is no trailer.
    data = _insp(tmp_path / "x2.insp").read_bytes()
    (tmp_path / "cut.insp").write_bytes(data[:100] + data[-72:])
    assert insta360.gravity_up(tmp_path / "cut.insp") is None
    assert insta360.gravity_up(tmp_path / "missing.insp") is None


def test_level_angles_of_an_upright_camera_are_zero():
    assert insta360.level_angles((0.0, 1.0, 0.0)) == pytest.approx((0.0, 0.0))


def _spot_latitude(img: Image.Image) -> float:
    """Latitude in degrees of the middle of the bright spot of an equirect picture."""
    grey = img.convert("L")
    w, h = grey.size
    rows = [y for y in range(h) for x in range(w) if grey.getpixel((x, y)) > 128]
    return 90 - (sum(rows) / len(rows) + 0.5) / h * 180


@needs_ffmpeg
@pytest.mark.parametrize("up", [X2_ACCEL, (0.3, 0.5, -0.4), (-0.6, -0.2, 0.3)])
def test_the_level_rotation_turns_up_to_the_top(tmp_path, up):
    # A spot where *up* points (x right, y up, z ahead) ends at the top of
    # the picture once ffmpeg's v360 turns it by level_angles.
    g = math.sqrt(sum(v * v for v in up))
    x, y, z = (v / g for v in up)
    lon, lat = math.degrees(math.atan2(x, z)), math.degrees(math.asin(y))
    w, h = 720, 360
    src, out = tmp_path / "spot.png", tmp_path / "level.png"
    img = Image.new("L", (w, h))
    cx, cy = (lon + 180) / 360 * w, (90 - lat) / 180 * h
    ImageDraw.Draw(img).ellipse((cx - 4, cy - 4, cx + 4, cy + 4), fill=255)
    img.save(src)
    assert _spot_latitude(img) == pytest.approx(lat, abs=1)
    pitch, roll = insta360.level_angles((x, y, z))
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", str(src), "-vf",
         f"v360=input=equirect:output=equirect:pitch={pitch:.3f}:roll={roll:.3f}:rorder=rpy:w={w}:h={h}", str(out)],
        check=True,
    )
    assert _spot_latitude(Image.open(out)) > 88


@needs_ffmpeg
def test_an_insta360_photo_converts_level(tmp_path):
    _sphere(tmp_path / "sphere.png")
    frame = tmp_path / "b2b.png"
    _back_to_back_frame(frame, tmp_path / "sphere.png")
    plain, level = tmp_path / "plain.jpg", tmp_path / "level.jpg"
    fisheye.convert_image(frame, plain, "360")
    fisheye.convert_image(_insp(tmp_path / "x2.insp", frame), level, "360")
    # The trailer's gravity turns the picture as the level rotation would.
    up = insta360.gravity_up(tmp_path / "x2.insp")
    pitch, roll = insta360.level_angles(up)
    turned = tmp_path / "turned.png"
    w, h = Image.open(plain).size
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", str(plain), "-vf",
         f"v360=input=equirect:output=equirect:pitch={pitch:.3f}:roll={roll:.3f}:rorder=rpy:w={w}:h={h}", str(turned)],
        check=True,
    )
    gap = lambda a, b: ImageStat.Stat(ImageChops.difference(a.convert("L"), b.convert("L"))).mean[0]
    assert gap(Image.open(level), Image.open(turned)) < 4
    assert gap(Image.open(level), Image.open(plain)) > 10
    # *up* given (an upscaled photo lost its trailer): the same turn.
    given = tmp_path / "given.jpg"
    fisheye.convert_image(frame, given, "360", up=up)
    assert gap(Image.open(given), Image.open(level)) < 2
    # A 180° conversion is never turned.
    assert "rorder" not in fisheye.filter_graph(2000, 1000, layout="sbs")


def test_an_upscaled_insta360_photo_keeps_its_gravity_on_the_job():
    from server.jobs import JobStatus, job_manager

    job_id = "insta360up01"
    job_manager.create_job(kind="image", job_id=job_id)
    record = job_manager.get_job(job_id)
    try:
        with record._lock:
            record.status = JobStatus.COMPLETE
            record.result = {"path": "/nowhere.png", "insta360_up": [0.1, 0.9, 0.2]}
        assert uploads._insta360_up(job_id) == (0.1, 0.9, 0.2)
        record.result = {"path": "/nowhere.png"}
        assert uploads._insta360_up(job_id) is None
        assert uploads._insta360_up(None) is None
    finally:
        job_manager.discard_job(job_id)
