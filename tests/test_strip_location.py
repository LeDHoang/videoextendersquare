"""The recording place leaves an upload before its first copy does, and nothing else changes."""

from __future__ import annotations

import hashlib
import io
import json
import logging
import random
import shutil
import struct
import subprocess
import time
import zlib
from pathlib import Path
from xml.parsers import expat

import pytest
from PIL import Image, ImageCms, PngImagePlugin

from server import insta360, media_store, strip_location as SL, upload_log
from server import media as SM
from server.routers import image as image_router
from server.routers import upload_parts as parts_router
from server.routers import uploads
from server.routers import video as video_router
from server.strip_location import strip_location
from tests.test_image_posts import _register, client  # noqa: F401
from tests.test_insta360 import _trailer

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")

LAT, LON = 48.858370, 2.294481
ISO6709 = b"+48.858370+002.294481+035.000/"
# The position in every form the files below hold it.
NEEDLES = [
    b"48.85837", b"2.294481", b"+48.8583", b"48,51.5", b"48.8583", b"Paris",
    *(struct.pack(f"{order}{kind}", value) for order in "<>" for kind in "df" for value in (LAT, LON)),
    *(struct.pack(f"{order}i", round(value * scale)) for order in "<>" for value in (LAT, LON) for scale in (1e7, 65536)),
    *(struct.pack(f"{order}2I", *seconds) for order in "<>" for seconds in ((301332, 10000), (75333, 2500))),
]
GPS_IFD = {1: "N", 2: (48.0, 51.0, 30.1332), 3: "E", 4: (2.0, 17.0, 40.1316), 18: "WGS-84"}
GPANO = ('GPano:ProjectionType="equirectangular" GPano:FullPanoWidthPixels="64" GPano:FullPanoHeightPixels="32" '
         'GPano:PoseHeadingDegrees="12.5" GPano:InitialViewHeadingDegrees="9"')
XMP = (
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description rdf:about="" '
    f'{GPANO} exif:GPSLatitude="48,51.5022N" drone-dji:GpsLongitude = \'2.294481\' photoshop:City="Paris" xmp:CreateDate="2026-01-02">'
    '<exif:GPSLongitude>2.294481</exif:GPSLongitude><dc:title>Kept: gps talk</dc:title>'
    '<Iptc4xmpExt:LocationCreated rdf:parseType="Resource"><Iptc4xmpExt:City a="x>y">Paris</Iptc4xmpExt:City>'
    '</Iptc4xmpExt:LocationCreated><exif:GPSAltitude/><tiff:Make>Cam</tiff:Make></rdf:Description></rdf:RDF></x:xmpmeta>'
).encode()


def held(data: bytes) -> list[bytes]:
    return [needle for needle in NEEDLES if needle in data]


def _segment(marker: int, body: bytes) -> bytes:
    return bytes([0xFF, marker]) + (len(body) + 2).to_bytes(2, "big") + body


def _exif(orientation: int = 6) -> bytes:
    exif = Image.Exif()
    exif[0x0112], exif[0x010F], exif[0x0132] = orientation, "Cam", "2026:01:02 03:04:05"
    exif.get_ifd(0x8769)[0x9003] = "2026:01:02 03:04:05"
    exif.get_ifd(0x8825).update(GPS_IFD)
    return exif.tobytes()


def _picture(size=(64, 32)) -> Image.Image:
    return Image.effect_noise(size, 60).convert("RGB")


def _srgb() -> bytes:
    return ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()


def _jpeg(**extra) -> bytes:
    out = io.BytesIO()
    _picture().save(out, "JPEG", quality=95, exif=_exif(), icc_profile=_srgb(), **extra)
    return out.getvalue()


def _box(kind: bytes, *body: bytes) -> bytes:
    payload = b"".join(body)
    return (len(payload) + 8).to_bytes(4, "big") + kind + payload


def _clean(tmp_path: Path, name: str, data: bytes) -> bytes:
    path = tmp_path / name
    path.write_bytes(data)
    strip_location(path)
    after = path.read_bytes()
    assert len(after) == len(data)
    return after


