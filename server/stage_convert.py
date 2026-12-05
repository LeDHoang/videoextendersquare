"""Uploads the browser cannot show, turned at stage time into files it can.

HEIC / HEIF photos and MPO / JPS stereo photos become a JPEG (an Apple
spatial photo, a HEIC with two eyes, a left | right one); an MKV video
becomes an MP4 (stream copy, audio to AAC); a WMV (VC-1 / WMV video no
browser plays) is re-encoded to an H.264 MP4. The rest of the pipeline only
ever sees the converted file. MPO and JPS hold two eyes: they come out as a
left | right (or top / bottom) frame and say which layout they hold. So does
a Google VR photo (VR180 / Cardboard Camera ".vr.jpg"): a JPEG of the left
eye that keeps the right eye in its extended XMP. A 360° / 180° JPEG shot
tilted (GPano PoseRoll / PosePitch) is turned level.

Two video layouts the player cannot show are re-encoded: a right-eye-first
file gets its eyes swapped back to left first, and a cubemap 360 (YouTube's
equi-angular cubemap) becomes an equirectangular one.
"""
from __future__ import annotations

import base64
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
from fractions import Fraction
from pathlib import Path

from PIL import Image, ImageChops, ImageFilter, ImageOps, ImageStat

from server import insta360

# .insp / .insv: Insta360's raw 360° photo / video, a JPEG / MP4 inside.
STILL_EXTS = {"heic", "heif", "mpo", "jps", "insp"}
# Stereo stills whose eyes are two separate whole photos (never squeezed).
WHOLE_EYE_EXTS = {"heic", "heif", "mpo"}
VIDEO_EXTS = {"mkv", "wmv", "insv"}
# Codecs every browser and the Quest play; others are re-encoded to H.264.
_PLAYABLE_CODECS = {"h264", "hevc", "vp9", "av1"}

_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0
_JPEG_QUALITY = 95


class ConvertFailed(ValueError):
    """The upload could not be read; the message is shown to the uploader."""


def _ext(path: str | Path) -> str:
    return Path(path).suffix.lstrip(".").lower()


def needs_convert(path: str | Path) -> bool:
    ext = _ext(path)
    if ext in ("jpg", "jpeg"):
        return _vr_photo_right(Path(path)) is not None or _tilted_pano(Path(path))
    return ext in STILL_EXTS | VIDEO_EXTS


_XMP_MAIN = b"http://ns.adobe.com/xap/1.0/\x00"
_XMP_EXTENSION = b"http://ns.adobe.com/xmp/extension/\x00"


def _jpeg_app1(data: bytes):
    """The payload of each APP1 segment of a JPEG, up to its image data."""
    at = 2 if data[:2] == b"\xff\xd8" else len(data)
    while at + 4 <= len(data) and data[at] == 0xFF:
        marker, size = data[at + 1], int.from_bytes(data[at + 2:at + 4], "big")
        if marker == 0xDA or size < 2:
            return
        if marker == 0xE1:
            yield data[at + 4:at + 2 + size]
        at += 2 + size


def _main_xmp(path: Path) -> bytes:
    """The main XMP packet of a JPEG, or b"" (none, or unreadable)."""
    try:
        data = path.read_bytes()
    except OSError:
        return b""
    for payload in _jpeg_app1(data):
        if payload.startswith(_XMP_MAIN):
            return payload[len(_XMP_MAIN):]
    return b""


def _tilted_pano(path: Path) -> bool:
    """True for a 360° / 180° JPEG whose GPano says it was shot tilted."""
    xmp = _main_xmp(path)
    return _sphere_span(xmp) is not None and _tilt(xmp) is not None


def _vr_photo_right(path: Path) -> bytes | None:
    """The right eye (JPEG bytes) of a Google VR photo, else None.

    The left eye is the JPEG itself; the right one is base64 in GImage:Data,
    in the extended XMP the main XMP names (xmpNote:HasExtendedXMP), split
    across APP1 segments by offset.
    """
    try:
        data = path.read_bytes()
    except OSError:
        return None
    main, parts = b"", {}
    for payload in _jpeg_app1(data):
        if payload.startswith(_XMP_MAIN):
            main = payload[len(_XMP_MAIN):]
        elif payload.startswith(_XMP_EXTENSION):
            body = payload[len(_XMP_EXTENSION):]
            parts.setdefault(body[:32], {})[int.from_bytes(body[36:40], "big")] = body[40:]
    guid = re.search(rb'HasExtendedXMP\s*=\s*"(\w{32})"', main) or re.search(rb"HasExtendedXMP>(\w{32})<", main)
    if b"GImage:Mime" not in main or not guid:
        return None
    extended = b"".join(chunk for _offset, chunk in sorted(parts.get(guid.group(1), {}).items()))
    found = re.search(rb'GImage:Data\s*=\s*"([^"]+)"', extended) or re.search(rb"<GImage:Data>([^<]+)<", extended)
    if not found:
        return None
    data = re.sub(rb"\s", b"", found.group(1))
    try:
        # Some cameras leave out the "=" padding.
        return base64.b64decode(data + b"=" * (-len(data) % 4))
    except ValueError:
        return None


