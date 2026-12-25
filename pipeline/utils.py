import ctypes
import io
import json
import os
import subprocess
import threading
import urllib.parse
import urllib.request
from contextlib import contextmanager
from PIL import Image, ImageOps

MAX_FAL_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024  # 2GB — generous ceiling for a 4K master

# Explicit Pillow decompression-bomb ceiling for staged processing uploads
# (avatars separately guard at 25 MP in social.py). Set explicitly instead
# of relying on Pillow's default so the bound is a deliberate product
# decision, visible here. It takes a phone's 108 MP photo and a camera's
# 72 MP 360° one, which come as JPEG or HEIC; GET /api/config tells the apps.
# open_photo decodes such a photo smaller: 0.3 GB for 108 MP.
MAX_STAGED_IMAGE_PIXELS = 110_000_000
Image.MAX_IMAGE_PIXELS = MAX_STAGED_IMAGE_PIXELS
# The most where the whole frame has to be in memory: a PNG, a WebP or any
# other kind but JPEG (a 108 MP WebP took 1.7 GB), and the source of a render.
MAX_WHOLE_IMAGE_PIXELS = 50_000_000
# Photos over this many pixels take turns: together they never pass
# MAX_STAGED_IMAGE_PIXELS (one of 108 MP, or two of 48), however many uploads
# run at once. The app's container has 3 GB (compose.yaml).
BIG_PHOTO_PIXELS = 16_000_000
_big_photos = threading.Condition()
_big_pixels = 0


class ImageTooLarge(ValueError):
    """An image over the pixel limit of its kind."""


def check_image_pixels(width, height, limit=None):
    limit = limit or MAX_STAGED_IMAGE_PIXELS
    if width * height > limit:
        raise ImageTooLarge(f"Image dimensions {width}x{height} exceed the {limit} pixel limit")


@contextmanager
def photo_turn(width, height):
    """Wait for a turn to hold a photo of this size in memory. Never nested."""
    global _big_pixels
    pixels = width * height
    if pixels <= BIG_PHOTO_PIXELS:
        yield
        return
    with _big_photos:
        _big_photos.wait_for(lambda: not _big_pixels or _big_pixels + pixels <= MAX_STAGED_IMAGE_PIXELS)
        _big_pixels += pixels
    try:
        # Linux keeps the memory of the photos before this one, per thread:
        # six of 108 MP left 1 GB behind.
        trim = getattr(ctypes.CDLL(None), "malloc_trim", None) if os.name == "posix" else None
        if trim:
            trim(0)
        yield
    finally:
        with _big_photos:
            _big_pixels -= pixels
            _big_photos.notify_all()


@contextmanager
def open_photo(path, long_side=None):
    """The photo at *path* decoded and upright (EXIF orientation applied).

    With *long_side*, the longer side the caller will scale it to, a much
    larger photo comes smaller, at least 1.4 times that size: a JPEG is
    decoded at 1/2, 1/4 or 1/8, others are averaged down once decoded.
    """
    with Image.open(path) as img, photo_turn(*img.size):
        if long_side:
            scale = 1.4 * long_side / max(img.size)
            if scale < 1:
                img.draft(None, (round(img.width * scale), round(img.height * scale)))
            factor = int(max(img.size) / (1.4 * long_side))
            if factor > 1 and img.mode in ("L", "RGB", "RGBA"):
                exif = img.getexif()
                img = img.reduce(factor)
                img.info["exif"] = exif.tobytes()
        ImageOps.exif_transpose(img, in_place=True)
        yield img


_CIVITAI_HOSTS = {"civitai.com", "www.civitai.com"}
_CIVITAI_PATH_PREFIX = "/api/download/models"


