"""Uploads the browser cannot show: HEIC, MPO, JPS stills and MKV video."""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest
from PIL import Image

from pipeline.stereo_detect import probe_metadata
from server import stage_convert

FIXTURES = Path(__file__).parent / "fixtures"
needs_ffmpeg = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")


def _heif_decodes() -> bool:
    if not shutil.which("ffmpeg"):
        return False
    p = subprocess.run(["ffmpeg", "-v", "error", "-i", str(FIXTURES / "still.heic"), "-f", "null", "-"], capture_output=True)
    return p.returncode == 0


def _eye(color: str, size=(64, 48)) -> Image.Image:
    return Image.new("RGB", size, color)


def _pixel(path, xy):
    with Image.open(path) as img:
        return img.convert("RGB").getpixel(xy)


def test_a_stereo_mpo_becomes_a_left_right_jpeg(tmp_path):
    src = tmp_path / "pair.mpo"
    _eye("red").save(src, save_all=True, append_images=[_eye("blue")])
    out, layout = stage_convert.convert_still(src)
    assert (Path(out).suffix, layout) == (".jpg", "sbs")
    assert not src.exists()
    with Image.open(out) as img:
        assert img.size == (128, 48)
    assert _pixel(out, (10, 10))[0] > 200 and _pixel(out, (100, 10))[2] > 200


def test_an_mpo_with_a_preview_of_another_size_is_one_photo(tmp_path):
    src = tmp_path / "camera.mpo"
    _eye("red", (64, 48)).save(src, save_all=True, append_images=[_eye("blue", (32, 24))])
    out, layout = stage_convert.convert_still(src)
    assert layout is None
    with Image.open(out) as img:
        assert img.size == (64, 48)


def _jps(path: Path, frame: Image.Image, descriptor: bytes | None = None) -> None:
    frame.save(path, "JPEG", quality=95)
    if descriptor is not None:
        data = path.read_bytes()
        payload = b"_JPSJPS_" + len(descriptor).to_bytes(2, "big") + descriptor
        app3 = b"\xff\xe3" + (len(payload) + 2).to_bytes(2, "big") + payload
        path.write_bytes(data[:2] + app3 + data[2:])


def test_a_jps_is_cross_eyed_and_comes_out_left_eye_first(tmp_path):
    frame = Image.new("RGB", (128, 48))
    frame.paste(_eye("blue"), (0, 0))  # right eye first
    frame.paste(_eye("red"), (64, 0))
    src = tmp_path / "pair.jps"
    _jps(src, frame)
    out, layout = stage_convert.convert_still(src)
    assert layout == "sbs"
    assert _pixel(out, (10, 10))[0] > 200 and _pixel(out, (100, 10))[2] > 200


def test_a_jps_descriptor_names_over_under_left_first(tmp_path):
    frame = Image.new("RGB", (64, 96))
    frame.paste(_eye("red"), (0, 0))
    frame.paste(_eye("blue"), (0, 48))
    src = tmp_path / "ou.jps"
    # Big-endian: separation, flags (left first), layout (over / under), type (stereo).
    _jps(src, frame, descriptor=bytes([0, 0x04, 3, 1]))
    out, layout = stage_convert.convert_still(src)
    assert layout == "tb"
    assert _pixel(out, (10, 10))[0] > 200 and _pixel(out, (10, 80))[2] > 200


@pytest.mark.skipif(not _heif_decodes(), reason="ffmpeg cannot read HEIF (needs 7.1+)")
def test_a_heic_photo_becomes_a_jpeg(tmp_path):
    src = tmp_path / "IMG_1.HEIC"
    shutil.copy(FIXTURES / "still.heic", src)
    out, layout = stage_convert.convert_still(src)
    assert (Path(out).name, layout) == ("IMG_1.jpg", None)
    with Image.open(out) as img:
        assert img.size == (96, 64)


def test_an_unreadable_still_is_refused_with_a_reason(tmp_path):
    src = tmp_path / "broken.mpo"
    src.write_bytes(b"not an image")
    with pytest.raises(stage_convert.ConvertFailed, match="could not be read"):
        stage_convert.convert_still(src)


@needs_ffmpeg
def test_an_mkv_becomes_an_mp4_after_its_stereo_mode_is_read(tmp_path):
    src = tmp_path / "movie.mkv"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=256x72:d=0.5:r=10",
                    "-f", "lavfi", "-i", "sine=d=0.5", "-c:v", "libx264", "-c:a", "libopus",
                    "-metadata:s:v:0", "stereo_mode=left_right", str(src)], check=True)
    assert probe_metadata(str(src))["layout"] == "sbs"
    out = stage_convert.convert_video(src)
    assert Path(out).suffix == ".mp4" and not src.exists()
    codecs = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", out],
                            capture_output=True, text=True).stdout.split()
    assert codecs == ["h264", "aac"]


@pytest.mark.skipif(not _heif_decodes(), reason="ffmpeg cannot read HEIF (needs 7.1+)")
@pytest.mark.parametrize("stored", [None, (4032, 3024)])
def test_a_heic_that_comes_out_as_one_tile_is_refused(tmp_path, monkeypatch, stored):
    # None: this ffmpeg lists the tiles apart; a size: the grid it should have composed.
    monkeypatch.setattr(stage_convert, "_heic_size", lambda src: stored)
    src = tmp_path / "grid.heic"
    shutil.copy(FIXTURES / "still.heic", src)
    with pytest.raises(stage_convert.ConvertFailed, match="Export it as JPEG"):
        stage_convert.convert_still(src)
    assert not (tmp_path / "grid.jpg").exists()