# Photos.

def _full_jpeg() -> bytes:
    depth = b"A" * 70_000
    extended = (b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description GDepth:Data="' + depth
                + b'"><exif:GPSLatitude>48.858370</exif:GPSLatitude><tiff:Model>M</tiff:Model></rdf:Description></rdf:RDF></x:xmpmeta>')
    guid = hashlib.md5(extended).hexdigest().upper().encode()
    # The cut falls inside the property.
    cut = extended.index(b"48.858370") + 4
    assert cut > 65_000
    pieces = [(0, extended[:60_000]), (60_000, extended[60_000:cut]), (cut, extended[cut:])]
    head = b"http://ns.adobe.com/xmp/extension/\0" + guid + len(extended).to_bytes(4, "big")
    main = XMP.replace(b"GPano:ProjectionType", b'xmpNote:HasExtendedXMP="' + guid + b'" GPano:ProjectionType')
    iptc = b"".join(b"\x1c\x02" + bytes([kind]) + len(text).to_bytes(2, "big") + text
                    for kind, text in ((5, b"Title"), (90, b"Paris"), (101, b"France")))
    photoshop = b"Photoshop 3.0\x008BIM\x04\x04\0\0" + len(iptc).to_bytes(4, "big") + iptc + b"\0" * (len(iptc) % 2)
    body = _jpeg()
    segments = _segment(0xE1, b"http://ns.adobe.com/xap/1.0/\0" + main) + _segment(0xED, photoshop)
    segments += b"".join(_segment(0xE1, head + at.to_bytes(4, "big") + piece) for at, piece in pieces)
    return body[:2] + segments + body[2:]


def test_a_photo_keeps_everything_but_its_place(tmp_path):
    movie = _box(b"ftyp", b"mp42\0\0\0\0mp42") + _box(b"mdat", b"x" * 64) + _box(b"moov", _box(b"udta", _xyz()))
    before = _full_jpeg() + _jpeg() + b"MotionPhoto_Data" + movie + b"SEFT"
    assert len(held(before)) >= 5
    after = _clean(tmp_path, "a.jpg", before)
    assert held(after) == [] and b"France" not in after
    old, new = Image.open(io.BytesIO(before)), Image.open(io.BytesIO(after))
    assert new.tobytes() == old.tobytes() and new.info["icc_profile"] == old.info["icc_profile"]
    exif = new.getexif()
    assert dict(exif) == {k: v for k, v in old.getexif().items() if k != 0x8825}
    assert exif[0x0112] == 6 and exif.get_ifd(0x8769)[0x9003] == "2026:01:02 03:04:05" and not exif.get_ifd(0x8825)
    for kept in (GPANO.encode(), b"Kept: gps talk", b'xmp:CreateDate="2026-01-02"', b"<tiff:Make>Cam", b"A" * 5_000,
                 b"<tiff:Model>M", b"\x1c\x02\x05\x00\x05Title", movie[:100]):
        assert kept in before and kept in after
    expat.ParserCreate().Parse(new.info["xmp"], True)  # still well-formed XML


@pytest.mark.parametrize("order", ["<", ">"])
def test_a_gps_directory_goes_with_its_values(tmp_path, order):
    # The GPS entry sits between two others; one value is inline, one is outside the table.
    entry = lambda tag, kind, n, value: struct.pack(f"{order}HHII", tag, kind, n, value)  # noqa: E731
    value_at = 8 + 2 + 36 + 4 + 2 + 24
    block = struct.pack(f"{order}2sHI", b"II" if order == "<" else b"MM", 42, 8) + struct.pack(f"{order}H", 3)
    block += entry(0x0132, 2, 4, 0x41414141) + entry(0x8825, 4, 1, 50) + entry(0x9999, 4, 1, 7) + struct.pack(f"{order}I", 0)
    block += struct.pack(f"{order}H", 2) + entry(2, 5, 1, value_at) + entry(0, 1, 4, 0x02030000)
    block += struct.pack(f"{order}2I", 301332, 10000) + b"TAIL"
    body = _jpeg()
    after = _clean(tmp_path, "a.jpg", body[:2] + _segment(0xE1, b"Exif\0\0" + block) + body[2:])
    assert held(after) == []
    start = after.index(b"Exif\0\0") + 6
    exif = after[start:start + len(block)]
    assert exif[8:34] == struct.pack(f"{order}H", 2) + entry(0x0132, 2, 4, 0x41414141) + entry(0x9999, 4, 1, 7)
    assert exif[50:-4] == bytes(len(exif) - 54) and exif.endswith(b"TAIL")


