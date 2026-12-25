"""Photos as phones send them: a wrong name, an unreadable file."""

from __future__ import annotations

import io
import shutil
import subprocess
from pathlib import Path

from PIL import Image
import pytest

from server import stage_convert
from server.routers import image as image_router
from tests.test_image_posts import _register, client  # noqa: F401

FIXTURES = Path(__file__).parent / "fixtures"


def _reads_heic() -> bool:
    if shutil.which("ffmpeg") is None:
        return False
    p = subprocess.run(["ffmpeg", "-v", "error", "-i", str(FIXTURES / "still.heic"), "-f", "null", "-"], capture_output=True)
    return p.returncode == 0


def _photo(fmt="JPEG", size=(64, 48)) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, (200, 30, 30)).save(out, fmt)
    return out.getvalue()


def _upload(client, name, body):  # noqa: F811
    return client.post("/api/image/upload", files={"file": (name, body)}, headers={"x-csrf-token": client.cookies.get("echo_csrf")})


@pytest.fixture(autouse=True)
def _no_stages_left():
    yield
    for stage_id in list(image_router.STAGED_UPLOADS):
        Path(image_router.STAGED_UPLOADS.pop(stage_id)[0]).unlink(missing_ok=True)


@pytest.mark.parametrize("name, body, stored", [
    ("a.jpeg", _photo(), ".jpeg"),
    ("a.png", _photo(), ".jpg"),
    ("a.jpg", _photo("PNG"), ".png"),
    ("a.jpg", _photo("WEBP"), ".webp"),
    ("a.heic", _photo(), ".jpg"),
])
def test_a_photo_is_staged_as_what_its_bytes_are(client, name, body, stored):  # noqa: F811
    _register(client, "bytes")
    reply = _upload(client, name, body)
    assert reply.status_code == 200, reply.text
    assert (reply.json()["width"], reply.json()["height"], reply.json()["filename"]) == (64, 48, name)
    path = Path(image_router.STAGED_UPLOADS[reply.json()["stage_id"]][0])
    assert path.suffix == stored and path.read_bytes() == body


@pytest.mark.skipif(not _reads_heic(), reason="needs an ffmpeg that reads HEIC")
@pytest.mark.parametrize("name", ["photo.jpeg", "photo.heic", "photo.png"])
def test_heic_bytes_are_a_heic_whatever_the_name(client, name):  # noqa: F811
    _register(client, "heic")
    reply = _upload(client, name, (FIXTURES / "still.heic").read_bytes())
    assert reply.status_code == 200, reply.text
    assert reply.json()["preview_url"]
    with Image.open(image_router.STAGED_UPLOADS[reply.json()["stage_id"]][0]) as img:
        assert img.format == "JPEG"


@pytest.mark.skipif(not _reads_heic(), reason="needs an ffmpeg that reads HEIC")
def test_a_spatial_photo_called_jpeg_keeps_whole_eyes(client):  # noqa: F811
    _register(client, "spatial")
    body = (FIXTURES / "spatial_apple.heic").read_bytes()
    named, misnamed = (_upload(client, name, body).json() for name in ("s.heic", "s.jpeg"))
    assert named["stereo_half"] is False and named["stereo"]["detected"]
    differ = ("stage_id", "filename", "preview_url", "size_bytes")
    assert {k: v for k, v in misnamed.items() if k not in differ} == {k: v for k, v in named.items() if k not in differ}


@pytest.mark.parametrize("body", [b"not a photo at all", b"\x00\x00\x00\x18ftypheic", b"\xff\xd8\xff\xe0", b"x"])
def test_an_unreadable_photo_gets_a_reason_not_a_500(client, body):  # noqa: F811
    _register(client, "junk")
    reply = _upload(client, "junk.jpeg", body)
    assert reply.status_code == 400, reply.text
    assert "could not be read" in reply.json()["detail"]
    assert not image_router.STAGED_UPLOADS


def test_a_mpo_name_stays(tmp_path):
    src = tmp_path / "pair.mpo"
    src.write_bytes(_photo())
    assert stage_convert.named_by_bytes(src) == str(src)
