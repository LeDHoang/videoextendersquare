"""Remove the recording place (GPS) from a staged upload, in place.

The upload routes call :func:`strip_location` on the file they are about to
stage, after any conversion and before the first copy leaves staging, so the
log copy, the published file and everything made from it are clean. The bytes
that hold the place are blanked at equal length: no sample, offset or size
moves, nothing is encoded again, and a large video is never read into memory.

Found by the first bytes of the file, not by its name:

- JPEG: the GPS part of EXIF (its thumbnail too), location properties in XMP
  and extended XMP, city and country fields in IPTC, and the same in every
  picture or video stored after the photo (MPF, gain maps, motion photos).
- PNG (eXIf, XMP, ImageMagick's text profiles), WebP, TIFF, and AVIF / HEIF
  (Exif and XMP items). A HEIC upload is a JPEG by the time it gets here.
- MP4 / MOV: the udta ``(c)xyz`` and ``loci`` atoms and QuickTime / iTunes keys
  named after a location, of the movie and of each track; XMP; and the
  positions in timed tracks: GoPro ``gpmd``, ``camm`` packets 5 and 6, Apple
  ``mebx`` location keys, GPS text in subtitles, and DJI's ``djmd`` / ``dbgi``
  tracks, which are blanked whole (their layout is not public).
- WebM / MKV location tags, XMP in an AVI, and the GPS record of an Insta360
  trailer.

Orientation, colour profile, capture time, GPano, GDepth, spherical and stereo
boxes, gyro and camera orientation are not touched.

Not covered: maker notes, GPS blocks of dash cams, Sony ``rtmd`` tracks, timed
tracks of a fragmented MP4, XMP in a GIF, a place written in a title or a
description, a file name, and whatever can be seen or heard.

A file may be damaged or hostile: every read is checked against the file, the
depth is limited, and one budget (WORK_MAX) ends any loop. A part that cannot
be read is skipped and logged by its error's type alone; the upload goes on.
"""

from __future__ import annotations

import logging
import mmap
import re
import zlib
from pathlib import Path

from server import insta360

logger = logging.getLogger(__name__)

# Boxes, entries, samples and 4 KB blocks looked at per file.
WORK_MAX = 4_000_000
# Bytes blanked per file, held in memory until they are written.
PATCH_MAX = 64 * 1024 * 1024
DEPTH_MAX = 8

# Names of properties, keys and tags that hold a place.
_PLACE = re.compile(
    rb"(?i)gps|latitude|longt?itude|location|^(?:lat|lon|long|city|state|country|countrycode|countryname"
    rb"|provincestate|sublocation|worldregion)$"
)
_XMP_NAME = re.compile(rb"[<\s]([A-Za-z_][\w.-]{0,63}):([A-Za-z_][\w.-]{0,127})")
_XMP_VALUE = re.compile(rb"\s*=\s*([\"'])")
_XMP_TAG_END = re.compile(rb"(?:[^>\"']|\"[^\"]*\"|'[^']*')*+>")
_XMP_HEAD, _XMP_EXTENSION = b"http://ns.adobe.com/xap/1.0/\0", b"http://ns.adobe.com/xmp/extension/\0"
_XMP_UUID = bytes.fromhex("be7acfcb97a942e89c71999491e3afac")
# The next marker in a JPEG's picture data: not a stuffed byte, a restart or a fill byte.
_JPEG_MARKER = re.compile(rb"\xff[^\x00\x01\xd0-\xd7\xff]")
_EMBEDDED = re.compile(rb"\xff\xd8\xff|ftyp")
# IPTC record 2: content location code and name, city, sublocation, state, country code and name.
_IPTC_PLACE = {26, 27, 90, 92, 95, 100, 101}
_TIFF_SIZES = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8}
_GPMF_PLACE = {b"GPS5", b"GPS9", b"GPSF", b"GPRI", b"GLPI"}
_TRACK_PLACE = {b"gpmd", b"camm", b"mebx", b"tx3g", b"text", b"djmd", b"dbgi"}
_SUBTITLE_PLACE = re.compile(rb"(?i)gps\s{0,4}\([^()]{0,80}\)|(?:latitude|longt?itude)\s{0,4}:\s{0,4}[-+.\d]{1,24}")


