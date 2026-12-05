from __future__ import annotations

import math
import struct
import subprocess
from pathlib import Path

import pytest
from PIL import Image, ImageChops, ImageDraw, ImageStat

from server import fisheye, insta360, stage_convert
from server.routers import uploads
from server.routers import video as video_router
from test_fisheye import _back_to_back_frame, _clear_stages, _first_frame, _register, _sphere, client, needs_ffmpeg  # noqa: F401

# The ONE X2 photo the axes were found on read about this, held still.
X2_ACCEL = (0.5872, -0.2553, 0.7735)


# The ONE RS 1-Inch 360 recording read about this (1024 to the g): upside down.
RS_ACCEL = (-1022, 14, 46)


def _trailer(model: bytes = b"Insta360 ONE X2", accel=X2_ACCEL, samples: int = 20, packed: bool = False) -> bytes:
    """An Insta360 trailer: a name record, IMU samples (f64 in g, or *packed*
    u16 about 0x8000, 1024 to the g), then the tail."""
    name = b"\x0a\x0eIXSE05CN8VP88F\x12" + bytes([len(model)]) + model
    if packed:
        imu = b"".join(struct.pack("<Q6H", 8000 + k, *(0x8000 + v for v in accel), 0x8000, 0x8000, 0x8000) for k in range(samples))
    else:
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


def test_the_one_rs_gravity_is_read_from_packed_samples(tmp_path):
    path = tmp_path / "VID_1_00_008.insv"
    path.write_bytes(b"\0" * 64 + _trailer(model=b"Insta360 OneRS", accel=RS_ACCEL, samples=50, packed=True))
    x, y, z = RS_ACCEL
    g = math.sqrt(x * x + y * y + z * z)
    assert insta360.gravity_up(path) == pytest.approx((-z / g, x / g, y / g))
    # Upside down: up is nearly straight down in the joined picture.
    assert insta360.gravity_up(path)[1] < -0.99
    # The trailer travels to a file converted from it, once.
    copy = tmp_path / "joined.mp4"
    copy.write_bytes(b"\1" * 32)
    insta360.copy_trailer(path, copy)
    insta360.copy_trailer(path, copy)
    assert copy.read_bytes() == b"\1" * 32 + insta360.trailer(path)
    insta360.copy_trailer(tmp_path / "missing.insv", copy)
    assert insta360.gravity_up(copy) == insta360.gravity_up(path)


# The X5 recording read about this (1024 to the g): about 20° off upright.
X5_ACCEL = (-976, 187, 326)


def test_the_x5_gravity_is_read_through_its_record_index(tmp_path):
    # A version 3 trailer leaves gaps between records; its record 0 lists
    # (id, size, offset from the trailer's start) for each of them.
    imu = b"".join(struct.pack("<Q6H", 8000 + k, *(0x8000 + v for v in X5_ACCEL), 0x8000, 0x8000, 0x8000) for k in range(50))
    name = b"\x0a\x0eIAHEA2501H6EPY\x12\x0bInsta360 X5"
    gap = b"\xff" * 40
    body = gap + imu + struct.pack("<HI", 0x300, len(imu)) + gap + name + struct.pack("<HI", 0x101, len(name))
    index = struct.pack("<HII", 0x0003, len(imu), len(gap)) + struct.pack("<HII", 0x0101, len(name), len(body) - 6 - len(name))
    body += index + struct.pack("<HI", 0, len(index))
    path = tmp_path / "VID_1_00_005.insv"
    path.write_bytes(b"\0" * 64 + body + bytes(32) + struct.pack("<II", len(body) + 72, 3) + insta360.MAGIC)
    x, y, z = X5_ACCEL
    g = math.sqrt(x * x + y * y + z * z)
    assert insta360.gravity_up(path) == pytest.approx((z / g, -x / g, y / g))
    # Without the index the gap stops the walk before the IMU record.
    cut = path.read_bytes().replace(index + struct.pack("<HI", 0, len(index)), bytes(len(index) + 6))
    path.write_bytes(cut)
    assert insta360.gravity_up(path) is None


def _lens_files(tmp_path: Path, frame: Path, *, trailer: bytes | None = None) -> tuple[Path, Path]:
    """The two lens files of one recording, cut from a back-to-back *frame*:
    the first circle in _00_ (with *trailer*), the second in _10_."""
    img = Image.open(frame).convert("RGB")
    side = img.size[1]
    files = []
    for index, lens in enumerate(("00", "10")):
        still = tmp_path / f"lens{lens}.png"
        img.crop((index * side, 0, (index + 1) * side, side)).save(still)
        video = tmp_path / f"VID_20220625_140410_{lens}_008.insv"
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-loop", "1", "-i", str(still), "-f", "lavfi", "-i",
             "sine=frequency=440:sample_rate=48000", "-t", "1", "-r", "10", "-c:v", "libx264",
             "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-f", "mp4", str(video)],
            check=True,
        )
        if lens == "00" and trailer:
            with open(video, "ab") as f:
                f.write(trailer)
        files.append(video)
    return files[0], files[1]


