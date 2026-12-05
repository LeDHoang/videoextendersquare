"""Server-side media helpers.

Plain equivalents of the ui/media utilities with NO Streamlit dependency —
the FastAPI layer must stay usable without the Streamlit fallback installed.
"""

import functools
import json
import logging
import os
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path

from pipeline.utils import ASPECT_TOLERANCE, budget_size, eye_aspect
from server import media_store
from server.settings import env_int

logger = logging.getLogger(__name__)

_NO_WINDOW = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

IMAGE_EXTS = {"png", "jpg", "jpeg", "webp"}
VIDEO_EXTS = {"mp4", "mov", "avi", "webm"}

_MB = 1024 * 1024
# Defaults; the routers read SX_MAX_{IMAGE,VIDEO}_UPLOAD_MB through these
# helpers. Production sets the video cap to 95 MB (Cloudflare free-plan
# request bodies stop at 100 MB).
MAX_IMAGE_UPLOAD_BYTES = 50 * _MB
MAX_VIDEO_UPLOAD_BYTES = 500 * _MB
# Ceiling on all staged uploads together (SX_STAGED_BYTES_MAX), so a burst of
# uploads cannot fill the disk the jobs write to.
STAGED_BYTES_MAX = 4 * 1024 * _MB

# Stereoscopic posts (see docs/stereo-3d-reels.md). The original stereo file
# is the VR source; <stem>-mono.<ext> holds the left eye for 2D surfaces.
STEREO_LAYOUTS = ("mono", "sbs", "tb")
MONO_SUFFIX = "-mono"
# A 2D post's spatial version (colour | nearness grey, layout "sbsd") for VR.
DEPTH_SUFFIX = "-depth"
# Long side of the H.264 stereo proxy: 2048 px per eye, inside the Quest
# H.264 decoder limits.
STEREO_PROXY_LONG_SIDE = 4096
# Pixel budgets: a budget names the side of a square with the same pixel
# count, so a square keeps its size and other shapes keep their aspect.
# The mono web preview and left-eye 2D video renditions: 2160² pixels.
MONO_VIDEO_MAX_SIDE = 2160
# VR rendition (<stem>-2k.mp4): 2048² pixels per eye, HEVC, for slow links in
# VR (docs/vr-playback-review.md). Mono ~8 Mbps; stereo ~14 Mbps.
VR2K_SUFFIX = "-2k.mp4"
VR2K_EYE_SIDE = 2048
# Left-eye 2D stills keep up to the square master's pixel count (3840²).
MONO_IMAGE_MAX_SIDE = 3840
# Explore tile videos and posters: short side 720, long side at most 16/9 of it.
TILE_LONG_PER_SHORT = 16 / 9
# WebP renditions of an image post, per stored image: name -> (sibling
# suffix, max long side, max short side). Never upscaled. "tile" is the
# Explore tile (preview/poster URL), "2d" the 2D player (a 1080p box either
# way round), "vr" the VR bitmap (2048 px on the short side, as the master).
# The "vr" file is only written when it would be larger than the "2d" one.
IMAGE_RENDITIONS = {
    "tile": ("-tile.webp", 1280, 720),
    "2d": ("-2d.webp", 1920, 1080),
    "vr": ("-vr.webp", 4096, 2048),
}
IMAGE_RENDITION_QUALITY = 80
# Published uploads and their derived siblings live here (see media_store).
OUTPUT_UPLOADS = Path("output") / "uploads"


class UploadRejected(Exception):
    """Raised when a staged upload fails an extension or size check."""


class StagingFull(Exception):
    """Raised when staging would exceed the shared staged-bytes ceiling."""