def _is_civitai_download_url(url: str) -> bool:
    """True only for real Civitai model-download URLs (hostname allowlist).

    The previous substring check spliced the server-held CIVITAI_KEY onto
    any URL merely *containing* ``civitai.com/api/download/models``
    (e.g. ``https://evil.example/?x=civitai.com/api/download/models``),
    exfiltrating the key to an attacker host.
    """
    try:
        parts = urllib.parse.urlsplit(url)
    except (ValueError, AttributeError):
        return False
    if parts.scheme.lower() != "https":
        return False
    if parts.hostname is None or parts.hostname.lower() not in _CIVITAI_HOSTS:
        return False
    return parts.path.lower().startswith(_CIVITAI_PATH_PREFIX)


def attach_civitai_token(url: str, api_key: str | None = None) -> str:
    """Auto-complete a Civitai model-download URL with the user's API token.

    Civitai's direct-download endpoint (civitai.com/api/download/models/<id>)
    needs ``?token=`` for restricted/authenticated models. Rather than having
    users paste their key in the browser UI, we keep ``CIVITAI_KEY`` server-side
    and splice it in right before the URL is handed to fal.ai.

    Only touches URL host+path that look like Civitai model downloads; never
    overwrites an existing ``token`` param; uses ``&`` when the URL already
    carries a query string (e.g. ``?fileId=123``).
    """
    if not api_key:
        api_key = os.environ.get("CIVITAI_KEY")
    if not api_key or not url:
        return url
    if not _is_civitai_download_url(url):
        return url
    if "token=" in url.lower():
        return url
    if "?" in url:
        return f"{url}&token={api_key}"
    return f"{url}?token={api_key}"


def fetch_fal_result(url: str, dest_path: str, timeout: float = 120.0,
                      max_bytes: int = MAX_FAL_DOWNLOAD_BYTES) -> None:
    """Download a fal.ai result URL to *dest_path*.

    Replaces bare `urllib.request.urlretrieve` calls, which have no timeout
    and no size cap and will follow any scheme/redirect. fal.ai result URLs
    are always https, so anything else is treated as unexpected.
    """
    if not url.lower().startswith("https://"):
        raise ValueError(f"Refusing to fetch non-https URL: {url!r}")

    req = urllib.request.Request(url)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        total = 0
        with open(dest_path, "wb") as out:
            while True:
                chunk = resp.read(1 << 20)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError(
                        f"fal.ai result exceeded {max_bytes // (1024 * 1024)}MB cap: {url!r}"
                    )
                out.write(chunk)

EXIF_ORIENTATION = 0x0112
# EXIF orientations 5-8 store the image rotated a quarter turn.
_EXIF_QUARTER_TURNS = {5, 6, 7, 8}


def stream_rotation(stream: dict) -> int:
    """Display rotation of an ffprobe stream in degrees (0/90/180/270).

    Reads the "Display Matrix" side data (MP4 tkhd / displaymatrix), falling
    back to the legacy ``rotate`` tag.
    """
    raw = None
    for side in stream.get("side_data_list") or []:
        if "rotation" in side:
            raw = side.get("rotation")
            break
    if raw is None:
        raw = (stream.get("tags") or {}).get("rotate")
    try:
        return int(round(float(raw) / 90.0)) * 90 % 360
    except (TypeError, ValueError):
        return 0


def display_size(width, height, rotation: int):
    """(width, height) as shown: a quarter-turn rotation swaps the axes."""
    if rotation % 180 == 90:
        return height, width
    return width, height


def exif_quarter_turn(img) -> bool:
    """True when a still's EXIF orientation shows it rotated 90/270 degrees."""
    try:
        return img.getexif().get(EXIF_ORIENTATION) in _EXIF_QUARTER_TURNS
    except Exception:
        return False


def shown_image_size(image_path, width, height):
    """(width, height) of a still as shown: EXIF orientation 5-8 swaps them.

    Falls back to the given size when the file cannot be read.
    """
    try:
        with Image.open(image_path) as img:
            if exif_quarter_turn(img):
                return height, width
    except (OSError, ValueError):
        pass
    return width, height


