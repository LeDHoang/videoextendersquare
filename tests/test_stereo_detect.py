from __future__ import annotations

import random
import shutil
import struct
import subprocess
from pathlib import Path

import pytest
from PIL import Image, ImageChops, ImageDraw, ImageEnhance, ImageFilter, ImageOps

from pipeline import stereo_detect as sd

needs_ffmpeg = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
    reason="ffmpeg/ffprobe are required to build and probe sample media",
)


def scene(width: int, height: int, seed: int) -> Image.Image:
    """A deterministic textured scene: random shapes on a soft gradient."""
    rng = random.Random(seed)
    img = Image.linear_gradient("L").resize((width, height)).convert("RGB")
    draw = ImageDraw.Draw(img)
    for _ in range(120):
        x, y = rng.randrange(width), rng.randrange(height)
        r = rng.randrange(4, max(5, width // 10))
        color = tuple(rng.randrange(256) for _ in range(3))
        if rng.random() < 0.5:
            draw.ellipse((x - r, y - r, x + r, y + r), fill=color)
        else:
            draw.rectangle((x - r, y - r // 2, x + r, y + r // 2), fill=color)
    return img.filter(ImageFilter.GaussianBlur(0.6))


def stereo_pair(eye: int, disparity: int, seed: int = 7) -> tuple[Image.Image, Image.Image]:
    wide = scene(eye + disparity, eye, seed)
    return wide.crop((0, 0, eye, eye)), wide.crop((disparity, 0, disparity + eye, eye))


def pack(layout: str, left: Image.Image, right: Image.Image) -> Image.Image:
    w, h = left.size
    out = Image.new("RGB", (w * 2, h) if layout == "sbs" else (w, h * 2))
    out.paste(left, (0, 0))
    out.paste(right, (w, 0) if layout == "sbs" else (0, h))
    return out


def test_candidate_layout_is_exact_ratio_only():
    assert sd.candidate_layout(3840, 1920) == "sbs"
    assert sd.candidate_layout(1920, 3840) == "tb"
    assert sd.candidate_layout(1920, 1920) is None
    assert sd.candidate_layout(3842, 1920) is None
    assert sd.candidate_layout(1920, 1080) is None
    assert sd.candidate_layout(None, 10) is None
    assert sd.layout_matches("mono", 1920, 1080)
    assert sd.layout_matches("sbs", 200, 100)
    assert not sd.layout_matches("tb", 200, 100)
    assert sd.eye_size("sbs", 4096, 2048) == (2048, 2048)
    assert sd.eye_size("tb", 2048, 4096) == (2048, 2048)


def test_eye_halves_split_left_eye_first():
    left = Image.new("RGB", (8, 8), "red")
    right = Image.new("RGB", (8, 8), "blue")
    for layout in ("sbs", "tb"):
        a, b = sd.eye_halves(pack(layout, left, right), layout)
        assert a.getpixel((1, 1)) == (255, 0, 0)
        assert b.getpixel((1, 1)) == (0, 0, 255)


@pytest.mark.parametrize("layout", ["sbs", "tb"])
def test_shifted_pair_is_detected_by_content(tmp_path, layout):
    left, right = stereo_pair(480, 18)
    path = tmp_path / f"pair.{layout}.png"
    pack(layout, left, right).save(path)
    w, h = Image.open(path).size
    result = sd.detect_stereo(str(path), w, h, kind="image")
    assert result["candidate"] == layout
    assert result["detected"] is True
    assert result["method"] == "content"
    assert result["score"] >= sd.CONTENT_THRESHOLD


@pytest.mark.parametrize("layout", ["sbs", "tb"])
def test_ordinary_wide_or_tall_frame_is_not_stereo(tmp_path, layout):
    # One continuous scene split in two: the halves show different content.
    size = (960, 480) if layout == "sbs" else (480, 960)
    path = tmp_path / f"mono.{layout}.png"
    scene(*size, seed=3).save(path)
    result = sd.detect_stereo(str(path), *size, kind="image")
    assert result["candidate"] == layout
    assert result["detected"] is False
    assert result["score"] is not None and result["score"] < sd.CONTENT_THRESHOLD


@pytest.mark.parametrize("layout", ["sbs", "tb"])
@pytest.mark.parametrize("variant", ["duplicate", "regraded"])
def test_split_screen_copy_is_not_stereo(tmp_path, layout, variant):
    # One picture twice (a duplicated or before/after split screen) matches
    # like stereo but never with parallax.
    left = scene(480, 480, seed=5)
    right = left.copy()
    if variant == "regraded":
        right = ImageEnhance.Contrast(ImageEnhance.Color(right).enhance(0.2)).enhance(1.3)
    path = tmp_path / f"{variant}.{layout}.png"
    pack(layout, left, right).save(path)
    w, h = Image.open(path).size
    result = sd.detect_stereo(str(path), w, h, kind="image")
    assert result["candidate"] == layout
    assert result["score"] >= sd.CONTENT_THRESHOLD
    assert result["detected"] is False
    assert result["method"] == "no_parallax"


def test_unrelated_halves_score_low():
    a = scene(256, 256, seed=1)
    b = scene(256, 256, seed=2)
    assert sd.pair_score(a, b) < 0.4


def test_flat_frame_is_inconclusive(tmp_path):
    path = tmp_path / "black.png"
    Image.new("RGB", (400, 200), "black").save(path)
    result = sd.detect_stereo(str(path), 400, 200, kind="image")
    assert result == {"candidate": "sbs", "detected": False, "method": None, "score": None}


def test_non_candidate_skips_all_work(tmp_path):
    result = sd.detect_stereo(str(tmp_path / "missing.mp4"), 1920, 1080, kind="video", duration=3)
    assert result == {"candidate": None, "detected": False, "method": None, "score": None}


@needs_ffmpeg
def test_video_content_detection(tmp_path):
    left, right = stereo_pair(256, 10)
    frame = tmp_path / "frame.png"
    pack("sbs", left, right).save(frame)
    video = tmp_path / "sbs.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-loop", "1", "-i", str(frame), "-t", "1",
         "-r", "10", "-pix_fmt", "yuv420p", str(video)],
        check=True,
    )
    result = sd.detect_stereo(str(video), 512, 256, kind="video", duration=1.0)
    assert result["detected"] is True and result["method"] == "content"


def _circled(eye: Image.Image) -> Image.Image:
    """The eye seen through a fisheye lens: a circle of picture on black."""
    mask = Image.new("L", eye.size, 0)
    ImageDraw.Draw(mask).ellipse((0, 0, eye.width - 1, eye.height - 1), fill=255)
    out = Image.new("RGB", eye.size, (0, 0, 0))
    out.paste(eye, (0, 0), mask)
    return out


def _clip(tmp_path, name: str, frame: Image.Image) -> str:
    still = tmp_path / f"{name}.png"
    frame.save(still)
    video = tmp_path / f"{name}.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-loop", "1", "-i", str(still), "-t", "1",
         "-r", "10", "-pix_fmt", "yuv420p", str(video)],
        check=True,
    )
    return str(video)


