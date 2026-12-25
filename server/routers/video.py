"""Video processing router — upload, job creation, SSE progress, and downloads."""

import functools
import json
import os
import shutil
import time
import uuid
from pathlib import Path
from typing import Literal
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse
from sse_starlette.sse import EventSourceResponse

from pipeline.utils import (
    TARGET_ASPECTS,
    calculate_square_padding,
    get_video_dimensions_and_duration,
    log_pipeline_execution,
    needs_extend,
)
from core import models as _models
from core.pricing import PricingError, validate_outpaint_source
from server.billing.parameters import LTX_NEGATIVE_PROMPT, model_defaults, video_parameters
from server.billing.runtime import failure_callback, lifecycle_callback, resolve_fal_key, success_callback
from server.billing.service import BillingError, create_billing_job, finalize_job_failure, require_billing_secrets, stage_fingerprint
from pipeline.video_worker import process_video
from pipeline.stereo_detect import detect_projection, detect_stereo, content_projection, fisheye360_verdict, fisheye_pair_stereo, fisheye_verdict, probe_metadata
from server import media as SM
from server import mvhevc
from server import upload_log
from server import output
from server import insta360, kill_switch, quotas, render_index, stage_convert, stage_labels, trust, upload_work
from server.extend_plus import jobs as extend_plus_jobs
from server.jobs import JobStatus, QueueFull, job_manager, public_result
from server.sse import job_progress_stream
from server.strip_location import strip_location
from server.social.auth import AuthContext, get_optional_auth, require_auth, require_auth_csrf, stage_owner_identity, stage_owner_matches, validate_origin
from server.routers import upload_parts as upload_parts_router
from server.social.database import get_db
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

router = APIRouter(prefix="/api/video", tags=["video"])

# stage_id -> (path, staged_at). Entries older than STAGE_TTL_S are evicted by
# cleanup_stale_uploads() (called periodically from server/app.py's lifespan)
# so an abandoned upload doesn't hold its temp file forever.
STAGED_UPLOADS: dict[str, tuple] = {}
STAGE_TTL_S = 6 * 3600

# Fields the worker branches on by exact string match (server/pipeline/video_worker.py) —
# an unrecognized value doesn't error there, it silently falls through to a
# default branch, so reject anything outside the known set up front instead.
_UPSCALE_ENGINES = {"fal", "none"}
_LTX_RESOLUTIONS = {"480p", "720p", "1080p"}
_LTX_TRANSFORMERS = {"high", "low", "both"}
_LTX25_ANCHORS = {"center", "top", "bottom", "left", "right", "top_left", "top_right", "bottom_left", "bottom_right"}
_SEEDVR_TARGETS = {"720p", "1080p", "1440p", "2160p"}
_BYTEDANCE_RES = {"1080p", "2k", "4k", "6k", "8k"}
_BYTEDANCE_FPS = {"30fps", "60fps"}
_BYTEDANCE_TIERS = {"fast", "standard", "pro"}


def _parse_ltx_loras(raw: str) -> list[dict]:
    """Parse the JSON-encoded ``ltx_loras`` form field into a validated list
    of LoRA dicts ({path, scale, transformer}), at most 3 entries. The worker
    passes these straight through to the fal.ai endpoint, so URLs are only
    sanity-checked here (http/https), not fetched."""
    raw = (raw or "").strip() if isinstance(raw, str) else raw
    if not raw:
        return []
    try:
        loras = json.loads(raw)
    except (TypeError, ValueError) as ex:
        raise HTTPException(status_code=400, detail=f"ltx_loras must be a JSON array: {ex}")
    if not isinstance(loras, list):
        raise HTTPException(status_code=400, detail="ltx_loras must be a JSON array of LoRA objects")
    if len(loras) > 3:
        raise HTTPException(status_code=400, detail="ltx_loras accepts at most 3 LoRAs")

    cleaned = []
    for i, lora in enumerate(loras):
        if not isinstance(lora, dict):
            raise HTTPException(status_code=400, detail=f"ltx_loras[{i}] must be an object")
        path = str(lora.get("path", "")).strip()
        if not path.startswith(("https://", "http://")):
            raise HTTPException(status_code=400, detail=f"ltx_loras[{i}].path must be an http(s) URL to a .safetensors file")
        try:
            scale = float(lora.get("scale", 1.0))
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail=f"ltx_loras[{i}].scale must be a number")
        if not 0.0 <= scale <= 2.0:
            raise HTTPException(status_code=400, detail=f"ltx_loras[{i}].scale must be between 0.0 and 2.0")
        transformer = str(lora.get("transformer", "both"))
        if transformer not in _LTX_TRANSFORMERS:
            raise HTTPException(status_code=400, detail=f"ltx_loras[{i}].transformer must be one of {sorted(_LTX_TRANSFORMERS)}")
        cleaned.append({"path": path, "scale": scale, "transformer": transformer})
    return cleaned