def get_image_dimensions(image_path_or_bytes):
    """
    Reads an image from a file path or bytes and returns its dimensions.

    Args:
        image_path_or_bytes: Str path or bytes object.

    Returns:
        tuple: (width, height)
    """
    if isinstance(image_path_or_bytes, bytes):
        image_file = io.BytesIO(image_path_or_bytes)
    else:
        image_file = image_path_or_bytes

    try:
        with Image.open(image_file) as img:
            width, height = img.size
            limit = None if img.format in ("JPEG", "MPO") else MAX_WHOLE_IMAGE_PIXELS
    except Image.DecompressionBombError as ex:
        # Pillow itself refuses an image of twice the limit.
        raise ImageTooLarge(str(ex)) from ex
    check_image_pixels(width, height, limit)
    return width, height

def get_video_dimensions_and_duration(video_path, display=False):
    """
    Reads a video from a file path and returns its dimensions and duration using ffprobe.

    Args:
        video_path: Path to the local video file.
        display: Apply the display-matrix rotation (the size ffmpeg decodes
            to and players show) instead of the coded size.

    Returns:
        tuple: (width, height, duration_seconds)
    """
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_streams",
             "-of", "json", video_path],
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        data = json.loads(result.stdout)
        stream = data["streams"][0]
        width = int(stream.get("width", 0))
        height = int(stream.get("height", 0))
        duration = float(stream.get("duration", 0))

        if width == 0 or height == 0:
            raise ValueError(f"Could not determine video dimensions for {video_path}")

        if display:
            width, height = display_size(width, height, stream_rotation(stream))
        return width, height, duration
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, json.JSONDecodeError, KeyError, IndexError) as e:
        raise ValueError(f"Could not read video metadata from {video_path}: {e}")

def get_video_frame_metadata(video_path):
    """Return authoritative source fps and frame count from ffprobe.

    ``nb_frames`` is not available for every container, so the fallback is the
    conservative ceiling of duration times the average frame rate.
    """
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
             "stream=avg_frame_rate,nb_frames,duration", "-of", "json", video_path],
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        stream = json.loads(result.stdout)["streams"][0]
        numerator, denominator = str(stream.get("avg_frame_rate") or "0/1").split("/", 1)
        fps = float(numerator) / max(1.0, float(denominator))
        duration = float(stream.get("duration") or 0)
        raw_frames = stream.get("nb_frames")
        frames = int(raw_frames) if raw_frames not in (None, "", "N/A") else int(duration * fps + 0.999999)
        if fps <= 0 or frames <= 0:
            raise ValueError("missing frame rate or frame count")
        return fps, frames
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, json.JSONDecodeError, KeyError, IndexError, ValueError, ZeroDivisionError) as exc:
        raise ValueError(f"Could not read video frame metadata from {video_path}: {exc}") from exc


# Output shapes a creator can extend (outpaint) to. "Keep shape" stores any
# other ratio as it is (docs/multi-format.md).
TARGET_ASPECTS = ("1:1", "16:9", "9:16")
# A source within 1% of a target counts as that shape. This absorbs coded
# sizes such as 1920x1088; the exact master scale removes the residue.
ASPECT_TOLERANCE = 0.01
MASTER_SHORT = 2048
MASTER_LONG_CAP = 4096


def parse_aspect(target) -> float:
    """'16:9' -> 1.777..., '1:1' -> 1.0. Raises ValueError for anything else."""
    if target not in TARGET_ASPECTS:
        raise ValueError(f"unsupported target aspect: {target!r}")
    w, h = target.split(":")
    return int(w) / int(h)


def aspect_matches(width, height, target) -> bool:
    """True when width:height is within ASPECT_TOLERANCE of *target*."""
    want = parse_aspect(target)
    return abs((width / height) / want - 1) <= ASPECT_TOLERANCE


def nearest_aspect(width, height) -> str:
    """The target shape closest to width:height (log-ratio distance)."""
    import math

    have = math.log(width / height)
    return min(TARGET_ASPECTS, key=lambda t: abs(math.log(parse_aspect(t)) - have))


def needs_extend(width, height, target, extend=True) -> bool:
    """One predicate for "this job outpaints": extend on and shape mismatched."""
    return bool(extend) and not aspect_matches(width, height, target)


