"""Uploads the browser cannot show: HEIC, MPO, JPS stills and MKV video."""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest
from PIL import Image, ImageChops, ImageStat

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



def _textured(width: int, height: int, seed: int) -> Image.Image:
    import random
    rng = random.Random(seed)
    img = Image.new("L", (width, height), 128)
    for _ in range(width * height // 40):
        x, y = rng.randrange(width), rng.randrange(height)
        img.paste(rng.randrange(256), (x, y, x + rng.randrange(2, 9), y + rng.randrange(2, 9)))
    return img.convert("RGB")


@pytest.mark.parametrize("offset, kept", [(104, 640 - 104 + 6), (6, 640)])
def test_a_camera_pair_beyond_infinity_is_cropped_to_meet_the_screen(tmp_path, offset, kept):
    # A 3DS stores uncropped eyes: the whole right eye sits ~104 px right of
    # the left one (Pillow's sugarshack.mpo / frozenpond.mpo). Small offsets
    # are ordinary depth and stay.
    scene = _textured(640 + offset, 480, 3)
    left, right = scene.crop((offset, 0, offset + 640, 480)), scene.crop((0, 0, 640, 480))
    src = tmp_path / "3ds.mpo"
    left.save(src, save_all=True, append_images=[right])
    out, layout = stage_convert.convert_still(src)
    assert layout == "sbs"
    with Image.open(out) as img:
        assert img.size == (2 * kept, 480)
        if kept < 640:
            # The far scene now sits 1% of the width behind the screen.
            eye_l, eye_r = img.crop((0, 0, kept, 480)), img.crop((kept, 0, 2 * kept, 480))
            assert stage_convert._far_offset(eye_l, eye_r) in (5, 6, 7, 8)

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


@needs_ffmpeg
def test_an_insv_with_one_track_per_lens_joins_them_side_by_side(tmp_path):
    lenses = []
    for name, colour in (("front", "red"), ("back", "blue")):
        lens = tmp_path / f"{name}.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"color=c={colour}:s=128x128:d=0.5:r=10",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", str(lens)], check=True)
        lenses.append(lens)
    video = tmp_path / "VID_20261205_0002.insv"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(lenses[0]), "-i", str(lenses[1]),
                    "-map", "0:v", "-map", "1:v", "-c", "copy", "-f", "mp4", str(video)], check=True)
    out = stage_convert.convert_video(video)
    assert Path(out).suffix == ".mp4" and not video.exists()
    sizes = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=width,height",
                            "-of", "csv=p=0", out], capture_output=True, text=True).stdout.split()
    assert sizes == ["256,128"]
    frame = tmp_path / "frame.png"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", out, "-frames:v", "1", str(frame)], check=True)
    img = Image.open(frame).convert("RGB")
    # First track left, second right.
    assert img.getpixel((64, 64))[0] > 200 and img.getpixel((192, 64))[2] > 200


@pytest.mark.skipif(not _heif_decodes(), reason="ffmpeg cannot read HEIF (needs 7.1+)")
def test_a_heic_photo_becomes_a_jpeg(tmp_path):
    src = tmp_path / "IMG_1.HEIC"
    shutil.copy(FIXTURES / "still.heic", src)
    out, layout = stage_convert.convert_still(src)
    assert (Path(out).name, layout) == ("IMG_1.jpg", None)
    with Image.open(out) as img:
        assert img.size == (96, 64)


needs_heif = pytest.mark.skipif(not _heif_decodes(), reason="ffmpeg cannot read HEIF (needs 7.1+)")