def _validate_video_form(
    upscale_engine, sharpening, ltx_resolution, seedvr_factor, seedvr_target,
    bytedance_target_res, bytedance_target_fps, bytedance_tier,
    trim_start, trim_duration, ltx_guidance=1.0,
):
    def check_enum(name, value, allowed):
        if value not in allowed:
            raise HTTPException(status_code=400, detail=f"Invalid {name}: {value!r} (expected one of {sorted(allowed)})")

    check_enum("upscale_engine", upscale_engine, _UPSCALE_ENGINES)
    check_enum("ltx_resolution", ltx_resolution, _LTX_RESOLUTIONS)
    check_enum("seedvr_target", seedvr_target, _SEEDVR_TARGETS)
    check_enum("bytedance_target_res", bytedance_target_res, _BYTEDANCE_RES)
    check_enum("bytedance_target_fps", bytedance_target_fps, _BYTEDANCE_FPS)
    check_enum("bytedance_tier", bytedance_tier, _BYTEDANCE_TIERS)

    if not 0.0 <= sharpening <= 1.0:
        raise HTTPException(status_code=400, detail="sharpening must be between 0.0 and 1.0")
    if not 1.0 <= seedvr_factor <= 4.0:
        raise HTTPException(status_code=400, detail="seedvr_factor must be between 1.0 and 4.0")
    if not 1.0 <= ltx_guidance <= 20.0:
        raise HTTPException(status_code=400, detail="ltx_guidance must be between 1.0 and 20.0")
    if trim_start < 0:
        raise HTTPException(status_code=400, detail="trim_start must be >= 0")
    if not 1.0 <= trim_duration <= 15.0:
        raise HTTPException(status_code=400, detail="trim_duration must be between 1.0 and 15.0")


# An upload ffprobe cannot read as a video.
UNREADABLE_VIDEO = "This file could not be read as a video. It may be damaged, or not a video file."


def cleanup_stale_uploads() -> int:
    now = time.time()
    stale = [sid for sid, entry in STAGED_UPLOADS.items() if now - entry[1] > STAGE_TTL_S]
    for sid in stale:
        entry = STAGED_UPLOADS.pop(sid, None)
        # entry[4]: the SBS copy of an Apple spatial video, if any.
        for path in (entry[0], entry[4] if len(entry) > 4 else None) if entry else ():
            if path and os.path.exists(path):
                try:
                    os.unlink(path)
                except OSError:
                    pass
    mvhevc.sweep_part_files()
    return len(stale)