def max_image_upload_bytes() -> int:
    return env_int("SX_MAX_IMAGE_UPLOAD_MB", MAX_IMAGE_UPLOAD_BYTES // _MB, minimum=1) * _MB


def max_video_upload_bytes() -> int:
    return env_int("SX_MAX_VIDEO_UPLOAD_MB", MAX_VIDEO_UPLOAD_BYTES // _MB, minimum=1) * _MB


def staged_bytes_max() -> int:
    return env_int("SX_STAGED_BYTES_MAX", STAGED_BYTES_MAX, minimum=1)


def staged_bytes(directory: Path | None = None) -> int:
    """Bytes currently held in the staging dir, uploads still arriving in parts included."""
    total = 0
    directory = directory or staging_dir()
    for entry in [*directory.iterdir(), *((directory / "parts").glob("*"))]:
        try:
            if entry.is_file():
                total += entry.stat().st_size
        except OSError:
            continue
    return total


def staging_dir() -> Path:
    d = Path(tempfile.gettempdir()) / "square_extender_api" / "uploads"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _safe_ext(filename: str, allowed_exts: set[str]) -> str:
    # Path(...).suffix only ever returns the last dotted segment, so a
    # filename crafted with path separators or multiple dots can't smuggle
    # anything but a single lowercase extension into the staged filename.
    ext = Path(filename or "").suffix.lstrip(".").lower()
    if ext not in allowed_exts:
        raise UploadRejected(f"Unsupported file extension: {ext or '(none)'}")
    return ext


def stage_upload_stream(
    filename: str,
    fileobj,
    allowed_exts: set[str],
    max_bytes: int,
    chunk_size: int = 1 << 20,
) -> tuple[str, int]:
    """Stream *fileobj* to a new staged file in chunks.

    Never buffers the whole upload in memory, enforces an extension
    allowlist up front, and aborts (deleting the partial file) as soon as
    *max_bytes* is exceeded rather than after the whole body has arrived.
    Raises StagingFull when this file would push the staging dir past the
    shared ceiling.
    """
    ext = _safe_ext(filename, allowed_exts)
    directory = staging_dir()
    ceiling = staged_bytes_max()
    already = staged_bytes(directory)
    if already >= ceiling:
        raise StagingFull("Upload storage is full. Try again later.")
    dest = directory / f"{uuid.uuid4().hex[:10]}.{ext}"
    total = 0
    try:
        with open(dest, "wb") as out:
            while True:
                chunk = fileobj.read(chunk_size)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise UploadRejected(
                        f"File exceeds the {max_bytes // _MB}MB upload limit"
                    )
                if already + total > ceiling:
                    raise StagingFull("Upload storage is full. Try again later.")
                out.write(chunk)
    except Exception:
        dest.unlink(missing_ok=True)
        raise
    return str(dest), total


def human_bytes(n: int | None) -> str:
    if not n:
        return "—"
    step = 1024.0
    for unit in ("B", "KB", "MB", "GB"):
        if n < step or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= step
    return f"{n:.1f} GB"


# (path, mtime, size) -> codec name. Keyed on mtime/size so a replaced file
# at the same path (e.g. a re-rendered output) naturally invalidates the
# entry instead of serving a stale codec.
_codec_cache: dict[tuple[str, float, int], str] = {}


def get_video_codec(src: str) -> str:
    """Return the video stream codec name (e.g. 'hevc', 'h264') via ffprobe.

    Cached per (path, mtime, size) — /api/reels probes every video's codec on
    every request (twice, for master + preview), and ffprobe is a subprocess
    spawn each time, so an unbounded probe storm on every page load.
    """
    try:
        stat = os.stat(src)
        key = (src, stat.st_mtime, stat.st_size)
    except OSError:
        key = None

    if key is not None and key in _codec_cache:
        return _codec_cache[key]

    cmd = [
        "ffprobe", "-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=codec_name", "-of", "csv=p=0", src,
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=5,
                           creationflags=_NO_WINDOW)
        # A rotated stream's side data adds trailing CSV fields ("h264,").
        codec = p.stdout.strip().split(",")[0].strip().lower()
    except Exception:
        codec = "unknown"

    if key is not None:
        _codec_cache[key] = codec
    return codec


def probe_media_info(src: str) -> dict | None:
    """Read duration and pixel size of a media file with one ffprobe call.

    Returns {"duration_ms", "width", "height"} (each None when unknown), or
    None when the file cannot be probed at all. Width/height are the size as
    shown: a video's display-matrix rotation and a still's EXIF orientation
    are applied, matching the frames ffmpeg decodes and the stereo layout
    a viewer sees (missing file, no ffprobe,
    unreadable media). Duration is only meaningful for video; the caller
    decides whether to keep it.
    """
    from pipeline.utils import display_size, exif_quarter_turn, stream_rotation

    cmd = [
        "ffprobe", "-v", "error", "-select_streams", "v:0",
        "-show_streams", "-show_entries", "format=duration",
        "-of", "json", src,
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=15,
                           creationflags=_NO_WINDOW)
        if p.returncode != 0:
            return None
        data = json.loads(p.stdout or "{}")
    except (OSError, subprocess.SubprocessError, ValueError):
        return None

    streams = data.get("streams") or []
    stream = streams[0] if streams else {}

    def positive_int(value) -> int | None:
        try:
            number = int(value)
        except (TypeError, ValueError):
            return None
        return number if number > 0 else None

    duration_ms = None
    for raw in (stream.get("duration"), (data.get("format") or {}).get("duration")):
        try:
            seconds = float(raw)
        except (TypeError, ValueError):
            continue
        if seconds > 0:
            duration_ms = int(round(seconds * 1000))
            break
    if not streams and duration_ms is None:
        return None
    width, height = positive_int(stream.get("width")), positive_int(stream.get("height"))
    if Path(src).suffix.lstrip(".").lower() in IMAGE_EXTS:
        try:
            from PIL import Image

            with Image.open(src) as img:
                turned = exif_quarter_turn(img)
        except (OSError, ValueError):
            turned = False
        if turned:
            width, height = height, width
    else:
        width, height = display_size(width, height, stream_rotation(stream))
    return {
        "duration_ms": duration_ms,
        "width": width,
        "height": height,
    }


def _moov_after_mdat(path: Path) -> bool:
    """True when an MP4/MOV stores its index (moov) after the media data."""
    try:
        with open(path, "rb") as f:
            while True:
                head = f.read(8)
                if len(head) < 8:
                    return False
                size, kind = int.from_bytes(head[:4], "big"), head[4:8]
                if kind == b"moov":
                    return False
                if kind == b"mdat":
                    return True
                if size == 1:
                    size = int.from_bytes(f.read(8), "big") - 8
                elif size < 8:
                    return False
                f.seek(size - 8, 1)
    except OSError:
        return False


def make_faststart(path: str | Path, ext: str) -> None:
    """Move an MP4/MOV's index to the front so playback starts without
    fetching the file's tail first. A stream copy: no frame is re-encoded.
    Best effort; the file is left as it was when the remux fails."""
    fmt = {"mp4": "mp4", "m4v": "mp4", "mov": "mov"}.get(ext.lower())
    path = Path(path)
    if not fmt or not _moov_after_mdat(path):
        return
    out = path.with_name(path.name + ".faststart")
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", str(path),
        "-map", "0", "-map_metadata", "0", "-c", "copy",
        "-movflags", "+faststart", "-f", fmt, str(out),
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=300, creationflags=_NO_WINDOW)
        if p.returncode == 0 and out.stat().st_size > 0:
            os.replace(out, path)
    except (OSError, subprocess.SubprocessError):
        pass
    finally:
        out.unlink(missing_ok=True)


# A silent AAC track for video-only files. In an immersive WebXR session the
# Quest browser keeps the clock of a video-only file running past its buffered
# data (no "waiting", frames trickle in as they download); with an audio track
# it stalls and resumes like any other video. Silence costs ~1 KB/s.
SILENT_AUDIO_INPUT = ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]


def _silent_audio_args(src: str) -> tuple[list[str], list[str]]:
    """(extra input, stream maps) that give an encode of *src* a silent track when it has no audio.

    Nothing changes when *src* has audio, or when ffprobe cannot tell.
    """
    if _audio_state(src) is not False:
        return [], []
    return SILENT_AUDIO_INPUT, ["-map", "0:v:0", "-map", "1:a", "-shortest"]


def add_silent_audio(path: str | Path, ext: str) -> bool:
    """Give an MP4/MOV with no audio stream a silent AAC track, in place.

    A stream copy: no frame is re-encoded. The file keeps its mtime, so the
    siblings built from it stay fresh. Best effort; True when a track was
    added, False when the file was left as it was (has audio, unreadable,
    not MP4/MOV, or the remux failed).
    """
    fmt = {"mp4": "mp4", "m4v": "mp4", "mov": "mov"}.get(ext.lower())
    path = Path(path)
    if not fmt or _audio_state(str(path)) is not False:
        return False
    out = path.with_name(path.name + ".audio")
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error", "-i", str(path), *SILENT_AUDIO_INPUT,
        "-map", "0", "-map", "1:a", "-map_metadata", "0", "-c", "copy", "-c:a", "aac", "-b:a", "32k",
        "-shortest", "-movflags", "+faststart", "-f", fmt, str(out),
    ]
    try:
        stat = path.stat()
        p = subprocess.run(cmd, capture_output=True, timeout=300, creationflags=_NO_WINDOW)
        if p.returncode != 0 or out.stat().st_size == 0:
            return False
        os.utime(out, (stat.st_atime, stat.st_mtime))
        os.replace(out, path)
        return True
    except (OSError, subprocess.SubprocessError):
        return False
    finally:
        out.unlink(missing_ok=True)


def video_codec(src: str, files: dict | None = None) -> str:
    """Codec of *src*: from a post's media record when given, else ffprobe."""
    if files is not None:
        return (files.get(media_store.rel_path(src)) or {}).get("codec") or "unknown"
    return get_video_codec(src)


def has_web_preview(src: str, files: dict | None = None) -> bool:
    if video_codec(src, files) in {"h264", "avc1"}:
        return True
    return has_media_file(Path(src).with_name(Path(src).stem + "-preview.mp4"), files)


