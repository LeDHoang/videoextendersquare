import json
import math
import os
import time
import tempfile
import uuid
import subprocess
import fal_client
from PIL import Image
from core import models as _models
from core.tooling import (
    ffms2_load_lines,
    find_ffms2_plugin,
    find_vspipe,
    find_znedi3_plugin,
    pick_encoder,
    znedi3_load_lines,
)
from pipeline.utils import (
    get_video_dimensions_and_duration,
    get_video_codec,
    get_video_bitrate,
    calculate_aspect_padding,
    calculate_square_padding,
    has_audio_stream,
    fetch_fal_result,
    attach_civitai_token,
    _even_up,
    master_size,
    needs_extend,
    parse_aspect,
    stream_rotation,
)
from pipeline import stereo_eyes
from pipeline.stereo_detect import eye_size

# Final 2K square scale. setsar=1 makes the pixels square too: scale alone
# records a stretched source's old shape as the sample aspect ratio, so a
# 720x1280 clip came out square but tagged 9:16 and played portrait.
def scale_vf(width: int, height: int) -> str:
    """The ffmpeg filter that makes a frame width x height with square pixels."""
    return f"scale={width}:{height}:flags=lanczos+accurate_rnd+full_chroma_int+full_chroma_inp,setsar=1"


def square_scale_vf(side: int) -> str:
    """The ffmpeg filter that makes a frame side x side with square pixels."""
    return scale_vf(side, side)


# Side of the square master every upscale engine delivers (2K).
MASTER_SIDE = 2048
SQUARE_UPSCALE_VF = square_scale_vf(MASTER_SIDE)


def native_square_side(width: int, height: int) -> int:
    """Side of the square a frame becomes with no upscale: its longer edge, made even for the encoders."""
    side = max(int(width), int(height))
    return side + side % 2