@needs_heif
@pytest.mark.parametrize("fixture, left, right", [
    ("spatial.heic", (255, 0, 0), (0, 0, 255)),     # left eye is the primary image
    ("spatial_rl.heic", (0, 0, 255), (255, 0, 0)),  # right eye is the primary image
])
def test_an_apple_spatial_heic_keeps_both_eyes_left_first(tmp_path, fixture, left, right):
    # Two 256x192 images (red item 1, blue item 2) named as a stereo pair.
    src = tmp_path / "IMG_2.HEIC"
    shutil.copy(FIXTURES / fixture, src)
    out, layout = stage_convert.convert_still(src)
    assert layout == "sbs"
    with Image.open(out) as img:
        assert img.size == (512, 192)
    for xy, want in (((5, 96), left), ((507, 96), right)):
        assert all(abs(a - b) < 8 for a, b in zip(_pixel(out, xy), want)), (xy, _pixel(out, xy))


@needs_heif
@pytest.mark.parametrize("fixture, size", [("heic_thumb.heic", (256, 192)), ("heic_grid.heic", (256, 192))])
def test_a_heic_with_a_thumbnail_or_a_tile_grid_is_one_photo(tmp_path, fixture, size):
    src = tmp_path / "IMG_3.HEIC"
    shutil.copy(FIXTURES / fixture, src)
    out, layout = stage_convert.convert_still(src)
    assert layout is None
    with Image.open(out) as img:
        assert img.size == size




@needs_heif
def test_a_spatial_photo_written_by_apple_image_io_keeps_both_eyes(tmp_path):
    # Written on macOS 15 by ImageIO (kCGImagePropertyGroupTypeStereoPair), the
    # way Apple's "Writing spatial photos" sample does: two 1024x576 images,
    # each a 2x2 grid of 512 tiles, items 5 (left, primary) and 10 (right).
    src = tmp_path / "IMG_6.HEIC"
    shutil.copy(FIXTURES / "spatial_apple.heic", src)
    out, layout = stage_convert.convert_still(src)
    assert layout == "sbs"
    with Image.open(out) as img, Image.open(FIXTURES / "spatial_apple_expected.jpg") as want:
        assert img.size == (2048, 576)
        got = img.convert("RGB").resize(want.size)
        diff = ImageStat.Stat(ImageChops.difference(got, want.convert("RGB"))).mean[0]
        swapped = ImageStat.Stat(ImageChops.difference(got, ImageChops.offset(want.convert("RGB"), 128, 0))).mean[0]
    assert diff < 4 and diff < swapped / 2, (diff, swapped)

@needs_heif
def test_a_spatial_photo_with_a_separate_2d_primary_keeps_both_eyes(tmp_path):
    # Laid out like an iPhone camera's spatial photo: the primary (item 1, a
    # 640x480 green 2D photo) is not one of the eyes; the "ster" group names
    # items 2 (left, red) and 3 (right, blue), 320x240 each. Written on macOS
    # 15 by ImageIO. A white mark sits in each image's top-left corner.
    src = tmp_path / "IMG_7.HEIC"
    shutil.copy(FIXTURES / "spatial_separate_primary.heic", src)
    out, layout = stage_convert.convert_still(src)
    assert layout == "sbs"
    with Image.open(out) as img:
        assert img.size == (640, 240)
    left, right = _pixel(out, (200, 180)), _pixel(out, (520, 180))
    assert left[0] > left[2] + 100 and right[2] > right[0] + 100, (left, right)
    assert min(_pixel(out, (20, 20))) > 200 and min(_pixel(out, (340, 20))) > 200


@needs_heif
def test_a_spatial_heic_stored_as_tile_grids_keeps_both_eyes(tmp_path):
    # Two 256x192 grids of 64x64 tiles (red-tinted item 1, blue-tinted item 14).
    src = tmp_path / "IMG_5.HEIC"
    shutil.copy(FIXTURES / "spatial_grid.heic", src)
    out, layout = stage_convert.convert_still(src)
    assert layout == "sbs"
    left, right = _pixel(out, (128, 100)), _pixel(out, (384, 100))
    assert left[0] > left[2] + 100 and right[2] > right[0] + 50, (left, right)