def make_web_preview(src: str, height: int | None = 3840, stereo: str | None = None) -> str | None:
    """Transcode an H.264 proxy for in-browser playback (mirrors ui/media).

    With a stereo layout ("sbs" / "tb") the proxy keeps the full stereo frame
    and caps its long side at STEREO_PROXY_LONG_SIDE (2048 px per eye); an
    H.264 source larger than that also gets a proxy, since Quest cannot
    decode H.264 past ~4096 px.
    """
    stereo = stereo if stereo in ("sbs", "tb") else None
    if get_video_codec(src) in {"h264", "avc1"}:
        if not stereo:
            return src
        info = probe_media_info(src) or {}
        if max(info.get("width") or 0, info.get("height") or 0) <= STEREO_PROXY_LONG_SIDE:
            return src

    dest = Path(src).with_name(Path(src).stem + "-preview.mp4")
    if dest.exists() and dest.stat().st_size > 0:
        if not stereo:
            return str(dest)
        # A proxy cached before the stereo cap existed may be too large.
        cached = probe_media_info(str(dest)) or {}
        if max(cached.get("width") or 0, cached.get("height") or 0) <= STEREO_PROXY_LONG_SIDE:
            return str(dest)

    if stereo == "sbs":
        vf_args = ["-vf", f"scale='2*trunc(min(iw,{STEREO_PROXY_LONG_SIDE})/2)':-2"]
    elif stereo == "tb":
        vf_args = ["-vf", f"scale=-2:'2*trunc(min(ih,{STEREO_PROXY_LONG_SIDE})/2)'"]
    else:
        # *height* is the side of the pixel budget, capped at 2160²; never upscaled.
        side = min(height or MONO_VIDEO_MAX_SIDE, MONO_VIDEO_MAX_SIDE)
        info = probe_media_info(src) or {}
        if side <= 0:
            vf_args = []
        elif info.get("width") and info.get("height"):
            w, h = budget_size(info["width"], info["height"], side * side)
            vf_args = ["-vf", f"scale={w}:{h},setsar=1"]
        else:
            vf_args = ["-vf", f"scale=-2:{side}"]
    # Capped CRF: a 2160² mono proxy peaks at 12 Mbps; a stereo proxy (up to
    # 2048 px per eye, ~1.8x the pixels) at 20 Mbps.
    rate_args = ["-maxrate", "20M", "-bufsize", "40M"] if stereo else ["-maxrate", "12M", "-bufsize", "24M"]

    # Hidden temp file + rename: stereo_paths serves any non-empty proxy, and
    # stereo proxies are built in the background after publish.
    part = _part_path(dest)
    audio_in, audio_maps = _silent_audio_args(src)
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error",
        "-i", src, *audio_in,
        *vf_args, *audio_maps,
        "-c:v", "libx264", "-crf", "20", "-preset", "superfast", *rate_args,
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        "-c:a", "aac", "-b:a", "192k",
        "-f", "mp4", str(part),
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=300,
                           creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        part.unlink(missing_ok=True)
        return None
    if p.returncode != 0 or not part.exists() or part.stat().st_size == 0:
        part.unlink(missing_ok=True)
        return None
    return _commit_part(part, dest)


def vr2k_path(src: str) -> Path:
    return Path(src).with_name(Path(src).stem + VR2K_SUFFIX)


def vr2k_shrinks(width: int | None, height: int | None, stereo: str | None = None) -> bool:
    """True when the VR rendition of a width x height video would be smaller than it.

    A source already within VR2K_EYE_SIDE² pixels per eye would only be
    re-encoded at its own size, so it gets no rendition. An unknown size
    counts as larger.
    """
    if not width or not height:
        return True
    eyes = 2 if stereo in ("sbs", "tb") else 1
    return width * height > eyes * VR2K_EYE_SIDE * VR2K_EYE_SIDE