@needs_ffmpeg
def test_two_lens_files_join_side_by_side_the_00_lens_first(tmp_path):
    _sphere(tmp_path / "sphere.png")
    frame = tmp_path / "b2b.png"
    _back_to_back_frame(frame, tmp_path / "sphere.png")
    trailer = _trailer(model=b"Insta360 OneRS", accel=RS_ACCEL, samples=50, packed=True)
    lens00, lens10 = _lens_files(tmp_path, frame, trailer=trailer)
    # Given in either order, by their uploaded names.
    out = stage_convert.join_lens_pair(lens10, lens00, (lens10.name, lens00.name))
    assert not lens00.exists() and not lens10.exists()
    joined = _first_frame(Path(out), tmp_path / "joined.png").resize(Image.open(frame).size)
    gap = ImageStat.Stat(ImageChops.difference(joined.convert("L"), Image.open(frame).convert("L"))).mean[0]
    assert gap < 4, gap
    assert insta360.trailer(out) == trailer


@needs_ffmpeg
def test_lens_files_of_different_recordings_are_refused(tmp_path):
    _sphere(tmp_path / "sphere.png")
    frame = tmp_path / "b2b.png"
    _back_to_back_frame(frame, tmp_path / "sphere.png")
    lens00, lens10 = _lens_files(tmp_path, frame)
    for names in ((lens00.name, "VID_20220625_140411_10_008.insv"), (lens00.name, lens00.name), ("a.mp4", lens10.name)):
        with pytest.raises(stage_convert.ConvertFailed):
            stage_convert.join_lens_pair(lens00, lens10, names)
    assert lens00.exists() and lens10.exists()


@needs_ffmpeg
def test_a_picked_lens_pair_stages_as_one_back_to_back_video_and_converts_level(client, tmp_path, monkeypatch):
    monkeypatch.setattr("tempfile.tempdir", str(tmp_path))
    client.app.include_router(video_router.router)
    _register(client, "lenspair")
    _sphere(tmp_path / "sphere.png")
    frame = tmp_path / "b2b.png"
    _back_to_back_frame(frame, tmp_path / "sphere.png")
    trailer = _trailer(model=b"Insta360 OneRS", accel=RS_ACCEL, samples=50, packed=True)
    lens00, lens10 = _lens_files(tmp_path, frame, trailer=trailer)
    response = client.post(
        "/api/video/upload",
        files={"file": (lens00.name, lens00.read_bytes()), "pair": (lens10.name, lens10.read_bytes())},
        headers={"x-csrf-token": client.cookies.get("echo_csrf")},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    width, height = Image.open(frame).size
    assert (body["width"], body["height"], body["fisheye360"]) == (width, height, True)
    assert body["preview_url"] == f"/api/video/staged/{body['stage_id']}"
    staged = Path(video_router.STAGED_UPLOADS[body["stage_id"]][0])
    assert insta360.trailer(staged) == trailer
    # Converted (as its post is), the picture is turned by the camera's gravity:
    # the same as the plain conversion turned by level_angles.
    plain = tmp_path / "plain.mp4"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(staged), "-c", "copy", "-map", "0", str(plain)], check=True)
    assert insta360.trailer(plain) is None
    level_out, plain_out = tmp_path / "level.mp4", tmp_path / "plain-360.mp4"
    fisheye.convert(staged, level_out, layout="360")
    fisheye.convert(plain, plain_out, layout="360")
    level_img = _first_frame(level_out, tmp_path / "level.png")
    plain_img = _first_frame(plain_out, tmp_path / "plain.png")
    pitch, roll = insta360.level_angles(insta360.gravity_up(staged))
    w, h = plain_img.size
    turned = tmp_path / "turned.png"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", str(tmp_path / "plain.png"), "-vf",
         f"v360=input=equirect:output=equirect:pitch={pitch:.3f}:roll={roll:.3f}:rorder=rpy:w={w}:h={h}", str(turned)],
        check=True,
    )
    gap = lambda a, b: ImageStat.Stat(ImageChops.difference(a.convert("L"), b.convert("L"))).mean[0]
    assert gap(level_img, Image.open(turned)) < 4
    assert gap(level_img, plain_img) > 10
    # A wrong pair is refused and nothing stays staged.
    response = client.post(
        "/api/video/upload",
        files={"file": (lens00.name, lens00.read_bytes()), "pair": ("VID_9_10_001.insv", lens10.read_bytes())},
        headers={"x-csrf-token": client.cookies.get("echo_csrf")},
    )
    assert response.status_code == 400 and "_00_ and _10_" in response.json()["detail"]
    left = {p.name for p in (tmp_path / "square_extender_api" / "uploads").iterdir()}
    assert left == {staged.name}, left