def _png(pack: bool) -> bytes:
    info = PngImagePlugin.PngInfo()
    info.add_itxt("XML:com.adobe.xmp", XMP.decode(), zip=pack)
    profile = b"Exif\0\0" + _exif()[6:]
    lines = "\n".join(profile.hex()[at:at + 72] for at in range(0, 2 * len(profile), 72))
    info.add_text("Raw profile type exif", f"\nexif\n{len(profile):8d}\n{lines}\n", zip=pack)
    info.add_text("GPSLatitude", "48.858370", zip=pack)
    info.add_text("Comment", "stays", zip=pack)
    out = io.BytesIO()
    _picture().save(out, "PNG", exif=_exif(), icc_profile=_srgb(), pnginfo=info)
    return out.getvalue()


@pytest.mark.parametrize("pack", [False, True])
def test_a_png_stays_readable(tmp_path, pack):
    before = _png(pack)
    after = _clean(tmp_path, "a.png", before)
    old, new = Image.open(io.BytesIO(before)), Image.open(io.BytesIO(after))
    assert old.tobytes() == new.tobytes() and new.info["icc_profile"] == old.info["icc_profile"]
    assert held(after) == [] and held(new.info["XML:com.adobe.xmp"].encode()) == []
    profile = bytes.fromhex("".join(new.info["Raw profile type exif"].split("\n")[3:]))
    assert held(old.info["XML:com.adobe.xmp"].encode()) and held(profile) == [] and profile[:6] == b"Exif\0\0"
    assert GPANO in new.info["XML:com.adobe.xmp"] and new.info["Comment"] == "stays" and not new.info["GPSLatitude"].strip()
    assert new.getexif()[0x0112] == 6 and 0x8825 not in new.getexif()
    # Every chunk's checksum is right, so strict readers take the file too.
    at, kinds = 8, []
    while at < len(after):
        size = int.from_bytes(after[at:at + 4], "big")
        kinds.append(after[at + 4:at + 8])
        assert zlib.crc32(after[at + 4:at + 8 + size]) == int.from_bytes(after[at + 8 + size:at + 12 + size], "big")
        at += 12 + size
    assert kinds[-1] == b"IEND"


@pytest.mark.parametrize("kind", ["WEBP", "TIFF", "AVIF"])
def test_other_photo_kinds(tmp_path, kind):
    exif = Image.Exif()
    exif.load(_exif(orientation=1))
    out = io.BytesIO()
    extra = {} if kind == "TIFF" else {"xmp": XMP}
    _picture().save(out, kind, exif=exif, **extra)
    before = out.getvalue()
    assert held(before)
    after = _clean(tmp_path, "a.jpg", before)
    old, new = Image.open(io.BytesIO(before)), Image.open(io.BytesIO(after))
    assert held(after) == [] and old.tobytes() == new.tobytes()
    assert 0x8825 not in new.getexif() and new.getexif()[0x010F] == "Cam"
    if extra:
        assert GPANO.encode() in new.info["xmp"]


def test_a_photo_with_no_place_is_not_written(tmp_path):
    path = tmp_path / "plain.jpg"
    _picture().save(path, "JPEG", xmp=f"<a {GPANO}/>".encode())
    before, stamp = path.read_bytes(), path.stat().st_mtime_ns
    path.chmod(0o444)
    strip_location(path)
    assert path.read_bytes() == before and path.stat().st_mtime_ns == stamp


# Videos.