@router.post("/upload")
def upload_video(
    request: Request,
    response: Response,
    file: UploadFile | None = File(None),
    # The other lens file of an Insta360 recording kept as one file per lens
    # (_00_ / _10_): the two are joined into one back-to-back 360° frame.
    pair: UploadFile | None = File(None),
    # Either file may come sent in parts (routers/upload_parts.py), by its id.
    upload_id: str | None = Form(None),
    pair_upload_id: str | None = Form(None),
    # Reply at once that the work is under way: a page reloaded mid-work then
    # finds it again (upload_work.pending), which a reply still waiting can't promise.
    defer: bool = Form(False),
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    """Stage an uploaded video file and return its metadata.

    Signed-in only and counted against the hourly upload budget. Plain `def`, not `async def` — this streams the upload to disk in chunks
    and calls a blocking, un-awaitable ffprobe subprocess
    (get_video_dimensions_and_duration). FastAPI runs sync route handlers in
    a worker thread, so the event loop (and every other request, including
    live SSE progress streams) no longer stalls while it runs.
    """
    validate_origin(request)
    if file is None and upload_id is None:
        raise HTTPException(status_code=400, detail="No file was sent")
    # A file sent in parts was counted against the hourly budget when it was opened.
    if upload_id is None and pair_upload_id is None:
        quotas.check_upload_rate(db, request, context)
    started = time.monotonic()
    stage_id = uuid.uuid4().hex[:10]
    staged_paths: list[str] = []
    names: list[str | None] = []
    try:
        for upload, key in ((file, upload_id), (pair, pair_upload_id)):
            if key is not None:
                path, name = upload_parts_router.claim(key, context, "video")
            elif upload is not None:
                path, _size = SM.stage_upload_stream(
                    upload.filename or "upload.mp4", upload.file,
                    SM.VIDEO_EXTS | stage_convert.VIDEO_EXTS, SM.max_video_upload_bytes(),
                )
                name = upload.filename
            else:
                continue
            staged_paths.append(path)
            names.append(name)
    except (SM.UploadRejected, SM.StagingFull, HTTPException) as ex:
        for path in staged_paths:
            Path(path).unlink(missing_ok=True)
        if isinstance(ex, HTTPException):
            raise
        if isinstance(ex, SM.StagingFull):
            raise quotas.storage_full_error(str(ex)) from ex
        raise HTTPException(status_code=400, detail=str(ex)) from ex
    owner = stage_owner_identity(request, response, context)
    work = functools.partial(_finish_upload, stage_id, staged_paths, names, owner, context.user.id, started)
    meta = upload_work.run(stage_id, context.user.id, work, names[0], defer)
    if meta is None:
        # Still converting: the page asks for the result (upload_result).
        response.status_code = 202
        return {"stage_id": stage_id, "processing": True}
    return meta


@router.get("/upload/{stage_id}")
def upload_result(stage_id: str, response: Response, context: AuthContext = Depends(require_auth)):
    """The metadata of an upload whose server work went on after its request
    replied: 202 while it runs, then the upload route's own reply or error."""
    try:
        meta = upload_work.result(stage_id, context.user.id)
    except upload_work.NotFound as ex:
        raise HTTPException(status_code=404, detail=str(ex)) from ex
    if meta is None:
        response.status_code = 202
        return {"stage_id": stage_id, "processing": True}
    return meta


def _finish_upload(stage_id: str, staged_paths: list[str], names: list[str | None], owner: str, user_id: int, started: float) -> dict:
    """Remux and read a staged upload, and save its geometry labels: the reply of upload_video.

    Nothing is re-encoded: the labels tell the player how to draw the file,
    and the media worker makes its copies once it is posted. Runs in
    upload_work, after the request may have replied.
    """
    dest_path, filename = staged_paths[0], names[0]
    if len(staged_paths) == 2:
        # One video per lens (_00_ / _10_): only the camera's software joins them well.
        for path in staged_paths:
            Path(path).unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=stage_labels.REFUSE_LENS_FILES)
    size_bytes = os.path.getsize(dest_path)
    # An MKV becomes an MP4. Its stereo and spherical metadata are read first:
    # the remux does not carry Matroska's StereoMode over.
    file_meta, projection = probe_metadata(dest_path), None
    remuxed = False
    try:
        if stage_convert.needs_convert(dest_path):
            projection = detect_projection(dest_path)
            converted_path = stage_convert.convert_video(dest_path)
            remuxed, dest_path = converted_path != dest_path, converted_path
    except stage_convert.ConvertFailed as ex:
        Path(dest_path).unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=str(ex)) from ex
    if remuxed:
        size_bytes = os.path.getsize(dest_path)
    # Before any copy leaves staging: the log bucket's, the post's, a render's.
    strip_location(dest_path)
    # Apple spatial video: the worker stacks its two views left | right, so
    # the dialog proposes SBS; the original stays the source of every 2D path.
    spatial = "sbs" if mvhevc.spatial_probe(dest_path) is not None else None

    STAGED_UPLOADS[stage_id] = (dest_path, time.time(), owner, filename, None, {})

    # Dims, padding and the stereo layout follow the frame as shown (rotation
    # applied): ffmpeg decodes rotated, so the left-eye crop sees display
    # orientation too, and the quote prices that shape.
    try:
        w, h, dur = get_video_dimensions_and_duration(dest_path, display=True)
    except ValueError as ex:
        # ffprobe found no video stream: a damaged file, or not a video at all.
        STAGED_UPLOADS.pop(stage_id, None)
        Path(dest_path).unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=UNREADABLE_VIDEO) from ex
    if spatial:
        w *= 2
    shown_w, shown_h = w, h
    top, bottom, left, right = calculate_square_padding(w, h)
    orientation = "LANDSCAPE" if w > h else ("PORTRAIT" if h > w else "SQUARE")
    upload_log.record(
        stage_id, "upload", kind="video", user_id=user_id, filename=filename,
        size_bytes=size_bytes, width=w, height=h, duration=round(dur, 2),
        ms=round((time.monotonic() - started) * 1000),
        **({"mvhevc": spatial} if spatial else {}),
    )
    upload_log.attach(stage_id, "source", dest_path, filename=filename)

    projection = projection or detect_projection(dest_path)
    if file_meta["cubemap"]:
        # YouTube's equi-angular cubemap: a 360° view the player unfolds (lens eac).
        projection = {"projection": "equirect360", "method": "metadata"}
    fisheye = fisheye360 = False
    if spatial:
        # Each decoded frame holds one view: nothing in it shows the pair.
        stereo = {"candidate": "sbs", "detected": True, "method": "mvhevc", "score": None}
    else:
        stereo_meta = file_meta if remuxed else None
        if file_meta["swapped"]:
            # Right eye first is still a pair: the eye_order label draws it.
            stereo_meta = {**file_meta, "layout": file_meta["swapped"], "inverted": False}
        stereo = detect_stereo(dest_path, shown_w, shown_h, kind="video", duration=dur, meta=stereo_meta)
        # Two circles of one scene that the content pass missed are a 3D pair.
        stereo = fisheye_pair_stereo(dest_path, shown_w, shown_h, stereo, projection["projection"], kind="video", duration=dur)
        fisheye = fisheye_verdict(dest_path, shown_w, shown_h, stereo, projection["projection"], kind="video", duration=dur)
        fisheye360 = fisheye360_verdict(dest_path, shown_w, shown_h, stereo, projection["projection"], kind="video", duration=dur)
        # No metadata names a view: a 2:1 picture (per eye) whose edges meet is 360°.
        if not (fisheye or fisheye360):
            projection = content_projection(dest_path, shown_w, shown_h, stereo, projection, kind="video", duration=dur)
    geometry = stage_labels.detect_labels(
        dest_path, file_meta, stereo, projection["projection"],
        stage_labels.fisheye_arrangement(stereo, fisheye, fisheye360), "video",
    )
    # The server's own view and 3D verdicts, kept apart from the geometry
    # labels (which go to the client and the post): Extend+ takes flat mono only.
    source = {"projection": projection["projection"], "fisheye": bool(fisheye or fisheye360), "stereo": bool(stereo["detected"])}
    STAGED_UPLOADS[stage_id] = (dest_path, STAGED_UPLOADS[stage_id][1], owner, filename, None, geometry, source)
    if geometry.get("pixel_aspect"):
        # The shape as shown, which the render squares the pixels to at its start.
        w = round(w * geometry["pixel_aspect"])
        top, bottom, left, right = calculate_square_padding(w, h)
        orientation = "LANDSCAPE" if w > h else ("PORTRAIT" if h > w else "SQUARE")
    return {
        "stage_id": stage_id,
        "filename": filename,
        "size_bytes": size_bytes,
        "width": w,
        "height": h,
        "duration": round(dur, 2),
        "orientation": orientation,
        "padding": {"top": top, "bottom": bottom, "left": left, "right": right},
        # Exact 2:1 / 1:2 frames may be full SBS / top-bottom stereo; the
        # Upload Studio pre-selects 3D when this says detected.
        "stereo": stereo,
        # VR180 / 360 metadata pre-selects the projection; outpainted
        # panoramas carry none, so the Upload Studio also offers it by hand.
        "projection": projection,
        # Raw fisheye (two circles of the same scene, or one in a 2D frame):
        # the Upload Studio pre-selects 180° and ticks the conversion.
        "fisheye": fisheye,
        # Raw back-to-back 360° camera file (two circles of different
        # scenes): pre-selects 360° and ticks its conversion.
        "fisheye360": fisheye360,
        "spatial": _spatial_meta(spatial, dest_path),
        # What the player needs to draw this file (server/social/geometry.py);
        # publish stores them on the post.
        "geometry": geometry,
        # A remuxed file: the browser plays this copy, not the one picked.
        **({"preview_url": f"/api/video/staged/{stage_id}"} if remuxed else {}),
    }