def aspect_canvas(width, height, target):
    """Smallest even canvas at *target* that holds width x height unscaled."""
    want = parse_aspect(target)
    if width / height > want:
        cw, ch = width, width / want
    else:
        cw, ch = height * want, height
    import math

    return _even_up(math.ceil(cw - 1e-6)), _even_up(math.ceil(ch - 1e-6))


def _even_up(n) -> int:
    n = int(n)
    return n + (n % 2)


def _even_down(n) -> int:
    n = int(n)
    return max(2, n - (n % 2))


def calculate_aspect_padding(width, height, target):
    """Symmetric (top, bottom, left, right) padding that brings the frame to *target*."""
    cw, ch = aspect_canvas(width, height, target)
    if (width / height) / parse_aspect(target) - 1 > ASPECT_TOLERANCE:
        dy = max(0, ch - height)
        top = dy // 2
        return top, dy - top, 0, 0
    if 1 - (width / height) / parse_aspect(target) > ASPECT_TOLERANCE:
        dx = max(0, cw - width)
        left = dx // 2
        return 0, 0, left, dx - left
    return 0, 0, 0, 0


def calculate_square_padding(width, height):
    """
    Calculates symmetric padding required to pad the shorter dimension 
    of the media to hit a perfect 1:1 aspect ratio.
    
    Args:
        width: Int width of the asset.
        height: Int height of the asset.
        
    Returns:
        tuple: (top, bottom, left, right) padding as integers.
    """
    if width > height:
        # Landscape
        diff = width - height
        top = diff // 2
        bottom = diff - top
        left = 0
        right = 0
    elif height > width:
        # Portrait
        diff = height - width
        left = diff // 2
        right = diff - left
        top = 0
        bottom = 0
    else:
        # Already square
        top = bottom = left = right = 0
        
    return top, bottom, left, right


def master_size(width, height, target=None):
    """Master frame size: short side MASTER_SHORT, long side <= MASTER_LONG_CAP, even.

    *target* (a TARGET_ASPECTS key) sets the ratio; None keeps width:height.
    Square stays 2048x2048, 16:9 is 3640x2048 and 9:16 is 2048x3640.
    """
    ratio = parse_aspect(target) if target else width / height
    long_ratio = max(ratio, 1 / ratio)
    long_side = min(MASTER_LONG_CAP, MASTER_SHORT * long_ratio)
    short_side = long_side / long_ratio
    if ratio >= 1:
        return _even_down(round(long_side)), _even_down(round(short_side))
    return _even_down(round(short_side)), _even_down(round(long_side))


def budget_size(width, height, pixels):
    """Even size at width:height with at most *pixels* pixels; never upscales."""
    import math

    if width * height <= pixels:
        return _even_down(width), _even_down(height)
    scale = math.sqrt(pixels / (width * height))
    # The epsilon keeps a square exact: 2078 * sqrt(2048² / 2078²) is 2047.999...
    return _even_down(math.floor(width * scale + 1e-6)), _even_down(math.floor(height * scale + 1e-6))


def stereo_half_width(width, height, layout, projection="flat", half=None) -> bool:
    """True for a flat half-width SBS/TB file (half-SBS / half-TB).

    Its eyes are squeezed to half size; each is shown at the whole frame's
    aspect. *half* is the uploader's call (Post.stereo_half); None leaves it
    to the frame: 16:9 and 9:16 frames are half-width, full-width frames
    (2:1, 32:9, 9:8, 8:9) are not.
    """
    if projection != "flat" or layout not in ("sbs", "tb") or not width or not height:
        return False
    if half is not None:
        return bool(half)
    return aspect_matches(width, height, "16:9") or aspect_matches(width, height, "9:16")


