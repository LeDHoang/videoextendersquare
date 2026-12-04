"""YouTube mesh projection videos: the mesh names the projection ffprobe cannot."""
from __future__ import annotations

import math
import shutil
import struct
import subprocess
import zlib
from pathlib import Path

import pytest
from PIL import Image

from pipeline import spherical_mesh
from pipeline.spherical_mesh import mesh_projection
from pipeline.stereo_detect import detect_projection, probe_metadata
from server import stage_convert

needs_ffmpeg = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")


def _box(kind: bytes, body: bytes) -> bytes:
    return struct.pack(">I", 8 + len(body)) + kind + body


def _mesh(vertices) -> bytes:
    """A Spherical Video V2 mesh box: each vertex's five values indexed into one coordinate list."""
    coords = sorted({c for v in vertices for c in v})
    where = {c: i for i, c in enumerate(coords)}
    width = math.ceil(math.log2(len(coords) * 2))
    bits = [format(len(coords), "032b"), *(format(struct.unpack(">I", struct.pack(">f", c))[0], "032b") for c in coords),
            format(len(vertices), "032b")]
    last = [0] * 5
    for v in vertices:
        for k, c in enumerate(v):
            delta, last[k] = where[c] - last[k], where[c]
            bits.append(format(delta << 1 if delta >= 0 else (-delta << 1) - 1, f"0{width}b"))
    s = "".join(bits)
    s += "0" * (-len(s) % 8) + format(0, "032b")  # byte aligned, then no index lists
    return _box(b"mesh", int(s, 2).to_bytes(len(s) // 8, "big"))


def _payload(vertices, deflate=True) -> bytes:
    meshes = _mesh(vertices)
    body = zlib.compress(meshes)[2:-4] if deflate else meshes
    return b"\0\0\0\0" + b"\0\0\0\0" + (b"dfl8" if deflate else b"raw ") + body


def _half_sphere():
    return [(math.cos(math.radians(lat)) * math.sin(math.radians(lon)), math.sin(math.radians(lat)),
             -math.cos(math.radians(lat)) * math.cos(math.radians(lon)), lon / 180 + 0.5, lat / 180 + 0.5)
            for lat in (-60, -30, 0, 30, 60) for lon in (-90, -45, 0, 45, 90)]


def _cube():
    return [(x, y, z, (x + 1) / 2, (y + 1) / 2) for x in (-1.0, 0.5, 1.0) for y in (-1.0, 1.0) for z in (-1.0, 1.0)]


def _with_mesh(src: Path, payload: bytes) -> None:
    """Put sv3d / proj / ytmp, as YouTube does, at the end of the MP4's video
    sample entry. moov follows mdat, so no chunk offset moves."""
    data = bytearray(src.read_bytes())
    sv3d = _box(b"sv3d", _box(b"svhd", bytes(4) + b"test\0") + _box(b"proj", _box(b"prhd", bytes(16)) + _box(b"ytmp", payload)))
    # Where each box's children start: stsd has an entry count, avc1 its picture fields.
    skip = {b"stsd": 16, b"avc1": 86}
    path, pos, end = [], 0, len(data)
    for kind in (b"moov", b"trak", b"mdia", b"minf", b"stbl", b"stsd", b"avc1"):
        while struct.unpack(">4s", data[pos + 4:pos + 8])[0] != kind:
            pos += struct.unpack(">I", data[pos:pos + 4])[0]
            assert pos < end, kind
        path.append(pos)
        end = pos + struct.unpack(">I", data[pos:pos + 4])[0]
        pos += skip.get(kind, 8)
    for at in path:
        data[at:at + 4] = struct.pack(">I", struct.unpack(">I", data[at:at + 4])[0] + len(sv3d))
    data[end:end] = sv3d
    src.write_bytes(bytes(data))


def test_a_half_sphere_mesh_is_vr180():
    assert mesh_projection_of(_payload(_half_sphere())) == "equirect180"


def test_a_cube_mesh_is_an_equi_angular_cubemap():
    assert mesh_projection_of(_payload(_cube(), deflate=False)) == "eac"


def test_a_mesh_that_is_neither_names_nothing():
    bent = [(x, y, z, u * 0.5, v) for x, y, z, u, v in _half_sphere()]
    assert mesh_projection_of(_payload(bent)) is None


def mesh_projection_of(payload: bytes) -> str | None:
    return spherical_mesh._classify(spherical_mesh._first_mesh(payload))


def test_a_webm_mesh_is_read_from_its_projection_private(tmp_path):
    payload = _payload(_half_sphere())
    assert len(payload) < 0x3FFF
    private = b"\x76\x72" + bytes([0x40 | len(payload) >> 8, len(payload) & 0xFF]) + payload  # 2-byte EBML sizes
    projection = b"\x76\x71\x81\x03" + private  # ProjectionType 3: mesh
    header = (b"\x1a\x45\xdf\xa3" + bytes(40) + b"\x76\x70"
              + bytes([0x40 | len(projection) >> 8, len(projection) & 0xFF]) + projection)
    src = tmp_path / "clip.webm"
    src.write_bytes(header)
    assert mesh_projection(src) == "equirect180"


def test_a_file_without_a_mesh_names_nothing(tmp_path):
    src = tmp_path / "plain.mp4"
    src.write_bytes(_box(b"ftyp", b"isom") + _box(b"moov", _box(b"mvhd", bytes(100))))
    assert mesh_projection(src) is None
    assert mesh_projection(tmp_path / "missing.mp4") is None


def _clip(path: Path, filters: str) -> Path:
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=512x256:d=0.4:r=10", "-vf", filters,
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)], check=True)
    return path


@needs_ffmpeg
def test_a_youtube_cubemap_360_is_found_and_becomes_equirectangular(tmp_path):
    src = _clip(tmp_path / "eac.mp4", "v360=input=e:output=eac:w=384:h=256")
    _with_mesh(src, _payload(_cube()))
    meta = probe_metadata(str(src))
    assert meta["spherical"] and meta["cubemap"]
    out, fixed = stage_convert.fix_video(src, meta, 256)
    assert fixed["projection"] == "equirect360"
    assert detect_projection(out) == {"projection": "flat", "method": None}  # the re-encode drops the mesh
    frame = tmp_path / "f.png"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", out, "-frames:v", "1", str(frame)], check=True)
    assert Image.open(frame).size == (512, 256)


@needs_ffmpeg
def test_a_youtube_vr180_is_a_half_sphere_with_no_re_encode(tmp_path):
    src = _clip(tmp_path / "vr180.mp4", "scale=512:256")
    _with_mesh(src, _payload(_half_sphere()))
    meta = probe_metadata(str(src))
    assert (meta["projection"], meta["cubemap"]) == ("equirect180", False)
    assert detect_projection(str(src)) == {"projection": "equirect180", "method": "metadata"}
    assert stage_convert.fix_video(src, meta, 256) == (str(src), meta)