def _vr_photo(src: Path, dest: Path) -> None:
    """A Google VR photo as one left | right JPEG. Its GPano XMP (the view it
    covers) is kept; the right eye it carried is now in the frame."""
    with Image.open(src) as img, Image.open(io.BytesIO(_vr_photo_right(src) or b"")) as other:
        left = ImageOps.exif_transpose(img).convert("RGB")
        right = other.convert("RGB")
        xmp = img.info.get("xmp") or b""
    if right.size != left.size:
        right = right.resize(left.size)
    if isinstance(xmp, str):
        xmp = xmp.encode("utf-8")
    xmp = re.sub(rb'\s(GImage:\w+|xmpNote:HasExtendedXMP)\s*=\s*"[^"]*"', b"", xmp)
    frame, xmp = _leveled(_joined(left, right, "sbs"), xmp, "sbs")
    frame.save(dest, "JPEG", quality=_JPEG_QUALITY, xmp=xmp)


def _level_pano(src: Path, dest: Path) -> None:
    """A 360° / 180° JPEG shot tilted, turned level; its XMP keeps all but the pose."""
    with Image.open(src) as img:
        frame = ImageOps.exif_transpose(img).convert("RGB")
        xmp = img.info.get("xmp") or b""
    if isinstance(xmp, str):
        xmp = xmp.encode("utf-8")
    frame, xmp = _leveled(frame, xmp, None)
    frame.save(dest, "JPEG", quality=_JPEG_QUALITY, xmp=xmp)


def _gpano(xmp: bytes, name: str) -> float:
    found = re.search(rb"GPano:" + name.encode() + rb'\s*=\s*"([^"]*)"', xmp) or re.search(
        rb"<GPano:" + name.encode() + rb">([^<]*)<", xmp)
    try:
        return float(found.group(1)) if found else 0.0
    except ValueError:
        return 0.0


def _sphere_span(xmp: bytes) -> int | None:
    """360 or 180 for a GPano frame that covers the whole sphere or its front
    half (full height either way), else None."""
    full_w, full_h = _gpano(xmp, "FullPanoWidthPixels"), _gpano(xmp, "FullPanoHeightPixels")
    crop_w, crop_h = _gpano(xmp, "CroppedAreaImageWidthPixels"), _gpano(xmp, "CroppedAreaImageHeightPixels")
    if not full_w or abs(crop_h - full_h) > 0.01 * full_h:
        return None
    if abs(crop_w - full_w) <= 0.01 * full_w:
        return 360
    if abs(2 * crop_w - full_w) <= 0.01 * full_w:
        return 180
    return None


def _tilt(xmp: bytes) -> tuple[float, float] | None:
    """(roll, pitch) in degrees when the camera was tilted by a degree or more."""
    roll, pitch = _gpano(xmp, "PoseRollDegrees"), _gpano(xmp, "PosePitchDegrees")
    return (roll, pitch) if max(abs(roll), abs(pitch)) >= 1 else None


def _leveled(frame: Image.Image, xmp: bytes, stereo: str | None) -> tuple[Image.Image, bytes]:
    """A 360° / 180° frame shot tilted (GPano PoseRoll / PosePitch), turned so
    its horizon is level, as a viewer would show it, and its XMP without the
    pose it no longer has. Anything else comes back as it was. *stereo* is
    "sbs" for a left | right pair. Where a 180° camera saw nothing, black."""
    span, tilt = _sphere_span(xmp), _tilt(xmp)
    if span is None or tilt is None:
        return frame, xmp
    roll, pitch = tilt
    kind = "equirect" if span == 360 else "hequirect"
    w, h = frame.size
    try:
        with tempfile.TemporaryDirectory() as tmp:
            src, out = Path(tmp) / "in.png", Path(tmp) / "out.png"
            frame.save(src)
            subprocess.run(
                ["ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", str(src), "-vf",
                 f"v360=input={kind}:output={kind}:in_stereo={stereo or '2d'}:out_stereo={stereo or '2d'}"
                 f":roll={-roll:.4f}:pitch={-pitch:.4f}:w={w // 2 if stereo else w}:h={h}:alpha_mask=1", str(out)],
                capture_output=True, timeout=120, check=True, creationflags=_NO_WINDOW,
            )
            with Image.open(out) as img:
                leveled = Image.new("RGB", img.size)
                leveled.paste(img.convert("RGB"), mask=img.convert("RGBA").getchannel("A"))
    except (OSError, subprocess.SubprocessError):
        return frame, xmp
    return leveled, re.sub(rb'\sGPano:Pose(Roll|Pitch)Degrees\s*=\s*"[^"]*"', b"", xmp)


def _replace(src: Path, dest: Path) -> str:
    src.unlink(missing_ok=True)
    return str(dest)


_HEIC_FAILED = "This HEIC photo could not be read. Export it as JPEG and try again."