def eye_aspect(width, height, layout="mono", projection="flat", half=None) -> float:
    """Shown aspect of one eye: SBS halves the width, TB halves the height. 1 if unknown.

    A half-width frame (stereo_half_width) shows each eye at the frame's aspect.
    A stereo 360° eye is shown 2:1 and a stereo 180° eye 1:1, whatever its frame.
    """
    if not width or not height:
        return 1.0
    if layout in ("sbs", "tb") and projection == "equirect360":
        return 2.0
    if layout in ("sbs", "tb") and projection == "equirect180":
        return 1.0
    if stereo_half_width(width, height, layout, projection, half):
        return width / height
    if layout == "sbs":
        return (width / 2) / height
    if layout == "tb":
        return width / (height / 2)
    return width / height


def has_audio_stream(video_path):
    """
    Checks if a video file contains at least one audio stream using ffprobe.
    """
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries",
             "stream=codec_name", "-of", "json", video_path],
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        data = json.loads(result.stdout)
        return len(data.get("streams", [])) > 0
    except Exception:
        return False


def get_video_codec(video_path):
    """Return the video stream codec name (e.g. 'hevc', 'h264') via ffprobe."""
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=codec_name", "-of", "csv=p=0", video_path],
            capture_output=True, text=True, timeout=5,
        )
        # A rotated stream's side data adds trailing CSV fields ("h264,").
        return result.stdout.strip().split(",")[0].strip().lower() or "unknown"
    except Exception:
        return "unknown"

def get_video_bitrate(video_path):
    """Return the container's overall bit rate in bits/s via ffprobe, or None."""
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=bit_rate",
             "-of", "csv=p=0", video_path],
            capture_output=True, text=True, timeout=5,
        )
        return int(result.stdout.strip())
    except Exception:
        return None

def log_pipeline_execution(item_name, kind, input_path, output_path, metrics, params=None):
    """
    Appends execution metrics, input/output paths, timing breakdown,
    and estimated cost to persistent log files inside logs/.

    Deliberately NOT inside output/ — output/ is mounted at /media by
    server/app.py (Range-capable static serving for the Reels
    player), so a log living there was silently public at
    /media/pipeline.log, leaking internal filesystem paths and per-job cost
    estimates to anyone who could reach the app.
    """
    import datetime
    from pathlib import Path

    out_dir = Path("logs")
    out_dir.mkdir(parents=True, exist_ok=True)
    
    timestamp = datetime.datetime.now(datetime.timezone.utc).isoformat()
    
    log_entry = {
        "timestamp": timestamp,
        "item_name": item_name,
        "kind": kind,
        "input_path": str(input_path) if input_path else None,
        "output_path": str(output_path),
        "metrics": metrics or {},
        "params": params or {},
    }
    
    # 1. JSON Lines log (logs/pipeline_log.jsonl)
    jsonl_path = out_dir / "pipeline_log.jsonl"
    with open(jsonl_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(log_entry) + "\n")

    # 2. Human-readable text log (logs/pipeline.log)
    txt_path = out_dir / "pipeline.log"
    total_t = metrics.get("total_time", 0.0) if metrics else 0.0
    total_c = metrics.get("total_cost", 0.0) if metrics else 0.0
    op_model = metrics.get("outpaint_model", "N/A") if metrics else "N/A"
    up_model = metrics.get("upscale_model", "N/A") if metrics else "N/A"
    
    with open(txt_path, "a", encoding="utf-8") as f:
        f.write(f"[{timestamp}] [{kind.upper()}] {item_name}\n")
        f.write(f"  Input File : {input_path}\n")
        f.write(f"  Out File   : {output_path}\n")
        f.write(f"  Total Time : {total_t}s | Est. Cost: ${total_c:.4f} USD\n")
        if metrics:
            f.write(f"  - Upload   : {metrics.get('upload_time', 0.0)}s\n")
            f.write(f"  - Outpaint : {metrics.get('outpaint_time', 0.0)}s | {op_model} | Cost: ${metrics.get('outpaint_cost', 0.0):.4f}\n")
            f.write(f"  - Upscale  : {metrics.get('upscale_time', 0.0)}s | {up_model} | Cost: ${metrics.get('upscale_cost', 0.0):.4f}\n")
            f.write(f"  - Master   : {metrics.get('master_time', 0.0)}s (Local Encode)\n")
        f.write("-" * 75 + "\n")