class _Unreadable(ValueError):
    pass


def strip_location(path: str | Path) -> None:
    """Blank the recording place in the staged file *path*. Never raises."""
    name = Path(path).name
    try:
        with open(path, "rb") as f:
            if not f.seek(0, 2):
                return
            with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
                found = _Finder(data)
                found.file()
        if found.patches:
            with open(path, "r+b") as f:
                for at, new in found.patches:
                    f.seek(at)
                    f.write(new)
        failed = sorted(found.failed)
    except Exception as ex:
        failed = [type(ex).__name__]
    if failed:
        # Types only: a message could quote the file.
        logger.warning("Upload file %s: its recording place may not be fully removed (%s)", name, ", ".join(failed))


class _Finder:
    """Collects the patches (offset, new bytes) that blank the place in *data*.

    Every parser works on data[start:end]. ``base`` is where the offsets an
    MP4 stores count from: the start of a video inside a photo.
    """

    def __init__(self, data, work: int = WORK_MAX):
        self.data, self.size, self.work, self.held = data, len(data), work, 0
        self.patches: list[tuple[int, bytes]] = []
        self.failed: set[str] = set()

    # Helpers.

    def spend(self, n: int = 1) -> None:
        self.work -= n
        if self.work < 0:
            raise _Unreadable("too much to read")

    def part(self, read, *args) -> None:
        """Run one parser: what it cannot read does not stop the others."""
        try:
            read(*args)
        except Exception as ex:
            self.failed.add(type(ex).__name__)

    def number(self, at: int, size: int, order: str = "big") -> int:
        if at < 0 or at + size > self.size:
            raise _Unreadable("past the end")
        return int.from_bytes(self.data[at:at + size], order)

    def patch(self, at: int, new: bytes) -> None:
        self.held += len(new)
        if self.held > PATCH_MAX:
            raise _Unreadable("too much to blank")
        if self.data[at:at + len(new)] != new:
            self.patches.append((at, new))

    def blank(self, start: int, end: int, fill: bytes = b"\0") -> None:
        if start < end:
            self.spend((end - start) // 4096)
            self.patch(start, fill * (min(end, self.size) - start))

    def blank_value(self, start: int, end: int) -> None:
        """Spaces over text, zeros over a number."""
        end = min(end, self.size)
        self.blank(start, end, b" " if re.fullmatch(rb"[\x20-\x7e]+", self.data[start:min(end, start + 4096)]) else b"\0")

    def cleaned(self, data: bytes, read) -> bytes:
        """*data* (a part held packed in the file) with its place blanked."""
        inner = _Finder(data, self.work)
        read(inner)
        self.work = inner.work
        self.failed |= inner.failed
        out = bytearray(data)
        for at, new in inner.patches:
            out[at:at + len(new)] = new
        return bytes(out)

    # The file by its first bytes.

    def file(self) -> None:
        head = self.data[:12]
        if head.startswith(b"\xff\xd8\xff"):
            self.part(lambda: self.after(self.jpeg(0, self.size), self.size))
        elif head.startswith(b"\x89PNG\r\n\x1a\n"):
            self.part(self.png)
        elif head[:4] == b"RIFF":
            self.part(self.riff)
        elif head[:4] in (b"II*\0", b"MM\0*"):
            self.part(self.tiff, 0, self.size)
        elif head[:4] == b"\x1aE\xdf\xa3":
            self.part(self.matroska, 0, self.size)
        elif head[4:8] in (b"ftyp", b"moov", b"mdat", b"wide", b"free", b"skip", b"pnot", b"jP  "):
            self.part(self.movie, 0, self.size)
        self.part(self.insta360)

    # EXIF, a TIFF block.

    def exif(self, start: int, end: int, depth: int = 0) -> None:
        self.tiff(start + 6 if self.data[start:start + 6] == b"Exif\0\0" else start, end, depth)

    def tiff(self, start: int, end: int, depth: int = 0) -> None:
        order = {b"II*\0": "little", b"MM\0*": "big"}.get(self.data[start:start + 4])
        if order is None or depth > DEPTH_MAX:
            return
        todo, seen = [self.number(start + 4, 4, order)], set()
        while todo:
            offset = todo.pop()
            table = start + offset + 2
            if offset < 8 or offset in seen or table > end:
                continue
            seen.add(offset)
            count = min(self.number(table - 2, 2, order), (end - table) // 12)
            self.spend(count + 1)
            kept, thumb = [], {}
            for at in range(table, table + 12 * count, 12):
                tag, kind = self.number(at, 2, order), self.number(at + 2, 2, order)
                n, value = self.number(at + 4, 4, order), self.number(at + 8, 4, order)
                if tag == 0x8825:  # GPSInfo
                    self.part(self.gps_directory, start, end, value, order)
                    continue
                kept.append(self.data[at:at + 12])
                if tag == 0x8769 or tag == 0x014A and n == 1:  # Exif and sub directories
                    todo.append(value)
                elif tag == 0x014A:
                    todo += [self.number(start + value + 4 * k, 4, order) for k in range(min(n, 16))]
                elif tag == 0x02BC and start + value < end:  # XMP
                    self.part(self.xmp, start + value, min(start + value + n * _TIFF_SIZES.get(kind, 1), end))
                elif tag in (0x0201, 0x0202):  # thumbnail
                    thumb[tag] = value
            following = table + 12 * count
            if len(kept) < count:
                # The other entries move up, and the "next directory" offset with them.
                new = len(kept).to_bytes(2, order) + b"".join(kept) + self.data[following:min(following + 4, end)]
                self.patch(table - 2, new + bytes(12 * (count - len(kept))))
            if following + 4 <= end:
                todo.append(self.number(following, 4, order))
            at = start + thumb.get(0x0201, end)
            if 0x0202 in thumb and self.data[at:at + 3] == b"\xff\xd8\xff" and at < end:
                self.part(self.jpeg, at, min(at + thumb[0x0202], end), depth + 1)

    def gps_directory(self, start: int, end: int, offset: int, order: str) -> None:
        table = start + offset + 2
        if offset < 8 or table > end:
            return
        # The standard has 32 GPS tags.
        count = min(self.number(table - 2, 2, order), (end - table) // 12, 64)
        for at in range(table, table + 12 * count, 12):
            size = _TIFF_SIZES.get(self.number(at + 2, 2, order), 1) * self.number(at + 4, 4, order)
            value = start + self.number(at + 8, 4, order)
            if size > 4 and value >= start + 8:
                self.blank(value, min(value + size, value + 65536, end))
        self.blank(table - 2, table + 12 * count)

    # XMP and IPTC.

    def xmp(self, start: int, end: int) -> None:
        for a, b in self.xmp_spans(self.data[start:end]):
            self.blank(start + a, start + b, b" ")

    def xmp_spans(self, text: bytes) -> list[tuple[int, int]]:
        """Where *text* holds location properties: attributes, or elements with all inside them."""
        self.spend(len(text) // 4096)
        spans, done = [], 0
        for name in _XMP_NAME.finditer(text):
            self.spend()
            if name.start() < done or not _PLACE.search(name.group(2)):
                continue
            if text[name.start():name.start() + 1] == b"<":
                tag = _XMP_TAG_END.match(text, name.end())
                if tag is None:
                    raise _Unreadable("a tag without an end")
                done = tag.end()
                if text[done - 2:done] != b"/>":
                    close = re.compile(rb"</" + re.escape(name.group(0)[1:]) + rb"\s*>").search(text, done)
                    if close is None:
                        raise _Unreadable("an element without an end")
                    done = close.end()
                spans.append((name.start(), done))
            elif value := _XMP_VALUE.match(text, name.end()):
                close = text.find(value.group(1), value.end())
                if close < 0:
                    raise _Unreadable("a value without an end")
                done = close + 1
                spans.append((name.start() + 1, done))
        return spans

    def extended_xmp(self, pieces: list[tuple[int, int, int]]) -> None:
        """XMP cut over JPEG segments, (offset in it, start, end) each: a property may cross a cut."""
        pieces.sort()
        spans = self.xmp_spans(b"".join(self.data[a:b] for _offset, a, b in pieces))
        at = k = 0
        for _offset, a, b in pieces:
            while k < len(spans) and spans[k][0] < at + b - a:
                self.blank(a + max(spans[k][0] - at, 0), min(a + spans[k][1] - at, b), b" ")
                if spans[k][1] > at + b - a:
                    break
                k += 1
            at += b - a

    def photoshop(self, start: int, end: int) -> None:
        """The IPTC fields in Photoshop's resource blocks (JPEG APP13)."""
        at = start
        while at + 12 <= end and self.data[at:at + 4] == b"8BIM":
            self.spend()
            kind, name = self.number(at + 4, 2), self.number(at + 6, 1)
            body = at + 6 + (name + 2) // 2 * 2 + 4
            stop = body + self.number(body - 4, 4)
            if stop > end:
                return
            if kind == 0x0404:
                self.iptc(body, stop)
            at = stop + (stop - body) % 2

    def iptc(self, start: int, end: int) -> None:
        at = start
        while at + 5 <= end and self.data[at] == 0x1C:
            self.spend()
            size = self.number(at + 3, 2)
            if at + 5 + size > end:  # extended sizes too: they are not used for these fields
                return
            if self.data[at + 1] == 2 and self.data[at + 2] in _IPTC_PLACE:
                self.blank(at + 5, at + 5 + size, b" ")
            at += 5 + size

    # Photos.

    def jpeg(self, start: int, end: int, depth: int = 0) -> int:
        """Clean one JPEG; returns where it ends."""
        at, extended = start + 2, {}
        while at + 4 <= end and self.data[at] == 0xFF:
            self.spend()
            marker = self.data[at + 1]
            if marker == 0xFF:
                at += 1
                continue
            if marker == 0xD9:
                at += 2
                break
            size = self.number(at + 2, 2)
            if marker == 0xD8 or size < 2:
                break
            body, at = at + 4, at + 2 + size
            stop = min(at, end)
            if marker == 0xE1:
                if self.data[body:body + 6] == b"Exif\0\0":
                    self.part(self.exif, body, stop, depth)
                elif self.data[body:body + len(_XMP_HEAD)] == _XMP_HEAD:
                    self.part(self.xmp, body + len(_XMP_HEAD), stop)
                elif self.data[body:body + len(_XMP_EXTENSION)] == _XMP_EXTENSION:
                    # A 32-character id, the whole size and this piece's offset come first.
                    head = body + len(_XMP_EXTENSION)
                    if head + 40 <= stop:
                        extended.setdefault(self.data[head:head + 32], []).append((self.number(head + 36, 4), head + 40, stop))
            elif marker == 0xED and self.data[body:body + 14] == b"Photoshop 3.0\0":
                self.part(self.photoshop, body + 14, stop)
            elif marker == 0xDA:
                following = _JPEG_MARKER.search(self.data, stop, end)
                at = following.start() if following else end
                self.spend((at - stop) // 4096)
        for pieces in extended.values():
            self.part(self.extended_xmp, pieces)
        return min(at, end)

    def after(self, at: int, end: int) -> None:
        """Pictures and videos stored after a photo: MPF images, gain maps, motion photos."""
        self.spend((end - at) // 4096)
        while found := _EMBEDDED.search(self.data, at, end):
            self.spend()
            if found.group() == b"ftyp":
                stop = self.movie(found.start() - 4, end)
            else:
                stop = self.jpeg(found.start(), end)
            at = max(stop, found.end())

    def png(self) -> None:
        at = 8
        while at + 12 <= self.size:
            self.spend()
            size, kind, body = self.number(at, 4), self.data[at + 4:at + 8], at + 8
            stop = body + size
            if stop + 4 > self.size:
                return
            if kind in (b"eXIf", b"tEXt", b"zTXt", b"iTXt") and size <= PATCH_MAX:
                self.part(self.png_chunk, at, kind, self.data[body:stop])
            at = stop + 4
            if kind == b"IEND":
                return self.after(at, self.size)

    def png_chunk(self, at: int, kind: bytes, old: bytes) -> None:
        new = self.cleaned(old, lambda f: f.exif(0, f.size)) if kind == b"eXIf" else self.png_text(kind, old)
        if new == old:
            return
        spare = len(old) - len(new)
        if spare < 0:
            raise _Unreadable("a text that grew")
        if spare < 12:
            # Bytes after a packed text's end: readers pass over them.
            new, spare = new + bytes(spare), 0
        chunk = _png_bytes(kind, new)
        # A private chunk that every reader skips fills what the shorter text leaves.
        self.patch(at, chunk + (_png_bytes(b"spAc", bytes(spare - 12)) if spare else b""))

    def png_text(self, kind: bytes, old: bytes) -> bytes:
        key, _, rest = old.partition(b"\0")
        head, packed = b"", kind == b"zTXt"
        if packed:
            head, rest = rest[:1], rest[1:]
        elif kind == b"iTXt":
            # Packed or not, how, language, translated name.
            packed = rest[:1] == b"\x01"
            language = rest.find(b"\0", 2)
            cut = rest.find(b"\0", language + 1) + 1
            if language < 0 or not cut:
                return old
            head, rest = rest[:cut], rest[cut:]
        if packed:
            unpack = zlib.decompressobj()
            text = unpack.decompress(rest, PATCH_MAX)
            if unpack.unconsumed_tail:
                raise _Unreadable("a text too large to unpack")
            self.spend(len(text) // 4096)
        else:
            text = rest
        if key == b"XML:com.adobe.xmp":
            new = self.cleaned(text, lambda f: f.xmp(0, f.size))
        elif key.startswith(b"Raw profile type "):
            new = self.hex_profile(text)
        else:
            new = b" " * len(text) if _PLACE.search(key) else text
        if new == text:
            return old
        return key + b"\0" + head + (zlib.compress(new, 9) if packed else new)

    def hex_profile(self, text: bytes) -> bytes:
        """ImageMagick's "Raw profile type ...": a name, a size, then EXIF, XMP or IPTC as hex digits."""
        lead = re.match(rb"\s*\S+\s+\d+\s", text)
        if not lead:
            return text
        digits = re.sub(rb"\s", b"", text[lead.end():])
        old = bytes.fromhex(digits.decode("ascii"))

        def read(f):
            if old.startswith(b"8BIM"):
                f.photoshop(0, f.size)
            elif old.startswith((b"Exif\0\0", b"II*\0", b"MM\0*")):
                f.exif(0, f.size)
            else:
                f.xmp(0, f.size)

        new = self.cleaned(old, read)
        if new == old:
            return text
        left = iter(new.hex().encode())
        return lead.group() + bytes(c if c in b" \t\r\n" else next(left) for c in text[lead.end():])

    def riff(self) -> None:
        """WebP, and the XMP of an AVI."""
        at = 12
        while at + 8 <= self.size:
            self.spend()
            kind, size, body = self.data[at:at + 4], self.number(at + 4, 4, "little"), at + 8
            stop = min(body + size, self.size)
            if kind == b"EXIF":
                self.part(self.exif, body, stop)
            elif kind in (b"XMP ", b"_PMX"):
                self.part(self.xmp, body, stop)
            at = body + size + size % 2

    # MP4, MOV and the pictures that use the same boxes.

    def boxes(self, start: int, end: int):
        """(type, box start, payload start, box end) of each box in data[start:end]."""
        at = start
        while at + 8 <= end:
            self.spend()
            size, kind, head = self.number(at, 4), self.data[at + 4:at + 8], 8
            if size == 1:
                size, head = self.number(at + 8, 8), 16
            elif size == 0:
                size = end - at
            if size < head or at + size > end:
                return
            yield kind, at, at + head, at + size
            at += size

    def movie(self, base: int, end: int) -> int:
        """Clean one movie or box picture; returns where its last whole box ends."""
        last = base
        for kind, _at, body, stop in self.boxes(max(base, 0), end):
            if kind == b"moov":
                self.part(self.moov, base, body, stop)
            elif kind == b"meta":
                self.part(self.picture_items, base, body, stop)
            elif kind == b"uuid":
                self.part(self.uuid, body, stop)
            last = stop
        return last

    def uuid(self, body: int, stop: int) -> None:
        if self.data[body:body + 16] == _XMP_UUID:
            self.xmp(body + 16, stop)

    def moov(self, base: int, start: int, end: int) -> None:
        for kind, _at, body, stop in self.boxes(start, end):
            if kind == b"trak":
                self.part(self.track, base, body, stop)
            elif kind == b"uuid":
                self.part(self.uuid, body, stop)
            else:
                self.user_data(kind, body, stop)

    def user_data(self, kind: bytes, body: int, stop: int) -> None:
        if kind == b"udta":
            self.part(self.udta, body, stop)
        elif kind == b"meta":
            self.part(self.keys, body, stop)

    def udta(self, start: int, end: int) -> None:
        for kind, at, body, stop in self.boxes(start, end):
            if kind in (b"\xa9xyz", b"loci"):
                self.patch(at + 4, b"free")
                self.blank(body, stop)
            elif kind == b"meta":
                self.part(self.keys, body, stop)
            elif kind == b"XMP_":
                self.part(self.xmp, body, stop)
            elif kind == b"GPMF":
                self.part(self.gpmf, body, stop)

    def keys(self, start: int, end: int) -> None:
        """The values of location keys in a ``meta`` box: QuickTime's numbered keys and iTunes' names."""
        # An ISO meta box starts with four version bytes, QuickTime's does not.
        boxes = list(self.boxes(start if self.data[start + 4:start + 8] == b"hdlr" else start + 4, end))
        places = set()
        for kind, _at, body, end in boxes:
            if kind == b"keys":
                for k, (_space, _entry, name, stop) in enumerate(self.boxes(body + 8, end), start=1):
                    if _PLACE.search(self.data[name:min(stop, name + 256)]):
                        places.add(k.to_bytes(4, "big"))
        for kind, _at, body, stop in boxes:
            if kind != b"ilst":
                continue
            for item, _start, first, last in self.boxes(body, stop):
                parts = list(self.boxes(first, last))
                named = item == b"----" and any(
                    part == b"name" and _PLACE.search(self.data[a + 4:min(b, a + 260)]) for part, _s, a, b in parts)
                if item in places or named or item in (b"\xa9xyz", b"loci"):
                    for part, _s, a, b in parts:
                        if part == b"data":
                            self.blank_value(a + 8, b)

    def track(self, base: int, start: int, end: int) -> None:
        for kind, _at, body, stop in self.boxes(start, end):
            self.user_data(kind, body, stop)
            if kind != b"mdia":
                continue
            for child, _s, a, b in self.boxes(body, stop):
                self.user_data(child, a, b)
                if child != b"minf":
                    continue
                for table, _t, c, d in self.boxes(a, b):
                    if table == b"stbl":
                        self.part(self.samples, base, {k: (x, y) for k, _u, x, y in self.boxes(c, d)})

    def samples(self, base: int, table: dict[bytes, tuple[int, int]]) -> None:
        """Blank the positions in the samples of a timed metadata track."""
        if b"stsd" not in table or table[b"stsd"][1] - table[b"stsd"][0] < 16:
            return
        entry, stop = table[b"stsd"][0] + 8, table[b"stsd"][1]
        kind = self.data[entry + 4:entry + 8]
        if kind not in _TRACK_PLACE:
            return
        places = self.timed_keys(entry, stop) if kind == b"mebx" else set()
        if kind == b"mebx" and not places:
            return
        for at, end in self.sample_ranges(base, table):
            if kind == b"gpmd":
                self.gpmf(at, end)
            elif kind == b"camm":
                packet = self.number(at + 2, 2, "little") if end - at >= 4 else 0
                if packet == 5:  # latitude, longitude, altitude
                    self.blank(at + 4, end)
                elif packet == 6:  # a time, then the fix, position, accuracy and speed
                    self.blank(at + 12, end)
            elif kind == b"mebx":
                # Not boxes(): an item is a size, the key's number and the value.
                for key, _s, a, b in self.boxes(at, end):
                    if key in places:
                        self.blank_value(a, b)
            elif kind in (b"tx3g", b"text"):
                for found in _SUBTITLE_PLACE.finditer(self.data[at:min(end, at + 65536)]):
                    self.blank(at + found.start(), at + found.end(), b" ")
            else:
                self.blank(at, end)

    def timed_keys(self, entry: int, stop: int) -> set[bytes]:
        """The local key numbers of an Apple ``mebx`` track that name a location."""
        places = set()
        for kind, _at, body, end in self.boxes(entry + 16, min(entry + self.number(entry, 4), stop)):
            if kind == b"keys":
                for key, _s, a, b in self.boxes(body, end):
                    for child, _t, c, d in self.boxes(a, b):
                        if child == b"keyd" and _PLACE.search(self.data[c + 4:min(d, c + 260)]):
                            places.add(key)
        return places

    def sample_ranges(self, base: int, table: dict[bytes, tuple[int, int]]):
        """(start, end) of each sample of a track, from its sample tables."""
        wide = b"co64" in table
        chunks, chunks_end = table[b"co64" if wide else b"stco"]
        step = 8 if wide else 4
        chunk_count = min(self.number(chunks + 4, 4), (chunks_end - chunks - 8) // step)
        runs, runs_end = table[b"stsc"]
        run_count = min(self.number(runs + 4, 4), (runs_end - runs - 8) // 12)
        sizes, sizes_end = table[b"stsz"]
        same, count = self.number(sizes + 4, 4), self.number(sizes + 8, 4)
        if not same:
            count = min(count, (sizes_end - sizes - 12) // 4)
        done = 0
        for run in range(run_count):
            at = runs + 8 + 12 * run
            first, per_chunk = self.number(at, 4), self.number(at + 4, 4)
            following = self.number(at + 12, 4) if run + 1 < run_count else chunk_count + 1
            for chunk in range(max(first, 1), min(following, chunk_count + 1)):
                self.spend()
                offset = base + self.number(chunks + 8 + step * (chunk - 1), step)
                for _ in range(per_chunk):
                    if done >= count:
                        return
                    self.spend()
                    size = same or self.number(sizes + 12 + 4 * done, 4)
                    if size and offset + size <= self.size:
                        yield offset, offset + size
                    offset += size
                    done += 1

    def gpmf(self, start: int, end: int, depth: int = 0) -> None:
        """GoPro telemetry: a key, a type, an item size and a count, then the values."""
        at = start
        while at + 8 <= end and depth <= DEPTH_MAX:
            self.spend()
            key, kind = self.data[at:at + 4], self.data[at + 4]
            size = self.data[at + 5] * self.number(at + 6, 2)
            body = at + 8
            if key == b"\0\0\0\0" or body + size > end:
                return
            if kind == 0:
                self.gpmf(body, body + size, depth + 1)
            elif key in _GPMF_PLACE:
                self.blank(body, body + size)
            at = body + (size + 3) // 4 * 4

    def picture_items(self, base: int, start: int, end: int) -> None:
        """The Exif and XMP items of a HEIF / AVIF picture."""
        boxes = {kind: (body, stop) for kind, _at, body, stop in self.boxes(start + 4, end)}
        if b"iinf" not in boxes or b"iloc" not in boxes:
            return
        body, stop = boxes[b"iinf"]
        wanted = {}
        for kind, _at, a, b in self.boxes(body + (6 if self.data[body] == 0 else 8), stop):
            version = self.data[a]
            if kind != b"infe" or version < 2:
                continue
            wide = 2 if version == 2 else 4
            item, what = self.number(a + 4, wide), self.data[a + 6 + wide:a + 10 + wide]
            if what == b"Exif" or what == b"mime" and b"rdf+xml" in self.data[a:b]:
                wanted[item] = what
        body, stop = boxes[b"iloc"]
        version, sizes = self.data[body], self.number(body + 4, 2)
        offset_size, length_size, base_size = sizes >> 12, sizes >> 8 & 15, sizes >> 4 & 15
        index_size = sizes & 15 if version else 0
        wide = 4 if version == 2 else 2
        at = body + 6 + wide
        for _ in range(self.number(body + 6, wide)):
            self.spend()
            if at >= stop:
                return
            item, at = self.number(at, wide), at + wide
            method, at = (self.number(at, 2) & 15, at + 2) if version else (0, at)
            at += 2  # data reference
            first, at = self.number(at, base_size), at + base_size
            extents, at = self.number(at, 2), at + 2
            for _extent in range(extents):
                self.spend()
                at += index_size
                offset, at = self.number(at, offset_size), at + offset_size
                length, at = self.number(at, length_size), at + length_size
                if item not in wanted or method > 1 or extents != 1:
                    continue
                a = first + offset + (base if method == 0 else boxes[b"idat"][0])
                b = min(a + length, self.size) if length else self.size
                if wanted[item] == b"mime":
                    self.part(self.xmp, a, b)
                else:
                    # An Exif item starts with the distance to its TIFF block.
                    self.part(self.exif, a + 4 + self.number(a, 4), b)

    # WebM and MKV.

    def matroska(self, start: int, end: int, inside: int | None = None, depth: int = 0) -> None:
        """Blank the values of location tags: Segment > Tags > Tag > SimpleTag."""
        at, place, values, crc = start, False, [], None
        before = len(self.patches)
        while at + 2 <= end:
            self.spend()
            id_size = 9 - self.data[at].bit_length()
            if id_size > 4:
                return
            kind, at = self.number(at, id_size), at + id_size
            size_size = 9 - self.number(at, 1).bit_length()
            if size_size > 8:
                return
            size, body = self.number(at, size_size) & (1 << 7 * size_size) - 1, at + size_size
            stop = end if size == (1 << 7 * size_size) - 1 else body + size
            if stop > end:
                return
            if kind in (0x18538067, 0x1254C367, 0x7373) or kind == 0x67C8 and body < stop:
                if depth < DEPTH_MAX:
                    self.matroska(body, stop, kind, depth + 1)
            elif inside == 0x67C8 and kind == 0x45A3:
                place = bool(_PLACE.search(self.data[body:min(stop, body + 256)]))
            elif inside == 0x67C8 and kind in (0x4487, 0x4485):
                values.append((body, stop))
            elif inside == 0x1254C367 and kind == 0xBF:
                crc = at - id_size
            at = stop
        if place:
            for body, stop in values:
                self.blank(body, stop)
        if crc is not None and len(self.patches) > before:
            # The checksum of the old tags becomes a Void element, which readers skip.
            self.patch(crc, b"\xec")

    def insta360(self) -> None:
        for kind, start, end in insta360.record_spans(self.data):
            self.spend()
            if kind >> 8 == insta360.GPS:
                self.blank(start, end)


def _png_bytes(kind: bytes, body: bytes) -> bytes:
    return len(body).to_bytes(4, "big") + kind + body + zlib.crc32(kind + body).to_bytes(4, "big")