@needs_ffmpeg
@pytest.mark.parametrize("layout", ["sbs", "tb"])
def test_dual_fisheye_circles_are_detected(tmp_path, layout):
    left, right = stereo_pair(256, 10)
    video = _clip(tmp_path, "fish", pack(layout, _circled(left), _circled(right)))
    assert sd.detect_fisheye(video, *((512, 256) if layout == "sbs" else (256, 512)), layout, 1.0) is True


@needs_ffmpeg
def test_plain_stereo_dark_stereo_and_a_small_lit_middle_are_not_fisheye(tmp_path):
    left, right = stereo_pair(256, 10)
    # A plain top-bottom clip (or a converted 180° one): picture reaches the corners.
    assert sd.detect_fisheye(_clip(tmp_path, "plain", pack("tb", left, right)), 256, 512, "tb", 1.0) is False
    # A dark scene: corners near black but textured, not flat black.
    dark = [ImageEnhance.Brightness(eye).enhance(0.12) for eye in (left, right)]
    assert sd.detect_fisheye(_clip(tmp_path, "dark", pack("tb", *dark)), 256, 512, "tb", 1.0) is False
    # Black all round a small lit middle: the sides are dark too.
    small = []
    for eye in (left, right):
        out = Image.new("RGB", eye.size, (0, 0, 0))
        out.paste(eye.crop((64, 64, 192, 192)), (64, 64))
        small.append(out)
    assert sd.detect_fisheye(_clip(tmp_path, "small", pack("tb", *small)), 256, 512, "tb", 1.0) is False