def master_dims(
    width: int, height: int, target: str, keep_shape: bool = False, upscale: bool = True,
    stereo_layout: str = "mono",
) -> tuple[int, int]:
    """(width, height) of the master delivered for a width x height frame.

    An upscale gives the 2K master at *target* (or at the frame's own shape
    when *keep_shape*). A kept shape is never smaller than the source, and a
    3D frame (*stereo_layout* "sbs" / "tb") is sized per eye, so both eyes
    keep their place. With no upscale the frame keeps its native size:
    square uses the longer edge as today, other targets keep the short side
    and take the long side from the target ratio.
    """
    if upscale and keep_shape:
        eye_w, eye_h = (width // 2, height) if stereo_layout == "sbs" else (width, height // 2) if stereo_layout == "tb" else (width, height)
        w, h = master_size(eye_w, eye_h, None)
        if w * h < eye_w * eye_h:
            w, h = _even_up(eye_w), _even_up(eye_h)
        return (2 * w, h) if stereo_layout == "sbs" else (w, 2 * h) if stereo_layout == "tb" else (w, h)
    if upscale:
        return master_size(width, height, target)
    if keep_shape:
        return _even_up(width), _even_up(height)
    if target == "1:1":
        side = native_square_side(width, height)
        return side, side
    ratio = parse_aspect(target)
    short = _even_up(min(int(width), int(height)))
    long_side = _even_up(math.ceil(short * max(ratio, 1 / ratio)))
    return (long_side, short) if ratio >= 1 else (short, long_side)

def extract_video_url(result):
    """
    Extracts the video URL from a fal.ai API result dictionary.
    """
    if not isinstance(result, dict):
        raise ValueError(f"Invalid result type from fal.ai, expected dict: {result}")
        
    if "video" in result and isinstance(result["video"], dict):
        return result["video"]["url"]
    elif "videos" in result and isinstance(result["videos"], list) and len(result["videos"]) > 0:
        return result["videos"][0]["url"]
    elif "url" in result:
        return result["url"]
        
    # Deep search fallback
    for key, value in result.items():
        if isinstance(value, dict) and "url" in value:
            return value["url"]
        elif key == "url":
            return value
            
    raise ValueError(f"Could not find output video URL in result: {result}")

def poll_job_status(
    handler, status_prefix, status_callback=None, timeout_s=1800.0,
    billing_callback=None, billing_stage=None,
):
    """
    Polls the status of an asynchronous fal-client job until it completes,
    fails, or exceeds *timeout_s* (default 30 minutes) — a stuck remote job
    used to hang this loop (and, with it, a whole worker thread) forever.

    With *billing_stage* set, a request fal reports failed, or whose result
    cannot be read, fails that billing stage here. So does a timeout, once
    fal accepts the cancel; when the cancel does not land the stage stays
    submitted for reconciliation. The caller captures the stage once the
    result is saved (see fetch_stage_result).
    """
    def fail_stage():
        if billing_callback and billing_stage:
            billing_callback("failed", billing_stage, getattr(handler, "request_id", None))

    start = time.time()
    while True:
        if time.time() - start > timeout_s:
            try:
                handler.cancel()
            except Exception:
                pass  # fal may still run it; reconciliation settles the stage
            else:
                fail_stage()
            raise TimeoutError(f"{status_prefix}: timed out after {timeout_s:.0f}s waiting on fal.ai")

        status = handler.status(with_logs=True)

        if isinstance(status, fal_client.Queued):
            pos = getattr(status, "position", 0)
            if status_callback:
                status_callback(f"{status_prefix}: Queued (position {pos})...")
        elif isinstance(status, fal_client.InProgress):
            logs = getattr(status, "logs", None)
            msg = f"{status_prefix}: In progress..."
            if logs and len(logs) > 0:
                last_log = logs[-1].get("message", "")
                if last_log:
                    msg = f"{status_prefix}: {last_log}"
            if status_callback:
                status_callback(msg)
        elif isinstance(status, fal_client.Completed):
            # fal_client reports a failed request as Completed with an error.
            error = getattr(status, "error", None)
            if error:
                fail_stage()
                raise RuntimeError(f"{status_prefix}: fal.ai job failed: {error}")
            if status_callback:
                status_callback(f"{status_prefix}: Completed!")
            break
        else:
            # Some other terminal/error status class — don't spin forever on it.
            status_name = type(status).__name__
            if status_callback:
                status_callback(f"{status_prefix}: {status_name}")
            if status_name.lower() in ("failed", "error"):
                fail_stage()
                raise RuntimeError(f"{status_prefix}: fal.ai job {status_name.lower()}")

        time.sleep(2.0)

    try:
        return handler.get()
    except Exception:
        fail_stage()
        raise


def fetch_stage_result(result, extract_url, dest_path, billing_callback=None, billing_stage=None):
    """Save a finished fal stage's result to *dest_path*, then capture the stage.

    A result that cannot be read or saved fails the stage instead: the user
    is not charged for an output they never get. Returns the result URL.
    """
    try:
        url = extract_url(result)
        fetch_fal_result(url, dest_path)
    except Exception:
        if billing_callback and billing_stage:
            billing_callback("failed", billing_stage, None)
        raise
    if billing_callback and billing_stage:
        billing_callback("completed", billing_stage, None)
    return url


def upscale_eyes(fal, model, eye_arguments, status_prefix, status_callback=None, billing_callback=None):
    """Run one fal upscale per eye of a 3D frame (left first) and return both results.

    Both calls share the job's one "upscale" billing stage: it is marked
    submitted here and settled by the caller, after the eyes are checked.
    """
    handlers = []
    for arguments in eye_arguments:
        handler = fal.submit(model, arguments=arguments)
        if billing_callback:
            billing_callback("submitted", "upscale", getattr(handler, "request_id", None))
        handlers.append(handler)
    return [
        poll_job_status(handler, f"{status_prefix} ({eye} eye)", status_callback)
        for handler, eye in zip(handlers, ("left", "right"))
    ]


def _eye_crops(width: int, height: int, layout: str) -> list[str]:
    """ffmpeg crops of the left and right eye of a width x height frame, even-sized for the encoder."""
    eye_w, eye_h = eye_size(layout, width, height)
    crop_w, crop_h = eye_w - eye_w % 2, eye_h - eye_h % 2
    x, y = (eye_w, 0) if layout == "sbs" else (0, eye_h)
    return [f"crop={crop_w}:{crop_h}:0:0", f"crop={crop_w}:{crop_h}:{x}:{y}"]


def _frame_at(video: str, at: float) -> Image.Image:
    """The frame shown *at* seconds into *video*."""
    dest = os.path.join(tempfile.gettempdir(), f"frame_{uuid.uuid4().hex[:8]}.png")
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-ss", f"{max(0.0, at):.3f}", "-i", video, "-frames:v", "1", dest],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        with Image.open(dest) as frame:
            return frame.convert("RGB")
    finally:
        if os.path.exists(dest):
            os.unlink(dest)


def _upscale_video_eyes(
    fal, model, arguments, source, layout, eye_master, uid, temp_paths,
    status_callback=None, billing_callback=None,
):
    """Upscale a 3D video one eye per fal call and return the eyes joined back
    in *layout*, each scaled to *eye_master* (width, height).

    A middle frame is checked for eyes that drifted apart (pipeline/stereo_eyes.py).
    Any failure, a mismatch included, fails the billing stage as a failed fal
    call does; it is captured only once the eyes are checked.
    """
    width, height, duration = get_video_dimensions_and_duration(source, display=True)
    eye_files = []
    try:
        eye_urls = []
        for eye, crop in zip(("left", "right"), _eye_crops(width, height, layout)):
            eye_path = os.path.join(tempfile.gettempdir(), f"eye_{eye}_{uid}.mp4")
            eye_files.append(eye_path)
            subprocess.run(
                ["ffmpeg", "-y", "-i", source, "-vf", crop, "-an",
                 "-c:v", "libx264", "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p", eye_path],
                check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
            eye_urls.append(fal.upload_file(eye_path))
        joined = os.path.join(tempfile.gettempdir(), f"fal_upscaled_vid_{uid}.mp4")
        temp_paths.append(joined)
        try:
            results = upscale_eyes(
                fal, model, [{**arguments, "video_url": url} for url in eye_urls],
                "Video Upscaling (FAL AI)", status_callback, billing_callback,
            )
            if status_callback:
                status_callback("Downloading upscaled eyes from fal.ai...")
            upscaled = []
            for eye, result in zip(("left", "right"), results):
                path = os.path.join(tempfile.gettempdir(), f"fal_upscaled_{eye}_{uid}.mp4")
                eye_files.append(path)
                fetch_fal_result(extract_video_url(result), path)
                upscaled.append(path)
            scale = scale_vf(*eye_master)
            stack = "hstack" if layout == "sbs" else "vstack"
            subprocess.run(
                ["ffmpeg", "-y", "-i", upscaled[0], "-i", upscaled[1],
                 "-filter_complex", f"[0:v]{scale}[l];[1:v]{scale}[r];[l][r]{stack}=inputs=2:shortest=1",
                 "-an", "-c:v", "libx264", "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p", joined],
                check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
            stereo_eyes.check_eyes(_frame_at(source, duration / 2), _frame_at(joined, duration / 2), layout)
        except Exception:
            if billing_callback:
                billing_callback("failed", "upscale", None)
            raise
        if billing_callback:
            billing_callback("completed", "upscale", None)
        return joined
    finally:
        for path in eye_files:
            if os.path.exists(path):
                os.unlink(path)


def _is_already_square(path: str, target=MASTER_SIDE) -> bool:
    """True if *path* already shows as the master size (skip a no-op scale).

    *target* is a square side or a (width, height) pair."""
    want = target if isinstance(target, tuple) else (target, target)
    try:
        w, h, _ = get_video_dimensions_and_duration(path, display=True)
        return (w, h) == tuple(want)
    except Exception:
        return False


def _is_rotated(path: str) -> bool:
    """True if *path*'s video stream carries a display rotation. False if unreadable."""
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_streams",
             "-of", "json", path],
            capture_output=True, text=True, check=True, timeout=15,
        )
        return stream_rotation(json.loads(result.stdout)["streams"][0]) != 0
    except Exception:
        return False


def _is_already_hevc(path: str) -> bool:
    """True if *path*'s video stream is already HEVC (h265/hevc)."""
    try:
        return get_video_codec(path) in ("hevc", "h265")
    except Exception:
        return False


# A stream copy keeps the source bitrate; above the HEVC encoders' 26 Mbps
# cap (core.tooling.HEVC_CANDIDATES) the master is re-encoded instead.
STREAM_COPY_MAX_BITRATE = 26_000_000


def _within_bitrate_cap(path: str) -> bool:
    """True if *path*'s probed bitrate is known and at or under the cap."""
    bitrate = get_video_bitrate(path)
    return bitrate is not None and bitrate <= STREAM_COPY_MAX_BITRATE


def _master_can_stream_copy(path: str, sharpening: float, target=MASTER_SIDE) -> bool:
    """True if *path* is already the deliverable 2K-square HEVC master, so the
    final encode can be replaced by a lossless stream copy.

    All of these must hold or a re-encode is still needed: already target
    dimensions (else scale), already HEVC (else codec conversion), no
    sharpening (else the cas filter needs a decode+encode), a bitrate
    within the cap (else the copy would keep an uncapped bitrate), and no
    display rotation (a copy keeps the rotation tag the master must not carry)."""
    return (
        sharpening <= 0.0
        and _is_already_square(path, target)
        and _is_already_hevc(path)
        and _within_bitrate_cap(path)
        and not _is_rotated(path)
    )


def process_video(
    video_path,
    prompt,
    fal_key=None,
    status_callback=None,
    outpaint_model="fal-ai/ltx-2.3-quality/outpaint",
    upscale_model="fal-ai/seedvr/upscale/video",
    upscale_only=False,
    sharpening=0.0,
    upscale_engine="fast",
    **kwargs,
):
    """
    Asynchronously processes a local video file: outpainting it to a 1:1 square aspect ratio
    and then upscaling the result to 2K.

    Thin wrapper around _process_video_impl that guarantees any intermediate
    temp file created before a failure is cleaned up — the impl's own
    end-of-function cleanup only runs on the success path, so an exception
    raised mid-encode used to leak the trimmed/outpainted temp files.
    """
    temp_paths: list[str] = []
    try:
        return _process_video_impl(
            video_path, prompt, temp_paths,
            fal_key=fal_key,
            status_callback=status_callback,
            outpaint_model=outpaint_model,
            upscale_model=upscale_model,
            upscale_only=upscale_only,
            sharpening=sharpening,
            upscale_engine=upscale_engine,
            **kwargs,
        )
    except Exception:
        for p in temp_paths:
            if p and os.path.exists(p):
                try:
                    os.unlink(p)
                except OSError:
                    pass
        raise


def _process_video_impl(
    video_path,
    prompt,
    temp_paths,
    fal_key=None,
    status_callback=None,
    outpaint_model="fal-ai/ltx-2.3-quality/outpaint",
    upscale_model="fal-ai/seedvr/upscale/video",
    upscale_only=False,
    sharpening=0.0,
    upscale_engine="fast",
    **kwargs,
):
    t0 = time.time()
    upload_time = 0.0
    outpaint_time = 0.0
    outpaint_cost = 0.0
    upscale_time = 0.0
    upscale_cost = 0.0
    master_time = 0.0

    # Use a per-call client instead of mutating the shared os.environ / the
    # module-level fal_client singleton — both are process-global state and
    # would race across concurrently running jobs with different keys.
    fal = fal_client.SyncClient(key=fal_key) if fal_key else fal_client.sync_client

    trim_enabled = bool(kwargs.get("trim_enabled", False))
    trim_start = float(kwargs.get("trim_start", 0.0))
    trim_duration = float(kwargs.get("trim_duration", 15.0))
    trim_duration = min(15.0, max(1.0, trim_duration))

    # Extra fal.ai arguments for CUSTOM(...) models (e.g. aspect_ratio,
    # resolution). Validated flat scalars; media URLs always stay
    # pipeline-managed. Applied only to non-stock models so the tuned stock
    # argument shapes can never be disturbed.
    def _extras(raw_key: str) -> dict:
        try:
            d = _models.parse_custom_args(kwargs.get(raw_key))
        except ValueError:
            d = {}
        d.pop("video_url", None)
        d.pop("image_url", None)
        return d

    use_extra_out = {} if _models.is_stock_outpaint_model(outpaint_model) else _extras("custom_outpaint_args")
    use_extra_up = {} if _models.is_stock_upscale_model(upscale_model) else _extras("custom_upscale_args")
    billing_callback = kwargs.get("billing_callback")

    video_to_process = video_path
    temp_trimmed_path = None

    if trim_enabled:
        if status_callback:
            status_callback(f"Trimming input clip: start={trim_start:.1f}s, duration={trim_duration:.1f}s (max 15s)...")
        uid_trim = uuid.uuid4().hex[:8]
        temp_trimmed_path = os.path.join(tempfile.gettempdir(), f"trimmed_source_{uid_trim}.mp4")
        temp_paths.append(temp_trimmed_path)

        # Stream-copy the trim when the source codec is copyable into mp4
        # (h264/hevc are the overwhelmingly common upload codecs) instead of
        # always re-encoding with libx264. This removes one redundant encode
        # from the pipeline. Input `-ss` seeks fast to the nearest keyframe
        # before the requested start; that keeps the operation lossless and
        # near-instant. Re-encode is the fallback for non-copyable codecs or
        # if the stream-copy produces an invalid file.
        codec = get_video_codec(video_path)
        copyable = codec in ("h264", "avc1", "hevc", "h265")
        if copyable:
            trim_cmd = [
                "ffmpeg", "-y",
                "-ss", str(trim_start),
                "-i", video_path,
                "-t", str(trim_duration),
                "-c", "copy",
                "-movflags", "+faststart",
                temp_trimmed_path
            ]
        else:
            trim_cmd = [
                "ffmpeg", "-y",
                "-ss", str(trim_start),
                "-i", video_path,
                "-t", str(trim_duration),
                "-c:v", "libx264", "-preset", "fast", "-crf", "17",
                "-c:a", "copy",
                temp_trimmed_path
            ]
        try:
            subprocess.run(trim_cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            if os.path.exists(temp_trimmed_path) and os.path.getsize(temp_trimmed_path) > 0:
                video_to_process = temp_trimmed_path
            else:
                raise OSError("stream-copy produced an empty file")
        except Exception as e:
            # Fall back to a frame-accurate re-encode for any failure.
            if status_callback:
                status_callback(f"Trimming fallback: {e}")
            try:
                trim_cmd = [
                    "ffmpeg", "-y",
                    "-ss", str(trim_start),
                    "-i", video_path,
                    "-t", str(trim_duration),
                    "-c:v", "libx264", "-preset", "fast", "-crf", "17",
                    "-c:a", "copy",
                    temp_trimmed_path
                ]
                subprocess.run(trim_cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                if os.path.exists(temp_trimmed_path) and os.path.getsize(temp_trimmed_path) > 0:
                    video_to_process = temp_trimmed_path
            except Exception as e2:
                if status_callback:
                    status_callback(f"Trimming failed: {e2}")

    if status_callback:
        status_callback("Analyzing video dimensions and duration...")

    # None is a legacy caller that names no shape: today's square behaviour.
    target_aspect = kwargs.get("target_aspect")
    extend_aspect = target_aspect or "1:1"
    # Keep shape: an upscale-only job that names a shape stays at its own ratio.
    keep_shape = upscale_only and target_aspect is not None
    skipped_stages = []

    # 1. Get video metadata (as shown: a rotated phone clip is portrait)
    width, height, duration = get_video_dimensions_and_duration(video_to_process, display=True)
    if extend_aspect == "1:1":
        top, bottom, left, right = calculate_square_padding(width, height)
    else:
        top, bottom, left, right = calculate_aspect_padding(width, height, extend_aspect)

    if status_callback:
        status_callback(f"Native size: {width}x{height}, Duration: {duration:.2f}s. Padding: top={top}, bottom={bottom}, left={left}, right={right}")

    if upscale_only:
        temp_outpaint_path = video_to_process
        outpaint_url = None
    else:
        if not needs_extend(width, height, extend_aspect):
            if status_callback:
                status_callback(
                    "Video is already square. Skipping outpainting phase." if extend_aspect == "1:1"
                    else f"Video is already {extend_aspect}. Skipping outpainting phase."
                )
            skipped_stages.append("outpaint")
            outpaint_url = None
            temp_outpaint_path = video_to_process
        else:
            if not fal_key and not os.environ.get("FAL_KEY"):
                raise ValueError("A Fal API key is required for cloud outpainting.")
            aspect_ratios = next(
                (e.get("aspect_ratios") for e in _models.VIDEO_OUTPAINT
                 if e["model"].lower() == (outpaint_model or "").lower()),
                None,
            )
            if aspect_ratios is not None and extend_aspect not in aspect_ratios:
                raise ValueError(f"{outpaint_model} cannot output {extend_aspect}; pick another model or shape.")
            source_limit = next(
                (e.get("max_source_seconds") for e in _models.VIDEO_OUTPAINT
                 if e["model"].lower() == (outpaint_model or "").lower()),
                None,
            )
            # 0.1 s slack: a stream-copy trim to exactly the limit can probe a
            # few frames long; the quote already enforced the requested length.
            if source_limit is not None and duration > float(source_limit) + 0.1:
                raise ValueError(
                    f"{outpaint_model} accepts a source of {source_limit} s or less "
                    f"(got {duration:.2f} s); trim the video to {source_limit} s or less."
                )
            if status_callback:
                status_callback("Uploading video file to fal.ai CDN...")
            t_up_start = time.time()
            video_url = fal.upload_file(video_to_process)
            upload_time = time.time() - t_up_start
            if status_callback:
                status_callback(f"Submitting video outpainting job to {outpaint_model}...")
            
            t_op_start = time.time()
            default_prompt = (
                "Seamlessly extend the background environment, cool lighting, "
                "neutral color temperature, matching original white balance and color palette."
            )
            model_lower = (outpaint_model or "").lower()
            # Exact ids first: both contain "reframe", and LTX 2.5 contains "ltx".
            if model_lower == "minimax/h3-max/reframe-video":
                # H3 captions the source itself, so the prompt and seed are
                # sent only when the user set them.
                minimax_resolution = kwargs.get("minimax_resolution", "768p")
                arguments = {"video_url": video_url, "aspect_ratio": extend_aspect, "resolution": minimax_resolution}
                if (prompt or "").strip():
                    arguments["prompt"] = prompt.strip()
                seed = str(kwargs.get("minimax_seed") or "").strip()
                if seed:
                    arguments["seed"] = int(seed)
                _, outpaint_cost = _models.estimate_outpaint_cost(
                    outpaint_model, duration=duration, resolution=minimax_resolution,
                )
            elif model_lower == "lightricks/ltx-2.5/reframe":
                # LTX 2.5 takes no prompt. Omitting placement centres the source.
                ltx25_resolution = kwargs.get("ltx25_resolution", "1080p")
                arguments = {"video_url": video_url, "aspect_ratio": extend_aspect, "resolution": ltx25_resolution}
                anchor = kwargs.get("ltx25_anchor", "center")
                if anchor and anchor != "center":
                    arguments["placement"] = {"anchor": anchor}
                _, outpaint_cost = _models.estimate_outpaint_cost(
                    outpaint_model, duration=duration, resolution=ltx25_resolution,
                )
            elif "luma" in model_lower or "reframe" in model_lower:
                # Ray 3.2 reframe: prompt is required, resolution sets the
                # per-second rate, and duration is left to default to the
                # source length (the source length was checked before upload).
                luma_resolution = kwargs.get("luma_resolution", "1080p")
                arguments = {
                    "video_url": video_url,
                    "prompt": (prompt or "").strip() or default_prompt,
                    "aspect_ratio": target_aspect or kwargs.get("luma_aspect_ratio", "1:1"),
                    "resolution": luma_resolution,
                }
                _, outpaint_cost = _models.estimate_outpaint_cost(
                    outpaint_model, duration=duration, resolution=luma_resolution,
                )
            elif "ltx" in model_lower:
                neg_prompt = kwargs.get("ltx_negative_prompt")
                if neg_prompt is None or not str(neg_prompt).strip():
                    neg_prompt = "yellow tint, sepia, warm cast, color distortion, discoloration, overexposure, oversaturated"

                ltx_frames = _models.frame_limits(outpaint_model, (9, 481))
                arguments = {
                    "video_url": video_url,
                    "prompt": prompt or default_prompt,
                    "negative_prompt": str(neg_prompt).strip(),
                    "enable_prompt_expansion": bool(kwargs.get("ltx_prompt_expansion", kwargs.get("ltx_enable_prompt_expansion", False))),
                    "aspect_ratio": target_aspect or kwargs.get("ltx_aspect_ratio", "1:1"),
                    "output_resolution": kwargs.get("ltx_resolution", "720p"),
                    "source_scale": float(kwargs.get("ltx_source_scale", 1.0)),
                    "video_strength": float(kwargs.get("ltx_video_strength", 1.0)),
                    "num_inference_steps": int(kwargs.get("ltx_steps", 15)),
                    "guidance_scale": float(kwargs.get("ltx_guidance", 1.0)),
                    "generate_audio": bool(kwargs.get("ltx_audio", True)),
                    "num_frames": max(ltx_frames[0], int(duration * 24 + 0.5) + 1),
                    "frames_per_second": 24,
                }
                if arguments["num_frames"] > ltx_frames[1]:
                    raise ValueError(f"LTX outpaint supports at most {ltx_frames[1]} frames; trim the source video.")
                if "/lora" in model_lower:
                    loras = kwargs.get("ltx_loras") or []
                    loras = [
                        l for l in loras
                        if isinstance(l, dict)
                        and isinstance(l.get("path"), str)
                        and l["path"].strip()
                    ]
                    if loras:
                        if len(loras) > 3:
                            raise ValueError("LTX outpaint accepts at most 3 LoRAs.")
                        arguments["loras"] = [{
                            "path": attach_civitai_token(str(l["path"]).strip()),
                            "scale": float(l.get("scale", 1.0)),
                            "transformer": str(l.get("transformer", "both")),
                        } for l in loras]
                _, outpaint_cost = _models.estimate_outpaint_cost(
                    outpaint_model, duration=duration,
                    resolution=kwargs.get("ltx_resolution", "720p"),
                    aspect=arguments["aspect_ratio"],
                )
            else:
                arguments = {
                    "video_url": video_url,
                    "prompt": prompt or default_prompt,
                    "aspect_ratio": extend_aspect,
                }
                _, outpaint_cost = _models.estimate_outpaint_cost(outpaint_model, duration=duration)

            if use_extra_out:
                arguments.update(use_extra_out)
                if status_callback:
                    status_callback(f"Custom outpaint args applied: {sorted(use_extra_out)}")
            
            handler = fal.submit(outpaint_model, arguments=arguments)
            if billing_callback:
                billing_callback("submitted", "outpaint", getattr(handler, "request_id", None))
            result = poll_job_status(
                handler, "Outpainting", status_callback,
                billing_callback=billing_callback, billing_stage="outpaint",
            )
            outpaint_time = time.time() - t_op_start


            if status_callback:
                status_callback("Downloading outpainted video for upscaling...")
            uid = uuid.uuid4().hex[:8]
            temp_outpaint_path = os.path.join(tempfile.gettempdir(), f"outpainted_video_temp_{uid}.mp4")
            temp_paths.append(temp_outpaint_path)
            outpaint_url = fetch_stage_result(
                result, extract_video_url, temp_outpaint_path, billing_callback, "outpaint",
            )

    # Determine output location
    uid = uuid.uuid4().hex[:8]
    output_video_path = os.path.join(tempfile.gettempdir(), f"delivery_4k_square_{uid}.mp4")
    if os.path.exists(output_video_path):
        os.unlink(output_video_path)
    # The 2K master size of the upscale engines (fal and studio).
    stereo_layout = kwargs.get("stereo_layout", "mono")
    master_w, master_h = master_dims(width, height, extend_aspect, keep_shape, stereo_layout=stereo_layout)

    t_up_stage_start = time.time()
    if upscale_engine == "fal":
        if not fal_key and not os.environ.get("FAL_KEY"):
            raise ValueError("A Fal API key is required for cloud upscaling.")
        if status_callback:
            status_callback("Uploading video file to fal.ai CDN for cloud upscale...")

        if stereo_layout != "mono":
            video_url_to_upscale = None  # A 3D frame is uploaded one eye at a time (_upscale_video_eyes).
        elif upscale_only or not outpaint_url:
            video_url_to_upscale = fal.upload_file(temp_outpaint_path)
        else:
            video_url_to_upscale = outpaint_url

        if status_callback:
            status_callback(f"Submitting video upscaling job to {upscale_model}...")

        upscale_lower = (upscale_model or "").lower()
        if "seedvr" in upscale_lower:
            arguments = {
                "video_url": video_url_to_upscale,
                "upscale_mode": kwargs.get("seedvr_mode", "factor"),
                "upscale_factor": float(kwargs.get("seedvr_factor", 2.0)),
                "target_resolution": kwargs.get("seedvr_target", "1080p"),
                "noise_scale": float(kwargs.get("seedvr_noise", 0.1)),
                "output_format": kwargs.get("seedvr_format", "X264 (.mp4)"),
                "output_quality": kwargs.get("seedvr_quality", "high"),
                "output_write_mode": "balanced",
            }
            _, upscale_cost = _models.estimate_upscale_cost(
                upscale_model, duration=duration,
                seedvr_target=kwargs.get("seedvr_target", "1080p"),
                # The outpainted canvas has the target shape, else the source shape.
                shape=(master_w, master_h) if outpaint_url else eye_size(stereo_layout, width, height),
            )
        elif "bytedance" in upscale_lower:
            arguments = {
                "video_url": video_url_to_upscale,
                "target_resolution": kwargs.get("bytedance_target_res", "2k"),
                # fal takes a number (24 to 120); our "30fps"/"60fps" labels key the price.
                "target_fps": int(str(kwargs.get("bytedance_target_fps", "30fps")).removesuffix("fps")),
                "enhancement_preset": kwargs.get("bytedance_preset", "general"),
                "enhancement_tier": kwargs.get("bytedance_tier", "fast"),
                "fidelity": kwargs.get("bytedance_fidelity", "medium"),
            }
            _, upscale_cost = _models.estimate_upscale_cost(
                upscale_model, duration=duration,
                bytedance_res=kwargs.get("bytedance_target_res", "2k"),
                bytedance_fps=kwargs.get("bytedance_target_fps", "30fps"),
                bytedance_tier=kwargs.get("bytedance_tier", "fast"),
            )
        else:
            arguments = {"video_url": video_url_to_upscale}
            _, upscale_cost = _models.estimate_upscale_cost(upscale_model, duration=duration)
        if stereo_layout != "mono":
            upscale_cost *= 2  # One call per eye.

        if use_extra_up:
            arguments.update(use_extra_up)
            if status_callback:
                status_callback(f"Custom upscale args applied: {sorted(use_extra_up)}")

        if stereo_layout != "mono":
            temp_fal_vid = _upscale_video_eyes(
                fal, upscale_model, arguments, temp_outpaint_path, stereo_layout,
                eye_size(stereo_layout, master_w, master_h), uid, temp_paths,
                status_callback=status_callback, billing_callback=billing_callback,
            )
        else:
            handler = fal.submit(upscale_model, arguments=arguments)
            if billing_callback:
                billing_callback("submitted", "upscale", getattr(handler, "request_id", None))
            result = poll_job_status(
                handler, "Video Upscaling (FAL AI)", status_callback,
                billing_callback=billing_callback, billing_stage="upscale",
            )

            if status_callback:
                status_callback("Downloading upscaled video from fal.ai...")

            temp_fal_vid = os.path.join(tempfile.gettempdir(), f"fal_upscaled_vid_{uid}.mp4")
            temp_paths.append(temp_fal_vid)
            fetch_stage_result(result, extract_video_url, temp_fal_vid, billing_callback, "upscale")

        # Probe for a working encoder
        encoder, encoder_opts = pick_encoder()

        # Determine best audio source stream
        audio_src = None
        if os.path.exists(temp_fal_vid) and has_audio_stream(temp_fal_vid):
            audio_src = temp_fal_vid
        elif os.path.exists(temp_outpaint_path) and has_audio_stream(temp_outpaint_path):
            audio_src = temp_outpaint_path
        elif has_audio_stream(video_to_process):
            audio_src = video_to_process

        vf_parts = [] if _is_already_square(temp_fal_vid, (master_w, master_h)) else [scale_vf(master_w, master_h)]
        if sharpening > 0.0:
            vf_parts.append(f"cas={sharpening}")
        vf_filter = ",".join(vf_parts)
        vf_args = ["-vf", vf_filter] if vf_filter else []

        if audio_src and audio_src != temp_fal_vid:
            cmd = [
                "ffmpeg", "-y",
                "-i", temp_fal_vid,
                "-i", audio_src,
                *vf_args,
                "-map", "0:v:0",
                "-map", "1:a:0",
                "-c:v", encoder
            ] + encoder_opts + ["-c:a", "copy", "-shortest", output_video_path]
        elif audio_src:
            cmd = [
                "ffmpeg", "-y",
                "-i", temp_fal_vid,
                *vf_args,
                "-c:v", encoder
            ] + encoder_opts + ["-c:a", "copy", output_video_path]
        else:
            cmd = [
                "ffmpeg", "-y",
                "-i", temp_fal_vid,
                *vf_args,
                "-c:v", encoder
            ] + encoder_opts + [output_video_path]

        # If the fal result is already the deliverable 2K-square HEVC master,
        # a lossless stream copy replaces the redundant re-encode entirely.
        if _master_can_stream_copy(temp_fal_vid, sharpening, (master_w, master_h)):
            if status_callback:
                status_callback(f"FAL result is already the {master_w}x{master_h} HEVC master — stream-copying (no re-encode).")
            copy_cmd = ["ffmpeg", "-y", "-i", temp_fal_vid]
            if audio_src and audio_src != temp_fal_vid:
                copy_cmd += ["-i", audio_src,
                             "-map", "0:v:0", "-map", "1:a:0",
                             "-c:v", "copy", "-c:a", "copy",
                             "-movflags", "+faststart", "-tag:v", "hvc1",
                             "-shortest", output_video_path]
            else:
                copy_cmd += ["-map", "0:v:0", "-c:v", "copy"]
                if audio_src:  # audio_src == temp_fal_vid, already an input
                    copy_cmd += ["-map", "0:a:0", "-c:a", "copy"]
                copy_cmd += ["-movflags", "+faststart", "-tag:v", "hvc1",
                             output_video_path]
            t_master_start = time.time()
            try:
                subprocess.run(copy_cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                master_time = time.time() - t_master_start
            except Exception:
                if status_callback:
                    status_callback("Stream-copy failed; falling back to re-encode.")
                t_master_start = time.time()
                subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                master_time = time.time() - t_master_start
        else:
            t_master_start = time.time()
            subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            master_time = time.time() - t_master_start

        if os.path.exists(temp_fal_vid):
            os.unlink(temp_fal_vid)
        upscale_time = time.time() - t_up_stage_start
    elif upscale_engine == "studio":
        if status_callback:
            status_callback("Performing studio-quality VapourSynth upscale (znedi3 + FineSharp). This will take a LONG time...")

        vpy_path = os.path.join(tempfile.gettempdir(), f"upscale_{uid}.vpy")

        # ffms2 decodes the coded frame and ignores the display rotation, so a
        # rotated clip is first re-encoded upright (ffmpeg applies the rotation).
        studio_source = temp_outpaint_path
        if _is_rotated(temp_outpaint_path):
            studio_source = os.path.join(tempfile.gettempdir(), f"studio_upright_{uid}.mp4")
            temp_paths.append(studio_source)
            subprocess.run(
                ["ffmpeg", "-y", "-i", temp_outpaint_path, "-map", "0:v:0",
                 "-c:v", "libx264", "-preset", "fast", "-crf", "17", studio_source],
                check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )

        # Same lines the ffms2/znedi3 health probes smoke-test (core.tooling).
        load_ffms2 = ffms2_load_lines(find_ffms2_plugin())
        load_znedi3 = znedi3_load_lines(find_znedi3_plugin())

        with open(vpy_path, "w") as f:
            f.write(f'''import vapoursynth as vs

core = vs.core
{load_ffms2}{load_znedi3}
abs_video_path = r'{os.path.abspath(studio_source)}'
clip = core.ffms2.Source(abs_video_path)
clip = core.znedi3.nnedi3(clip, field=1, dh=True, nsize=0, nns=3, qual=2, pscrn=2)
clip = core.resize.Spline36(clip, width={master_w}, height={master_h})
clip.set_output()
''')

        encoder, encoder_opts = pick_encoder()
        vspipe = find_vspipe()

        audio_src = video_to_process if has_audio_stream(video_to_process) else (temp_outpaint_path if has_audio_stream(temp_outpaint_path) else None)

        # Honour the user's sharpening slider instead of a hardcoded cas=0.5.
        vf_filter = f"cas={sharpening}" if sharpening > 0.0 else None

        ffmpeg_cmd = ["ffmpeg", "-y", "-i", "-"]
        if audio_src:
            ffmpeg_cmd += ["-i", audio_src]
        if vf_filter:
            ffmpeg_cmd += ["-vf", vf_filter]
        if audio_src:
            ffmpeg_cmd += ["-map", "0:v:0", "-map", "1:a:0", "-c:v", encoder, *encoder_opts, "-c:a", "copy", "-shortest"]
        else:
            ffmpeg_cmd += ["-c:v", encoder, *encoder_opts]
        ffmpeg_cmd += [output_video_path]

        # Piped directly (no shell, no string interpolation of paths into a
        # shell command) so this runs on Windows without Git Bash and isn't
        # vulnerable to a filename/path containing a quote character.
        stderr_log_path = os.path.join(tempfile.gettempdir(), f"studio_ffmpeg_stderr_{uid}.log")
        vspipe_proc = None
        ffmpeg_proc = None
        try:
            t_master_start = time.time()
            with open(stderr_log_path, "wb") as stderr_log:
                vspipe_proc = subprocess.Popen(
                    [vspipe, "-c", "y4m", vpy_path, "-"],
                    stdout=subprocess.PIPE,
                )
                ffmpeg_proc = subprocess.Popen(
                    ffmpeg_cmd,
                    stdin=vspipe_proc.stdout,
                    stdout=subprocess.DEVNULL,
                    stderr=stderr_log,
                )
                vspipe_proc.stdout.close()  # let ffmpeg own the read end (SIGPIPE-safe)
                ffmpeg_rc = ffmpeg_proc.wait()
                vspipe_rc = vspipe_proc.wait()
            master_time = time.time() - t_master_start

            if ffmpeg_rc != 0 or vspipe_rc != 0:
                tail = ""
                try:
                    with open(stderr_log_path, "r", errors="replace") as f:
                        tail = "\n".join(f.read().strip().splitlines()[-20:])
                except OSError:
                    pass
                raise RuntimeError(
                    f"Studio pipeline failed (vspipe rc={vspipe_rc}, ffmpeg rc={ffmpeg_rc}):\n{tail}"
                )
        finally:
            for proc in (vspipe_proc, ffmpeg_proc):
                if proc and proc.poll() is None:
                    proc.kill()
            if os.path.exists(vpy_path):
                os.unlink(vpy_path)
            if os.path.exists(stderr_log_path):
                os.unlink(stderr_log_path)
            if studio_source != temp_outpaint_path and os.path.exists(studio_source):
                os.unlink(studio_source)
        upscale_time = time.time() - t_up_stage_start
    else:
        # "none" keeps the frame's own resolution: shape it, do not upscale to 2K.
        target = (master_w, master_h)
        if upscale_engine == "none":
            src_w, src_h, _ = get_video_dimensions_and_duration(temp_outpaint_path, display=True)
            target = master_dims(src_w, src_h, extend_aspect, keep_shape, upscale=False)
        if status_callback:
            status_callback(
                f"Encoding the {target[0]}x{target[1]} master with no upscale..." if upscale_engine == "none"
                else "Performing hardware-accelerated 2K upscale via FFmpeg..."
            )

        vf_parts = [] if _is_already_square(temp_outpaint_path, target) else [scale_vf(*target)]
        if sharpening > 0.0:
            vf_parts.append(f"cas={sharpening}")
        vf_filter = ",".join(vf_parts)
        vf_args = ["-vf", vf_filter] if vf_filter else []

        encoder, encoder_opts = pick_encoder()

        audio_src = video_to_process if has_audio_stream(video_to_process) else (temp_outpaint_path if has_audio_stream(temp_outpaint_path) else None)
        if audio_src and audio_src != temp_outpaint_path:
            cmd = [
                "ffmpeg", "-y",
                "-i", temp_outpaint_path,
                "-i", audio_src,
                *vf_args,
                "-map", "0:v:0",
                "-map", "1:a:0",
                "-c:v", encoder
            ] + encoder_opts + ["-c:a", "copy", "-shortest", output_video_path]
        elif audio_src:
            cmd = [
                "ffmpeg", "-y",
                "-i", temp_outpaint_path,
                *vf_args,
                "-c:v", encoder
            ] + encoder_opts + ["-c:a", "copy", output_video_path]
        else:
            cmd = [
                "ffmpeg", "-y",
                "-i", temp_outpaint_path,
                *vf_args,
                "-c:v", encoder
            ] + encoder_opts + [output_video_path]

        # If the source is already the deliverable 2K-square HEVC master, a
        # lossless stream copy replaces the redundant re-encode.
        if _master_can_stream_copy(temp_outpaint_path, sharpening, target):
            if status_callback:
                status_callback(f"Source is already the {target[0]}x{target[1]} HEVC master — stream-copying (no re-encode).")
            copy_cmd = ["ffmpeg", "-y", "-i", temp_outpaint_path]
            if audio_src and audio_src != temp_outpaint_path:
                copy_cmd += ["-i", audio_src,
                             "-map", "0:v:0", "-map", "1:a:0",
                             "-c:v", "copy", "-c:a", "copy",
                             "-movflags", "+faststart", "-tag:v", "hvc1",
                             "-shortest", output_video_path]
            else:
                copy_cmd += ["-map", "0:v:0", "-c:v", "copy"]
                if audio_src:
                    copy_cmd += ["-map", "0:a:0", "-c:a", "copy"]
                copy_cmd += ["-movflags", "+faststart", "-tag:v", "hvc1",
                             output_video_path]
            t_master_start = time.time()
            try:
                subprocess.run(copy_cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                master_time = time.time() - t_master_start
            except Exception:
                if status_callback:
                    status_callback("Stream-copy failed; falling back to re-encode.")
                t_master_start = time.time()
                subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                master_time = time.time() - t_master_start
        else:
            t_master_start = time.time()
            subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            master_time = time.time() - t_master_start
        upscale_time = time.time() - t_up_stage_start
    
    # Clean up intermediate video
    if (
        not upscale_only
        and temp_outpaint_path != video_to_process
        and os.path.exists(temp_outpaint_path)
    ):
        os.unlink(temp_outpaint_path)
    if temp_trimmed_path and os.path.exists(temp_trimmed_path):
        os.unlink(temp_trimmed_path)

    total_time = time.time() - t0
    total_cost = outpaint_cost + upscale_cost

    metrics = {
        "total_time": round(total_time, 2),
        "total_cost": round(total_cost, 4),
        "upload_time": round(upload_time, 2),
        "outpaint_time": round(outpaint_time, 2),
        "outpaint_cost": round(outpaint_cost, 4),
        "outpaint_model": outpaint_model if not upscale_only else "SKIPPED",
        "upscale_time": round(upscale_time, 2),
        "upscale_cost": round(upscale_cost, 4),
        "upscale_engine": "FAL AI" if upscale_engine == "fal" else upscale_engine.upper(),
        "upscale_model": upscale_model if upscale_engine == "fal" else f"Local {upscale_engine.upper()}",
        "master_time": round(master_time, 2),
        "custom_outpaint_args": use_extra_out,
        "custom_upscale_args": use_extra_up if upscale_engine == "fal" else {},
        "skipped_stages": skipped_stages,
    }
        
    return (outpaint_url, output_video_path), metrics