@needs_heif
@pytest.mark.parametrize("fixture, size", [
    ("heic_grid.heic", (256, 192)),
    ("heic_grid_turned.heic", (192, 256)),   # irot 270
    ("heic_grid_mirrored.heic", (256, 192)),  # imir
])
def test_a_tile_grid_put_together_here_matches_what_ffmpeg_shows(tmp_path, fixture, size):
    # ffmpeg 7.1 (the app image) does not compose grids: _heic_composed does.
    src = tmp_path / fixture
    shutil.copy(FIXTURES / fixture, src)
    ours = tmp_path / "ours.jpg"
    assert stage_convert._heic_composed(src, ours)
    with Image.open(ours) as img:
        assert img.size == size
        mine = img.convert("RGB")
    shown = tmp_path / "shown.png"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(src), "-frames:v", "1", str(shown)], check=True)
    with Image.open(shown) as img:
        if img.size != size:
            pytest.skip("this ffmpeg does not compose HEIF grids to compare against")
        diff = ImageChops.difference(mine, img.convert("RGB"))
    assert ImageStat.Stat(diff).mean[0] < 10

@needs_heif
def test_two_same_size_heic_images_without_a_stereo_group_are_refused(tmp_path):
    # Read as tiles this ffmpeg did not put together: no guess at which is the photo.
    src = tmp_path / "IMG_4.HEIC"
    shutil.copy(FIXTURES / "heic_two_images.heic", src)
    with pytest.raises(stage_convert.ConvertFailed, match="Export it as JPEG"):
        stage_convert.convert_still(src)


def test_a_stored_eye_is_turned_to_match_the_photo_as_shown():
    raw = Image.new("RGB", (64, 32), "black")
    raw.paste(Image.new("RGB", (16, 32), "white"), (0, 0))
    assert stage_convert._upright(raw, raw.rotate(90, expand=True)) == 90
    assert stage_convert._upright(raw, raw) == 0
    assert stage_convert._upright(raw, Image.new("RGB", (64, 32), "red")) is None


def test_an_unreadable_still_is_refused_with_a_reason(tmp_path):
    src = tmp_path / "broken.mpo"
    src.write_bytes(b"not an image")
    with pytest.raises(stage_convert.ConvertFailed, match="could not be read"):
        stage_convert.convert_still(src)


@needs_ffmpeg
def test_a_wmv_is_re_encoded_to_an_mp4_the_browser_plays(tmp_path):
    src = tmp_path / "movie.wmv"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=256x72:d=0.5:r=10",
                    "-f", "lavfi", "-i", "sine=d=0.5", "-c:v", "wmv2", "-c:a", "wmav2", str(src)], check=True)
    assert stage_convert.needs_convert(src)
    out = stage_convert.convert_video(src)
    assert Path(out).suffix == ".mp4" and not src.exists()
    codecs = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name", "-of", "csv=p=0", out],
                            capture_output=True, text=True).stdout.split()
    assert codecs == ["h264", "aac"]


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


@needs_ffmpeg
def test_insta360_files_stage_as_the_jpeg_and_mp4_they_hold(tmp_path):
    photo = tmp_path / "IMG_20261205_0001.insp"
    Image.new("RGB", (128, 64), (10, 120, 200)).save(photo, "JPEG")
    assert stage_convert.needs_convert(photo)
    out, layout = stage_convert.convert_still(photo)
    assert Path(out).suffix == ".jpg" and layout is None and not photo.exists()
    assert Image.open(out).size == (128, 64)
    video = tmp_path / "VID_20261205_0001.insv"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=256x128:d=0.5:r=10",
                    "-c:v", "libx264", "-f", "mp4", str(video)], check=True)
    out = stage_convert.convert_video(video)
    assert Path(out).suffix == ".mp4" and not video.exists()
    # Not a JPEG inside: refused, not passed on as one.
    fake = tmp_path / "fake.insp"
    Image.new("RGB", (8, 8)).save(fake, "PNG")
    with pytest.raises(stage_convert.ConvertFailed, match="insp"):
        stage_convert.convert_still(fake)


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