@needs_ffmpeg
def test_lens_shaped_and_letterboxed_eyes_are_not_fisheye(tmp_path):
    left, right = stereo_pair(256, 10)

    def masked(eye, shape):
        mask = Image.new("L", eye.size, 0)
        shape(ImageDraw.Draw(mask), *eye.size)
        out = Image.new("RGB", eye.size, (0, 0, 0))
        out.paste(eye, (0, 0), mask)
        return out

    # A headset recording: each eye a rounded square (the lens's view).
    lens = lambda draw, w, h: draw.rounded_rectangle((4, 4, w - 5, h - 5), radius=w // 4, fill=255)
    video = _clip(tmp_path, "lens", pack("sbs", masked(left, lens), masked(right, lens)))
    assert sd.detect_fisheye(video, 512, 256, "sbs", 1.0) is False
    # Black bands above and below the picture.
    bands = lambda draw, w, h: draw.rectangle((0, h // 8, w, h - h // 8), fill=255)
    video = _clip(tmp_path, "bands", pack("sbs", masked(left, bands), masked(right, bands)))
    assert sd.detect_fisheye(video, 512, 256, "sbs", 1.0) is False


@needs_ffmpeg
@pytest.mark.parametrize("mode,expected", [("left_right", "sbs"), ("top_bottom", "tb"), ("right_left", None)])
def test_matroska_stereo_mode_tag(tmp_path, mode, expected):
    video = tmp_path / f"{mode}.mkv"
    size = "128x64" if mode != "top_bottom" else "64x128"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"color=c=gray:s={size}:d=0.5",
         "-metadata:s:v:0", f"stereo_mode={mode}", "-c:v", "libx264", str(video)],
        check=True,
    )
    assert sd.metadata_layout(str(video)) == expected


def test_metadata_side_data_parsing(monkeypatch):
    payloads = {
        "sbs": {"side_data_type": "Stereo 3D", "type": "side by side", "inverted": 0},
        "tb": {"side_data_type": "Stereo 3D", "type": "top and bottom", "inverted": 0},
        None: {"side_data_type": "Stereo 3D", "type": "side by side", "inverted": 1},
    }

    for expected, side in payloads.items():
        def fake_run(cmd, **kwargs):
            import json

            class Done:
                returncode = 0
                stdout = json.dumps({"streams": [{"side_data_list": [side]}]})
            return Done()

        monkeypatch.setattr(sd.subprocess, "run", fake_run)
        assert sd.metadata_layout("x.mp4") == expected


def fake_ffprobe(monkeypatch, payload):
    import json

    class Done:
        returncode = 0
        stdout = json.dumps(payload)

    monkeypatch.setattr(sd.subprocess, "run", lambda cmd, **kwargs: Done())


def meta(layout=None, inverted=False, spherical=False, projection=None, swapped=None, cubemap=False):
    return {"layout": layout, "inverted": inverted, "spherical": spherical, "projection": projection,
            "swapped": swapped, "cubemap": cubemap}


def test_metadata_wins_for_matching_candidate(monkeypatch):
    monkeypatch.setattr(sd, "probe_metadata", lambda src: meta("sbs"))
    result = sd.detect_stereo("x.mp4", 200, 100, kind="video", duration=1.0)
    assert result == {"candidate": "sbs", "detected": True, "method": "metadata", "score": None}


@pytest.mark.parametrize("payload", [
    # A 2:1 360 panorama with no declared layout is one picture, not two eyes.
    {"streams": [{"side_data_list": [{"side_data_type": "Spherical Mapping", "projection": "equirectangular"}]}]},
    {"streams": [{"tags": {"projection": "equirectangular"}}]},
    {"streams": [{}], "format": {"tags": {"spherical-video": "true"}}},
])
def test_spherical_metadata_without_the_layout_is_not_stereo(monkeypatch, payload):
    fake_ffprobe(monkeypatch, payload)
    assert sd.probe_metadata("x.mp4")["spherical"] is True
    monkeypatch.setattr(sd, "_video_frames", lambda *a, **k: pytest.fail("content pass ran"))
    result = sd.detect_stereo("x.mp4", 200, 100, kind="video", duration=1.0)
    assert result == {"candidate": "sbs", "detected": False, "method": "spherical", "score": None}



@pytest.mark.parametrize("width, height", [(3072, 2160), (3840, 2160), (200, 100)])
def test_a_sphere_declaring_top_bottom_is_tb_whatever_its_frame(monkeypatch, width, height):
    # YouTube serves stereo 360 as TB frames whose eyes are not 2:1 (the
    # NASA Hubble 360 tour: 3072x2160 VP9, st3d top and bottom + equirect).
    fake_ffprobe(monkeypatch, {"streams": [{"side_data_list": [
        {"side_data_type": "Stereo 3D", "type": "top and bottom", "inverted": 0},
        {"side_data_type": "Spherical Mapping", "projection": "equirectangular"},
    ]}]})
    monkeypatch.setattr(sd, "_video_frames", lambda *a, **k: pytest.fail("content pass ran"))
    result = sd.detect_stereo("x.webm", width, height, kind="video", duration=1.0)
    assert result == {"candidate": "tb", "detected": True, "method": "metadata", "score": None}

@pytest.mark.parametrize("payload, width, height, layout", [
    # VR180 3D: stereo side data plus a spherical mapping.
    ({"streams": [{"side_data_list": [
        {"side_data_type": "Stereo 3D", "type": "side by side", "inverted": 0},
        {"side_data_type": "Spherical Mapping", "projection": "equirectangular"},
    ]}]}, 200, 100, "sbs"),
    ({"streams": [{"side_data_list": [
        {"side_data_type": "Stereo 3D", "type": "top and bottom", "inverted": 0},
        {"side_data_type": "Spherical Mapping", "projection": "equirectangular"},
    ]}]}, 100, 200, "tb"),
    ({"streams": [{"tags": {"stereo_mode": "left_right", "projection": "equirectangular"}}]}, 200, 100, "sbs"),
])
def test_spherical_metadata_with_the_layout_is_stereo(monkeypatch, payload, width, height, layout):
    fake_ffprobe(monkeypatch, payload)
    assert sd.probe_metadata("x.mp4")["spherical"] is True
    monkeypatch.setattr(sd, "_video_frames", lambda *a, **k: pytest.fail("content pass ran"))
    result = sd.detect_stereo("x.mp4", width, height, kind="video", duration=1.0)
    assert result == {"candidate": layout, "detected": True, "method": "metadata", "score": None}


def test_a_plain_cubemap_is_spherical_but_not_playable(monkeypatch):
    fake_ffprobe(monkeypatch, {"streams": [{"side_data_list": [{"side_data_type": "Spherical Mapping", "projection": "cubemap"}]}]})
    assert sd.probe_metadata("x.mp4") == meta(spherical=True)


def test_flat_projection_tag_is_not_spherical(monkeypatch):
    fake_ffprobe(monkeypatch, {"streams": [{"tags": {"projection": "rectangular"}}]})
    assert sd.probe_metadata("x.mp4")["spherical"] is False


@pytest.mark.parametrize("payload, swapped", [
    ({"streams": [{"side_data_list": [{"side_data_type": "Stereo 3D", "type": "side by side", "inverted": 1}]}]}, "sbs"),
    ({"streams": [{"tags": {"stereo_mode": "right_left"}}]}, "sbs"),
    ({"streams": [{"tags": {"STEREO_MODE": "bottom_top"}}]}, "tb"),
    # Windows Media: the camera's right eye first, as 3D WMV movies are made.
    ({"streams": [{}], "format": {"tags": {"Stereoscopic": "1", "StereoscopicLayout": "SideBySideRF"}}}, "sbs"),
    ({"streams": [{}], "format": {"tags": {"StereoscopicLayout": "OverUnderRT"}}}, "tb"),
])
def test_inverted_layout_skips_the_content_pass(monkeypatch, payload, swapped):
    fake_ffprobe(monkeypatch, payload)
    assert sd.probe_metadata("x.mp4") == meta(inverted=True, swapped=swapped)
    assert sd.metadata_layout("x.mp4") is None
    monkeypatch.setattr(sd, "_video_frames", lambda *a, **k: pytest.fail("content pass ran"))
    result = sd.detect_stereo("x.mp4", 200, 100, kind="video", duration=1.0)
    assert result == {"candidate": "sbs", "detected": False, "method": "inverted", "score": None}


def test_photo_sphere_still_is_rejected(tmp_path):
    left, right = stereo_pair(240, 12)
    path = tmp_path / "pano.jpg"
    xmp = (b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
           b'<rdf:Description xmlns:GPano="http://ns.google.com/photos/1.0/panorama/" '
           b'GPano:ProjectionType="equirectangular"/></rdf:RDF></x:xmpmeta>')
    pack("sbs", left, right).save(path, xmp=xmp)
    assert sd.image_is_spherical(str(path)) is True
    result = sd.detect_stereo(str(path), 480, 240, kind="image")
    assert result == {"candidate": "sbs", "detected": False, "method": "spherical", "score": None}


def _gpano_still(path, width, height, **fields):
    """A still whose XMP carries the given GPano fields as attributes."""
    attrs = " ".join(f'GPano:{key}="{value}"' for key, value in fields.items())
    xmp = ('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
           f'<rdf:Description xmlns:GPano="http://ns.google.com/photos/1.0/panorama/" {attrs}/>'
           '</rdf:RDF></x:xmpmeta>').encode()
    Image.new("RGB", (width, height)).save(path, xmp=xmp)
    return str(path)


@pytest.mark.parametrize("width, height, fields, expected", [
    # A Photo Sphere: the full panorama, with or without its pixel fields.
    (256, 128, {"ProjectionType": "equirectangular"}, "equirect360"),
    (256, 128, {"ProjectionType": "equirectangular", "FullPanoWidthPixels": 256, "FullPanoHeightPixels": 128,
                "CroppedAreaImageWidthPixels": 256, "CroppedAreaImageHeightPixels": 128}, "equirect360"),
    # VR180: half the width of the full sphere, all of its height.
    (128, 128, {"ProjectionType": "equirectangular", "FullPanoWidthPixels": 256, "FullPanoHeightPixels": 128,
                "CroppedAreaImageWidthPixels": 128, "CroppedAreaImageHeightPixels": 128}, "equirect180"),
    # A partial panorama, a cylinder, or a sphere tag on a frame that is not 2:1.
    (200, 64, {"ProjectionType": "equirectangular", "FullPanoWidthPixels": 800, "FullPanoHeightPixels": 400,
               "CroppedAreaImageWidthPixels": 200, "CroppedAreaImageHeightPixels": 64}, None),
    (256, 128, {"ProjectionType": "cylindrical"}, None),
    (300, 100, {"ProjectionType": "equirectangular"}, None),
])
def test_photo_sphere_xmp_names_the_projection(tmp_path, width, height, fields, expected):
    path = _gpano_still(tmp_path / "pano.jpg", width, height, **fields)
    assert sd.detect_image_projection(path) == (
        {"projection": expected, "method": "metadata"} if expected
        else {"projection": "flat", "method": "unsupported"}
    )


def test_plain_still_is_flat(tmp_path):
    path = tmp_path / "flat.jpg"
    Image.new("RGB", (256, 128)).save(path)
    assert sd.detect_image_projection(str(path)) == {"projection": "flat", "method": None}


SPHERICAL = {"side_data_type": "Spherical Mapping", "yaw": 0, "pitch": 0, "roll": 0}


@pytest.mark.parametrize("side, width, expected", [
    ({"projection": "equirectangular"}, 256, "equirect360"),
    # VR180 as ffprobe prints it: half the span cropped, in pixels.
    ({"projection": "tiled equirectangular", "bound_left": 129, "bound_right": 127}, 256, "equirect180"),
    ({"projection": "tiled equirectangular", "bound_left": 0, "bound_right": 0}, 256, "equirect360"),
    ({"projection": "half equirectangular"}, 256, "equirect180"),
    # A partial panorama, cubemap and fisheye have no player path.
    ({"projection": "tiled equirectangular", "bound_left": 64, "bound_right": 64}, 256, None),
    ({"projection": "cubemap", "padding": 0}, 256, None),
    ({"projection": "fisheye"}, 256, None),
])
def test_side_data_names_the_projection(monkeypatch, side, width, expected):
    fake_ffprobe(monkeypatch, {"streams": [{"width": width, "side_data_list": [{**SPHERICAL, **side}]}]})
    found = sd.probe_metadata("x.mp4")
    assert found["spherical"] is True
    assert found["projection"] == expected
    assert sd.detect_projection("x.mp4") == (
        {"projection": expected, "method": "metadata"} if expected
        else {"projection": "flat", "method": "unsupported"}
    )


def test_plain_video_is_flat(monkeypatch):
    fake_ffprobe(monkeypatch, {"streams": [{"width": 256}]})
    assert sd.detect_projection("x.mp4") == {"projection": "flat", "method": None}
    # A bare projection tag says spherical but not which kind.
    fake_ffprobe(monkeypatch, {"streams": [{"tags": {"projection": "equirectangular"}}]})
    assert sd.detect_projection("x.mp4") == {"projection": "flat", "method": "unsupported"}


def _box(kind: bytes, payload: bytes) -> bytes:
    return struct.pack(">I4s", 8 + len(payload), kind) + payload


def _full_box(kind: bytes, payload: bytes) -> bytes:
    return _box(kind, b"\0\0\0\0" + payload)


def _tag_spherical(path: Path, left: int, right: int, st3d: int | None = None) -> None:
    """Add Spherical Video V2 boxes (sv3d, optional st3d) to the first sample
    entry of an ffmpeg-written MP4. Its moov follows mdat, so no chunk offset
    moves; only the enclosing box sizes grow."""
    equi = _full_box(b"equi", struct.pack(">IIII", 0, 0, left, right))
    proj = _box(b"proj", _full_box(b"prhd", struct.pack(">iii", 0, 0, 0)) + equi)
    extra = _box(b"sv3d", _full_box(b"svhd", b"\0") + proj)
    if st3d is not None:
        extra = _full_box(b"st3d", bytes([st3d])) + extra
    data = bytearray(path.read_bytes())
    parents, start, end = [], 0, len(data)
    for kind in (b"moov", b"trak", b"mdia", b"minf", b"stbl", b"stsd"):
        pos = start
        while struct.unpack_from(">4s", data, pos + 4)[0] != kind:
            pos += struct.unpack_from(">I", data, pos)[0]
            assert pos < end, kind
        parents.append(pos)
        start, end = pos + 8 + (8 if kind == b"stsd" else 0), pos + struct.unpack_from(">I", data, pos)[0]
    parents.append(start)
    at = start + struct.unpack_from(">I", data, start)[0]
    data[at:at] = extra
    for offset in parents:
        struct.pack_into(">I", data, offset, struct.unpack_from(">I", data, offset)[0] + len(extra))
    path.write_bytes(bytes(data))


@needs_ffmpeg
@pytest.mark.parametrize("bounds, st3d, expected", [
    ((0, 0), None, "equirect360"),
    ((0x40000000, 0x40000000), None, "equirect180"),
    ((0x40000000, 0x40000000), 2, "equirect180"),  # VR180 side-by-side
])
def test_real_spherical_metadata(tmp_path, bounds, st3d, expected):
    path = tmp_path / "sphere.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=256x128:d=0.5",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)],
        check=True,
    )
    assert sd.detect_projection(str(path)) == {"projection": "flat", "method": None}
    _tag_spherical(path, *bounds, st3d=st3d)
    assert sd.detect_projection(str(path)) == {"projection": expected, "method": "metadata"}
    if st3d is not None:
        assert sd.probe_metadata(str(path))["layout"] == "sbs"
    detected = sd.detect_stereo(str(path), 256, 128, kind="video", duration=0.5)
    assert detected["detected"] is (st3d is not None)
    assert detected["method"] == ("metadata" if st3d is not None else "spherical")


