"""Uploads the browser cannot show, turned at stage time into files it can.

HEIC / HEIF photos and MPO / JPS stereo photos become a JPEG; an MKV video
becomes an MP4 (stream copy, audio to AAC). The rest of the pipeline only
ever sees the converted file. MPO and JPS hold two eyes: they come out as a
left | right (or top / bottom) frame and say which layout they hold.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageOps

STILL_EXTS = {"heic", "heif", "mpo", "jps"}
VIDEO_EXTS = {"mkv"}

_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0
_JPEG_QUALITY = 95


class ConvertFailed(ValueError):
    """The upload could not be read; the message is shown to the uploader."""


def _ext(path: str | Path) -> str:
    return Path(path).suffix.lstrip(".").lower()


def needs_convert(path: str | Path) -> bool:
    return _ext(path) in STILL_EXTS | VIDEO_EXTS


def _replace(src: Path, dest: Path) -> str:
    src.unlink(missing_ok=True)
    return str(dest)


_HEIC_FAILED = "This HEIC photo could not be read. Export it as JPEG and try again."


def _heic_size(src: Path) -> tuple[int, int] | None:
    """(width, height) the photo is stored at: its tile grid's, else its one image's.

    None when it is stored as tiles this ffmpeg cannot put back together
    (a build without HEIF grid support lists the tiles as separate streams).
    """
    try:
        p = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "stream=width,height:stream_group=type",
             "-show_stream_groups", "-of", "json", str(src)],
            capture_output=True, text=True, timeout=60, creationflags=_NO_WINDOW,
        )
        info = json.loads(p.stdout or "{}")
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    for group in info.get("stream_groups") or []:
        grid = (group.get("components") or [{}])[0]
        if group.get("type") == "Tile Grid" and grid.get("width") and grid.get("height"):
            return int(grid["width"]), int(grid["height"])
    streams = [s for s in info.get("streams") or [] if s.get("width")]
    return (int(streams[0]["width"]), int(streams[0]["height"])) if len(streams) == 1 else None


def _heic_to_jpeg(src: Path, dest: Path) -> None:
    # ffmpeg 7.1+ composes the HEIF tile grid and applies the rotation. An
    # older one would give a single tile: the size check refuses that.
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
    if p.returncode != 0 or got is None or sorted(got) != sorted(want):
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
    """Turn a staged HEIC / MPO / JPS into a JPEG beside it.

    Returns (jpeg path, stereo layout or None). The original is removed.
    """
    src = Path(path)
    dest = src.with_suffix(".jpg")
    ext = _ext(src)
    if ext in ("heic", "heif"):
        _heic_to_jpeg(src, dest)
        return _replace(src, dest), None
    try:
        if ext == "mpo":
            with Image.open(src) as img:
                eyes = _mpo_eyes(img)
                if eyes:
                    frame, layout = _joined(*eyes, "sbs"), "sbs"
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


def convert_video(path: str | Path) -> str:
    """Remux a staged MKV into an MP4 beside it; the original is removed.

    Video is copied (HEVC tagged hvc1 so Apple and Quest players accept it);
    the first audio track becomes AAC, which every browser plays.
    """
    src = Path(path)
    dest = src.with_suffix(".mp4")
    codec = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0", str(src)],
        capture_output=True, text=True, timeout=60, creationflags=_NO_WINDOW,
    ).stdout.strip()
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", str(src),
        "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "copy", *(["-tag:v", "hvc1"] if codec == "hevc" else []),
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(dest),
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=1800, creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError) as ex:
        dest.unlink(missing_ok=True)
        raise ConvertFailed("This MKV could not be read. Export it as MP4 and try again.") from ex
    if p.returncode != 0 or not dest.is_file() or dest.stat().st_size == 0:
        dest.unlink(missing_ok=True)
        raise ConvertFailed("This MKV could not be read. Export it as MP4 and try again.")
    return _replace(src, dest)


def stereo_verdict(layout: str) -> dict:
    """The stage response's stereo block for a file whose type names its eyes."""
    return {"candidate": layout, "detected": True, "method": "metadata", "score": None}