def _heic_images(src: Path) -> list[dict] | None:
    """Every whole image ffprobe lists in a HEIF: each tile grid, and each stream
    no grid uses (a single-tile image or a thumbnail).

    An image is {"size": (w, h), "tiles": [(stream, x, y)], "crop": (x, y),
    "default": primary or not, "item": HEIF item id or None}. None when
    ffprobe cannot read the file.
    """
    try:
        p = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries",
             "stream=index,id,width,height:stream_disposition=default,dependent:stream_group=type,id"
             ":stream_group_disposition=default:stream_group_stream=index",
             "-show_stream_groups", "-of", "json", str(src)],
            capture_output=True, text=True, timeout=60, creationflags=_NO_WINDOW,
        )
        info = json.loads(p.stdout or "{}")
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    images, used = [], set()
    for group in info.get("stream_groups") or []:
        grid = (group.get("components") or [{}])[0]
        if group.get("type") != "Tile Grid" or not grid.get("width") or not grid.get("height"):
            continue
        # A tile's stream_index counts the group's own streams, not the file's.
        members = [int(m["index"]) for m in group.get("streams") or [] if "index" in m]
        tiles = []
        for t in grid.get("subcomponents") or []:
            k = int(t["stream_index"])
            stream = members[k] if k < len(members) else k
            tiles.append((stream, int(t.get("tile_horizontal_offset", 0)), int(t.get("tile_vertical_offset", 0))))
        used.update(tile[0] for tile in tiles)
        images.append({
            "size": (int(grid["width"]), int(grid["height"])), "tiles": tiles,
            "crop": (int(grid.get("horizontal_offset", 0)), int(grid.get("vertical_offset", 0))),
            "default": bool((group.get("disposition") or {}).get("default")),
            "item": _item_id(group.get("id")),
        })
    grids = bool(images)
    for stream in info.get("streams") or []:
        if stream.get("index") in used or not stream.get("width"):
            continue
        images.append({
            "size": (int(stream["width"]), int(stream["height"])), "tiles": [(int(stream["index"]), 0, 0)],
            "crop": (0, 0), "default": not grids and bool((stream.get("disposition") or {}).get("default")),
            "item": _item_id(stream.get("id")),
        })
    return images


def _item_id(value) -> int | None:
    """A HEIF item id as ffprobe gives it (a grid's group id, a lone image's
    stream id, e.g. "0x2e")."""
    try:
        return int(str(value), 0)
    except ValueError:
        return None


def _heic_primary(images: list[dict]) -> dict | None:
    """The image a viewer shows: the primary one, else the first."""
    if not images:
        return None
    return next((image for image in images if image["default"]), images[0])


def _heic_size(src: Path) -> tuple[int, int] | None:
    """(width, height) the photo is stored at: its tile grid's, else its one image's.

    None when it is stored as tiles this ffmpeg cannot put back together
    (a build without HEIF grid support lists the tiles as separate streams):
    with no grid, more than one image of the primary's size is read that way,
    unless the file names the two as a stereo pair. A smaller thumbnail is fine.
    """
    images = _heic_images(src)
    primary = _heic_primary(images or [])
    if primary is None:
        return None
    same = [image for image in images if image["size"] == primary["size"]]
    grids = any(len(image["tiles"]) > 1 for image in images)
    if not grids and len(same) > 1 and not (len(same) == 2 and _heic_stereo_ids(src)):
        return None
    return primary["size"]


def _boxes(data: bytes, start: int, end: int):
    """(type, payload start, end) of each ISO BMFF box in data[start:end]."""
    at = start
    while at + 8 <= end:
        size, kind, head = int.from_bytes(data[at:at + 4], "big"), data[at + 4:at + 8], 8
        if size == 1:
            size, head = int.from_bytes(data[at + 8:at + 16], "big"), 16
        elif size == 0:
            size = end - at
        if size < head or at + size > end:
            return
        yield kind, at + head, at + size
        at += size


def _heic_stereo_ids(src: Path) -> tuple[int, int, int] | None:
    """(left item, right item, primary item) of a HEIF stereo pair group, else None.

    An Apple spatial photo stores its two eyes as two images and names them
    in a "ster" entity group (grpl box) inside the file's meta box, left eye
    first. The primary may be one eye (Apple's ImageIO) or a separate 2D
    photo (an iPhone camera's spatial photo).
    """
    try:
        data = src.read_bytes()
    except OSError:
        return None
    for kind, body, end in _boxes(data, 0, len(data)):
        if kind != b"meta":
            continue
        primary, pair = None, None
        for child, start, stop in _boxes(data, body + 4, end):  # meta is a full box
            if child == b"pitm":
                wide = data[start] != 0
                primary = int.from_bytes(data[start + 4:start + (8 if wide else 6)], "big")
            elif child == b"grpl":
                for group, at, _stop in _boxes(data, start, stop):
                    count = int.from_bytes(data[at + 8:at + 12], "big") if group == b"ster" else 0
                    if count == 2:
                        pair = (int.from_bytes(data[at + 12:at + 16], "big"), int.from_bytes(data[at + 16:at + 20], "big"))
        return (*pair, primary) if pair and primary is not None else None
    return None