def _still_video(tmp_path, img: Image.Image, name: str) -> Path:
    frame = tmp_path / f"{name}.png"
    img.save(frame)
    video = tmp_path / f"{name}.mp4"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-loop", "1", "-i", str(frame), "-t", "1", "-r", "10",
                    "-pix_fmt", "yuv420p", str(video)], check=True)
    return video


def _eye_pair(width: int, height: int, disparity: int, seed: int = 7):
    wide = scene(width + disparity, height, seed)
    return wide.crop((0, 0, width, height)), wide.crop((disparity, 0, disparity + width, height))


@needs_ffmpeg
@pytest.mark.parametrize("eye_w, eye_h", [(300, 200), (160, 180), (240, 320)])
def test_a_wide_video_holding_two_eyes_of_any_shape_is_found(tmp_path, eye_w, eye_h):
    # 3:1 (full SBS of 3:2 eyes), 16:9 (half SBS), 3:2 (full SBS of 3:4 eyes).
    video = _still_video(tmp_path, pack("sbs", *_eye_pair(eye_w, eye_h, 6)), "pair")
    result = sd.detect_stereo(str(video), 2 * eye_w, eye_h, kind="video", duration=1.0)
    assert (result["candidate"], result["detected"], result["method"]) == ("sbs", True, "content")