@router.get("/staged/{stage_id}")
def staged_video(stage_id: str, request: Request, context: AuthContext | None = Depends(get_optional_auth)):
    """The staged (converted) file of the caller's own upload."""
    from server.routers.image import _staged_file

    return _staged_file(STAGED_UPLOADS, stage_id, request, context)


def _process_normalized(video_path: str, **kwargs):
    """process_video on a copy of *video_path* left eye first, of square
    pixels and equirectangular (stage_convert.fix_video), which the upload
    no longer makes: the render pipeline reads the frame as stored. The copy
    is removed once the render has read it."""
    meta = probe_metadata(video_path)
    if not (meta["swapped"] or meta["cubemap"] or stage_convert.pixel_aspect(video_path) != 1):
        return process_video(video_path, **kwargs)
    source = Path(video_path)
    copy = source.with_name(f".{source.stem}-render-{uuid.uuid4().hex[:6]}{source.suffix}")
    shutil.copyfile(source, copy)
    fixed = str(copy)
    try:
        _w, raw_h, _d = get_video_dimensions_and_duration(fixed)
        fixed, _meta = stage_convert.fix_video(fixed, meta, raw_h)
        return process_video(fixed, **kwargs)
    finally:
        Path(fixed).unlink(missing_ok=True)
        copy.unlink(missing_ok=True)