def _two_color_clip(path: Path, layout: str) -> Path:
    """Red in the first half (the right eye of an inverted file), blue in the second."""
    stack = "hstack" if layout == "sbs" else "vstack"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64:d=0.4:r=10",
                    "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.4:r=10",
                    "-filter_complex", f"[0:v][1:v]{stack}", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)], check=True)
    return path


def _first_frame(path: Path, tmp_path: Path) -> Image.Image:
    still = tmp_path / "frame.png"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(path), "-frames:v", "1", str(still)], check=True)
    return Image.open(still).convert("RGB")


@needs_ffmpeg
@pytest.mark.parametrize("layout, second_eye", [("sbs", (96, 32)), ("tb", (32, 96))])
def test_a_right_eye_first_video_is_swapped_to_left_first(tmp_path, layout, second_eye):
    src = _two_color_clip(tmp_path / "rl.mp4", layout)
    meta = {"layout": None, "inverted": True, "spherical": False, "projection": None, "swapped": layout, "cubemap": False}
    out, fixed = stage_convert.fix_video(src, meta, 64)
    assert fixed["layout"] == layout and not fixed["inverted"] and fixed["swapped"] is None
    assert not src.exists()
    frame = _first_frame(Path(out), tmp_path)
    first, second = frame.getpixel((32, 32)), frame.getpixel(second_eye)
    assert first[2] > 200 and first[0] < 60  # blue, the left eye, now first
    assert second[0] > 200 and second[2] < 60


@needs_ffmpeg
def test_a_cubemap_360_becomes_equirectangular(tmp_path):
    pano = tmp_path / "pano.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=512x256:d=0.4:r=10",
                    "-vf", "v360=input=e:output=eac:w=384:h=256", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(pano)], check=True)
    meta = {"layout": None, "inverted": False, "spherical": True, "projection": None, "swapped": None, "cubemap": True}
    out, fixed = stage_convert.fix_video(pano, meta, 256)
    assert fixed["projection"] == "equirect360" and not fixed["cubemap"]
    assert _first_frame(Path(out), tmp_path).size == (512, 256)


def _sar(path) -> str:
    return subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=sample_aspect_ratio",
                           "-of", "csv=p=0", str(path)], capture_output=True, text=True).stdout.strip()


@needs_ffmpeg
@pytest.mark.parametrize("sar, size", [("2/1", (128, 64)), ("1/2", (64, 128)), ("32/27", (76, 64))])
def test_a_video_of_non_square_pixels_is_stored_at_its_shown_shape(tmp_path, sar, size):
    # DV / HDV camcorders store 16:9 in a narrower frame of wide pixels.
    src = tmp_path / "anamorphic.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=64x64:d=0.4:r=10",
                    "-vf", f"setsar={sar}", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src)], check=True)
    assert stage_convert.pixel_aspect(src) != 1
    meta = {"layout": None, "inverted": False, "spherical": False, "projection": None, "swapped": None, "cubemap": False}
    out, fixed = stage_convert.fix_video(src, meta, 64)
    assert fixed == meta and not src.exists()
    assert _first_frame(Path(out), tmp_path).size == size
    assert stage_convert.pixel_aspect(out) == 1 and _sar(out) in ("1:1", "N/A")


@needs_ffmpeg
def test_a_right_eye_first_camcorder_pair_is_squared_and_swapped(tmp_path):
    # Two HDV camcorders side by side, right eye first, as 3dtv.at's clips are.
    src = tmp_path / "rf.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=54x48:d=0.4:r=10",
                    "-f", "lavfi", "-i", "color=c=blue:s=54x48:d=0.4:r=10",
                    "-filter_complex", "[0:v][1:v]hstack,setsar=32/27", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src)], check=True)
    meta = {"layout": None, "inverted": True, "spherical": False, "projection": None, "swapped": "sbs", "cubemap": False}
    out, fixed = stage_convert.fix_video(src, meta, 48)
    assert fixed["layout"] == "sbs" and fixed["swapped"] is None
    frame = _first_frame(Path(out), tmp_path)
    assert frame.size == (128, 48)  # two 64x48 eyes: 54 wide pixels each, shown 64 wide
    left, right = frame.getpixel((32, 24)), frame.getpixel((96, 24))
    assert left[2] > 200 and left[0] < 60 and right[0] > 200 and right[2] < 60