@needs_ffmpeg
def test_a_16_9_video_holding_two_squeezed_eyes_one_above_the_other_is_half_tb(tmp_path):
    # A half top-bottom upload: two 16:9 eyes, each squeezed to half height.
    left, right = (eye.resize((640, 180)) for eye in _eye_pair(640, 360, 12))
    video = _still_video(tmp_path, pack("tb", left, right), "half_tb")
    result = sd.detect_stereo(str(video), 640, 360, kind="video", duration=1.0)
    assert (result["candidate"], result["detected"], result["method"]) == ("tb", True, "content")


@needs_ffmpeg
def test_a_tall_video_holding_two_eyes_one_above_the_other_is_full_tb(tmp_path):
    # 8:9: two 16:9 eyes stacked at full size.
    video = _still_video(tmp_path, pack("tb", *_eye_pair(320, 180, 8)), "full_tb")
    result = sd.detect_stereo(str(video), 320, 360, kind="video", duration=1.0)
    assert (result["candidate"], result["detected"], result["method"]) == ("tb", True, "content")


@needs_ffmpeg
def test_a_plain_tall_video_says_nothing_about_3d(tmp_path):
    video = _still_video(tmp_path, scene(360, 640, 5), "tall")
    result = sd.detect_stereo(str(video), 360, 640, kind="video", duration=1.0)
    assert (result["candidate"], result["detected"], result["method"]) == (None, False, None)