def vr2k_size(width: int, height: int, stereo: str | None = None) -> tuple[int, int]:
    """Frame size of the VR rendition: each eye within VR2K_EYE_SIDE² pixels, even."""
    budget = VR2K_EYE_SIDE * VR2K_EYE_SIDE
    if stereo == "sbs":
        w, h = budget_size(width // 2, height, budget)
        return 2 * w, h
    if stereo == "tb":
        w, h = budget_size(width, height // 2, budget)
        return w, 2 * h
    return budget_size(width, height, budget)


def make_vr2k_rendition(src: str, stereo: str | None = None) -> str | None:
    """Write the VR rendition of a video: HEVC (hvc1), faststart, 2048 px per eye.

    Mono: at most VR2K_EYE_SIDE² pixels, ~8 Mbps peak. Stereo ("sbs" /
    "tb"): the full frame, VR2K_EYE_SIDE² pixels per eye, ~14 Mbps peak. The player
    picks it over the master when the link is measured under 35 Mbps, in VR
    and in 2D (mono only).
    """
    stereo = stereo if stereo in ("sbs", "tb") else None
    dest = vr2k_path(src)
    try:
        if dest.exists() and dest.stat().st_size > 0 and _sibling_is_fresh(dest, src):
            return str(dest)
    except OSError:
        return None
    info = probe_media_info(src) or {}
    if info.get("width") and info.get("height"):
        w, h = vr2k_size(info["width"], info["height"], stereo)
        vf = f"scale={w}:{h},setsar=1"
    elif stereo == "sbs":
        vf = f"scale='2*trunc(min(iw,{2 * VR2K_EYE_SIDE})/2)':-2"
    elif stereo == "tb":
        vf = f"scale=-2:'2*trunc(min(ih,{2 * VR2K_EYE_SIDE})/2)'"
    else:
        vf = (f"scale='if(gte(iw,ih),2*trunc(min(iw,{VR2K_EYE_SIDE})/2),-2)'"
              f":'if(gte(iw,ih),-2,2*trunc(min(ih,{VR2K_EYE_SIDE})/2))'")
    rate_args = ["-maxrate", "14M", "-bufsize", "28M"] if stereo else ["-maxrate", "8M", "-bufsize", "16M"]
    part = _part_path(dest)
    audio_in, audio_maps = _silent_audio_args(src)
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error",
        "-i", src, *audio_in,
        "-vf", vf, *audio_maps,
        "-c:v", "libx265", "-crf", "24", "-preset", "veryfast", *rate_args,
        "-tag:v", "hvc1", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        "-c:a", "aac", "-b:a", "192k",
        "-f", "mp4", str(part),
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=900,
                           creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        part.unlink(missing_ok=True)
        return None
    if p.returncode != 0 or not part.exists() or part.stat().st_size == 0:
        part.unlink(missing_ok=True)
        return None
    return _commit_part(part, dest)


def _part_path(dest: Path) -> Path:
    """Hidden temp sibling a generator writes before committing *dest*."""
    return dest.with_name(f".{dest.name}.part")


def _commit_part(part: Path, dest: Path) -> str | None:
    """Publish a finished part file as *dest* (R2 first when published)."""
    try:
        media_store.commit(part, dest)
    except (OSError, media_store.MediaStoreError):
        part.unlink(missing_ok=True)
        return None
    return str(dest)


def derived_files(stored: Path) -> list[Path]:
    """Every generated sibling a stored upload can own (cleanup and unpublish)."""
    stored = Path(stored)
    mono = mono_sibling_path(str(stored))
    return [
        stored,
        explore_preview_path(str(stored)),
        explore_poster_path(str(stored)),
        stored.with_name(stored.stem + "-preview.mp4"),
        vr2k_path(str(stored)),
        mono,
        explore_preview_path(str(mono)),
        explore_poster_path(str(mono)),
        captions_path(str(stored)),
        depth_sibling_path(str(stored)),
        *(image_rendition_path(str(stored), name) for name in IMAGE_RENDITIONS),
        *(image_rendition_path(str(mono), name) for name in IMAGE_RENDITIONS),
    ]


def local_media_files(stored: str | Path) -> dict[str, dict]:
    """Record of the files an original and its derived siblings hold on disk.

    Shape (posts.media_files): {output-relative path: {"bytes": n}}; a video
    original and its -preview.mp4 also carry "codec", "width" and "height".
    An Apple spatial (MV-HEVC) original's codec is "mvhevc": no browser
    decodes its two views.
    Missing, empty and stale siblings (older than the original) are left out,
    so readers of the record never need the disk.
    """
    stored = Path(stored)
    probed = (stored, stored.with_name(stored.stem + "-preview.mp4"))
    files: dict[str, dict] = {}
    for path in derived_files(stored):
        rel = media_store.rel_path(path)
        try:
            size = path.stat().st_size
        except OSError:
            continue
        if not rel or size <= 0 or (path != stored and not _sibling_is_fresh(path, str(stored))):
            continue
        entry = {"bytes": size}
        if path in probed and path.suffix.lstrip(".").lower() in VIDEO_EXTS:
            from server import mvhevc

            info = probe_media_info(str(path)) or {}
            codec = get_video_codec(str(path))
            if codec == "hevc" and path == stored and mvhevc.spatial_probe(str(path)) is not None:
                codec = "mvhevc"
            entry.update(codec=codec, width=info.get("width"), height=info.get("height"))
        files[rel] = entry
    return files


def has_media_file(path: Path, files: dict | None) -> bool:
    """True when *path* is a non-empty file: per a post's media record when given, else on disk."""
    if files is not None:
        return media_store.rel_path(path) in files
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


def discard_part_files(stored: Path) -> None:
    """Remove the hidden .part file of every derived sibling of *stored*."""
    for sibling in derived_files(stored)[1:]:
        _part_path(sibling).unlink(missing_ok=True)


def sweep_part_files(root: str | Path = OUTPUT_UPLOADS) -> int:
    """Remove .part files left by an encode the process died in; returns the count.

    Run at startup only, before any generator can be writing one.
    """
    removed = 0
    for part in Path(root).glob(".*.part"):
        try:
            part.unlink()
            removed += 1
        except OSError:
            pass
    return removed


# Uploads whose derived assets a background publish job is still building.
# Request-time generators (POST /api/reels/explore-preview) skip them, so a
# grid visit neither re-encodes a 4K original inline nor races the job on
# the same .part file.
_pending_lock = threading.Lock()
_pending_derived: set[str] = set()


def _pending_key(src: str | Path) -> str:
    return str(Path(src).resolve())


def mark_derived_pending(src: str | Path) -> None:
    with _pending_lock:
        _pending_derived.add(_pending_key(src))


def clear_derived_pending(src: str | Path) -> None:
    with _pending_lock:
        _pending_derived.discard(_pending_key(src))


def derived_pending(src: str | Path) -> bool:
    with _pending_lock:
        return _pending_key(src) in _pending_derived


def missing_derived_assets(stored: str | Path, stereo: str | None = None, files: dict | None = None) -> bool:
    """True when a published video lacks a derived file its publish job builds.

    2D: poster, Explore preview, and the web preview unless the original is
    already H.264. Stereo: the left-eye rendition with its poster and
    Explore preview, and the stereo web preview when one is needed.
    Only file presence is checked, so a restart-lost encode is found
    without re-encoding anything. With the post's media record (*files*)
    nothing is read from disk.
    """
    stored = Path(stored)

    def present(path: Path) -> bool:
        return has_media_file(path, files)

    if stereo in ("sbs", "tb"):
        mono = mono_sibling_path(str(stored))
        grid = (mono, explore_poster_path(str(mono)), explore_preview_path(str(mono)))
        if not all(present(path) for path in grid):
            return True
        if present(stored.with_name(stored.stem + "-preview.mp4")):
            return False
        if video_codec(str(stored), files) not in {"h264", "avc1"}:
            return True
        if files is not None:
            info = files.get(media_store.rel_path(stored)) or {}
        else:
            info = probe_media_info(str(stored)) or {}
        return max(info.get("width") or 0, info.get("height") or 0) > STEREO_PROXY_LONG_SIDE
    grid = (explore_poster_path(str(stored)), explore_preview_path(str(stored)))
    if not all(present(path) for path in grid):
        return True
    return not has_web_preview(str(stored), files)


def explore_preview_path(src: str) -> Path:
    """Sibling path for the lightweight Explore-grid preview (<stem>-explore.mp4)."""
    return Path(src).with_name(Path(src).stem + "-explore.mp4")


def explore_poster_path(src: str) -> Path:
    """Sibling path for the Explore-grid poster thumbnail (<stem>-poster.jpg)."""
    return Path(src).with_name(Path(src).stem + "-poster.jpg")


def captions_path(src: str) -> Path:
    """Sibling path for a video's auto captions (<stem>.vtt, WebVTT)."""
    return Path(src).with_name(Path(src).stem + ".vtt")


def mono_sibling_path(src: str) -> Path:
    """Sibling path for the left-eye 2D rendition of a stereo original.

    Videos always become <stem>-mono.mp4 (H.264); stills keep their format.
    """
    path = Path(src)
    ext = path.suffix.lower()
    if ext.lstrip(".") in VIDEO_EXTS:
        ext = ".mp4"
    return path.with_name(path.stem + MONO_SUFFIX + ext)


def depth_sibling_path(src: str) -> Path:
    """Sibling path for the spatial version of a 2D original: <stem>-depth.mp4 or .jpg."""
    path = Path(src)
    ext = ".mp4" if path.suffix.lower().lstrip(".") in VIDEO_EXTS else ".jpg"
    return path.with_name(path.stem + DEPTH_SUFFIX + ext)


# Folders whose loose files predate stored stereo metadata and are known to
# hold full SBS (admin spatialize output). Only consulted for media without a
# post row, and by the 20261015_0013 backfill.
LEGACY_SBS_FOLDERS = ("testpipeline-3d",)


def legacy_stereo_layout(
    rel_path: str,
    width: int | None = None,
    height: int | None = None,
    root: str = "output",
) -> str:
    """Stereo layout implied by where a loose output/ file lives.

    Same rule as migration 20261015_0013: the file must sit in a legacy SBS
    folder *and* be exactly 2:1. The size is probed under *root* when the
    caller does not know it; an unknown size stays mono.
    """
    first = Path(rel_path).parts[0] if Path(rel_path).parts else ""
    if first not in LEGACY_SBS_FOLDERS:
        return "mono"
    if not width or not height:
        info = probe_media_info(str(Path(root) / rel_path)) or {}
        width, height = info.get("width"), info.get("height")
    return "sbs" if width and height and width == 2 * height else "mono"


def is_derived_media(name: str) -> bool:
    """True for generated siblings that must never surface as their own tile."""
    if name.endswith(("-preview.mp4", "-explore.mp4", "-poster.jpg", VR2K_SUFFIX)):
        return True
    if name.endswith(tuple(suffix for suffix, _long, _short in IMAGE_RENDITIONS.values())):
        return True
    return Path(name).stem.endswith((MONO_SUFFIX, DEPTH_SUFFIX))


def stereo_paths(src: str, files: dict | None = None) -> tuple[Path | None, Path]:
    """(left-eye mono rendition or None, best stereo playback file) of an original.

    With the post's media record (*files*) nothing is read from disk.
    """
    path = Path(src)
    mono = mono_sibling_path(src)
    has_mono = has_media_file(mono, files)
    stereo = path
    if path.suffix.lstrip(".").lower() in VIDEO_EXTS:
        proxy = path.with_name(path.stem + "-preview.mp4")
        try:
            if has_media_file(proxy, files) and _proxy_within_cap(proxy, files):
                stereo = proxy
        except OSError:
            pass
    return (mono if has_mono else None), stereo


_proxy_side_cache: dict[tuple[str, int, int], int | None] = {}


def _proxy_within_cap(proxy: Path, files: dict | None = None) -> bool:
    """True unless the proxy is known to exceed STEREO_PROXY_LONG_SIDE.

    Proxies built before the cap existed can be 8K, which the Quest cannot
    decode; those are skipped until `scripts/batch_stereo_mono.py` rebuilds
    them. The probe is cached per (path, mtime, size); a media record
    (*files*) answers from its recorded size.
    """
    if files is not None:
        entry = files.get(media_store.rel_path(proxy)) or {}
        sides = [v for v in (entry.get("width"), entry.get("height")) if v]
        return not sides or max(sides) <= STEREO_PROXY_LONG_SIDE
    st = proxy.stat()
    key = (str(proxy), st.st_mtime_ns, st.st_size)
    if key not in _proxy_side_cache:
        info = probe_media_info(str(proxy)) or {}
        sides = [v for v in (info.get("width"), info.get("height")) if v]
        _proxy_side_cache[key] = max(sides) if sides else None
    side = _proxy_side_cache[key]
    return side is None or side <= STEREO_PROXY_LONG_SIDE


def left_eye_crop(layout: str) -> str:
    if layout == "sbs":
        return "crop=iw/2:ih:0:0"
    if layout == "tb":
        return "crop=iw:ih/2:0:0"
    raise ValueError(f"not a stereo layout: {layout!r}")


def left_eye_size(layout: str, width: int, height: int, projection: str = "flat", half: bool | None = None) -> tuple[int, int]:
    """Size of the left eye of a width x height stereo frame, stretched to its shown shape.

    The cropped eye keeps its size unless eye_aspect shows it at another
    shape: a half-width flat frame's eye at the frame's aspect, a 360° eye
    at 2:1 and a 180° eye at 1:1. Then its shorter side grows to fit.
    """
    eye_w, eye_h = (width // 2, height) if layout == "sbs" else (width, height // 2)
    want = eye_aspect(width, height, layout, projection, half)
    if abs((eye_w / eye_h) / want - 1) <= ASPECT_TOLERANCE:
        return eye_w, eye_h
    if eye_w / eye_h < want:
        return round(eye_h * want), eye_h
    return eye_w, round(eye_w / want)


def left_eye_fits(dest: Path, src: str, layout: str, projection: str, half: bool | None = None) -> bool:
    """True when a cached left-eye rendition has the shape the original's eye is shown at.

    A view edit (layout or projection) can change that shape. Unknown sizes keep the file.
    """
    want = probe_media_info(src) or {}
    have = probe_media_info(str(dest)) or {}
    if not (want.get("width") and want.get("height") and have.get("width") and have.get("height")):
        return True
    want_w, want_h = left_eye_size(layout, want["width"], want["height"], projection, half)
    return abs((have["width"] / have["height"]) / (want_w / want_h) - 1) <= ASPECT_TOLERANCE


def make_left_eye_rendition(
    src: str, layout: str, projection: str = "flat", force: bool = False, half: bool | None = None
) -> str | None:
    """Write the left eye of a stereo original next to it, at its shown shape (left_eye_size).

    Video: H.264 + AAC, faststart, at most MONO_VIDEO_MAX_SIDE² pixels.
    Image: same format as the source, at most MONO_IMAGE_MAX_SIDE² pixels.
    A cached file is kept unless *force* (a view edit: an SBS and a TB crop of
    one frame can share a shape). Its grid assets follow it by mtime.
    Returns the rendition path, or None when it could not be produced.
    """
    crop = left_eye_crop(layout)
    dest = mono_sibling_path(src)
    try:
        if (not force and dest.exists() and dest.stat().st_size > 0 and _sibling_is_fresh(dest, src)
                and left_eye_fits(dest, src, layout, projection, half)):
            return str(dest)
    except OSError:
        return None

    if Path(src).suffix.lstrip(".").lower() in IMAGE_EXTS:
        return _make_left_eye_still(src, layout, dest, projection, half)

    info = probe_media_info(src) or {}
    if info.get("width") and info.get("height"):
        eye = left_eye_size(layout, info["width"], info["height"], projection, half)
        w, h = budget_size(*eye, MONO_VIDEO_MAX_SIDE * MONO_VIDEO_MAX_SIDE)
        vf = f"{crop},scale={w}:{h},setsar=1"
    else:
        side = MONO_VIDEO_MAX_SIDE
        vf = (f"{crop},scale='if(gte(iw,ih),2*trunc(min(iw,{side})/2),-2)'"
              f":'if(gte(iw,ih),-2,2*trunc(min(ih,{side})/2))'")
    # Encode to a hidden temp file and rename: the feed treats any non-empty
    # -mono file as ready, and this runs in the background after publish.
    part = _part_path(dest)
    audio_in, audio_maps = _silent_audio_args(src)
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error",
        "-i", src, *audio_in,
        "-vf", vf, *audio_maps,
        "-c:v", "libx264", "-crf", "20", "-preset", "superfast",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        "-c:a", "aac", "-b:a", "192k",
        "-f", "mp4", str(part),
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=600,
                           creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        part.unlink(missing_ok=True)
        return None
    if p.returncode != 0 or not part.exists() or part.stat().st_size == 0:
        part.unlink(missing_ok=True)
        return None
    return _commit_part(part, dest)


def _make_left_eye_still(src: str, layout: str, dest: Path, projection: str = "flat", half: bool | None = None) -> str | None:
    from PIL import Image, ImageOps

    part = _part_path(dest)
    try:
        with Image.open(src) as img:
            img = ImageOps.exif_transpose(img)
            w, h = img.size
            box = (0, 0, w // 2, h) if layout == "sbs" else (0, 0, w, h // 2)
            eye = img.crop(box)
            shown = left_eye_size(layout, w, h, projection, half)
            budget = MONO_IMAGE_MAX_SIDE * MONO_IMAGE_MAX_SIDE
            if shown != eye.size or eye.width * eye.height > budget:
                eye = eye.resize(budget_size(*shown, budget), Image.LANCZOS)
            fmt = (img.format or "").upper()
            ext = dest.suffix.lower()
            if ext in (".jpg", ".jpeg"):
                eye.convert("RGB").save(part, "JPEG", quality=92)
            elif ext == ".webp":
                eye.save(part, "WEBP", quality=92)
            else:
                eye.save(part, fmt or "PNG")
    except (OSError, ValueError):
        part.unlink(missing_ok=True)
        return None
    if not part.exists() or part.stat().st_size == 0:
        part.unlink(missing_ok=True)
        return None
    return _commit_part(part, dest)


def _sibling_is_fresh(sibling: Path, src: str) -> bool:
    try:
        return sibling.stat().st_mtime >= Path(src).stat().st_mtime
    except OSError:
        return True


def tile_size(width: int, height: int, short: int = 720) -> tuple[int, int]:
    """Explore tile size of a width x height frame: short side *short*, even.

    The long side stops at TILE_LONG_PER_SHORT x *short* (1280 for 720), so a
    very wide or tall frame gets a smaller short side. Like the old
    scale=-2:720, a small source is scaled up.
    """
    long_ratio = max(width, height) / min(width, height)
    long_side = min(short * TILE_LONG_PER_SHORT, short * long_ratio)
    a, b = _even(round(long_side)), _even(round(long_side / long_ratio))
    return (a, b) if width >= height else (b, a)


def _even(n: int) -> int:
    return max(2, n - n % 2)


def _box_tile_filter(short: int) -> str:
    """tile_size as an ffmpeg filter that needs no probe: fit the tile box either way round."""
    long = round(short * TILE_LONG_PER_SHORT)
    return (f"scale='if(gte(iw,ih),{long},{short})':'if(gte(iw,ih),{short},{long})'"
            ":force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1")


def _grid_source_size(
    src: str, crop: str | None = None, projection: str = "flat", half: bool | None = None
) -> tuple[int, int] | None:
    """Shown size of *src*, or of its left eye under a left_eye_crop *crop* (left_eye_size)."""
    info = probe_media_info(src) or {}
    width, height = info.get("width"), info.get("height")
    if not (width and height):
        return None
    for layout in ("sbs", "tb"):
        if crop == left_eye_crop(layout):
            return left_eye_size(layout, width, height, projection, half)
    return width, height


def _cached_grid_asset(dest: Path, src: str, want: tuple[int, int] | None) -> bool:
    """True when a cached grid asset can be reused as is.

    It must be fresh and match *want*, the tile size of the source as shown
    (the left eye under a crop): the same short side and an aspect within
    ASPECT_TOLERANCE. An asset from an older size rule, or an older full 2:1
    asset of a stereo original, rebuilds. Unknown sizes keep the cached file.
    """
    if not (dest.exists() and dest.stat().st_size > 0):
        return False
    if not _sibling_is_fresh(dest, src):
        return False
    info = probe_media_info(str(dest)) or {}
    width, height = info.get("width"), info.get("height")
    if not (want and width and height):
        return True
    return (min(width, height) == min(want)
            and abs((width / height) / (want[0] / want[1]) - 1) <= ASPECT_TOLERANCE)


def _tile_filter(
    src: str, height: int, crop: str | None, projection: str = "flat", half: bool | None = None
) -> tuple[str, tuple[int, int] | None]:
    """The ffmpeg filter of a grid tile of *src*, and its exact size when known.

    Under a crop the scale stretches the eye to its shown shape (left_eye_size).
    """
    eye = _grid_source_size(src, crop, projection, half)
    want = tile_size(*eye, height) if eye else None
    scale = f"scale={want[0]}:{want[1]},setsar=1" if want else f"scale=-2:{height}"
    return (scale if crop is None else f"{crop},{scale}"), want


def make_explore_preview(
    src: str, height: int = 720, crop: str | None = None, projection: str = "flat", half: bool | None = None
) -> str | None:
    """Transcode a tiny muted H.264 preview for the Explore gallery grid.

    720p (tile_size), no audio, faststart — cheap enough to autoplay several
    tiles at once. Cached on disk next to the source; regenerates when the
    source is newer than the cached preview or its size is stale. *crop* is
    an ffmpeg crop filter applied first (see left_eye_crop); the eye is then
    stretched to its shown shape in *projection*.
    """
    vf, want = _tile_filter(src, height, crop, projection, half)
    try:
        dest = explore_preview_path(src)
        if _cached_grid_asset(dest, src, want):
            return str(dest)
    except OSError:
        return None

    part = _part_path(dest)
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error",
        "-i", src,
        "-vf", vf,
        "-c:v", "libx264", "-crf", "28", "-preset", "veryfast",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        "-an",
        "-f", "mp4", str(part),
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=300,
                           creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        part.unlink(missing_ok=True)
        return None
    if p.returncode != 0 or not part.exists() or part.stat().st_size == 0:
        part.unlink(missing_ok=True)
        return None
    return _commit_part(part, dest)


def make_explore_poster(
    src: str, height: int = 720, crop: str | None = None, projection: str = "flat", half: bool | None = None
) -> str | None:
    """Extract a single-frame JPEG poster for the Explore gallery grid.

    Tens of KB and ~10x faster to produce than a preview transcode (one
    decoded frame, no full re-encode), so the grid can paint instantly while
    preview videos generate in the background. Cached on disk next to the
    source; regenerates when the source is newer than the cached poster or
    its size is stale. Sized like the preview (tile_size), crop and
    *projection* included.
    """
    vf, want = _tile_filter(src, height, crop, projection, half)
    try:
        dest = explore_poster_path(src)
        if _cached_grid_asset(dest, src, want):
            return str(dest)
    except OSError:
        return None

    part = _part_path(dest)
    # One MJPEG frame is a plain JPEG file; -f is needed for the .part name.
    jpeg_out = ["-q:v", "5", "-f", "mjpeg", str(part)]
    # Keyframe-only fast path first (input seek + nokey ≈ 1 core, so parallel
    # batches don't oversubscribe the CPU), then accurate seeks as fallback
    # for very short clips where the seek point lands past EOF.
    variants = [
        ["ffmpeg", "-y", "-hide_banner", "-v", "error",
         "-ss", "1", "-skip_frame", "nokey", "-i", src,
         "-vframes", "1", "-vf", vf, *jpeg_out],
        ["ffmpeg", "-y", "-hide_banner", "-v", "error",
         "-ss", "1", "-i", src,
         "-vframes", "1", "-vf", vf, *jpeg_out],
        ["ffmpeg", "-y", "-hide_banner", "-v", "error",
         "-i", src,
         "-vframes", "1", "-vf", vf, *jpeg_out],
    ]
    for cmd in variants:
        try:
            p = subprocess.run(cmd, capture_output=True, timeout=120,
                               creationflags=_NO_WINDOW)
        except (OSError, subprocess.SubprocessError):
            part.unlink(missing_ok=True)
            return None
        if p.returncode == 0 and part.exists() and part.stat().st_size > 0:
            return _commit_part(part, dest)
    part.unlink(missing_ok=True)
    return None


# Auto captions: the free Whisper speech model through faster-whisper, an
# optional install (requirements-captions.txt) like the MAKE 3D model. "base"
# is multilingual and fast enough on a CPU for reels; its weights download
# from Hugging Face on first use.
CAPTIONS_MODEL = "base"


# A failed load (no install yet, Hugging Face unreachable) is tried again after
# this long, not on every publish and not only after a restart.
CAPTIONS_RETRY_S = 600
_caption_retry_at = 0.0


@functools.lru_cache(maxsize=1)
def _load_caption_model():
    """The speech model, loaded once per process. A failure raises, so it is not cached."""
    from faster_whisper import WhisperModel

    return WhisperModel(CAPTIONS_MODEL, device="cpu", compute_type="int8")


def _caption_model():
    """The speech model; None when it cannot load here."""
    global _caption_retry_at
    if time.monotonic() < _caption_retry_at:
        return None
    try:
        return _load_caption_model()
    except ImportError:
        logger.info("Auto captions are off: faster-whisper is not installed (requirements-captions.txt)")
    except Exception:
        logger.exception("Auto captions are off: the %s speech model could not load", CAPTIONS_MODEL)
    _caption_retry_at = time.monotonic() + CAPTIONS_RETRY_S
    return None


def _audio_state(src: str) -> bool | None:
    """True/False when *src* has/lacks an audio stream; None when ffprobe cannot tell."""
    cmd = ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0", src]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=30, creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        return None
    return bool(p.stdout.strip()) if p.returncode == 0 else None


def has_audio(src: str) -> bool:
    """True when *src* has an audio stream (ffprobe)."""
    return _audio_state(src) is True


def _vtt_time(seconds: float) -> str:
    ms = max(0, round(seconds * 1000))
    hours, ms = divmod(ms, 3_600_000)
    minutes, ms = divmod(ms, 60_000)
    secs, ms = divmod(ms, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}.{ms:03d}"


CAPTION_MAX_CHARS = 84  # two lines of 42, the usual limit for one caption


def caption_cues(segments) -> list[tuple[float, float, str]]:
    """(start, end, text) cues of at most CAPTION_MAX_CHARS, split at word timings.

    A Whisper segment can run to a long sentence, too much to read at once
    over a reel; a segment without word timings stays one cue. A long segment
    splits into cues of about even length, so a segment just over the limit
    does not leave its last word flashing alone on screen.
    """
    cues = []
    for seg in segments:
        # Whisper words carry their own leading space (" Hello") in languages
        # written with spaces, and none in Chinese, Japanese or Thai.
        words = [(w.start, w.end, w.word.rstrip()) for w in (seg.words or []) if w.word.strip()]
        if not words:
            if seg.text.strip():
                cues.append((seg.start, seg.end, seg.text.strip()))
            continue
        total = len("".join(word for _s, _e, word in words).strip())
        target = total / -(-total // CAPTION_MAX_CHARS)
        start, end, text = words[0]
        text = text.lstrip()
        for w_start, w_end, word in words[1:]:
            if len(text) >= target or len(text) + len(word) > CAPTION_MAX_CHARS:
                cues.append((start, end, text))
                start, text = w_start, word.lstrip()
            else:
                text += word
            end = w_end
        cues.append((start, end, text))
    return cues


def webvtt(cues) -> str:
    """WebVTT text of (start s, end s, text) cues, escaped so each shows as written."""
    lines = ["WEBVTT", ""]
    for start, end, text in cues:
        text = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        lines += [f"{_vtt_time(start)} --> {_vtt_time(end)}", text, ""]
    return "\n".join(lines)


def make_captions(src: str) -> str | None:
    """Caption the speech in a video as a WebVTT sibling (<stem>.vtt).

    Returns None, writing nothing, when the speech model cannot run here
    (not installed, or its weights cannot load) and for a video with no
    audio or no speech, which is most reels.
    """
    dest = captions_path(src)
    if has_media_file(dest, None) and _sibling_is_fresh(dest, src):
        return str(dest)
    model = _caption_model()
    if model is None or not has_audio(src):
        return None
    # The voice filter skips music and silence, where Whisper tends to invent text.
    segments, _info = model.transcribe(src, vad_filter=True, word_timestamps=True)
    cues = caption_cues(segments)
    if not cues:
        return None
    part = _part_path(dest)
    part.write_text(webvtt(cues), encoding="utf-8")
    return _commit_part(part, dest)


def scan_output_videos(root: str = "output") -> list[dict]:
    """Recursively scan root directory for video files, excluding preview proxies."""
    base = Path(root)
    if not base.exists():
        return []

    videos = []
    for file in base.rglob("*"):
        if not file.is_file():
            continue
        if file.name.startswith(".") or is_derived_media(file.name):
            continue
        ext = file.suffix.lstrip(".").lower()
        if ext not in VIDEO_EXTS:
            continue

        try:
            rel = file.relative_to(base)
            folder = str(rel.parent) if rel.parent != Path(".") else "root"
            stat = file.stat()
            videos.append({
                "path": str(file.resolve()),
                "rel_path": rel.as_posix(),
                "filename": file.name,
                "folder": folder,
                "size_bytes": stat.st_size,
                "size_human": human_bytes(stat.st_size),
                "mtime": stat.st_mtime,
                "media_type": "video",
            })
        except OSError:
            continue

    videos.sort(key=lambda x: x["mtime"], reverse=True)
    return videos


def scan_output_images(root: str = "output") -> list[dict]:
    """Recursively scan root directory for image files (single image tiles).

    Mirrors scan_output_videos: excludes generated poster thumbs
    (<stem>-poster.jpg) and left-eye stereo renditions (<stem>-mono.<ext>)
    so derived assets never appear as their own tiles.
    """
    base = Path(root)
    if not base.exists():
        return []

    images = []
    for file in base.rglob("*"):
        if not file.is_file():
            continue
        if file.name.startswith(".") or is_derived_media(file.name):
            continue
        ext = file.suffix.lstrip(".").lower()
        if ext not in IMAGE_EXTS:
            continue

        try:
            rel = file.relative_to(base)
            folder = str(rel.parent) if rel.parent != Path(".") else "root"
            stat = file.stat()
            images.append({
                "path": str(file.resolve()),
                "rel_path": rel.as_posix(),
                "filename": file.name,
                "folder": folder,
                "size_bytes": stat.st_size,
                "size_human": human_bytes(stat.st_size),
                "mtime": stat.st_mtime,
                "media_type": "image",
            })
        except OSError:
            continue

    images.sort(key=lambda x: x["mtime"], reverse=True)
    return images


def scan_output_media(root: str = "output") -> list[dict]:
    """Combined video + image scan, newest first (backing the reels feed)."""
    items = scan_output_videos(root) + scan_output_images(root)
    items.sort(key=lambda x: x["mtime"], reverse=True)
    return items


def make_image_poster(src: str, height: int = 720) -> str | None:
    """Generate a lightweight JPEG thumb next to an image (<stem>-poster.jpg).

    Lets Explore tiles paint a tens-of-KB poster instantly while the full
    image loads. Cached on disk; regenerates when the source is newer.
    """
    try:
        dest = Path(src).with_name(Path(src).stem + "-poster.jpg")
        if dest.exists() and dest.stat().st_size > 0 and _sibling_is_fresh(dest, src):
            return str(dest)
    except OSError:
        return None

    part = _part_path(dest)
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-v", "error",
        "-i", src,
        "-vf", _box_tile_filter(height),
        "-q:v", "5",
        "-f", "mjpeg", str(part),
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=120,
                           creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        part.unlink(missing_ok=True)
        return None
    if p.returncode != 0 or not part.exists() or part.stat().st_size == 0:
        part.unlink(missing_ok=True)
        return None
    return _commit_part(part, dest)


def image_rendition_path(src: str, name: str) -> Path:
    """Sibling path of one WebP rendition of a still (<stem>-tile/-2d/-vr.webp)."""
    return Path(src).with_name(Path(src).stem + IMAGE_RENDITIONS[name][0])


def image_rendition_size(size: tuple[int, int], name: str) -> tuple[int, int]:
    """Pixel size of rendition *name* for a still of *size*: fit the box, never upscale."""
    _suffix, long_max, short_max = IMAGE_RENDITIONS[name]
    w, h = size
    scale = min(1.0, long_max / max(w, h), short_max / max(1, min(w, h)))
    if scale == 1.0:
        return w, h
    return _even(round(w * scale)), _even(round(h * scale))


def _srgb_image(img):
    """*img* oriented, converted to sRGB when it carries an ICC profile, as RGB or RGBA."""
    from PIL import Image, ImageCms, ImageOps
    import io

    img = ImageOps.exif_transpose(img)
    has_alpha = img.mode in ("RGBA", "LA", "PA") or (img.mode == "P" and "transparency" in img.info)
    mode = "RGBA" if has_alpha else "RGB"
    icc = img.info.get("icc_profile")
    if icc and img.mode in ("RGB", "RGBA"):
        try:
            img = ImageCms.profileToProfile(
                img, ImageCms.ImageCmsProfile(io.BytesIO(icc)), ImageCms.createProfile("sRGB"),
                outputMode=img.mode,
            )
        except (ImageCms.PyCMSError, OSError, ValueError):
            pass
    return img.convert(mode) if img.mode != mode else img


def make_image_renditions(src: str, vr: bool = True) -> dict[str, str]:
    """Write the WebP renditions (IMAGE_RENDITIONS) of a still next to it.

    Returns {name: path} for every rendition that exists afterwards; fresh
    ones are kept. "vr" is skipped when *vr* is False (a stereo post's left
    eye: VR samples the stereo file) or when it would not be larger than
    "2d". An animated still (WebP, APNG) gets the tile only, so 2D and VR
    keep its animation. A rendition not smaller than the original file (a
    noisy, already small JPEG) is dropped too. A rendition left out makes the
    player fall back to the original.
    """
    from PIL import Image

    names = [name for name in IMAGE_RENDITIONS if vr or name != "vr"]
    built: dict[str, str] = {}
    todo = []
    for name in names:
        dest = image_rendition_path(src, name)
        try:
            if dest.exists() and dest.stat().st_size > 0 and _sibling_is_fresh(dest, src):
                built[name] = str(dest)
                continue
        except OSError:
            continue
        todo.append(name)
    if not todo:
        return built
    try:
        with Image.open(src) as opened:
            if getattr(opened, "is_animated", False):
                todo = [name for name in todo if name == "tile"]
            img = _srgb_image(opened)
            img.load()
    except (OSError, ValueError, Image.DecompressionBombError):
        return built
    for name in todo:
        size = image_rendition_size(img.size, name)
        if name == "vr" and max(size) <= max(image_rendition_size(img.size, "2d")):
            continue
        dest = image_rendition_path(src, name)
        part = _part_path(dest)
        try:
            out = img if size == img.size else img.resize(size, Image.LANCZOS)
            out.save(part, "WEBP", quality=IMAGE_RENDITION_QUALITY, method=4)
        except (OSError, ValueError):
            part.unlink(missing_ok=True)
            continue
        if not part.exists() or not 0 < part.stat().st_size < os.path.getsize(src):
            part.unlink(missing_ok=True)
            continue
        committed = _commit_part(part, dest)
        if committed:
            built[name] = committed
    return built


def scan_pairs(root: str = "output/pairs") -> list[dict]:
    """Find *_fast.mp4 files strictly within output/ directory."""
    out = []
    seen = set()
    output_root = Path("output").resolve()
    dirs_to_scan = [Path(root), Path("output"), Path("output/FAL Playground test 4K")]

    Path(root).mkdir(parents=True, exist_ok=True)

    for base in dirs_to_scan:
        if not base.is_dir():
            continue
        try:
            if not base.resolve().is_relative_to(output_root):
                continue
        except (OSError, ValueError):
            continue

        fast_files = sorted(list(base.glob("*_fast.mp4")) + list(base.glob("*_fast_4k.mp4")))
        for fast in fast_files:
            if is_derived_media(fast.name):
                continue
            fast_suffix = "_fast_4k.mp4" if fast.name.endswith("_fast_4k.mp4") else "_fast.mp4"
            stem = fast.name[: -len(fast_suffix)]
            if stem in seen:
                continue

            try:
                if not fast.resolve().is_relative_to(output_root):
                    continue
            except (OSError, ValueError):
                continue

            studio_candidates = [
                base / f"{stem}_studio.mp4",
                base / f"{stem}_studio_4k.mp4",
            ]
            studio = next((s for s in studio_candidates if s.is_file()), studio_candidates[0])

            seen.add(stem)
            out.append({
                "name": stem,
                "fast": str(fast),
                "studio": str(studio),
                "complete": studio.is_file(),
            })
    return out


def video_aspect(path: str) -> str:
    try:
        from pipeline.utils import get_video_dimensions_and_duration
        w, h, _ = get_video_dimensions_and_duration(path)
        if w and h:
            return f"{w}/{h}"
    except Exception:
        pass
    return "1/1"