def test_pixel_aspect_is_one_when_square_or_unreadable(tmp_path):
    bad = tmp_path / "bad.mp4"
    bad.write_bytes(b"x")
    assert stage_convert.pixel_aspect(bad) == 1
    assert stage_convert.pixel_aspect(tmp_path / "missing.mp4") == 1


def test_a_file_the_player_shows_is_left_alone(tmp_path):
    src = tmp_path / "plain.mp4"
    src.write_bytes(b"x")
    meta = {"layout": "sbs", "inverted": False, "spherical": False, "projection": None, "swapped": None, "cubemap": False}
    assert stage_convert.fix_video(src, meta, 64) == (str(src), meta)


def _vr_photo(path, chunk=4000, left_eye=None, pose=""):
    """A Google VR photo as VR180 cameras write it: a red 320x320 left eye,
    GPano naming half of a 640-wide sphere, and a blue right eye kept base64
    (no "=" padding, as the Lenovo Mirage writes it) in extended XMP split
    across APP1 segments."""
    import base64
    import io
    guid = "785fd3237ece4c30278cc2fc7a98e3dc"
    right = io.BytesIO()
    Image.new("RGB", (320, 320), (30, 40, 220)).save(right, "JPEG")
    data = base64.b64encode(right.getvalue()).rstrip(b"=")
    main = (
        '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        '<rdf:Description xmlns:GPano="http://ns.google.com/photos/1.0/panorama/" '
        'xmlns:GImage="http://ns.google.com/photos/1.0/image/" xmlns:xmpNote="http://ns.adobe.com/xmp/note/" '
        'GPano:CroppedAreaLeftPixels="160" GPano:CroppedAreaTopPixels="0" GPano:CroppedAreaImageWidthPixels="320" '
        'GPano:CroppedAreaImageHeightPixels="320" GPano:FullPanoWidthPixels="640" GPano:FullPanoHeightPixels="320" '
        f'{pose} GImage:Mime="image/jpeg" xmpNote:HasExtendedXMP="{guid}"/></rdf:RDF></x:xmpmeta>'
    ).encode()
    extended = (
        b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        b'<rdf:Description xmlns:GImage="http://ns.google.com/photos/1.0/image/" GImage:Data="' + data
        + b'"/></rdf:RDF></x:xmpmeta>'
    )
    left = io.BytesIO()
    (left_eye or Image.new("RGB", (320, 320), (220, 40, 30))).save(left, "JPEG", xmp=main)
    jpeg = left.getvalue()
    segments = b""
    for offset in range(0, len(extended), chunk):
        body = (b"http://ns.adobe.com/xmp/extension/\x00" + guid.encode() + len(extended).to_bytes(4, "big")
                + offset.to_bytes(4, "big") + extended[offset:offset + chunk])
        segments += b"\xff\xe1" + (len(body) + 2).to_bytes(2, "big") + body
    path.write_bytes(jpeg[:2] + segments + jpeg[2:])
    return path


def test_a_google_vr_photo_keeps_both_eyes_and_its_view(tmp_path):
    from pipeline.stereo_detect import detect_image_projection

    src = _vr_photo(tmp_path / "PXL_1.vr.jpg")
    assert stage_convert.needs_convert(src)
    out, layout = stage_convert.convert_still(src)
    assert layout == "sbs" and not src.exists()
    with Image.open(out) as img:
        assert img.size == (640, 320)
        xmp = img.info.get("xmp") or b""
        assert b"GImage:Mime" not in xmp and b"HasExtendedXMP" not in xmp
    left, right = _pixel(out, (160, 160)), _pixel(out, (480, 160))
    assert left[0] > left[2] + 100 and right[2] > right[0] + 100, (left, right)
    # GPano without ProjectionType (as VR180 cameras write it): half the sphere.
    assert detect_image_projection(out) == {"projection": "equirect180", "method": "metadata"}