def _spatial_sbs_copy(stage_id: str) -> str | None:
    """The left | right copy of a staged Apple spatial video, made on first
    use by a 3D render (server/mvhevc.py); None for any other upload or when
    it cannot be made in time."""
    from server.routers.uploads import staged_sbs_path

    made = staged_sbs_path(stage_id)
    entry = STAGED_UPLOADS.get(stage_id)
    if made or entry is None:
        return made
    sbs_path, _outcome = mvhevc.stage_as_sbs(entry[0])
    if sbs_path:
        STAGED_UPLOADS[stage_id] = (*entry[:4], sbs_path, *entry[5:])
    return sbs_path


def _spatial_meta(outcome: str | None, base_path: str) -> dict | None:
    """What became of an Apple spatial video; None for any other upload.

    Once converted, the fields above describe the SBS copy and "base" the
    original, which Extend, upscale, MAKE 3D, the quote and a 2D post use.
    """
    if outcome is None:
        return None
    if outcome != "sbs":
        return {"converted": False, "reason": outcome.removeprefix("2d: ")}
    w, h, _dur = get_video_dimensions_and_duration(base_path, display=True)
    top, bottom, left, right = calculate_square_padding(w, h)
    return {
        "converted": True, "reason": None,
        "base": {"width": w, "height": h, "padding": {"top": top, "bottom": bottom, "left": left, "right": right}},
    }