def _heic_image(src: Path, image: dict, work: Path) -> Image.Image:
    """One image of a HEIF, its tiles put together as stored (not rotated)."""
    cmd = ["ffmpeg", "-y", "-hide_banner", "-v", "error", "-noautorotate", "-i", str(src)]
    for n, (stream, _x, _y) in enumerate(image["tiles"]):
        cmd += ["-map", f"0:{stream}", "-frames:v", "1", "-update", "1", str(work / f"tile{n}.png")]
    subprocess.run(cmd, capture_output=True, timeout=120, check=True, creationflags=_NO_WINDOW)
    parts = []
    for n, (_stream, x, y) in enumerate(image["tiles"]):
        with Image.open(work / f"tile{n}.png") as tile:
            parts.append((tile.convert("RGB"), x, y))
    width = max(x + tile.width for tile, x, _y in parts)
    height = max(y + tile.height for tile, _x, y in parts)
    canvas = Image.new("RGB", (width, height))
    for tile, x, y in parts:
        canvas.paste(tile, (x, y))
    cx, cy = image["crop"]
    return canvas.crop((cx, cy, cx + image["size"][0], cy + image["size"][1]))


def _upright(raw: Image.Image, shown: Image.Image) -> int | None:
    """The turn (degrees, counter-clockwise) that makes *raw* look like *shown*,
    the primary as ffmpeg shows it; None when no turn matches."""
    best = None
    for turn in (0, 90, 180, 270):
        turned = raw.rotate(turn, expand=True)
        if turned.size != shown.size:
            continue
        a = turned.resize((64, 64)).convert("L")
        b = shown.resize((64, 64)).convert("L")
        diff = ImageStat.Stat(ImageChops.difference(a, b)).mean[0]
        if best is None or diff < best[1]:
            best = (turn, diff)
    return best[0] if best and best[1] < 12 else None


def _heic_pair(src: Path, shown_path: Path) -> tuple[Image.Image, Image.Image] | None:
    """The (left, right) eyes of an Apple spatial photo, upright, else None.

    The file must name the pair (see _heic_stereo_ids) and hold the other eye
    at the primary's size. Anything unexpected keeps the photo 2D.
    """
    ids = _heic_stereo_ids(src)
    images = _heic_images(src) or []
    primary = _heic_primary(images)
    if not ids or primary is None:
        return None
    if ids[2] not in ids[:2]:
        return _heic_eye_items(src, images, ids[0], ids[1])
    others = [image for image in images if image is not primary and image["size"] == primary["size"]]
    if len(others) != 1:
        return None
    left_id, _right_id, primary_id = ids
    try:
        with tempfile.TemporaryDirectory() as tmp, Image.open(shown_path) as shown_file:
            shown = shown_file.convert("RGB")
            work = Path(tmp)
            (work / "a").mkdir()
            (work / "b").mkdir()
            first = _heic_image(src, primary, work / "a")
            second = _heic_image(src, others[0], work / "b")
            turn = _upright(first, shown)
            if turn is None:
                return None
            first, second = first.rotate(turn, expand=True), second.rotate(turn, expand=True)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return (first, second) if left_id == primary_id else (second, first)


def _heic_eye_items(src: Path, images: list[dict], left_id: int, right_id: int) -> tuple[Image.Image, Image.Image] | None:
    """Eyes stored apart from the primary, each turned as its own item says."""
    by_item = {image.get("item"): image for image in images}
    eyes = [by_item.get(left_id), by_item.get(right_id)]
    if None in eyes or eyes[0]["size"] != eyes[1]["size"]:
        return None
    try:
        with tempfile.TemporaryDirectory() as tmp:
            out = []
            for n, (eye, item) in enumerate(zip(eyes, (left_id, right_id))):
                work = Path(tmp) / str(n)
                work.mkdir()
                out.append(_transformed(_heic_image(src, eye, work), _heic_transforms(src, item)))
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    return out[0], out[1]


def _transformed(image: Image.Image, steps: list[tuple[str, int]]) -> Image.Image:
    for step, value in steps:
        if step == "irot":
            image = image.rotate(value, expand=True)
        else:
            image = ImageOps.mirror(image) if value == 1 else ImageOps.flip(image)
    return image