def _xyz() -> bytes:
    return _box(b"\xa9xyz", len(ISO6709).to_bytes(2, "big"), b"\x15\xc7", ISO6709)


def _track(kind: bytes, entry: bytes, samples: list[bytes], at: int, *more: bytes) -> bytes:
    """A trak whose samples lie one after another from *at*, two to a chunk."""
    full, chunks, place = bytes(4), [], at
    for k, sample in enumerate(samples):
        if k % 2 == 0:
            chunks.append(place)
        place += len(sample)
    count = lambda items: len(items).to_bytes(4, "big")  # noqa: E731
    stbl = _box(
        b"stbl",
        _box(b"stsd", full, b"\0\0\0\1", _box(kind, bytes(6) + b"\0\1", entry)),
        _box(b"stsc", full, b"\0\0\0\2", struct.pack(">6I", 1, 2, 1, len(chunks), len(samples) - 2 * len(chunks) + 2, 1)),
        _box(b"stsz", full, bytes(4), count(samples), b"".join(len(s).to_bytes(4, "big") for s in samples)),
        _box(b"stco", full, count(chunks), b"".join(c.to_bytes(4, "big") for c in chunks)),
    )
    return _box(b"trak", *more, _box(b"mdia", _box(b"minf", stbl)))


def _klv(key: bytes, kind: bytes, size: int, body: bytes) -> bytes:
    return key + kind + bytes([size]) + (len(body) // size).to_bytes(2, "big") + body + bytes(-len(body) % 4)


def _telemetry() -> tuple[bytes, list[bytes]]:
    """A movie of timed tracks that hold positions, and the parts of it that must stay."""
    fix = struct.pack(">5i", round(LAT * 1e7), round(LON * 1e7), 35000, 100, 200)
    gyro = _klv(b"GYRO", b"s", 6, b"gyro" * 6)
    stream = _klv(b"STNM", b"c", 1, b"GPS") + _klv(b"GPSF", b"L", 4, b"\0\0\0\3") + _klv(b"GPS5", b"l", 20, fix * 3)
    gopro = [_klv(b"DEVC", b"\0", 1, _klv(b"STRM", b"\0", 1, gyro) + _klv(b"STRM", b"\0", 1, stream))] * 3
    angles = struct.pack("<HH3f", 0, 0, 0.1, 0.2, 0.3)
    camm = [angles, struct.pack("<HH3d", 0, 5, LAT, LON, 35.0),
            struct.pack("<HHdi2d7f", 0, 6, 1234.5, 3, LAT, LON, *[1.5] * 7), angles, struct.pack("<HH3f", 0, 2, 1, 2, 3)]
    key = lambda n, name: _box(n.to_bytes(4, "big"), _box(b"keyd", b"mdta", name), _box(b"dtyp", bytes(4)))  # noqa: E731
    apple_entry = _box(b"keys", key(1, b"com.apple.quicktime.location.ISO6709"), key(2, b"com.apple.quicktime.face"))
    face = _box((2).to_bytes(4, "big"), b"face-value")
    apple = [_box((1).to_bytes(4, "big"), ISO6709) + face, face]
    line = b"F/2.8, GPS (2.294481, 48.858370, 18), D 24m [latitude: 48.858370] [iso: 100]"
    tracks = [(b"gpmd", b"", gopro), (b"camm", b"", camm), (b"mebx", apple_entry, apple),
              (b"tx3g", bytes(30), [len(line).to_bytes(2, "big") + line]), (b"djmd", b"", [struct.pack("<2d", LAT, LON)]),
              (b"avc1", b"", [b"picture" + struct.pack("<d", 1.0)])]
    top = _box(b"ftyp", b"qt  \0\0\0\0qt  ")
    media, traks, at = b"", b"", len(top) + 8
    for kind, entry, samples in tracks:
        traks += _track(kind, entry, samples, at + len(media), _box(b"udta", _xyz()))
        media += b"".join(samples)
    st3d, sv3d, vexu = _box(b"st3d", b"\0\0\0\0\2"), _box(b"sv3d", b"spherical"), _box(b"vexu", b"stereo-eyes")
    moov = _box(b"moov", _box(b"mvhd", b"\7" * 20), traks, st3d + sv3d + vexu,
                _box(b"udta", _xyz(), _box(b"loci", bytes(4), b"\x15\xc7Eiffel\0\0", struct.pack(">3i", round(LON * 65536), round(LAT * 65536), 0)),
                     _box(b"XMP_", XMP), _box(b"\xa9day", b"\0\4\0\0" b"2026"), b"\0\0\0\0"),
                _box(b"meta", _box(b"hdlr", bytes(8), b"mdta", bytes(12)),
                     _box(b"keys", bytes(4), b"\0\0\0\2", _box(b"mdta", b"com.apple.quicktime.make"),
                          _box(b"mdta", b"com.apple.quicktime.location.ISO6709")),
                     _box(b"ilst", _box(b"\0\0\0\1", _box(b"data", b"\0\0\0\1", bytes(4), b"Apple")),
                          _box(b"\0\0\0\2", _box(b"data", b"\0\0\0\1", bytes(4), ISO6709)))))
    kept = [gyro, angles, camm[2][:12], camm[4], face, b"F/2.8, ", b", D 24m [", b"] [iso: 100]", b"picture", st3d, sv3d, vexu,
            b"\7" * 20, b"Apple", b"2026", GPANO.encode(), b"com.apple.quicktime.location.ISO6709"]
    uuid = _box(b"uuid", bytes.fromhex("be7acfcb97a942e89c71999491e3afac"), XMP)
    spherical = _box(b"uuid", bytes.fromhex("ffcc8263f8554a938814587a02521fdd"), b"<GSpherical:Spherical>true</GSpherical:Spherical>")
    return top + _box(b"mdat", media) + moov + uuid + spherical, [*kept, spherical]


def test_positions_leave_every_level_of_a_movie(tmp_path):
    before, kept = _telemetry()
    assert len(held(before)) >= 8
    after = _clean(tmp_path, "a.mov", before)
    assert held(after) == [] and b"Eiffel" not in after
    for part in kept:
        assert before.count(part) == after.count(part) > 0, part[:20]
    # A video stored after a photo counts its offsets from its own start.
    photo = _jpeg()
    assert held(_clean(tmp_path, "motion.jpg", photo + before)) == []


def test_a_zeroed_gps_lock_reads_as_no_fix(tmp_path):
    after = _clean(tmp_path, "a.mp4", _telemetry()[0])
    at = after.index(b"GPSF")
    assert after[at + 8:at + 12] == bytes(4)


def _video(path: Path, *args: str) -> bytes:
    cmd = ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=64x32:d=1:r=10", *args,
           "-metadata", "location=" + ISO6709.decode(), "-metadata", "creation_time=2026-01-02T03:04:05Z", str(path)]
    subprocess.run(cmd, check=True, capture_output=True)
    return path.read_bytes()