@needs_ffmpeg
def test_a_plain_wide_video_says_nothing_about_3d(tmp_path):
    video = _still_video(tmp_path, scene(640, 360, 3), "flat")
    result = sd.detect_stereo(str(video), 640, 360, kind="video", duration=1.0)
    assert (result["candidate"], result["detected"], result["method"]) == (None, False, None)



@pytest.mark.parametrize("layout, eye_w, eye_h, squeeze", [
    ("sbs", 300, 200, None),        # 3:1 photo: two 3:2 eyes
    ("sbs", 240, 320, None),        # 3:2 photo: two 3:4 eyes
    ("tb", 640, 360, (640, 180)),   # 16:9 photo: two squeezed 16:9 eyes
    ("tb", 320, 180, None),         # 8:9 photo: two 16:9 eyes, full TB
])
def test_a_photo_holding_two_eyes_of_any_shape_is_found(tmp_path, layout, eye_w, eye_h, squeeze):
    eyes = _eye_pair(eye_w, eye_h, 6)
    if squeeze:
        eyes = tuple(eye.resize(squeeze) for eye in eyes)
    path = tmp_path / "pair.png"
    pack(layout, *eyes).save(path)
    w, h = Image.open(path).size
    result = sd.detect_stereo(str(path), w, h, kind="image")
    assert (result["candidate"], result["detected"], result["method"]) == (layout, True, "content")


@pytest.mark.parametrize("size", [(640, 360), (600, 400), (500, 500), (360, 640), (480, 600)])
def test_a_plain_photo_of_another_shape_says_nothing_about_3d(tmp_path, size):
    path = tmp_path / "flat.png"
    scene(*size, 3).save(path)
    result = sd.detect_stereo(str(path), *size, kind="image")
    assert (result["candidate"], result["detected"], result["method"]) == (None, False, None)


def test_a_frame_whose_edges_meet_wraps_around_like_a_panorama():
    half = scene(256, 256, 4)
    panorama = Image.new("RGB", (512, 256))
    panorama.paste(half, (0, 0))
    panorama.paste(ImageOps.mirror(half), (256, 0))  # column 511 continues column 0
    assert sd._wraps_around([panorama] * 3)
    assert not sd._wraps_around([pack("sbs", *_eye_pair(256, 256, 6))] * 3)
    black_edges = panorama.copy()
    black_edges.paste((0, 0, 0), (0, 0, 8, 256))
    black_edges.paste((0, 0, 0), (504, 0, 512, 256))
    assert not sd._wraps_around([black_edges] * 3)


def test_a_2_1_frame_that_wraps_around_is_a_panorama_not_a_pair(monkeypatch):
    monkeypatch.setattr(sd, "probe_metadata", lambda src: meta())
    monkeypatch.setattr(sd, "_video_frames", lambda *a, **k: [pack("sbs", *_eye_pair(256, 256, 6))] * 3)
    assert sd.detect_stereo("pair.mp4", 4096, 2048, kind="video", duration=3.0)["detected"]
    monkeypatch.setattr(sd, "_wraps_around", lambda frames: True)
    result = sd.detect_stereo("pano.mp4", 4096, 2048, kind="video", duration=3.0)
    assert (result["detected"], result["method"]) == (False, "panorama")

def test_a_wide_sphere_without_a_declared_layout_keeps_its_shape_suggestion(monkeypatch):
    monkeypatch.setattr(sd, "probe_metadata", lambda src: meta(spherical=True, projection="equirect360"))
    result = sd.detect_stereo("pano.mp4", 4096, 1024, kind="video", duration=1.0)
    assert result == {"candidate": None, "detected": False, "method": None, "score": None}