def _heic_transforms(src: Path, target: int | None = None) -> list[tuple[str, int]]:
    """An image's turns and flips (the primary's unless *target* names one), in
    the order the file lists them: ("irot", degrees counter-clockwise) /
    ("imir", 0 left-right, 1 top-bottom)."""
    try:
        data = src.read_bytes()
    except OSError:
        return []
    for kind, body, end in _boxes(data, 0, len(data)):
        if kind != b"meta":
            continue
        primary, props, assoc = None, [], {}
        for child, start, stop in _boxes(data, body + 4, end):
            if child == b"pitm":
                wide = data[start] != 0
                primary = int.from_bytes(data[start + 4:start + (8 if wide else 6)], "big")
            elif child == b"iprp":
                for part, at, part_end in _boxes(data, start, stop):
                    if part == b"ipco":
                        props = [(prop, data[a:b]) for prop, a, b in _boxes(data, at, part_end)]
                    elif part == b"ipma":
                        version, flags = data[at], int.from_bytes(data[at + 1:at + 4], "big")
                        pos, count = at + 8, int.from_bytes(data[at + 4:at + 8], "big")
                        for _ in range(count):
                            id_size = 2 if version < 1 else 4
                            item = int.from_bytes(data[pos:pos + id_size], "big")
                            pos += id_size
                            n, pos = data[pos], pos + 1
                            size = 2 if flags & 1 else 1
                            mask = 0x7FFF if size == 2 else 0x7F
                            assoc[item] = [int.from_bytes(data[pos + i * size:pos + (i + 1) * size], "big") & mask
                                           for i in range(n)]
                            pos += n * size
        steps = []
        for index in assoc.get(primary if target is None else target, []):
            if 0 < index <= len(props):
                prop, payload = props[index - 1]
                if prop == b"irot" and payload:
                    steps.append(("irot", (payload[0] & 3) * 90))
                elif prop == b"imir" and payload:
                    steps.append(("imir", payload[0] & 1))
        return steps
    return []


def _heic_composed(src: Path, dest: Path) -> bool:
    """Put the primary tile grid together here (an ffmpeg that does not, such
    as 7.1), turned and flipped as stored, and save it to *dest*."""
    images = _heic_images(src) or []
    primary = _heic_primary(images)
    if primary is None or len(primary["tiles"]) < 2:
        return False
    try:
        with tempfile.TemporaryDirectory() as tmp:
            image = _heic_image(src, primary, Path(tmp))
    except (OSError, ValueError, subprocess.SubprocessError):
        return False
    image = _transformed(image, _heic_transforms(src))
    image.save(dest, "JPEG", quality=_JPEG_QUALITY)
    return True


def _heic_to_jpeg(src: Path, dest: Path) -> None:
    # ffmpeg 8 composes the HEIF tile grid and applies the rotation. 7.1
    # gives one tile: the grid is then put together here. Anything else the
    # size check refuses.
    want = _heic_size(src)
    if want is None:
        raise ConvertFailed(_HEIC_FAILED)
    cmd = ["ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", str(src), "-frames:v", "1", "-q:v", "2", str(dest)]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=120, creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as ex:
        raise ConvertFailed(_HEIC_FAILED) from ex
    try:
        with Image.open(dest) as out:
            got = out.size
    except (OSError, ValueError):
        got = None
    # The rotation may swap the sides.
    ok = p.returncode == 0 and got is not None and sorted(got) == sorted(want)
    if not ok and _heic_composed(src, dest):
        with Image.open(dest) as out:
            ok = sorted(out.size) == sorted(want)
    if not ok:
        dest.unlink(missing_ok=True)
        raise ConvertFailed(_HEIC_FAILED)


def _mpo_eyes(img: Image.Image) -> tuple[Image.Image, Image.Image] | None:
    """The two eyes of a stereo MPO (frames 1 and 2), else None.

    Cameras also use MPO for a large preview of the same photo: a second
    frame of another size, or one typed as a thumbnail, is not an eye.
    """
    if getattr(img, "n_frames", 1) < 2:
        return None
    entries = (getattr(img, "mpinfo", None) or {}).get(0xB002) or []
    kind = (entries[1].get("Attribute") or {}).get("MPType", "") if len(entries) > 1 else ""
    if kind and kind != "Undefined" and "Disparity" not in kind:
        return None
    img.seek(0)
    left = ImageOps.exif_transpose(img.convert("RGB"))
    img.seek(1)
    right = ImageOps.exif_transpose(img.convert("RGB"))
    return (left, right) if left.size == right.size else None


def _joined(first: Image.Image, second: Image.Image, layout: str) -> Image.Image:
    w, h = first.size
    out = Image.new("RGB", (2 * w, h) if layout == "sbs" else (w, 2 * h))
    out.paste(first, (0, 0))
    out.paste(second, (w, 0) if layout == "sbs" else (0, h))
    return out