@router.post("/process")
def start_video_process(
    request: Request,
    stage_id: str = Form(...),
    prompt: str = Form(""),
    upscale_only: bool = Form(False),
    # None: a legacy caller that names no shape keeps today's square behaviour.
    target_aspect: str | None = Form(None),
    upscale_engine: str = Form("none"),
    sharpening: float = Form(0.0),
    # Empty: the same default the quote used (billing/parameters.py model_defaults).
    outpaint_model: str = Form(""),
    upscale_model: str = Form(""),
    ltx_resolution: str = Form("720p"),
    ltx_audio: bool = Form(True),
    ltx_guidance: float = Form(1.0),
    ltx_prompt_expansion: bool = Form(False),
    ltx_negative_prompt: str = Form(LTX_NEGATIVE_PROMPT),
    ltx_loras: str = Form(""),
    luma_resolution: str = Form("1080p"),
    minimax_resolution: str = Form("768p"),
    minimax_seed: str = Form(""),
    ltx25_resolution: str = Form("1080p"),
    ltx25_anchor: str = Form("center"),
    seedvr_factor: float = Form(2.0),
    seedvr_target: str = Form("1080p"),
    bytedance_target_res: str = Form("2k"),
    bytedance_target_fps: str = Form("30fps"),
    bytedance_tier: str = Form("fast"),
    bytedance_preset: str = Form("general"),
    bytedance_fidelity: str = Form("medium"),
    trim_enabled: bool = Form(False),
    trim_start: float = Form(0.0),
    trim_duration: float = Form(15.0),
    custom_outpaint_args: str = Form("{}"),
    custom_upscale_args: str = Form("{}"),
    payment_source: str = Form("credits"),
    quote_id: str | None = Form(None),
    # "sbs" / "tb": a 3D upload, upscaled whole so its eyes stay in place.
    stereo_layout: str = Form("mono"),
    # A 180° / 360° upload: the view its result keeps (listed in /api/uploads/mine).
    projection: Literal["flat", "equirect180", "equirect360"] = Form("flat"),
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    """Start a video job for a signed-in user.

    Every job takes a slot under the queue caps (429 QUEUE_FULL) before any
    billing; Fal-backed work additionally needs credits or BYOK.
    """
    validate_origin(request)
    _validate_video_form(
        upscale_engine, sharpening, ltx_resolution, seedvr_factor, seedvr_target,
        bytedance_target_res, bytedance_target_fps, bytedance_tier,
        trim_start, trim_duration, ltx_guidance,
    )
    if target_aspect is not None and target_aspect not in TARGET_ASPECTS:
        raise HTTPException(status_code=400, detail="Invalid target_aspect")
    if luma_resolution not in {"540p", "720p", "1080p"}:
        raise HTTPException(status_code=400, detail="Invalid luma_resolution")
    if minimax_resolution not in {"480p", "768p", "1080p"}:
        raise HTTPException(status_code=400, detail="Invalid minimax_resolution")
    if minimax_seed and not (minimax_seed.isascii() and minimax_seed.isdigit() and int(minimax_seed) <= 4294967295):
        raise HTTPException(status_code=400, detail="Invalid minimax_seed")
    if ltx25_resolution not in {"720p", "1080p"}:
        raise HTTPException(status_code=400, detail="Invalid ltx25_resolution")
    if ltx25_anchor not in _LTX25_ANCHORS:
        raise HTTPException(status_code=400, detail="Invalid ltx25_anchor")
    parsed_loras = _parse_ltx_loras(ltx_loras)
    try:
        custom_outpaint = _models.parse_custom_args(custom_outpaint_args)
    except ValueError as ex:
        raise HTTPException(status_code=400, detail=f"Invalid custom_outpaint_args: {ex}") from ex
    try:
        custom_upscale = _models.parse_custom_args(custom_upscale_args)
    except ValueError as ex:
        raise HTTPException(status_code=400, detail=f"Invalid custom_upscale_args: {ex}") from ex

    staged = STAGED_UPLOADS.get(stage_id)
    src_path = staged[0] if staged else None
    if not src_path or not os.path.exists(src_path):
        raise HTTPException(status_code=400, detail="Invalid or expired stage_id")
    # A foreign stage gets the same error as a missing one (no oracle).
    if not stage_owner_matches(staged[2] if len(staged) > 2 else None, request, context):
        raise HTTPException(status_code=400, detail="Invalid or expired stage_id")
    from server.routers.uploads import check_stereo_make

    check_stereo_make(stereo_layout, upscale_only)
    # An Apple spatial video is upscaled as its left | right copy; the quote
    # and fingerprint stay on the staged upload.
    job_src = (_spatial_sbs_copy(stage_id) if stereo_layout == "sbs" else None) or src_path
    width, height, _duration = get_video_dimensions_and_duration(src_path, display=True)
    submit_fingerprint = stage_fingerprint(src_path, width=width, height=height, duration=_duration)
    extend = (not upscale_only) and needs_extend(width, height, target_aspect or "1:1")
    cloud_required = extend or upscale_engine.casefold() == "fal"
    kill_switch.require_open(db, paid=cloud_required)
    params = video_parameters({
        "prompt": prompt,
        "upscale_only": upscale_only,
        "target_aspect": target_aspect,
        "upscale_engine": upscale_engine,
        "sharpening": sharpening,
        "outpaint_model": outpaint_model,
        "upscale_model": upscale_model,
        "ltx_resolution": ltx_resolution,
        "ltx_audio": ltx_audio,
        "ltx_guidance": ltx_guidance,
        "ltx_prompt_expansion": ltx_prompt_expansion,
        "ltx_negative_prompt": ltx_negative_prompt,
        "ltx_loras": parsed_loras,
        "luma_resolution": luma_resolution,
        "minimax_resolution": minimax_resolution,
        "minimax_seed": minimax_seed,
        "ltx25_resolution": ltx25_resolution,
        "ltx25_anchor": ltx25_anchor,
        "seedvr_factor": seedvr_factor,
        "seedvr_target": seedvr_target,
        "bytedance_target_res": bytedance_target_res,
        "bytedance_target_fps": bytedance_target_fps,
        "bytedance_tier": bytedance_tier,
        "bytedance_preset": bytedance_preset,
        "bytedance_fidelity": bytedance_fidelity,
        "trim_enabled": trim_enabled,
        "trim_start": trim_start,
        "trim_duration": trim_duration,
        "custom_outpaint_args": custom_outpaint,
        "custom_upscale_args": custom_upscale,
        "stereo_layout": stereo_layout,
    }, model_defaults(db))

    if cloud_required and extend:
        # Ray 3.2 reframe rejects sources over 10 s; refuse before the
        # reservation or any fal call (BYOK jobs never pass a quote).
        try:
            validate_outpaint_source(_duration, params)
        except PricingError as ex:
            raise HTTPException(status_code=400, detail={"code": "SOURCE_TOO_LONG", "message": str(ex)}) from ex

    owner_id = context.user.id
    fal_key = None
    lifecycle = None
    on_success = None
    on_failure = None
    # Take a queue slot before any billing; every exit below that does not
    # hand the job to the executor gives the slot back.
    try:
        job_id = job_manager.reserve_job(
            kind="video", owner_id=owner_id, paid=cloud_required,
            max_per_user=trust.limit(db, context.user, "jobs_per_user"),
        )
    except QueueFull as ex:
        raise quotas.queue_full_error(ex) from ex
    try:
        if cloud_required:
            try:
                require_billing_secrets()
                fal_key = resolve_fal_key(db, user_id=owner_id, payment_source=payment_source)
                stage_specs = []
                if extend:
                    stage_specs.append(("outpaint", params["outpaint_model"]))
                if params["upscale_engine"] == "fal":
                    stage_specs.append(("upscale", params["upscale_model"]))
                create_billing_job(
                    db,
                    user_id=owner_id,
                    job_id=job_id,
                    kind="video",
                    payment_source=payment_source,
                    stage_id=stage_id,
                    params=params,
                    quote_id=quote_id,
                    stage_specs=stage_specs,
                    fingerprint=submit_fingerprint,
                    daily_credit_cap=trust.limit(db, context.user, "daily_credits"),
                )
            except BillingError as ex:
                db.rollback()
                code = getattr(ex, "code", "")
                status = 402 if code == "INSUFFICIENT_CREDITS" else 429 if code == "DAILY_SPEND_CAP" else 503 if code == "BILLING_MISCONFIGURED" else 409
                raise HTTPException(status_code=status, detail={"code": code or "BILLING_ERROR", "message": str(ex)}) from ex
            except IntegrityError as ex:
                # Same-job retry raced the first submit: the winner owns the
                # reservation — report a conflict, not a 500.
                db.rollback()
                raise HTTPException(status_code=409, detail={"code": "BILLING_CONFLICT", "message": "This job was already submitted."}) from ex
            lifecycle = lifecycle_callback(job_id)
            on_success = success_callback(job_id)
            on_failure = failure_callback(job_id)
    except BaseException:
        job_manager.discard_job(job_id)
        raise

    kwargs = {
        "video_path": job_src,
        "prompt": params["prompt"],
        "fal_key": fal_key,
        "outpaint_model": params["outpaint_model"],
        "upscale_model": params["upscale_model"],
        "upscale_only": params["upscale_only"],
        "target_aspect": params["target_aspect"],
        "sharpening": params["sharpening"],
        "upscale_engine": params["upscale_engine"],
        "ltx_resolution": params["ltx_resolution"],
        "ltx_audio": params["ltx_audio"],
        "ltx_guidance": params["ltx_guidance"],
        "ltx_prompt_expansion": params["ltx_prompt_expansion"],
        "ltx_negative_prompt": params["ltx_negative_prompt"],
        "ltx_loras": params["ltx_loras"],
        "luma_resolution": params["luma_resolution"],
        "minimax_resolution": params["minimax_resolution"],
        "minimax_seed": params["minimax_seed"],
        "ltx25_resolution": params["ltx25_resolution"],
        "ltx25_anchor": params["ltx25_anchor"],
        "seedvr_factor": params["seedvr_factor"],
        "seedvr_target": params["seedvr_target"],
        "bytedance_target_res": params["bytedance_target_res"],
        "bytedance_target_fps": params["bytedance_target_fps"],
        "bytedance_tier": params["bytedance_tier"],
        "bytedance_preset": params["bytedance_preset"],
        "bytedance_fidelity": params["bytedance_fidelity"],
        "trim_enabled": params["trim_enabled"],
        "trim_start": params["trim_start"],
        "trim_duration": params["trim_duration"],
        "custom_outpaint_args": params["custom_outpaint_args"],
        "custom_upscale_args": params["custom_upscale_args"],
        "billing_callback": lifecycle,
        "stereo_layout": stereo_layout,
    }

    def postprocess(raw):
        if isinstance(raw, tuple) and len(raw) == 2 and isinstance(raw[1], dict):
            (outpaint_url, worker_path), metrics = raw
        else:
            (outpaint_url, worker_path), metrics = raw, {}
        rec = output.persist(worker_path, "video", job_id)
        # An Insta360 file's gravity reading stays with its upscale, for the 360° conversion.
        insta360.copy_trailer(src_path, rec["path"])
        rec["outpaint_url"] = outpaint_url
        rec["metrics"] = metrics

        if os.environ.get("SX_LIBX264", "1") == "1":
            _append_message(job_id, "Building H.264 preview proxy for browser playback…")
            preview = SM.make_web_preview(rec["path"])
            if preview:
                rec["preview"] = preview
                rec["preview_url"] = f"/api/video/jobs/{job_id}/download?kind=preview"

        try:
            log_pipeline_execution(
                item_name=os.path.basename(src_path),
                kind="video",
                input_path=src_path,
                output_path=rec["path"],
                metrics=metrics,
                params={"upscale_engine": params["upscale_engine"], "upscale_only": params["upscale_only"]},
            )
        except Exception:
            pass

        rec["download_url"] = f"/api/video/jobs/{job_id}/download"
        try:
            rec["width"], rec["height"], _ = get_video_dimensions_and_duration(rec["path"])
        except Exception:
            pass
        if stereo_layout != "mono":
            # An upscaled 3D file: it is published in its own layout.
            rec["stereo_layout"], rec["upscaled"] = stereo_layout, True
        return rec

    upload_log.link_job(job_id, stage_id)
    render_index.started(
        job_id, user_id=owner_id, kind="video", stage_id=stage_id,
        filename=staged[3] if len(staged) > 3 else None, stereo_layout=stereo_layout,
        projection=projection,
    )
    upload_log.record(
        stage_id, "process_queued", kind="video", job_id=job_id, user_id=owner_id,
        payment_source=payment_source if cloud_required else "local", params=params,
    )
    try:
        job_manager.submit(
            job_id,
            _process_normalized,
            kwargs,
            postprocess=postprocess,
            on_success=on_success,
            on_failure=on_failure,
        )
    except Exception as exc:
        job_manager.discard_job(job_id)
        upload_log.record(stage_id, "process_enqueue_failed", job_id=job_id, error=repr(exc))
        if cloud_required:
            finalize_job_failure(db, job_id, error_code="enqueue_failed")
        message = "Processing could not be queued."
        if cloud_required and payment_source.casefold() == "credits":
            message += " Reserved credits were released."
        raise HTTPException(
            status_code=503,
            detail={"code": "JOB_ENQUEUE_FAILED", "message": message},
        ) from exc
    return {"job_id": job_id, "status": "queued", "payment_source": payment_source if cloud_required else "local"}


def _append_message(job_id: str, msg: str) -> None:
    """Append a progress message to a job's record (thread-safe)."""
    rec = job_manager.get_job(job_id)
    if rec:
        with rec._lock:
            rec.messages.append(msg)


def _owned_job(job_id: str, context: AuthContext | None):
    rec = job_manager.get_job(job_id)
    if not rec or (rec.owner_id and (context is None or rec.owner_id != context.user.id)):
        raise HTTPException(status_code=404, detail="Job not found")
    return rec


@router.get("/jobs/{job_id}")
def get_job_status(job_id: str, context: AuthContext | None = Depends(get_optional_auth)):
    """Get snapshot of job status and progress."""
    rec = _owned_job(job_id, context)

    return {
        "job_id": rec.job_id,
        "kind": rec.kind,
        "status": rec.status.value,
        "phase": rec.phase,
        "progress": rec.progress,
        "elapsed": rec.elapsed,
        "messages": list(rec.messages),
        "result": public_result(rec.result),
        "error": rec.error,
    }


@router.post("/jobs/{job_id}/cancel", status_code=202)
def cancel_video_job(job_id: str, request: Request, context: AuthContext = Depends(require_auth_csrf)):
    """Cancel the caller's job: at once while queued, else before its next stage."""
    validate_origin(request)
    rec = job_manager.get_job(job_id)
    if not rec or rec.kind != "video" or rec.owner_id != context.user.id:
        raise HTTPException(status_code=404, detail="Job not found")
    if not job_manager.cancel(job_id):
        raise HTTPException(status_code=409, detail={"code": "JOB_FINISHED", "message": "This job has already finished."})
    return {"job_id": job_id, "status": rec.status.value}


# Not async: a job missing from memory is read back from R2 (blocking).
@router.get("/jobs/{job_id}/stream")
def stream_job_progress(
    job_id: str, request: Request, context: AuthContext | None = Depends(get_optional_auth)
):
    """SSE endpoint streaming job progress in real time."""
    rec = _owned_job(job_id, context)

    return EventSourceResponse(job_progress_stream(request, rec))


@router.get("/jobs/{job_id}/result")
def get_job_result(job_id: str, context: AuthContext | None = Depends(get_optional_auth)):
    """Get the completed job's result metadata and download URLs."""
    rec = _owned_job(job_id, context)
    return {
        "job_id": rec.job_id,
        "kind": rec.kind,
        "status": rec.status.value,
        "phase": rec.phase,
        "elapsed": rec.elapsed,
        "result": public_result(rec.result),
        "error": rec.error,
    }


@router.get("/jobs/{job_id}/download")
def download_video(
    job_id: str, kind: str = "master", context: AuthContext | None = Depends(get_optional_auth)
):
    """Download the completed job's master (HEVC) or preview (H.264) file."""
    rec = _owned_job(job_id, context)
    if rec.status != JobStatus.COMPLETE or not rec.result or extend_plus_jobs.result_withheld(job_id):
        raise HTTPException(status_code=404, detail="No completed result for this job")

    path_key = "preview" if kind == "preview" else "path"
    path_val = rec.result.get(path_key)
    if not path_val:
        raise HTTPException(status_code=404, detail="Requested file not found")

    p = Path(path_val).resolve()
    if not p.is_relative_to(output.job_dir(job_id).resolve()):
        raise HTTPException(status_code=400, detail="Invalid result path")
    if not output.fetch(job_id, p):
        raise HTTPException(status_code=404, detail="File not found")
    name = render_index.download_name(job_id, p, preview=path_key == "preview")
    return FileResponse(path=str(p), media_type="video/mp4", filename=name)