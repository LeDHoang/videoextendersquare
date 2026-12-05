"""The gravity an Insta360 camera measured when it took a raw .insp photo,
to level the horizon of its 360° picture.

An Insta360 raw file ends with a trailer: records, each followed by a 6-byte
header (u16 id, u32 size, little-endian), read back from the end; then 32
zero bytes, the trailer's u32 size, a u32 version and a 32-byte magic.
Record 0x101 names the camera; record 0x300 holds IMU samples of 56 bytes
(u64 milliseconds, then accelerometer x, y, z in g and gyro x, y, z as f64),
about a second of them round the shutter for a photo.

Held still, the accelerometer reads 1 g pointing up. Each camera model
mounts its IMU its own way: only a model whose axes were matched against a
real photo is levelled (CAMERA_AXES). The ONE X2's were found on a 2023 photo
(IMG_20230514_112100_00_055.insp, held about 40° off upright): of the 48
signed axis orders, one alone set walls and poles straight across the picture.
"""
from __future__ import annotations

import math
import struct
from pathlib import Path

MAGIC = b"8db42d694ccc418790edff439fe026bf"
_TAIL = 32 + 4 + 4 + 32  # zero padding, trailer size, version, magic
_NAME, _IMU = 0x101, 0x300
_SAMPLE = struct.Struct("<Q6d")
# Model name, as record 0x101 holds it -> the up direction in the 360°
# picture (x right, y up, z ahead: the middle of the picture) from the
# accelerometer's (x, y, z). The picture is fisheye.filter_graph's "360".
CAMERA_AXES = {
    b"Insta360 ONE X2": lambda x, y, z: (-x, z, -y),
}
# A reading this far from 1 g was taken moving: no level is trusted.
_STILL = (0.8, 1.2)


def _records(data: bytes) -> dict[int, bytes]:
    if len(data) < _TAIL or data[-32:] != MAGIC:
        return {}
    size = struct.unpack_from("<I", data, len(data) - 40)[0]
    start, pos = len(data) - size, len(data) - _TAIL
    if size < _TAIL or start < 0:
        return {}
    records = {}
    while pos - 6 >= start:
        rid, rsize = struct.unpack_from("<HI", data, pos - 6)
        if rsize > pos - 6 - start:
            break
        records.setdefault(rid, data[pos - 6 - rsize:pos - 6])
        pos -= 6 + rsize
    return records


def gravity_up(path: str | Path) -> tuple[float, float, float] | None:
    """The up direction (a unit vector, see CAMERA_AXES) when *path* is an
    Insta360 raw photo from a known camera held still; else None."""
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
            records = _records(f.read(size))
    except OSError:
        return None
    axes = next((to_up for name, to_up in CAMERA_AXES.items() if name in records.get(_NAME, b"")), None)
    imu = records.get(_IMU, b"")
    samples = [_SAMPLE.unpack_from(imu, at) for at in range(0, len(imu) - _SAMPLE.size + 1, _SAMPLE.size)]
    if axes is None or not samples:
        return None
    x, y, z = (sum(s[k] for s in samples) / len(samples) for k in (1, 2, 3))
    g = math.sqrt(x * x + y * y + z * z)
    if not _STILL[0] <= g <= _STILL[1]:
        return None
    return tuple(v / g for v in axes(x, y, z))


def level_angles(up: tuple[float, float, float]) -> tuple[float, float]:
    """(pitch, roll) in degrees for ffmpeg's v360 (rorder "rpy") that turn
    *up* straight up in an equirect picture: the roll brings it over the
    middle, the pitch upright."""
    x, y, z = up
    return -math.degrees(math.atan2(z, math.hypot(x, y))), math.degrees(math.atan2(x, y))