def _far_offset(left: Image.Image, right: Image.Image) -> int | None:
    """How far (px, at full size) the far scene sits further left in the left
    eye than in the right one; None when the bands do not agree.

    Parallel stereo cameras (a Nintendo 3DS, for one) store uncropped eyes
    and crop them on their own screen: the whole right eye can sit 100 px or
    more to the right of the left one. Shown as is, the far scene lies beyond
    infinity and the eyes must turn outwards, which they cannot.
    """
    width = 320
    size = (width, max(3, round(left.height * width / left.width)))

    def detail(eye: Image.Image) -> Image.Image:
        gray = eye.convert("L").resize(size)
        return ImageChops.subtract(gray, gray.filter(ImageFilter.GaussianBlur(3)), scale=1.0, offset=128).filter(
            ImageFilter.GaussianBlur(1))

    a, b = detail(left), detail(right)
    w, h = size
    reach = w * 35 // 100
    shifts = []
    for k in range(3):
        top, bottom = a.crop((0, k * h // 3, w, (k + 1) * h // 3)), b.crop((0, k * h // 3, w, (k + 1) * h // 3))
        bh = top.height
        spread = min(ImageStat.Stat(top).stddev[0], ImageStat.Stat(bottom).stddev[0])
        if spread < 2:
            continue
        diffs = {}
        for shift in range(-reach, reach + 1):
            if shift >= 0:
                pair = top.crop((shift, 0, w, bh)), bottom.crop((0, 0, w - shift, bh))
            else:
                pair = top.crop((0, 0, w + shift, bh)), bottom.crop((-shift, 0, w, bh))
            diffs[shift] = ImageStat.Stat(ImageChops.difference(*pair)).mean[0]
        best = min(diffs, key=diffs.get)
        # 1 - diff / the diff of two unrelated patches of this spread.
        if 1 - diffs[best] / (1.128 * spread) >= 0.3:
            shifts.append(best)
    # Two bands or more, agreeing: left x = right x + shift, and the far
    # scene has the smallest shift.
    if len(shifts) < 2 or max(shifts) - min(shifts) > w * 5 // 100:
        return None
    return round(-min(shifts) * left.width / width)


def _aligned(left: Image.Image, right: Image.Image) -> tuple[Image.Image, Image.Image]:
    """The eyes cropped so the far scene sits 1% of the width behind the
    screen, when it would otherwise sit more than 3% behind it.

    1-1.5% is ordinary depth (2D-to-3D tools put the background there); a
    3DS photo stores about 16%, which no one can fuse.
    """
    offset = _far_offset(left, right)
    w, h = left.size
    if offset is None or offset <= w * 3 // 100 or offset >= w // 2:
        return left, right
    crop = offset - w // 100
    return left.crop((0, 0, w - crop, h)), right.crop((crop, 0, w, h))


def _jps_sane(fields: tuple[int, int, int]) -> bool:
    return fields[0] in (0, 1) and fields[1] in (1, 2, 3, 4)


def _jps_descriptor(path: Path) -> tuple[str, bool]:
    """(layout, left eye first) from a JPS APP3 descriptor; default cross-eyed SBS.

    The descriptor follows the "_JPSJPS_" marker and a 2-byte length: a
    big-endian 32-bit value whose bytes, low to high, are the media type
    (1 stereo), layout (2 side by side, 3 over / under), flags (4: left eye
    first) and separation. Written the other way round by some tools, it is
    read that way when only that reading makes sense. Not yet checked
    against a camera's own file.
    """
    head = path.read_bytes()[:65536]
    at = head.find(b"_JPSJPS_")
    if at < 0 or at + 14 > len(head):
        return "sbs", False
    word = head[at + 10:at + 14]
    big = (word[3], word[2], word[1])  # type, layout, flags
    little = (word[0], word[1], word[2])
    _type, layout_byte, flags = big if _jps_sane(big) or not _jps_sane(little) else little
    return ("tb" if layout_byte == 3 else "sbs"), bool(flags & 0x04)


def _jps_eyes(path: Path) -> tuple[Image.Image, str]:
    layout, left_first = _jps_descriptor(path)
    with Image.open(path) as img:
        frame = img.convert("RGB")
    w, h = frame.size
    if layout == "sbs":
        a, b = frame.crop((0, 0, w // 2, h)), frame.crop((w // 2, 0, 2 * (w // 2), h))
    else:
        a, b = frame.crop((0, 0, w, h // 2)), frame.crop((0, h // 2, w, 2 * (h // 2)))
    left, right = (a, b) if left_first else (b, a)
    return _joined(left, right, layout), layout


def convert_still(path: str | Path) -> tuple[str, str | None]:
    """Turn a staged HEIC / MPO / JPS / Google VR photo, or a tilted 360° /
    180° JPEG, into a JPEG beside it; an Insta360 .insp (a JPEG) is renamed.

    Returns (jpeg path, stereo layout or None). The original is removed.
    """
    src = Path(path)
    dest = src.with_suffix(".jpg")
    ext = _ext(src)
    if ext in ("jpg", "jpeg") and _vr_photo_right(src) is None:
        dest = src.with_name(f"{src.stem}-level.jpg")
        try:
            _level_pano(src, dest)
        except (OSError, ValueError) as ex:
            dest.unlink(missing_ok=True)
            raise ConvertFailed("This 360° photo could not be read.") from ex
        return _replace(src, dest), None
    if ext in ("jpg", "jpeg"):
        dest = src.with_name(f"{src.stem}-3d.jpg")
        try:
            _vr_photo(src, dest)
        except (OSError, ValueError) as ex:
            dest.unlink(missing_ok=True)
            raise ConvertFailed("This VR photo could not be read.") from ex
        return _replace(src, dest), "sbs"
    if ext == "insp":
        try:
            with Image.open(src) as img:
                if img.format != "JPEG":
                    raise ValueError(img.format)
        except (OSError, ValueError) as ex:
            raise ConvertFailed("This .insp photo could not be read.") from ex
        shutil.copyfile(src, dest)
        return _replace(src, dest), None
    if ext in ("heic", "heif"):
        _heic_to_jpeg(src, dest)
        # An Apple spatial photo: both eyes, left | right, like a stereo MPO.
        eyes = _heic_pair(src, dest)
        if eyes:
            _joined(*eyes, "sbs").save(dest, "JPEG", quality=_JPEG_QUALITY)
            return _replace(src, dest), "sbs"
        return _replace(src, dest), None
    try:
        if ext == "mpo":
            with Image.open(src) as img:
                eyes = _mpo_eyes(img)
                if eyes:
                    frame, layout = _joined(*_aligned(*eyes), "sbs"), "sbs"
                else:
                    img.seek(0)
                    frame, layout = ImageOps.exif_transpose(img.convert("RGB")), None
        else:
            frame, layout = _jps_eyes(src)
        frame.save(dest, "JPEG", quality=_JPEG_QUALITY)
    except (OSError, ValueError, EOFError) as ex:
        dest.unlink(missing_ok=True)
        raise ConvertFailed(f"This .{ext} photo could not be read.") from ex
    return _replace(src, dest), layout


def _video_tracks(src: Path) -> list[tuple[str, str, str]]:
    """(codec, width, height) of each video track, as ffprobe reads them."""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_name,width,height",
         "-of", "csv=p=0", str(src)],
        capture_output=True, text=True, timeout=60, creationflags=_NO_WINDOW,
    ).stdout
    return [tuple(line.split(",")[:3]) for line in out.splitlines() if line.count(",") >= 2]


def convert_video(path: str | Path) -> str:
    """Turn a staged MKV / WMV / Insta360 .insv into an MP4 beside it; the
    original is removed. Only the first video track is kept, except an .insv
    that stores each lens as its own track (two tracks of one size): the two
    are joined side by side, first track left, into one frame of two
    circles, as a back-to-back 360° file holds them (each track's rotation
    applied). Unproven on a real camera's file.

    Video the player can show is copied (HEVC tagged hvc1 so Apple and Quest
    players accept it); any other (VC-1, WMV, MPEG-2...) is re-encoded to
    H.264. The first audio track becomes AAC, which every browser plays.
    """
    src = Path(path)
    dest = src.with_suffix(".mp4")
    failed = f"This {_ext(src).upper()} could not be read. Export it as MP4 and try again."
    tracks = _video_tracks(src)
    codec = tracks[0][0] if tracks else ""
    encode = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"]
    if _ext(src) == "insv" and len(tracks) == 2 and tracks[0][1:] == tracks[1][1:]:
        video = ["-filter_complex", "[0:v:0][0:v:1]hstack[v]", "-map", "[v]", *encode]
    elif codec in _PLAYABLE_CODECS:
        video = ["-map", "0:v:0", "-c:v", "copy", *(["-tag:v", "hvc1"] if codec == "hevc" else [])]
    else:
        video = ["-map", "0:v:0", *encode]
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", str(src),
        *video, "-map", "0:a:0?",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(dest),
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=3600, creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as ex:
        dest.unlink(missing_ok=True)
        raise ConvertFailed(failed) from ex
    if p.returncode != 0 or not dest.is_file() or dest.stat().st_size == 0:
        dest.unlink(missing_ok=True)
        raise ConvertFailed(failed)
    # An .insv's gravity reading levels its 360° conversion.
    insta360.copy_trailer(src, dest)
    return _replace(src, dest)


# An Insta360 recording kept as one file per lens: <name>_00_<n>.insv and
# <name>_10_<n>.insv.
LENS_FILE = re.compile(r"^(?P<name>.+)_(?P<lens>00|10)_(?P<n>\d+)\.insv$", re.IGNORECASE)
_PAIR_FAILED = "These two .insv files could not be joined. Upload both lens files of one recording (_00_ and _10_)."


def join_lens_pair(first: str | Path, second: str | Path, names: tuple[str, str]) -> str:
    """Join the two lens files of one Insta360 recording (*names*: their
    uploaded names, ``_00_`` and ``_10_``) side by side, the ``_00_`` lens
    left, into one MP4 of two circles beside the first, as a back-to-back
    360° file holds them. It ends with the shorter file (a real pair can
    differ by a frame); sound comes from the ``_00_`` file, as does the
    camera's trailer. Both originals are removed."""
    matches = [LENS_FILE.match(name or "") for name in names]
    if not all(matches) or {m["lens"] for m in matches} != {"00", "10"} or len({(m["name"].lower(), m["n"]) for m in matches}) != 1:
        raise ConvertFailed(_PAIR_FAILED)
    lens00, lens10 = (Path(first), Path(second)) if matches[0]["lens"] == "00" else (Path(second), Path(first))
    sizes = [_video_tracks(path)[:1] for path in (lens00, lens10)]
    if not sizes[0] or sizes[0] != sizes[1] or sizes[0][0][1] != sizes[0][0][2]:
        raise ConvertFailed(_PAIR_FAILED)
    dest = lens00.with_name(f"{lens00.stem}-360.mp4")
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", str(lens00), "-i", str(lens10),
        "-filter_complex", "[0:v:0][1:v:0]hstack=shortest=1[v]", "-map", "[v]", "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", str(dest),
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=3600, creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as ex:
        dest.unlink(missing_ok=True)
        raise ConvertFailed(_PAIR_FAILED) from ex
    if p.returncode != 0 or not dest.is_file() or dest.stat().st_size == 0:
        dest.unlink(missing_ok=True)
        raise ConvertFailed(_PAIR_FAILED)
    insta360.copy_trailer(lens00, dest)
    lens10.unlink(missing_ok=True)
    return _replace(lens00, dest)


_REENCODE_FAILED = "This video could not be converted. Export it as a left-eye-first, equirectangular MP4 and try again."


def _reencode(src: Path, video_filter: str) -> str:
    """Re-encode *src* through *video_filter* into an MP4 beside it; the original is removed."""
    dest = src.with_name(src.stem + "-fixed.mp4")
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", str(src),
        "-filter_complex", f"[0:v:0]{video_filter}[v]", "-map", "[v]", "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-map_metadata", "-1", "-movflags", "+faststart", str(dest),
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=3600, creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as ex:
        dest.unlink(missing_ok=True)
        raise ConvertFailed(_REENCODE_FAILED) from ex
    if p.returncode != 0 or not dest.is_file() or dest.stat().st_size == 0:
        dest.unlink(missing_ok=True)
        raise ConvertFailed(_REENCODE_FAILED)
    return _replace(src, dest)


def _swap_filter(layout: str) -> str:
    """Right eye first to left eye first: the two halves trade places."""
    if layout == "sbs":
        return "split[a][b];[a]crop=iw/2:ih:iw/2:0[l];[b]crop=iw/2:ih:0:0[r];[l][r]hstack"
    return "split[a][b];[a]crop=iw:ih/2:0:ih/2[l];[b]crop=iw:ih/2:0:0[r];[l][r]vstack"


def _cubemap_filter(height: int, layout: str | None) -> str:
    """YouTube's 3x2 equi-angular cubemap to an equirectangular frame.

    Each eye's cubemap is two faces tall; its panorama is that tall and
    twice as wide. A stereo pair keeps its layout.
    """
    eye_h = height // 2 if layout == "tb" else height
    eye_h -= eye_h % 2
    w, h = 2 * eye_h * (2 if layout == "sbs" else 1), eye_h * (2 if layout == "tb" else 1)
    stereo = layout or "2d"
    return f"v360=input=eac:output=e:in_stereo={stereo}:out_stereo={stereo}:w={w}:h={h}"


def pixel_aspect(path: str | Path) -> Fraction:
    """The pixel (sample) aspect ratio of the first video stream; 1 when the
    pixels are square or ffprobe cannot tell."""
    try:
        sar = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=sample_aspect_ratio",
             "-of", "csv=p=0", str(path)],
            capture_output=True, text=True, timeout=60, creationflags=_NO_WINDOW,
        ).stdout.strip()
        num, den = (int(n) for n in sar.split(":"))
        return Fraction(num, den) if num > 0 and den > 0 else Fraction(1)
    except (OSError, subprocess.SubprocessError, ValueError):
        return Fraction(1)


def _square_filter(sar: Fraction) -> str:
    """Non-square pixels (DV / HDV camcorders) to square ones at the shape
    they are shown: wide pixels widen the frame, tall ones heighten it."""
    if sar > 1:
        return f"scale=round(iw*{sar.numerator}/{sar.denominator}/2)*2:ih,setsar=1"
    return f"scale=iw:round(ih*{sar.denominator}/{sar.numerator}/2)*2,setsar=1"


def fix_video(path: str | Path, meta: dict, height: int) -> tuple[str, dict]:
    """Re-encode a staged video the player cannot show as it is.

    *meta* is ``probe_metadata`` of the file as uploaded. Returns (path,
    meta): a swapped file now declares its layout left eye first, a cubemap
    one is an equirectangular 360, and a file of non-square pixels is stored
    at the shape it is shown. Other files come back untouched.
    """
    src = Path(path)
    sar = pixel_aspect(src)
    square = [_square_filter(sar)] if sar != 1 else []
    if sar < 1:
        height = round(height / sar / 2) * 2
    if meta.get("cubemap"):
        layout = meta.get("swapped") or meta.get("layout")
        filters = square + ([_swap_filter(layout)] if meta.get("swapped") else [])
        out = _reencode(src, ",".join(filters + [_cubemap_filter(height, layout)]))
        return out, {**meta, "layout": layout, "inverted": False, "swapped": None, "cubemap": False, "projection": "equirect360"}
    if meta.get("swapped"):
        out = _reencode(src, ",".join(square + [_swap_filter(meta["swapped"])]))
        return out, {**meta, "layout": meta["swapped"], "inverted": False, "swapped": None}
    if square:
        return _reencode(src, square[0]), meta
    return str(src), meta


def stereo_verdict(layout: str) -> dict:
    """The stage response's stereo block for a file whose type names its eyes."""
    return {"candidate": layout, "detected": True, "method": "metadata", "score": None}