@needs_ffmpeg
def test_a_vr180_photo_shot_tilted_is_leveled(tmp_path):
    # Shot rolled 90°: the left eye's ground (dark) and sky (light) meet in
    # a vertical line. Leveled, they meet in a horizontal one.
    eye = Image.new("RGB", (320, 320), (230, 230, 230))
    eye.paste((20, 20, 20), (160, 0, 320, 320))
    src = _vr_photo(tmp_path / "tilted.vr.jpg", left_eye=eye, pose='GPano:PoseRollDegrees="90"')
    out, layout = stage_convert.convert_still(src)
    assert layout == "sbs"
    with Image.open(out) as img:
        assert img.size == (640, 320)
        assert b"PoseRoll" not in (img.info.get("xmp") or b"")
    top, bottom = _pixel(out, (160, 100)), _pixel(out, (160, 220))
    left, right = _pixel(out, (100, 160)), _pixel(out, (220, 160))
    assert abs(top[0] - bottom[0]) > 150, (top, bottom)
    assert abs(left[0] - right[0]) < 60, (left, right)


def _pano(path, frame, pose=""):
    """A 360° photo as phone and 360 cameras write it: GPano naming the
    whole sphere, with the camera's pose when it was tilted."""
    w, h = frame.size
    xmp = (
        '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        '<rdf:Description xmlns:GPano="http://ns.google.com/photos/1.0/panorama/" '
        'GPano:ProjectionType="equirectangular" GPano:CroppedAreaLeftPixels="0" GPano:CroppedAreaTopPixels="0" '
        f'GPano:CroppedAreaImageWidthPixels="{w}" GPano:CroppedAreaImageHeightPixels="{h}" '
        f'GPano:FullPanoWidthPixels="{w}" GPano:FullPanoHeightPixels="{h}" {pose}/></rdf:RDF></x:xmpmeta>'
    ).encode()
    frame.save(path, "JPEG", xmp=xmp)
    return path


@needs_ffmpeg
def test_a_360_photo_shot_tilted_is_leveled(tmp_path):
    from pipeline.stereo_detect import detect_image_projection

    # Rolled 90°, the horizon runs through the poles: sky fills one half of
    # the panorama's width, ground the other. Leveled, sky is on top all round.
    frame = Image.new("RGB", (640, 320), (230, 230, 230))
    frame.paste((20, 20, 20), (320, 0, 640, 320))
    src = _pano(tmp_path / "PANO_1.jpg", frame, pose='GPano:PoseRollDegrees="90"')
    assert stage_convert.needs_convert(src)
    out, layout = stage_convert.convert_still(src)
    assert layout is None and not src.exists()
    with Image.open(out) as img:
        assert img.size == (640, 320)
        assert b"PoseRoll" not in (img.info.get("xmp") or b"")
    for x in (160, 480):
        top, bottom = _pixel(out, (x, 60)), _pixel(out, (x, 260))
        assert abs(top[0] - bottom[0]) > 150, (x, top, bottom)
    assert abs(_pixel(out, (160, 60))[0] - _pixel(out, (480, 60))[0]) < 60
    assert detect_image_projection(out) == {"projection": "equirect360", "method": "metadata"}


def test_a_level_360_photo_is_not_converted(tmp_path):
    frame = Image.new("RGB", (640, 320), (90, 120, 200))
    assert not stage_convert.needs_convert(_pano(tmp_path / "level.jpg", frame))
    assert not stage_convert.needs_convert(_pano(tmp_path / "nearly.jpg", frame, pose='GPano:PoseRollDegrees="0.4"'))


def test_a_plain_jpeg_is_not_converted(tmp_path):
    src = tmp_path / "plain.jpg"
    Image.new("RGB", (64, 48), (200, 10, 10)).save(src, "JPEG")
    assert not stage_convert.needs_convert(src)