@pytest.mark.parametrize("layout, width, height", [("tb", 1920, 1080), ("sbs", 1920, 1080), ("tb", 1080, 1920)])
def test_a_declared_layout_wins_on_any_frame(monkeypatch, layout, width, height):
    monkeypatch.setattr(sd, "probe_metadata", lambda src: meta(layout))
    result = sd.detect_stereo("x.mp4", width, height, kind="video", duration=1.0)
    assert result == {"candidate": layout, "detected": True, "method": "metadata", "score": None}


@pytest.mark.parametrize("shifts, expected", [
    ([-2, -2, -3], True), ([1], True), ([0, -1, 0], True),
    ([0, 0, 0], False), ([-12, -2, -2], False), ([-2, 3, -2], False), ([12, 12, 12], False),
])
def test_parallax_is_small_and_one_way(shifts, expected):
    assert sd._parallax(shifts) is expected


@needs_ffmpeg
@pytest.mark.parametrize("variant", ["duplicate", "regraded", "blurred"])
def test_a_16_9_split_screen_of_one_clip_is_not_3d(tmp_path, variant):
    half = scene(320, 360, 11)
    other = {
        "duplicate": half,
        "regraded": ImageEnhance.Contrast(ImageEnhance.Color(half).enhance(0.3)).enhance(1.3),
        "blurred": half.filter(ImageFilter.GaussianBlur(3)),
    }[variant]
    video = _still_video(tmp_path, pack("sbs", half, other), variant)
    result = sd.detect_stereo(str(video), 640, 360, kind="video", duration=1.0)
    assert result["detected"] is False and result["candidate"] is None


@pytest.mark.parametrize("value, layout", [("SideBySideLF", "sbs"), ("OverUnderLT", "tb"), ("DualStream", None)])
def test_a_windows_media_stereo_layout_left_eye_first(monkeypatch, value, layout):
    fake_ffprobe(monkeypatch, {"streams": [{}], "format": {"tags": {"StereoscopicLayout": value}}})
    assert sd.probe_metadata("x.wmv") == meta(layout=layout)


