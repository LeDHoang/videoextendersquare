"""The gravity an Insta360 camera measured when it took a raw .insp photo
or .insv video, to level the horizon of its 360° picture.

An Insta360 raw file ends with a trailer: records, each followed by a 6-byte
header (u16 id, u32 size, little-endian), read back from the end; then 32
zero bytes, the trailer's u32 size, a u32 version and a 32-byte magic.
Record 0x101 names the camera; record 0x300 holds IMU samples, either of 56
bytes (u64 milliseconds, then accelerometer x, y, z in g and gyro x, y, z
as f64: a ONE X2 photo, about a second round the shutter) or of 20 bytes
(u64 milliseconds, then the same six as u16 about 0x8000, 1024 to the g
for the accelerometer: a ONE RS video, about 1 kHz). A recording kept as
one file per lens carries the trailer in its ``_00_`` file.

Held still, the accelerometer reads 1 g pointing up. Each camera model
mounts its IMU its own way: only a model whose axes were matched against a
real file is levelled (CAMERA_AXES). The ONE X2's were found on a 2023 photo
(IMG_20230514_112100_00_055.insp, held about 40° off upright): of the 48
signed axis orders, one alone set walls and poles straight across the
picture. The ONE RS's on a 2022 1-Inch 360 recording
(VID_20220625_140410_00_008.insv, upside down): its 1 g lies along -x, so
x is the camera's long axis; of the two orders that keep the X2's
handedness, one set the posts, a bin and people upright, the other left
them about 4° over. The X5's on a 2025 recording kept as one file with a
track per lens (VID_20250416_143628_00_005.insv, a motorbike ride, about
20° off upright): of the two orders with that handedness, one set the
horizon on the middle line and the trees upright, the other doubled the
tilt. A video is levelled as a whole, by its mean reading.
"""
from __future__ import annotations

import math
import struct
from pathlib import Path

MAGIC = b"8db42d694ccc418790edff439fe026bf"
_TAIL = 32 + 4 + 4 + 32  # zero padding, trailer size, version, magic
_NAME, _IMU = 0x101, 0x300
# High byte of the ids of GPS records (server/strip_location.py).
GPS = 0x07
_SAMPLE = struct.Struct("<Q6d")
_PACKED = struct.Struct("<Q6H")
# Model name, as record 0x101 holds it -> the up direction in the 360°
# picture (x right, y up, z ahead: the middle of the picture) from the
# accelerometer's (x, y, z). The picture is fisheye.filter_graph's "360".
CAMERA_AXES = {
    b"Insta360 ONE X2": lambda x, y, z: (-x, z, -y),
    b"Insta360 OneRS": lambda x, y, z: (-z, x, y),
    b"Insta360 X5": lambda x, y, z: (z, -x, y),
}
# A reading this far from 1 g was taken moving: no level is trusted.
_STILL = (0.8, 1.2)


def record_spans(data):
    """(id, start, end) of each record of the trailer that ends *data* (bytes or a mapped file)."""
    if len(data) < _TAIL or data[-32:] != MAGIC:
        return
    size = struct.unpack_from("<I", data, len(data) - 40)[0]
    start, pos = len(data) - size, len(data) - _TAIL
    if size < _TAIL or start < 0:
        return
    index = b""
    while pos - 6 >= start:
        rid, rsize = struct.unpack_from("<HI", data, pos - 6)
        if rsize > pos - 6 - start:
            break
        yield rid, pos - 6 - rsize, pos - 6
        if rid == 0 and not index:
            index = data[pos - 6 - rsize:pos - 6]
        pos -= 6 + rsize
    # A version 3 trailer (X5) leaves gaps between records, which stops the
    # walk; its record 0 lists each record as (u16 id, u32 size, u32 offset
    # from the trailer's start). Each listed record still ends in its header.
    for k in range(0, len(index) - len(index) % 10, 10):
        rsize, offset = struct.unpack_from("<II", index, k + 2)
        head = start + offset + rsize
        if rsize and head + 6 <= len(data) - _TAIL:
            rid, size = struct.unpack_from("<HI", data, head)
            if size == rsize:
                yield rid, head - rsize, head


def _records(data: bytes) -> dict[int, bytes]:
    records = {}
    for rid, start, end in record_spans(data):
        records.setdefault(rid, data[start:end])
    return records


def trailer(path: str | Path) -> bytes | None:
    """The Insta360 trailer that ends *path* (magic included), or None."""
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            end = f.tell()
            if end < _TAIL:
                return None
            f.seek(end - _TAIL)
            tail = f.read(_TAIL)
            if tail[-32:] != MAGIC:
                return None
            size = struct.unpack_from("<I", tail, _TAIL - 40)[0]
            if not _TAIL <= size <= end:
                return None
            f.seek(end - size)
            return f.read(size)
    except OSError:
        return None


def copy_trailer(src: str | Path, dest: str | Path) -> None:
    """Append *src*'s Insta360 trailer to *dest* (a file converted from it),
    as the camera's own file carries it; players read past it."""
    data = trailer(src)
    if data and trailer(dest) is None:
        with open(dest, "ab") as f:
            f.write(data)


def _accel(imu: bytes) -> tuple[float, float, float] | None:
    """The mean accelerometer reading in g, from whichever sample layout reads as 1 g."""
    layouts = (
        (_SAMPLE, lambda s: s[1:4]),
        (_PACKED, lambda s: tuple((v - 0x8000) / 1024 for v in s[1:4])),
    )
    for layout, reading in layouts:
        if not imu or len(imu) % layout.size:
            continue
        samples = [reading(s) for s in layout.iter_unpack(imu)]
        mean = tuple(sum(s[k] for s in samples) / len(samples) for k in range(3))
        if all(math.isfinite(v) for v in mean) and _STILL[0] <= math.hypot(*mean) <= _STILL[1]:
            return mean
    return None


def gravity_up(path: str | Path) -> tuple[float, float, float] | None:
    """The up direction (a unit vector, see CAMERA_AXES) when *path* is an
    Insta360 raw file from a known camera held still; else None."""
    data = trailer(path)
    records = _records(data) if data else {}
    axes = next((to_up for name, to_up in CAMERA_AXES.items() if name in records.get(_NAME, b"")), None)
    mean = _accel(records.get(_IMU, b"")) if axes else None
    if mean is None:
        return None
    g = math.hypot(*mean)
    return tuple(v / g for v in axes(*mean))


def level_angles(up: tuple[float, float, float]) -> tuple[float, float]:
    """(pitch, roll) in degrees for ffmpeg's v360 (rorder "rpy") that turn
    *up* straight up in an equirect picture: the roll brings it over the
    middle, the pitch upright."""
    x, y, z = up
    return -math.degrees(math.atan2(z, math.hypot(x, y))), math.degrees(math.atan2(x, y))