def _probe(path: Path) -> dict:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", str(path)], capture_output=True, text=True)
    assert not out.stderr
    return json.loads(out.stdout)


def _frames(path: Path) -> str:
    return subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-map", "0:v", "-f", "framemd5", "-"],
                          capture_output=True, text=True, check=True).stdout


@needs_ffmpeg
@pytest.mark.parametrize("name, args", [
    ("a.mp4", ["-c:v", "mpeg4"]),
    ("a.mov", ["-c:v", "mpeg4"]),
    ("a.mp4", ["-c:v", "mpeg4", "-movflags", "use_metadata_tags"]),
    ("a.webm", ["-c:v", "libvpx"]),
    ("a.mkv", ["-c:v", "mpeg4"]),
])
def test_a_real_video_plays_the_same_without_its_place(tmp_path, name, args):
    path = tmp_path / name
    assert held(_video(path, *args))
    old, frames, size = _probe(path), _frames(path), path.stat().st_size
    strip_location(path)
    new = _probe(path)
    assert held(path.read_bytes()) == [] and path.stat().st_size == size and _frames(path) == frames
    place = {k: v for k, v in new["format"]["tags"].items() if "location" in k.lower()}
    assert not "".join(place.values()).strip()
    assert new["streams"] == old["streams"]
    drop = lambda tags: {k: v for k, v in tags.items() if "location" not in k.lower()}  # noqa: E731
    assert drop(new["format"]["tags"]) == drop(old["format"]["tags"])