def _single(eye: Image.Image, size=(384, 256)) -> Image.Image:
    frame = Image.new("RGB", size, (0, 0, 0))
    frame.paste(eye, ((size[0] - eye.width) // 2, (size[1] - eye.height) // 2))
    return frame


def test_one_fisheye_circle_in_a_2d_frame_is_found_flare_and_all(tmp_path):
    circle = _single(_circled(scene(256, 256, 5)))
    flare = circle.copy()
    # A lens flare streaks past the rim towards one corner (up to 1.2 radii
    # along the 45° ray), short of the corner itself.
    cx, cy, r = 191.5, 127.5, 127.5
    ImageDraw.Draw(flare).line(
        (cx + 0.9 * r * 0.7071, cy - 0.9 * r * 0.7071, cx + 1.2 * r * 0.7071, cy - 1.2 * r * 0.7071),
        fill=(255, 255, 230), width=5,
    )
    for name, img in (("circle", circle), ("flare", flare)):
        path = tmp_path / f"{name}.png"
        img.save(path)
        assert sd.detect_single_fisheye(str(path), *img.size, kind="image"), name
    assert abs(sd.circle_radius(sd.centre_square(circle)) - 1.0) < 0.03


def test_a_soft_vignette_is_not_a_fisheye_circle(tmp_path):
    base = scene(384, 256, 5)
    mask = Image.new("L", base.size, 0)
    ImageDraw.Draw(mask).ellipse((40, 0, 344, 255), fill=255)
    vignette = Image.composite(base, Image.new("RGB", base.size), mask.filter(ImageFilter.GaussianBlur(40)))
    path = tmp_path / "vignette.png"
    vignette.save(path)
    assert not sd.detect_single_fisheye(str(path), *vignette.size, kind="image")


def _wrapping_panorama(width: int = 512, seed: int = 4) -> Image.Image:
    """A 2:1 frame whose right edge continues into its left one, as a 360° panorama's does."""
    half = scene(width // 2, width // 2, seed)
    panorama = Image.new("RGB", (width, width // 2))
    panorama.paste(half, (0, 0))
    panorama.paste(ImageOps.mirror(half), (width // 2, 0))
    return panorama


FLAT_VIEW = {"projection": "flat", "method": None}


def test_a_2_1_photo_whose_edges_meet_starts_on_360(tmp_path):
    # A panorama re-saved without its GPano metadata (resized, or exported by
    # an app that drops XMP): the frame itself says 360°.
    pano = tmp_path / "pano.jpg"
    _wrapping_panorama().save(pano, quality=95)
    stereo = sd.detect_stereo(str(pano), 512, 256, kind="image")
    assert not stereo["detected"]
    assert sd.content_projection(str(pano), 512, 256, stereo, FLAT_VIEW, kind="image") == {
        "projection": "equirect360", "method": "content"}
    # A 2:1 photo whose edges are two sides of the view stays flat.
    plain = tmp_path / "plain.png"
    scene(512, 256, 9).save(plain)
    assert sd.content_projection(str(plain), 512, 256, stereo, FLAT_VIEW, kind="image") == FLAT_VIEW
    # Metadata, when there is any, decides; a frame of another shape is never 360° by content.
    declared = {"projection": "equirect180", "method": "metadata"}
    assert sd.content_projection(str(pano), 512, 256, stereo, declared, kind="image") is declared
    unsupported = {"projection": "flat", "method": "unsupported"}
    assert sd.content_projection(str(pano), 512, 256, stereo, unsupported, kind="image") is unsupported
    wide = tmp_path / "wide.png"
    _wrapping_panorama().resize((512, 288)).save(wide)
    assert sd.content_projection(str(wide), 512, 288, stereo, FLAT_VIEW, kind="image") == FLAT_VIEW


@pytest.mark.parametrize("layout", ["tb", "sbs"])
def test_a_3d_pair_of_panoramas_without_metadata_starts_on_360(tmp_path, layout):
    # Two 2:1 eyes (a square TB frame, a 4:1 SBS one), each wrapping around,
    # as steren/stereo-img's walrus-360.top-bottom.jpg.
    left = _wrapping_panorama()
    right = ImageChops.offset(left, 3, 0)  # parallax that keeps the seam
    path = tmp_path / f"{layout}.png"
    pack(layout, left, right).save(path)
    w, h = Image.open(path).size
    stereo = {"candidate": layout, "detected": True, "method": "content", "score": 0.9}
    assert sd.content_projection(str(path), w, h, stereo, FLAT_VIEW, kind="image")["projection"] == "equirect360"
    # The same frame read as one picture is not 2:1, so nothing is said.
    mono = {"candidate": None, "detected": False, "method": None, "score": None}
    assert sd.content_projection(str(path), w, h, mono, FLAT_VIEW, kind="image") == FLAT_VIEW


def test_a_360_video_without_metadata_starts_on_360(monkeypatch):
    seen = []
    def frames(src, duration, layout, eye):
        seen.append((layout, eye))
        return [_wrapping_panorama()] * 3
    monkeypatch.setattr(sd, "_video_frames", frames)
    mono = {"candidate": "sbs", "detected": False, "method": None, "score": None}
    assert sd.content_projection("pano.mp4", 3840, 1920, mono, FLAT_VIEW, kind="video", duration=3.0)["projection"] == "equirect360"
    assert seen == [("sbs", 1.0)]
    monkeypatch.setattr(sd, "_video_frames", lambda *a, **k: [scene(512, 256, 9)] * 3)
    assert sd.content_projection("flat.mp4", 3840, 1920, mono, FLAT_VIEW, kind="video", duration=3.0) == FLAT_VIEW


def _canon_like(eyes: tuple[Image.Image, Image.Image]) -> Image.Image:
    """Two circled eyes, each centred in a tall half of a 3:2 frame, black around them."""
    side = eyes[0].width
    frame = Image.new("RGB", (2 * side, round(2 * side / 1.5)))
    top = (frame.height - side) // 2
    for i, eye in enumerate(eyes):
        frame.paste(_circled(eye), (i * side, top))
    return frame


def test_a_dual_fisheye_still_the_content_pass_misses_is_a_3d_pair(tmp_path):
    # Two circles of one scene far apart (30 px of a 256 px eye) in a 3:2
    # frame, as a Canon R5 + RF 5.2 mm dual fisheye still records them.
    path = tmp_path / "canon.png"
    _canon_like(stereo_pair(256, 30)).save(path)
    w, h = Image.open(path).size
    stereo = sd.detect_stereo(str(path), w, h, kind="image")
    assert not stereo["detected"]
    paired = sd.fisheye_pair_stereo(str(path), w, h, stereo, "flat", kind="image")
    assert (paired["candidate"], paired["detected"], paired["method"]) == ("sbs", True, "fisheye")
    assert paired["score"] >= sd.DUAL_FISHEYE_MATCH
    assert sd.fisheye_verdict(str(path), w, h, paired, "flat", kind="image")
    # A projection already named, or a pair already found, is left alone.
    assert sd.fisheye_pair_stereo(str(path), w, h, stereo, "equirect180", kind="image") is stereo
    found = {"candidate": "sbs", "detected": True, "method": "content", "score": 0.9}
    assert sd.fisheye_pair_stereo(str(path), w, h, found, "flat", kind="image") is found


def test_two_circles_of_different_scenes_are_not_a_3d_pair(tmp_path):
    # A back-to-back 360° camera: two circles, unrelated middles.
    path = tmp_path / "b2b.png"
    _canon_like((scene(256, 256, 3), scene(256, 256, 11))).save(path)
    w, h = Image.open(path).size
    stereo = sd.detect_stereo(str(path), w, h, kind="image")
    assert sd.fisheye_pair_stereo(str(path), w, h, stereo, "flat", kind="image") is stereo
    # Circles with nothing inside to compare say nothing either.
    blank = tmp_path / "blank.png"
    _canon_like((Image.new("RGB", (256, 256), (90, 120, 200)),) * 2).save(blank)
    assert sd.fisheye_pair_stereo(str(blank), w, h, stereo, "flat", kind="image") is stereo
