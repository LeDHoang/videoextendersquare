"""The pixel limit of a photo, and how little of a large one is decoded."""

from __future__ import annotations

import io
import shutil
import struct
import threading
import zlib
from pathlib import Path

import pytest
from PIL import Image, ImageChops, ImageStat

from pipeline import utils
from server import media as SM
from server import stage_convert
from server.routers import image as image_router
from tests.test_image_posts import _register, client  # noqa: F401
from tests.test_photo_files import _no_stages_left, _upload  # noqa: F401


def _header(kind: str, width: int, height: int) -> bytes:
    """A picture whose header says it is width x height."""
    out = io.BytesIO()
    Image.new("RGB", (16, 16)).save(out, kind)
    data = bytearray(out.getvalue())
    if kind == "JPEG":
        at = data.index(b"\xff\xc0") + 5
        data[at:at + 4] = struct.pack(">2H", height, width)
    else:
        data[16:24] = struct.pack(">2I", width, height)
        data[29:33] = struct.pack(">I", zlib.crc32(data[12:29]))
    return bytes(data)


@pytest.mark.parametrize("size", [(8160, 6144), (11904, 5952), (12000, 9000), (12032, 9024), (16382, 3954)])
def test_phone_panorama_and_360_sizes_are_taken(size):
    assert utils.get_image_dimensions(_header("JPEG", *size)) == size


@pytest.mark.parametrize("kind, size", [
    ("JPEG", (11000, 10001)), ("JPEG", (16320, 12240)), ("JPEG", (30000, 30000)),
    # No decoder reads these kinds smaller, so their limit is lower.
    ("PNG", (8200, 6144)),
])
def test_a_larger_photo_is_refused_with_a_reason(client, kind, size):  # noqa: F811
    _register(client, "large")
    reply = _upload(client, "a.jpg", _header(kind, *size))
    assert reply.status_code == 413 and "dimensions" in reply.json()["detail"]
    assert not image_router.STAGED_UPLOADS


def _joined_file(tmp_path: Path, kind: str) -> Path:
    left, right = (Image.effect_noise((60, 40), 60).convert("RGB") for _ in range(2))
    path = tmp_path / f"pair.{kind}"
    if kind == "mpo":
        left.save(path, "MPO", save_all=True, append_images=[right])
    else:
        left.save(path, "JPEG")
    return path


def test_a_stereo_pair_counts_both_eyes_before_it_is_decoded(tmp_path, monkeypatch):
    monkeypatch.setattr(utils, "MAX_STAGED_IMAGE_PIXELS", 60 * 40 * 2 - 1)
    with pytest.raises(utils.ImageTooLarge):
        stage_convert.convert_still(_joined_file(tmp_path, "mpo"))
    monkeypatch.setattr(utils, "MAX_STAGED_IMAGE_PIXELS", 60 * 40 - 1)
    monkeypatch.setattr(stage_convert, "_jps_eyes", lambda path: pytest.fail("decoded"))
    with pytest.raises(utils.ImageTooLarge):
        stage_convert.convert_still(_joined_file(tmp_path, "jps"))


@pytest.mark.skipif(shutil.which("ffprobe") is None, reason="needs ffprobe")
def test_a_heic_is_measured_before_it_is_decoded(tmp_path, monkeypatch, client):  # noqa: F811
    source = Path(__file__).parent / "fixtures" / "heic_grid.heic"
    size = stage_convert._heic_size(source)
    if size is None:
        pytest.skip("needs an ffprobe that reads HEIC")
    monkeypatch.setattr(utils, "MAX_STAGED_IMAGE_PIXELS", size[0] * size[1] - 1)
    _register(client, "heic")
    reply = _upload(client, "a.heic", source.read_bytes())
    assert reply.status_code == 413 and "dimensions" in reply.json()["detail"]


def test_a_photo_over_the_job_limit_is_posted_not_rendered(client, monkeypatch):  # noqa: F811
    _register(client, "job")
    out = io.BytesIO()
    Image.new("RGB", (64, 48)).save(out, "JPEG")
    stage_id = _upload(client, "a.jpg", out.getvalue()).json()["stage_id"]
    monkeypatch.setattr(image_router, "MAX_WHOLE_IMAGE_PIXELS", 64 * 48 - 1)
    reply = client.post("/api/image/process", data={"stage_id": stage_id}, headers={"x-csrf-token": client.cookies.get("echo_csrf")})
    assert reply.status_code == 413 and "Post it as it is" in reply.json()["detail"]


def _scene(size) -> Image.Image:
    w, h = size
    img = Image.effect_noise((w // 16, h // 16), 80).convert("RGB").resize(size, Image.BICUBIC)
    img.paste((255, 0, 0), (0, 0, w // 4, h // 4))
    return img


@pytest.mark.parametrize("kind", ["JPEG", "PNG", "WEBP"])
@pytest.mark.parametrize("turned", [False, True])
def test_a_large_photo_is_decoded_small_and_upright(tmp_path, kind, turned):
    path = tmp_path / "a.img"
    exif = Image.Exif()
    exif[0x0112] = 6 if turned else 1
    scene = _scene((3200, 1600))
    scene.save(path, kind, quality=95, exif=exif)
    whole = scene.rotate(-90, expand=True) if turned else scene
    with utils.open_photo(path, 500) as img:
        # At least 1.4 times the size asked for, well under the whole.
        assert 700 <= max(img.size) <= 1600
        small = img.convert("RGB").resize([n // 8 for n in whole.size], Image.LANCZOS)
    want = whole.resize(small.size, Image.LANCZOS)
    assert ImageStat.Stat(ImageChops.difference(small, want).convert("L")).mean[0] < 3
    with utils.open_photo(path) as img:
        assert img.size == whole.size


@pytest.mark.parametrize("turned", [False, True])
def test_the_copies_of_a_large_photo_have_the_sizes_they_had(tmp_path, monkeypatch, turned):
    monkeypatch.setattr(utils, "BIG_PHOTO_PIXELS", 1_000_000)
    monkeypatch.setattr(SM, "BIG_PHOTO_PIXELS", 1_000_000)
    exif = Image.Exif()
    exif[0x0112] = 8 if turned else 1
    path = tmp_path / "a.jpg"
    _scene((6200, 4650)).save(path, "JPEG", quality=92, exif=exif)
    shown = (4650, 6200) if turned else (6200, 4650)
    built = SM.make_image_renditions(str(path))
    assert {name: Image.open(file).size for name, file in built.items()} == {
        name: SM.image_rendition_size(shown, name) for name in ("tile", "2d", "vr")}
    with Image.open(SM.make_image_poster(str(path))) as poster:
        assert poster.size == ((720, 960) if turned else (960, 720)) and not poster.getexif()


@pytest.mark.parametrize("size, together", [((12000, 9000), 1), ((8064, 6048), 2)])
def test_large_photos_take_turns(size, together):
    inside, peak, lock = 0, 0, threading.Lock()

    def hold():
        nonlocal inside, peak
        with utils.photo_turn(*size):
            with lock:
                inside += 1
                peak = max(peak, inside)
            threading.Event().wait(0.05)
            with lock:
                inside -= 1

    threads = [threading.Thread(target=hold) for _ in range(6)]
    for thread in threads:
        thread.start()
    with utils.photo_turn(4000, 3000):  # an ordinary one never waits
        pass
    for thread in threads:
        thread.join()
    assert peak == together and utils._big_pixels == 0