@needs_ffmpeg
def test_publish_remuxes_do_not_bring_it_back(tmp_path):
    path = tmp_path / "a.mp4"
    _video(path, "-c:v", "mpeg4")
    assert SM._moov_after_mdat(path)
    strip_location(path)
    SM.make_faststart(path, "mp4")
    assert SM.add_silent_audio(path, "mp4") and not SM._moov_after_mdat(path)
    assert held(path.read_bytes()) == [] and not any("location" in k for k in _probe(path)["format"]["tags"])


def test_an_insta360_trailer_keeps_its_gyro(tmp_path):
    gps = struct.pack("<IHdcdc", 1, 65, LAT, b"N", LON, b"E") * 3
    photo, trailer = _jpeg(), _trailer()
    record = gps + struct.pack("<HI", 0x700, len(gps))
    tail = bytearray(record + trailer)
    struct.pack_into("<I", tail, len(tail) - 40, len(tail))
    path = tmp_path / "a.insp"
    path.write_bytes(photo + tail)
    up = insta360.gravity_up(path)
    strip_location(path)
    after = path.read_bytes()
    assert up and insta360.gravity_up(path) == up and held(after) == []
    assert after.endswith(bytes(len(gps)) + struct.pack("<HI", 0x700, len(gps)) + bytes(tail[len(record):]))


# Damaged and hostile files.

def test_damaged_files_never_raise_or_grow(tmp_path, caplog):
    out = io.BytesIO()
    _picture().save(out, "AVIF", exif=_exif(1), xmp=XMP)
    small = _full_jpeg()
    small = small[:4000] + small[-6000:]
    seeds = [small, _png(True), _telemetry()[0], out.getvalue(), _jpeg() + _trailer()]
    dice = random.Random(7)
    path = tmp_path / "x.jpg"
    for seed in seeds:
        for _ in range(120):
            data = bytearray(seed)
            for _ in range(dice.choice((0, 1, 4, 30))):
                data[dice.randrange(len(data))] = dice.choice((0, 1, 8, 0x7F, 0xFF, dice.randrange(256)))
            data = bytes(data[:dice.choice((len(data), dice.randrange(len(data))))])
            path.write_bytes(data)
            strip_location(path)
            assert path.stat().st_size == len(data)
    assert held(caplog.text.encode()) == []


