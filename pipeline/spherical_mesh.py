"""The projection a YouTube "mesh" video really uses.

YouTube serves its 360 and VR180 videos with a mesh projection (Spherical
Video V2 ``mshp``): MP4 names the box ``ytmp``, WebM sets ProjectionType 3
and keeps the same payload in ProjectionPrivate. ffprobe only warns that it
does not know it, so the file looks flat. The mesh maps points on the sphere
to texture coordinates; reading it tells which projection the frame holds:

* "equirect360" / "equirect180": u follows longitude and v latitude, over a
  full or a half turn (YouTube's VR180 formats).
* "eac": the vertices lie on a cube (YouTube's equi-angular cubemap 360).

Anything else is None. Only the standard library is needed.
"""

from __future__ import annotations

import math
import struct
import zlib
from pathlib import Path

_HEAD_BYTES = 4 << 20


def mesh_projection(src: str | Path) -> str | None:
    """"equirect360" / "equirect180" / "eac" for a file whose first mesh maps
    to that projection, else None (no mesh, or one this does not read)."""
    try:
        payload = _payload(Path(src))
        mesh = _first_mesh(payload) if payload else None
    except (OSError, ValueError, IndexError, struct.error, zlib.error):
        return None
    return _classify(mesh) if mesh else None


def _payload(src: Path) -> bytes | None:
    """The mesh projection payload (version/flags, crc, encoding, meshes)."""
    with src.open("rb") as f:
        head = f.read(_HEAD_BYTES)
        if head[4:8] == b"ftyp":
            return _mp4_payload(f)
    return _webm_payload(head)


def _mp4_payload(f) -> bytes | None:
    """The ``ytmp`` / ``mshp`` box inside moov, wherever moov sits."""
    f.seek(0, 2)
    end, pos = f.tell(), 0
    while pos + 8 <= end:
        f.seek(pos)
        size, kind = struct.unpack(">I4s", f.read(8))
        if size == 1:
            size = struct.unpack(">Q", f.read(8))[0]
        elif size == 0:
            size = end - pos
        if size < 8:
            return None
        if kind == b"moov":
            moov = f.read(min(size, 64 << 20))
            for name in (b"ytmp", b"mshp"):
                i = moov.find(name)
                if i >= 4:
                    box = struct.unpack(">I", moov[i - 4:i])[0]
                    return moov[i + 4:i - 4 + box]
            return None
        pos += size
    return None


def _webm_payload(head: bytes) -> bytes | None:
    """ProjectionPrivate of a Projection whose ProjectionType is 3 (mesh)."""
    i = head.find(b"\x76\x71\x81\x03")
    j = head.find(b"\x76\x72", i) if i >= 0 else -1
    if j < 0 or j - i > 16:
        return None
    first, n = head[j + 2], 1
    while n <= 8 and not first & (0x80 >> (n - 1)):
        n += 1
    size = first & (0xFF >> n)
    for k in range(1, n):
        size = (size << 8) | head[j + 2 + k]
    return head[j + 2 + n:j + 2 + n + size]


class _Bits:
    def __init__(self, data: bytes):
        self.data, self.pos = data, 0

    def read(self, n: int) -> int:
        value = 0
        for _ in range(n):
            value = (value << 1) | ((self.data[self.pos >> 3] >> (7 - (self.pos & 7))) & 1)
            self.pos += 1
        return value

    def align(self) -> None:
        self.pos = (self.pos + 7) & ~7


def _signed(value: int) -> int:
    return (value >> 1) ^ -(value & 1)


def _first_mesh(payload: bytes) -> list[tuple[float, ...]] | None:
    """The (x, y, z, u, v) vertices of the payload's first mesh."""
    encoding, body = payload[8:12], payload[12:]
    if encoding == b"dfl8":
        body = zlib.decompress(body, -15)
    elif encoding != b"raw ":
        return None
    off = 0
    while off + 8 <= len(body):
        size, kind = struct.unpack(">I4s", body[off:off + 8])
        if size < 8:
            return None
        if kind == b"mesh":
            return _vertices(body[off + 8:off + size])
        off += size
    return None


def _vertices(mesh: bytes) -> list[tuple[float, ...]]:
    bits = _Bits(mesh)
    count = bits.read(32) & 0x7FFFFFFF
    coords = [struct.unpack(">f", struct.pack(">I", bits.read(32)))[0] for _ in range(count)]
    vertex_count = bits.read(32) & 0x7FFFFFFF
    width = math.ceil(math.log2(count * 2))
    index, vertices = [0] * 5, []
    for _ in range(vertex_count):
        for k in range(5):
            index[k] += _signed(bits.read(width))
        vertices.append(tuple(coords[i] for i in index))
    return vertices


def _classify(vertices: list[tuple[float, ...]]) -> str | None:
    if not vertices:
        return None
    if all(abs(max(abs(x), abs(y), abs(z)) - 1) < 1e-3 for x, y, z, _u, _v in vertices):
        return "eac"
    points = []
    for x, y, z, u, v in vertices:
        lat = math.degrees(math.atan2(y, math.hypot(x, z)))
        if abs(lat) < 89:  # a pole has no longitude
            points.append((math.degrees(math.atan2(x, -z)), lat, u, v))
    if not points:
        return None
    span = 180 if max(abs(lon) for lon, *_ in points) <= 90.5 else 360
    def off(u: float, lon: float) -> float:
        d = abs(u - (lon / span + 0.5))
        return min(d, abs(d - 1)) if span == 360 else d  # u 0 and 1 meet at the back

    fits = all(off(u, lon) < 0.01 and abs(v - (lat / 180 + 0.5)) < 0.01 for lon, lat, u, v in points)
    return f"equirect{span}" if fits else None