def _hostile() -> dict[str, bytes]:
    loop = b"II*\0\x08\0\0\0" + struct.pack("<H", 2) + struct.pack("<HHII", 0x8769, 4, 1, 8) + struct.pack("<HHII", 0x8825, 4, 1, 8) + struct.pack("<I", 8)
    huge = b"II*\0\x08\0\0\0" + struct.pack("<H", 1) + struct.pack("<HHII", 0x8825, 4, 1, 26) + bytes(4) + struct.pack("<H", 65535)
    huge += struct.pack("<HHII", 2, 5, 0xFFFFFFFF, 0xFFFFFFF0) * 60
    nested = _klv(b"GPS5", b"l", 4, b"\1\2\3\4")
    for _ in range(40):
        nested = _klv(b"DEVC", b"\0", 1, nested)
    endless = _box(b"stbl", _box(b"stsd", bytes(4), b"\0\0\0\1", _box(b"camm", bytes(8))),
                   _box(b"stsc", bytes(4), b"\0\0\0\1", struct.pack(">3I", 1, 0xFFFFFFFF, 1)),
                   _box(b"stsz", bytes(4), b"\0\0\0\0", b"\xff\xff\xff\xff"), _box(b"stsz", bytes(4), b"\0\0\0\4\xff\xff\xff\xff"),
                   _box(b"stco", bytes(4), b"\xff\xff\xff\xff", bytes(400)))
    ftyp = _box(b"ftyp", b"mp42\0\0\0\0")
    jpeg = _jpeg()
    return {
        "tiff loop": loop, "tiff sizes": huge, "empty": b"", "one byte": b"\xff",
        "exif loop": b"\xff\xd8" + _segment(0xE1, b"Exif\0\0" + loop) + jpeg[2:],
        "box size 0": b"\0\0\0\0moov" * 2000, "box size 1": ftyp + b"\0\0\0\1moov" + b"\xff" * 8 + b"\0\0\0\1moov" + bytes(8),
        "samples": ftyp + _box(b"moov", _box(b"trak", _box(b"mdia", _box(b"minf", endless)))),
        "deep gpmf": ftyp + _box(b"moov", _box(b"udta", _box(b"GPMF", nested))),
        "xmp opens": b"\xff\xd8" + _segment(0xE1, b"http://ns.adobe.com/xap/1.0/\0" + b"<exif:GPSa " * 5000) + jpeg[2:],
        "xmp quotes": b"\xff\xd8" + _segment(0xE1, b"http://ns.adobe.com/xap/1.0/\0" + b"<exif:GPSa b=\"" * 4000) + jpeg[2:],
        "starts": b"\xff\xd8\xff" * 200_000, "ftyps": jpeg + b"ftyp" * 200_000,
        "scans": b"\xff\xd8\xff\xda\0\2" * 100_000, "zip bomb": _bomb(),
        "webm": b"\x1aE\xdf\xa3\x80" + b"\x18\x53\x80\x67\xff" * 3000,
    }


def _bomb() -> bytes:
    text = b"XML:com.adobe.xmp\0\1\0\0\0" + zlib.compress(bytes(100 * 1024 * 1024))
    return b"\x89PNG\r\n\x1a\n" + SL._png_bytes(b"iTXt", text) + SL._png_bytes(b"IEND", b"")


@pytest.mark.parametrize("case", [
    "tiff loop", "tiff sizes", "empty", "one byte", "exif loop", "box size 0", "box size 1", "samples", "deep gpmf",
    "xmp opens", "xmp quotes", "starts", "ftyps", "scans", "zip bomb", "webm",
])
def test_a_hostile_file_ends_soon(tmp_path, monkeypatch, case):
    monkeypatch.setattr(SL, "WORK_MAX", 300_000)
    path = tmp_path / "x.jpg"
    data = _hostile()[case]
    path.write_bytes(data)
    started = time.process_time()
    strip_location(path)
    assert time.process_time() - started < 10
    assert path.stat().st_size == len(data)


def test_a_failure_is_logged_without_the_position(tmp_path, caplog):
    before = XMP.replace(b"</exif:GPSLongitude>", b"")
    path = tmp_path / "x.jpg"
    body = _jpeg()
    path.write_bytes(body[:2] + _segment(0xE1, b"http://ns.adobe.com/xap/1.0/\0" + before) + body[2:])
    with caplog.at_level(logging.WARNING):
        strip_location(path)
        strip_location(tmp_path / "missing.jpg")
    assert "x.jpg" in caplog.text and "_Unreadable" in caplog.text and "FileNotFoundError" in caplog.text
    assert held(caplog.text.encode()) == []
    # The parts that could be read are clean.
    assert 0x8825 not in Image.open(path).getexif()


# Through the upload routes.

@pytest.fixture
def copies(client, tmp_path, monkeypatch):  # noqa: F811
    """The published folder, and the bytes of each file handed to the log bucket."""
    client.app.include_router(video_router.router)
    client.app.include_router(parts_router.router)
    monkeypatch.setattr(media_store, "drop_local", lambda paths: None)
    monkeypatch.setattr(uploads, "_build_captions", lambda dest: None)
    logged: list[bytes] = []
    monkeypatch.setattr(upload_log, "attach", lambda _id, _role, path, **_k: logged.append(Path(path).read_bytes()))
    yield tmp_path / "output" / "uploads", logged
    for router in (image_router, video_router):
        for stage_id in list(router.STAGED_UPLOADS):
            Path(router.STAGED_UPLOADS.pop(stage_id)[0]).unlink(missing_ok=True)


def _send(client, kind, name, body, parts=False):  # noqa: F811
    headers = {"x-csrf-token": client.cookies.get("echo_csrf")}
    if not parts:
        return client.post(f"/api/{kind}/upload", files={"file": (name, body)}, headers=headers)
    key = client.post("/api/uploads/parts", json={"name": name, "size": len(body), "kind": kind}, headers=headers).json()["upload_id"]
    assert client.put(f"/api/uploads/parts/{key}?offset=0", content=body, headers=headers).status_code == 200
    return client.post(f"/api/{kind}/upload", data={"upload_id": key}, headers=headers)


def _publish(client, kind, stage_id):  # noqa: F811
    reply = client.post("/api/uploads/publish", json={"kind": kind, "title": "Tower", "stage_id": stage_id},
                        headers={"x-csrf-token": client.cookies.get("echo_csrf")})
    assert reply.status_code == 200, reply.text


@needs_ffmpeg
def test_a_photo_is_clean_in_every_copy(client, copies):  # noqa: F811
    folder, logged = copies
    _register(client, "photo")
    body = _full_jpeg()
    reply = _send(client, "image", "a.jpg", body)
    assert reply.status_code == 200, reply.text
    stage_id = reply.json()["stage_id"]
    staged = Path(image_router.STAGED_UPLOADS[stage_id][0]).read_bytes()
    _publish(client, "image", stage_id)
    files = [path.read_bytes() for path in folder.iterdir()]
    assert staged in files and logged == [staged] and len(files) > 1
    assert held(body) and all(held(data) == [] for data in (staged, *files))
    assert Image.open(io.BytesIO(staged)).getexif()[0x0112] == 6


@needs_ffmpeg
@pytest.mark.parametrize("name, parts", [("a.mp4", False), ("a.mov", True), ("a.webm", False), ("a.mkv", True), ("a.insv", False)])
def test_a_video_is_clean_in_every_copy(client, copies, tmp_path, name, parts):  # noqa: F811
    folder, logged = copies
    _register(client, "video")
    source = tmp_path / ("x.mp4" if name == "a.insv" else name)
    body = _video(source, "-c:v", "libvpx" if name == "a.webm" else "libx264", "-pix_fmt", "yuv420p")
    if name == "a.insv":
        gps = struct.pack("<IHdcdc", 1, 65, LAT, b"N", LON, b"E")
        tail = bytearray(gps + struct.pack("<HI", 0x700, len(gps)) + _trailer())
        struct.pack_into("<I", tail, len(tail) - 40, len(tail))
        body += tail
    assert held(body)
    reply = _send(client, "video", name, body, parts)
    assert reply.status_code == 200, reply.text
    stage_id = reply.json()["stage_id"]
    staged = Path(video_router.STAGED_UPLOADS[stage_id][0])
    assert held(staged.read_bytes()) == [] and logged == [staged.read_bytes()]
    if name == "a.insv":
        assert insta360.gravity_up(staged)
    _publish(client, "video", stage_id)
    files = [path for path in folder.iterdir()]
    assert files and all(held(path.read_bytes()) == [] for path in files)
    assert _frames(files[0]).splitlines()[-10:] == _frames(source).splitlines()[-10:]


@pytest.mark.parametrize("kind", ["image", "video"])
def test_an_upload_goes_on_when_the_cleaner_breaks(client, copies, monkeypatch, tmp_path, kind):  # noqa: F811
    if kind == "video" and shutil.which("ffmpeg") is None:
        pytest.skip("needs ffmpeg")

    def broken(self):
        raise RuntimeError("48.858370")

    monkeypatch.setattr(SL._Finder, "file", broken)
    _register(client, "broken")
    name, body = ("a.jpg", _jpeg()) if kind == "image" else ("a.mp4", _video(tmp_path / "x.mp4", "-c:v", "mpeg4"))
    assert _send(client, kind, name, body).status_code == 200
