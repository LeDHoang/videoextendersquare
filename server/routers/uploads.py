"""Uploads router — publish staged or pipeline-rendered media as reels.

Single-file flow backing the /upload page: the user either skips the
extender (already-square source, or a 3D stereo upload with one square per
eye) or renders through the image/video pipeline first, fills in title/caption/tags/location, and Shares. The
publish step copies the chosen file into output/uploads/ (the one folder
the Upload page owns) and writes real user metadata via
reels.upsert_upload_meta so the item appears in Explore + Reels with
zeroed engagement instead of fake seeded numbers.
"""

import logging
import re
import shutil
import uuid
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal
from weakref import WeakValueDictionary

from fastapi import APIRouter, Depends, HTTPException, Request
from PIL import Image
from pydantic import BaseModel, field_validator
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from pipeline.stereo_detect import detect_single_fisheye, eye_size
from pipeline.utils import shown_image_size
from server import media as SM
from server import fisheye, insta360, kill_switch, media_store, metrics, mvhevc, output, quotas, render_index, stage_labels, storage_quota, trust, upload_log, upload_work, word_filter
from server.extend_plus import jobs as extend_plus_jobs
from server.jobs import JobStatus, job_manager, job_retention_seconds
from server.social.auth import AuthContext, aware, require_auth, require_auth_csrf, stage_owner_matches
from server.social.database import get_db
from server.social.geometry import GeometryError, check_geometry, normalize_geometry
from server.social.models import Post
from server.social.services import (
    MAX_POST_IMAGES, create_or_update_post, pending_post_card, post_card, shared_preview_urls, stereo_half_for,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/uploads", tags=["uploads"])

OUTPUT_DIR = Path("output")
UPLOAD_DIR = OUTPUT_DIR / "uploads"

_TITLE_MAX = 100
_CAPTION_MAX = 2200
_TAGS_MAX = 5
_TAG_RE = re.compile(r"^[a-z0-9_]{1,30}$")
# Most results one account lists (GET /mine).
MINE_LIMIT = 300


class UploadLocation(BaseModel):
    city: str = ""
    country: str = ""
    display_name: str = ""
    lat: float | None = None
    lon: float | None = None
    osm_id: str | int | None = None


class SlideSource(BaseModel):
    """One more image of a multi-image post: a staged upload or a finished job, never both."""

    stage_id: str | None = None
    job_id: str | None = None


class PublishRequest(BaseModel):
    kind: Literal["image", "video"]
    title: str
    caption: str = ""
    tags: list[str] = []
    location: UploadLocation = UploadLocation()
    # Exactly one source pointer is required.
    stage_id: str | None = None
    job_id: str | None = None
    # More images of a multi-image (slideshow) post, after the cover, in order.
    # Image posts only. extra_stage_ids is the older form: staged uploads only.
    extra_items: list[SlideSource] = []
    extra_stage_ids: list[str] = []
    # Stereoscopic layout of an as-is upload: "sbs" (side-by-side) or "tb"
    # (top-bottom), any frame with 64x64 per eye (check_stereo_frame); a
    # 16:9 or 9:16 flat frame is half-width. Every image of a slideshow must match.
    stereo_layout: Literal["mono", "sbs", "tb"] = "mono"
    # Flat SBS / TB only: True when the eyes are squeezed to half width,
    # False when full width, None to follow the frame (16:9 / 9:16 are half).
    stereo_half: bool | None = None
    # Spatial versions of a 2D post (stereo_convert depth_pack jobs, layout
    # "sbsd"): none, or one per stored file in order (cover, then extras).
    # Each is stored beside its file as <stem>-depth for the VR player.
    spatial_job_ids: list[str] = []
    visibility: Literal["public", "private"] = "public"
    comments_enabled: bool = True
    # How the VR player maps a video or photo: flat, or a VR180 / 360 equirectangular
    # panorama on a sphere around the viewer. Picked by hand, since
    # outpainted panoramas carry no spherical metadata.
    projection: Literal["flat", "equirect180", "equirect360"] = "flat"
    # A raw fisheye picture: two image circles side by side or stacked (a
    # dual-fisheye VR180 camera, e.g. Canon RF 5.2mm Dual Fisheye), or one
    # circle (a circular fisheye lens), shown as 180°, so it needs
    # equirect180 + sbs / tb (two circles) or mono (one). Two circles of
    # different scenes (a back-to-back 360° camera) are shown as 360°:
    # equirect360 + mono. The file is kept as it is; the post gets a lens
    # label (server/social/geometry.py) the player draws it by.
    fisheye: bool = False
    # Which half of a stereo frame is the left eye's, overriding what the
    # upload's metadata said; None keeps that.
    eye_order: Literal["lr", "rl"] | None = None

    def extras(self) -> list[SlideSource]:
        return self.extra_items or [SlideSource(stage_id=stage_id) for stage_id in self.extra_stage_ids if stage_id]

    @field_validator("title")
    @classmethod
    def _title_ok(cls, v: str) -> str:
        v = (v or "").strip()
        if not v:
            raise ValueError("title is required")
        if len(v) > _TITLE_MAX:
            raise ValueError(f"title must be ≤ {_TITLE_MAX} characters")
        return v

    @field_validator("caption")
    @classmethod
    def _caption_ok(cls, v: str) -> str:
        v = v or ""
        if len(v) > _CAPTION_MAX:
            raise ValueError(f"caption must be ≤ {_CAPTION_MAX} characters")
        return v

    @field_validator("tags")
    @classmethod
    def _tags_ok(cls, v: list[str]) -> list[str]:
        cleaned: list[str] = []
        for raw in v or []:
            t = str(raw or "").strip().lstrip("#").lower().replace(" ", "_")
            if not t:
                continue
            if not _TAG_RE.match(t):
                raise ValueError(
                    f"invalid tag {raw!r}: use 1-30 lowercase letters/numbers/_"
                )
            if t not in cleaned:
                cleaned.append(t)
        if len(cleaned) > _TAGS_MAX:
            raise ValueError(f"at most {_TAGS_MAX} tags")
        return cleaned


def _resolve_extra_images(
    req: "PublishRequest",
    request: Request,
    context: AuthContext,
) -> list[str]:
    """Validate and resolve a slideshow's extra images (staged uploads or finished jobs), in order."""
    extras = req.extras()
    if not extras:
        return []
    if req.kind != "image":
        raise HTTPException(status_code=400, detail="A video post holds exactly one video; images and videos cannot be mixed.")
    if len(extras) + 1 > MAX_POST_IMAGES:
        raise HTTPException(status_code=400, detail=f"An image post holds at most {MAX_POST_IMAGES} images.")
    pointers = [(req.stage_id, req.job_id), *((extra.stage_id, extra.job_id) for extra in extras)]
    if len(set(pointers)) != len(pointers):
        raise HTTPException(status_code=400, detail="The same image was added twice.")
    paths = []
    for extra in extras:
        path, _name = _resolve_source("image", extra.stage_id, extra.job_id, request, context)
        if extra.job_id:
            # _resolve_source checks a staged file's kind, not a job's.
            if Path(path).suffix.lstrip(".").lower() not in SM.IMAGE_EXTS:
                raise HTTPException(status_code=400, detail="A multi-image post holds images only.")
            layout = job_manager.get_job(extra.job_id).result.get("stereo_layout") or "mono"
            if layout != req.stereo_layout:
                raise HTTPException(status_code=422, detail="Every image of a post must be 2D, or the same 3D layout.")
        paths.append(path)
    return paths


_STEREO_NAMES = {"sbs": "side-by-side (2:1)", "tb": "top-bottom (1:2)"}


def _converted_layout(req: "PublishRequest", context: AuthContext) -> str | None:
    """Stereo layout of the caller's own MAKE 3D job (stereo_convert router), else None."""
    rec = job_manager.get_job(req.job_id) if req.job_id else None
    if not rec or not rec.result or rec.owner_id != context.user.id or rec.result.get("upscaled"):
        return None
    return rec.result.get("stereo_layout")


def _upscaled_layout(req: "PublishRequest", context: AuthContext) -> str | None:
    """3D layout of the caller's own upscale of a 3D upload, else None."""
    rec = job_manager.get_job(req.job_id) if req.job_id else None
    if not rec or not rec.result or rec.owner_id != context.user.id or not rec.result.get("upscaled"):
        return None
    return rec.result.get("stereo_layout")


def _check_stereo_pointer(req: "PublishRequest", context: AuthContext) -> None:
    """Stereo posts are published as-is or from a MAKE 3D job in that layout:
    extended renders are always 2D."""
    upscaled = _upscaled_layout(req, context)
    if upscaled:
        if req.stereo_layout != upscaled:
            raise HTTPException(
                status_code=422,
                detail=f"This upscale is 3D {_STEREO_NAMES[upscaled]}; publish it in that layout.",
            )
        return
    converted = _converted_layout(req, context)
    if converted == "sbsd":
        raise HTTPException(
            status_code=422,
            detail="This is the spatial version of an upload; send it in spatial_job_ids beside its 2D file.",
        )
    if converted:
        if job_manager.get_job(req.job_id).kind != req.kind:
            raise HTTPException(status_code=422, detail="This MAKE 3D render is a different media kind.")
        if req.stereo_layout != converted:
            raise HTTPException(
                status_code=422,
                detail=f"This MAKE 3D render is 3D {_STEREO_NAMES[converted]}; publish it in that layout.",
            )
        return
    if req.stereo_layout != "mono" and (req.job_id or not req.stage_id):
        raise HTTPException(
            status_code=422,
            detail="3D stereo posts are published as-is; extended renders are always 2D.",
        )


def check_projection_kind(projection: str, kind: str) -> None:
    """Only videos and photos are shown as 180° or 360°."""
    if projection != "flat" and kind not in ("video", "image"):
        raise HTTPException(status_code=422, detail="Only videos and photos can be published as 180° or 360°.")


def check_stereo_make(stereo_layout: str, upscale_only: bool) -> None:
    """A 3D upload is made only as an upscale of its whole frame, so both eyes
    keep their place; Extend would paint new picture across one eye's edge.
    Cloud AI upscales it one eye per call and checks the eyes still match."""
    if stereo_layout not in ("mono", "sbs", "tb"):
        raise HTTPException(status_code=400, detail="Invalid stereo_layout")
    if stereo_layout != "mono" and not upscale_only:
        raise HTTPException(status_code=400, detail="A 3D upload keeps its shape: Extend would break its eyes. Upscale it instead.")


def check_stereo_frame(layout: str, projection: str, width: int | None, height: int | None) -> None:
    """A stereo frame of any shape, in any projection, needs at least 64x64 per eye."""
    if layout == "mono":
        return
    if not width or not height:
        raise HTTPException(status_code=422, detail="Could not read the frame size of this 3D file.")
    eye_w, eye_h = eye_size(layout, width, height)
    if eye_w < 64 or eye_h < 64:
        raise HTTPException(status_code=422, detail="3D stereo frames need at least 64x64 per eye.")


def _fisheye_layout(req: "PublishRequest") -> str:
    """server.fisheye's layout for a fisheye post: "360" for a back-to-back
    pair posted as 360°, else its stereo layout."""
    return "360" if req.projection == "equirect360" else req.stereo_layout


def _insta360_up(job_id: str | None) -> tuple[float, float, float] | None:
    """The gravity an upscaled Insta360 photo's job kept (its result lost the
    camera's trailer); a staged file is read for its own."""
    rec = job_manager.get_job(job_id) if job_id else None
    up = rec.result.get("insta360_up") if rec and isinstance(rec.result, dict) else None
    return tuple(up) if isinstance(up, list) and len(up) == 3 else None


def _check_fisheye(req: "PublishRequest") -> None:
    """A fisheye upload is one video or photo, staged or upscaled, whose
    circles are converted into 180°: 3D (side-by-side or top-bottom) from two
    circles, 2D from one; or into a 2D 360° picture from a back-to-back pair."""
    if not req.fisheye:
        return
    if not (req.projection == "equirect180" or (req.projection == "equirect360" and req.stereo_layout == "mono")):
        raise HTTPException(
            status_code=422,
            detail=(
                "A fisheye upload is published as 180° (projection equirect180; stereo_layout sbs or tb for two "
                "circles, mono for one) or, from a back-to-back 360° camera, as 360° (equirect360, mono)."
            ),
        )
    if req.extras():
        raise HTTPException(status_code=422, detail="A fisheye photo is converted on its own: post it without other photos.")


def _publish_geometry(req: "PublishRequest", src_path: str) -> dict | None:
    """The labels a new post is drawn by: the stage's, with the uploader's choices applied.

    A detected fisheye lens is kept only when the post is published as
    fisheye (an EAC cubemap always). Labels that came only from detection
    and cannot apply to the chosen view are dropped, lens first, then tilt;
    a fisheye the uploader asked for that does not fit is refused (422).
    """
    labels = staged_labels(req.stage_id, req.kind)
    lens = labels.get("lens") or {}
    if lens.get("kind") == "fisheye" and not req.fisheye:
        labels.pop("lens")
    if req.fisheye:
        wanted = _fisheye_layout(req)
        if lens.get("kind") != "fisheye" or lens.get("arrangement") != wanted:
            # Ticked by hand, or a render of the upload: measured here.
            labels["lens"] = stage_labels.lens_label(src_path, wanted, req.kind)
            if wanted == "360" and req.kind == "image" and not labels.get("tilt"):
                labels["tilt"] = stage_labels.tilt_from_up(_insta360_up(req.job_id) or insta360.gravity_up(src_path))
    if req.eye_order:
        labels["eye_order"] = req.eye_order
    geometry = normalize_geometry({key: value for key, value in labels.items() if value})
    try:
        check_geometry(geometry, req.projection, req.stereo_layout)
        return geometry
    except GeometryError as exc:
        if req.fisheye:
            raise HTTPException(status_code=422, detail=exc.message) from exc
    for left_out in (("lens",), ("lens", "tilt")):
        trimmed = normalize_geometry({key: value for key, value in geometry.items() if key not in left_out})
        try:
            check_geometry(trimmed, req.projection, req.stereo_layout)
            return trimmed
        except GeometryError:
            continue
    return None


def _upright_size(source: str, kind: str) -> tuple[int | None, int | None]:
    if kind == "image":
        try:
            with Image.open(source) as img:
                size = img.size
            return shown_image_size(source, *size)
        except OSError:
            return None, None
    info = SM.probe_media_info(source) or {}
    return info.get("width"), info.get("height")


def _check_fisheye_frame(source: str, layout: str, kind: str = "video") -> None:
    """A dual-fisheye frame holds two circles side by side (a wide frame, posted
    as SBS) or stacked (a tall one, posted as TB); its conversion is what must
    pass as 180° 3D. A single circle may sit in a frame of any shape."""
    width, height = _upright_size(source, kind)
    if layout == "360":
        # Ticked by hand when the stage missed the circles (a camera unlike
        # the synthetic files it was tuned on), as a dual-fisheye pair can
        # be: only the frame's shape is checked.
        if not width or not height or width == height or min(max(width, height) // 2, min(width, height)) < 64:
            raise HTTPException(
                status_code=422,
                detail=(
                    "A back-to-back 360° fisheye frame holds two image circles side by side (a wide frame) or "
                    f"stacked (a tall one), each at least 64 px; got {width or '?'}x{height or '?'}."
                ),
            )
        return
    if layout == "mono":
        # The same vote the stage ran (two of three frames of a video).
        duration = None if kind == "image" else ((SM.probe_media_info(source) or {}).get("duration_ms") or 0) / 1000
        if not width or not height or not detect_single_fisheye(source, width, height, kind=kind, duration=duration):
            raise HTTPException(
                status_code=422,
                detail="A single-fisheye upload holds one round image circle on black in the middle of its frame; none was found.",
            )
        return
    if not width or not height or width == height or fisheye.layout_of(width, height) != layout:
        where = "side by side" if layout == "sbs" else "stacked top over bottom"
        raise HTTPException(
            status_code=422,
            detail=f"A dual-fisheye frame posted as {layout.upper()} holds two image circles {where}; got {width or '?'}x{height or '?'}.",
        )
    check_stereo_frame(layout, "equirect180", *fisheye.output_size(width, height))


def _check_stereo_sources(req: "PublishRequest", sources: list[str]) -> None:
    """Every file of a stereo post needs at least 64x64 per eye (check_stereo_frame)."""
    if req.stereo_layout == "mono":
        return
    for source in sources:
        info = SM.probe_media_info(source) or {}
        check_stereo_frame(req.stereo_layout, req.projection, info.get("width"), info.get("height"))


def _resolve_spatial_sources(
    req: "PublishRequest",
    request: Request,
    context: AuthContext,
    slot_count: int,
) -> list[str]:
    """Files of the spatial versions in spatial_job_ids, one per stored slot, checked
    to be the caller's finished depth_pack jobs made from the file at that slot."""
    if not req.spatial_job_ids:
        return []
    if req.stereo_layout != "mono":
        raise HTTPException(status_code=422, detail="A 3D stereo post has no separate spatial version.")
    if len(req.spatial_job_ids) != slot_count:
        raise HTTPException(status_code=422, detail="Send one spatial version per file of the post.")
    slots = [{"stage_id": req.stage_id, "job_id": req.job_id}]
    slots += [{"stage_id": extra.stage_id, "job_id": extra.job_id} for extra in req.extras()]
    paths = []
    for job_id, slot in zip(req.spatial_job_ids, slots):
        path, _name = _resolve_source(req.kind, None, job_id, request, context)
        rec = job_manager.get_job(job_id)
        if (rec.kind != req.kind or rec.result.get("stereo_layout") != "sbsd"
                or rec.result.get("converted_from") != slot):
            raise HTTPException(status_code=422, detail="This spatial version was not made from the file it is sent with.")
        paths.append(path)
    return paths


def _discard_stored(stored_files) -> None:
    """Remove every local file and R2 object a failed publish created."""
    candidates = [candidate for stored in stored_files for candidate in SM.derived_files(stored)]
    media_store.delete(media_store.rel_path(candidate) for candidate in candidates)
    for candidate in candidates:
        try:
            Path(candidate).unlink(missing_ok=True)
        except OSError:
            pass


# Captions run on a worker of their own: the speech model can take minutes on
# a long reel (and downloads its weights on first use), past Cloudflare's
# 100 s origin timeout, so publish returns first. Copies and posters are built
# by the media worker container (server/media_worker.py).
_captions_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="captions")
_derived_lock = threading.Lock()
_derived_futures: set[Future] = set()


def _submit_captions(dest: Path) -> Future:
    with _derived_lock:
        future = _captions_pool.submit(_build_captions, dest)
        _derived_futures.add(future)
    future.add_done_callback(_forget_derived_future)
    return future


def _forget_derived_future(future: Future) -> None:
    with _derived_lock:
        _derived_futures.discard(future)


def start_derived_pool() -> None:
    """Reopen the captions worker after shutdown_derived_pool (new lifespan)."""
    global _captions_pool
    with _derived_lock:
        if getattr(_captions_pool, "_shutdown", False):
            _captions_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="captions")


def shutdown_derived_pool(drain_s: float = 15.0) -> dict:
    """Drop queued captions jobs and wait up to *drain_s* for the running one.

    A dropped job leaves its post without captions. A job still running at
    the deadline is killed with the process and its .part file is swept at
    the next boot.
    """
    with _derived_lock:
        futures = list(_derived_futures)
    _captions_pool.shutdown(wait=False, cancel_futures=True)
    running = [future for future in futures if not future.done()]
    _done, not_done = wait(running, timeout=max(0.0, drain_s)) if running else (set(), set())
    return {
        "dropped": sum(1 for future in futures if future.cancelled()),
        "running": len(running),
        "unfinished": len(not_done),
    }


def rebuild_image_views(db, post) -> None:
    """Build again the 2D files of an image post after a view edit, like publish does.

    A stereo still gets a fresh left eye (an SBS and a TB crop can share a
    shape) with its poster and WebP renditions; a still made 2D gets the
    poster and renditions of the full frame. Best-effort: a failed file
    leaves that surface on what it had. The caller commits.
    """
    from server.social.services import rerecord_media_files

    stereo = post.stereo_layout if post.stereo_layout in ("sbs", "tb") else None
    stored = [OUTPUT_DIR / post.media_path, *(OUTPUT_DIR / slide.media_path for slide in post.slides)]
    for path in stored:
        if not media_store.fetch_local(path):
            logger.warning("The original of %s is neither on disk nor in R2", path.name)
            continue
        try:
            source = str(path)
            if stereo:
                source = SM.make_left_eye_rendition(
                    str(path), stereo, post.projection or "flat", force=True, half=post.stereo_half
                )
                if not source:
                    logger.warning("Could not rebuild the 2D view of %s", path.name)
                    continue
            SM.make_image_poster(source)
            SM.make_image_renditions(source, vr=not stereo)
        except Exception:
            logger.exception("Rebuilding the 2D view of %s raised", path.name)
    rerecord_media_files(db, [post.media_path])
    media_store.drop_local([sibling for path in stored for sibling in SM.derived_files(path)])


def backfill_captions(limit: int | None = None) -> int:
    """Caption live videos published before auto captions ran here; returns how many got captions.

    For scripts/batch_backfill_captions.py, not the boot task: the speech model
    can take minutes per reel, so each video runs here, one after another. A
    video whose captions are recorded is skipped. One with no speech is
    transcribed again on every run, since nothing marks it as checked.
    """
    from server.social.database import SessionLocal
    from server.social.models import Post

    root = UPLOAD_DIR.resolve()
    with SessionLocal() as db:
        rows = (
            db.query(Post.media_path, Post.media_files)
            .filter(Post.media_type == "video", Post.status == "published", Post.deleted_at.is_(None))
            .order_by(Post.created_at.desc())
            .all()
        )
    captioned = 0
    for rel, files in rows:
        if limit is not None and captioned >= limit:
            break
        dest = OUTPUT_DIR / rel
        try:
            # A recorded original may live only in R2; the job fetches it.
            if dest.resolve().parent != root or (files is None and not dest.is_file()):
                continue
        except OSError:
            continue
        if SM.derived_pending(dest) or SM.has_media_file(SM.captions_path(dest), files):
            continue
        built = []
        # Pending keeps the boot requeue off this file while it is fetched and transcribed.
        SM.mark_derived_pending(dest)
        _run_derived_job(dest, rel, lambda: built.append(_build_captions(dest)))
        captioned += bool(built and built[0])
    return captioned


def _record_files(dest: Path) -> None:
    """Store what a step built on the post: readers serve recorded files only."""
    from server.social.database import SessionLocal
    from server.social.services import rerecord_media_files

    try:
        with SessionLocal() as db:
            rerecord_media_files(db, [media_store.rel_path(dest)])
            db.commit()
    except Exception:
        logger.exception("Could not record the files of %s", dest.name)


def _wants_vr2k(dest: Path, stereo: str | None = None) -> bool:
    """False for a video already 2k per eye or less: its rendition would only re-encode it."""
    info = SM.probe_media_info(str(dest)) or {}
    if SM.vr2k_shrinks(info.get("width"), info.get("height"), stereo):
        return True
    logger.info("No VR rendition for %s: %sx%s is already 2k or less", dest.name, info.get("width"), info.get("height"))
    return False


def _build_captions(dest: Path) -> bool:
    """Background, last, on the captions worker: auto captions, when the speech model can run here.

    Unlike the steps above, no file is the usual outcome (no model, no
    audio, no speech), so only an error counts as a failure. True when
    captions were written.
    """
    # The media worker may have dropped the original once R2 held it.
    fetched = not dest.is_file()
    if fetched and not media_store.fetch_local(dest):
        logger.warning("The original of %s is neither on disk nor in R2; no captions", dest.name)
        return False
    try:
        built = SM.make_captions(str(dest))
    except Exception:
        logger.exception("Building the captions of %s raised", dest.name)
        metrics.incr("derived_failed")
        built = None
    if built:
        _record_files(dest)
    # R2 holds them now; the worker drops the original once it has its copies.
    media_store.drop_local([SM.captions_path(dest), *([dest] if fetched else [])])
    return bool(built)


def _fetch_inputs(dest: Path, rel: str) -> bool:
    """Bring a dropped original back from R2, with the siblings its post records.

    The generators then reuse those siblings instead of encoding them again.
    A fresh publish has everything on disk and fetches nothing.
    """
    if dest.is_file():
        return True
    from server.social.database import SessionLocal
    from server.social.models import Post

    with SessionLocal() as db:
        files = db.query(Post.media_files).filter(Post.media_path == rel).scalar() or {}
    if not media_store.fetch_local(dest):
        return False
    for path in SM.derived_files(dest)[1:]:
        # No generator reads the spatial version.
        if SM.has_media_file(path, files) and path != SM.depth_sibling_path(str(dest)):
            media_store.fetch_local(path)
    return True


def _run_derived_job(dest: Path, rel: str, build, trace_id: str | None = None) -> None:
    """Run *build* for a published upload, then tidy up whatever happened."""
    from server.routers import reels as reels_router

    started = time.monotonic()
    outcome, error = "ok", None
    try:
        if _fetch_inputs(dest, rel):
            build()
        else:
            logger.warning("The original of %s is neither on disk nor in R2", dest.name)
            metrics.incr("derived_failed")
            outcome = "original_missing"
    except Exception as ex:
        logger.exception("Derived assets of %s failed", dest.name)
        metrics.incr("derived_failed")
        outcome, error = "error", repr(ex)
    finally:
        upload_log.record(
            trace_id, "assets_built", outcome=outcome, error=error,
            ms=round((time.monotonic() - started) * 1000),
            files=[path.name for path in SM.derived_files(dest)[1:] if path.is_file()],
        )
        SM.discard_part_files(dest)
        SM.clear_derived_pending(dest)
        # R2 holds the post now, deleted or not.
        media_store.drop_local(SM.derived_files(dest))
        reels_router.invalidate_scan_cache()


def _slugify(text: str, fallback: str = "upload") -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")
    return (slug[:60] or fallback)


def _resolve_source(
    kind: str,
    stage_id: str | None,
    job_id: str | None,
    request: Request,
    context: AuthContext,
) -> tuple[str, str]:
    """Return (source_path, original_filename) for exactly one pointer."""
    if bool(stage_id) == bool(job_id):
        raise HTTPException(
            status_code=400,
            detail="Provide exactly one of stage_id (skip-extend) or job_id (extended).",
        )
    if job_id:
        rec = job_manager.get_job(job_id)
        if not rec or rec.status != JobStatus.COMPLETE or not rec.result or extend_plus_jobs.result_withheld(job_id):
            raise HTTPException(status_code=400, detail="job_id has no completed result")
        # Paid (cloud) jobs carry an owner — cross-user publish is forbidden.
        # Owner-less free/local jobs keep the legacy behavior (12-hex
        # unguessable job_id + completed-result requirement).
        if rec.owner_id and rec.owner_id != context.user.id:
            raise HTTPException(status_code=403, detail="job_id does not belong to this account")
        worker_path = rec.result.get("path")
        if not worker_path or not output.fetch(job_id, worker_path):
            raise HTTPException(status_code=400, detail="job result file is missing")
        return worker_path, Path(worker_path).name
    # Staged skip-extend path: look in both routers' staging maps.
    from server.routers import image as image_router
    from server.routers import video as video_router

    staged = image_router.STAGED_UPLOADS.get(stage_id or "")
    if staged is None:
        staged = video_router.STAGED_UPLOADS.get(stage_id or "")
    if staged is None:
        raise HTTPException(status_code=400, detail="Invalid or expired stage_id")
    staged_owner = staged[2] if len(staged) > 2 else None
    if not stage_owner_matches(staged_owner, request, context):
        raise HTTPException(status_code=403, detail="stage_id does not belong to this account")
    src_path = staged[0]
    if not Path(src_path).is_file():
        raise HTTPException(status_code=400, detail="Staged file is missing")
    staged_ext = Path(src_path).suffix.lstrip(".").lower()
    allowed = SM.IMAGE_EXTS if kind == "image" else SM.VIDEO_EXTS
    if staged_ext not in allowed:
        raise HTTPException(
            status_code=400,
            detail=f"Staged file is .{staged_ext}, expected {'image' if kind == 'image' else 'video'}",
        )
    return src_path, Path(src_path).name


def staged_filename(stage_id: str | None) -> str | None:
    """The name a staged upload had on the user's device, or None."""
    from server.routers import image as image_router
    from server.routers import video as video_router

    staged = image_router.STAGED_UPLOADS.get(stage_id or "") or video_router.STAGED_UPLOADS.get(stage_id or "")
    return staged[3] if staged and len(staged) > 3 else None


def staged_sbs_path(stage_id: str | None) -> str | None:
    """The left | right copy of a staged Apple spatial video, or None (server/mvhevc.py)."""
    from server.routers import video as video_router

    staged = video_router.STAGED_UPLOADS.get(stage_id or "")
    path = staged[4] if staged and len(staged) > 4 else None
    return path if path and Path(path).is_file() else None


def staged_is_spatial(stage_id: str | None) -> bool:
    """True when the staged video is an Apple spatial video (server/mvhevc.py)."""
    from server.routers import video as video_router

    staged = video_router.STAGED_UPLOADS.get(stage_id or "")
    return bool(staged) and mvhevc.spatial_probe(staged[0]) is not None


# A video goes live at publish, playing its original until the media worker's
# copies exist, when every browser plays that original as it is: H.264 in an
# MP4 or MOV, flat 2D with no geometry labels, no larger than the player's
# H.264 limit (masterPlayable in ui/assets/reels.html) and light enough to
# stream in a feed or an Explore tile. Owner's decision 2026-12-17.
ORIGINAL_MAX_PIXELS = 4096 * 2304
ORIGINAL_MAX_MBPS = 20.0
_ORIGINAL_EXTS = {"mp4", "mov", "m4v"}


def original_stands_in(post) -> bool:
    """True when *post*'s original can play everywhere until its copies exist."""
    info = (post.media_files or {}).get(post.media_path) or {}
    width, height, size = info.get("width"), info.get("height"), info.get("bytes")
    seconds = (post.duration_ms or 0) / 1000
    if info.get("codec") != "h264" or Path(post.media_path).suffix.lstrip(".").lower() not in _ORIGINAL_EXTS:
        return False
    if (post.stereo_layout or "mono") != "mono" or (post.projection or "flat") != "flat" or post.geometry:
        return False
    if not (width and height and size and seconds > 0) or width * height > ORIGINAL_MAX_PIXELS:
        return False
    return size * 8 / seconds / 1_000_000 <= ORIGINAL_MAX_MBPS


def staged_labels(stage_id: str | None, kind: str) -> dict:
    """The geometry labels the stage detected (server/stage_labels.py); {} when none."""
    from server.routers import image as image_router
    from server.routers import video as video_router

    staged = (video_router.STAGED_UPLOADS if kind == "video" else image_router.STAGED_UPLOADS).get(stage_id or "")
    return dict(staged[5] or {}) if staged and len(staged) > 5 else {}


def _live_stages(user_id: str) -> list[dict]:
    """The user's staged uploads that can still be processed or published."""
    from server.routers import image as image_router
    from server.routers import video as video_router

    owner = f"user:{user_id}"
    now = time.time()
    stages = []
    for kind, module in (("image", image_router), ("video", video_router)):
        for stage_id, entry in list(module.STAGED_UPLOADS.items()):
            if entry[2] != owner or now - entry[1] > module.STAGE_TTL_S or not Path(entry[0]).is_file():
                continue
            stages.append({
                "stage_id": stage_id,
                "kind": kind,
                "filename": entry[3] if len(entry) > 3 else None,
                "staged_at": datetime.fromtimestamp(entry[1], timezone.utc).isoformat(),
            })
    return stages


def _render_item(row, expires_at: datetime | None) -> dict:
    download = f"/api/{row.kind}/jobs/{row.id}/download"
    if row.kept and row.file_name:
        prefix = output._r2_prefix(row.id)
        # The H.264 preview plays in any browser; the HEVC master may not.
        media_url = media_store.public_url(prefix + (row.preview_name or row.file_name))
        thumb_url = media_store.public_url(prefix + row.thumb_name) if row.thumb_name else None
        # The master too when media_url is its preview: a headset may play it.
        master_url = media_store.public_url(prefix + row.file_name) if row.preview_name else None
    else:
        record = job_manager.get_job(row.id) if job_manager.is_live(row.id) else None
        preview = bool(record and isinstance(record.result, dict) and record.result.get("preview"))
        media_url = f"{download}?kind=preview" if preview else download
        thumb_url = master_url = None
    return {
        "job_id": row.id,
        "kind": row.kind,
        "role": row.role,
        "source_stage_id": row.source_stage_id,
        "source_job_id": row.source_job_id,
        "filename": row.filename,
        "status": row.status,
        "kept": bool(row.kept),
        "post_id": row.post_id,
        "stereo_layout": row.stereo_layout,
        "projection": row.projection or "flat",
        "created_at": aware(row.created_at).isoformat(),
        "updated_at": aware(row.updated_at).isoformat(),
        "expires_at": expires_at.isoformat() if expires_at else None,
        "download_url": download,
        "media_url": media_url,
        "thumb_url": thumb_url,
        "master_url": master_url,
    }


@router.get("/mine")
def my_uploads(
    sort: Literal["added", "last_action"] = "last_action",
    context: AuthContext = Depends(require_auth),
    db: Session = Depends(get_db),
):
    """The caller's job results (made square, MAKE 3D, spatial) and their staged uploads still alive.

    A result is listed while its files can be read: 30 days once R2 holds them
    (``kept``), else as long as this process keeps the job.
    """
    from server.routers.image import STAGE_TTL_S
    from server.social.models import UserRender

    now = datetime.now(timezone.utc)
    kept_for = timedelta(days=upload_log.JOB_RESULT_DAYS)
    memory_for = timedelta(seconds=job_retention_seconds())
    order = UserRender.created_at if sort == "added" else UserRender.updated_at
    rows = (
        db.query(UserRender)
        .filter(UserRender.user_id == context.user.id, UserRender.created_at >= now - kept_for)
        .order_by(order.desc())
        .limit(MINE_LIMIT)
        .all()
    )
    items = []
    for row in rows:
        # An Extend+ job runs in the gpu-dispatcher, not in this process.
        live = extend_plus_jobs.is_live(db, row.id) if row.role == "ext180" else job_manager.is_live(row.id)
        if row.status == "working" and not live:
            # The process restarted under it: the job is gone.
            row.status = "failed"
        expires_at = None
        if row.status == "ready":
            if row.kept:
                expires_at = aware(row.finished_at or row.created_at) + kept_for
            else:
                expires_at = aware(row.created_at) + memory_for
            if expires_at <= now or not (row.kept or live):
                continue
        items.append(_render_item(row, expires_at))
    db.commit()
    return {
        "items": items,
        "stages": _live_stages(context.user.id),
        # Uploads the server is still reading, or read while no page asked: a reloaded page picks them up.
        "processing": upload_work.pending(context.user.id),
        "retention": {
            "stage_seconds": STAGE_TTL_S,
            "result_seconds": int((kept_for if media_store.enabled() else memory_for).total_seconds()),
        },
    }


# One publish at a time per person and source: the second of two finds the first one's post.
_publishing: WeakValueDictionary = WeakValueDictionary()


def _source_post(db: Session, user_id: str, source: str) -> tuple[str, Post | None]:
    """The id a post of this source (a stage or a job) gets, and that post when it exists.

    The id follows from the person and the source, so the primary key keeps a
    source from becoming two posts. A deleted or failed post does not count:
    the source can be posted again, under the next id.
    """
    post_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"echo-upload:{user_id}:{source}"))
    while (post := db.get(Post, post_id)) and (post.deleted_at is not None or post.status == "failed"):
        post_id = str(uuid.uuid5(uuid.NAMESPACE_URL, post_id))
    return post_id, post


@router.post("/publish")
def publish_upload(
    req: PublishRequest,
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    """Create an owned post of the chosen file. A stage or a job makes one post: asked
    again (an app that lost the answer), the reply is the post it already made."""
    source = req.stage_id or (req.job_id and f"job:{req.job_id}")
    if not source:
        return _publish_once(req, request, context, db, None)
    user_id = context.user.id
    db.commit()  # Waiting holds no pooled connection.
    with _publishing.setdefault((user_id, source), threading.Lock()):
        post_id, post = _source_post(db, user_id, source)
        if post is None:
            try:
                return _publish_once(req, request, context, db, post_id)
            except IntegrityError:
                post = _source_post(db, user_id, source)[1]
                if post is None:
                    raise
    preview_url = shared_preview_urls(post)["preview_url"] if post.media_type == "image" else None
    return _publish_answer(post, db, user_id, preview_url)


def _publish_answer(post: Post, db: Session, user_id: str, preview_url: str | None) -> dict:
    card = post_card(post, db, user_id)
    processing = post.status == "processing"
    return {
        "post_id": post.id,
        "rel_path": post.media_path,
        "media_url": None if processing else media_store.public_url(post.media_path),
        "media_type": post.media_type,
        # A video's poster and copies come from the media worker, so its
        # response carries neither URL.
        "preview_url": preview_url,
        "poster_url": preview_url,
        # Nothing is stored under a waiting post's names until the conversion lands.
        "meta": pending_post_card(card, post) if processing else card,
        # A video post is hidden until the media worker has made its copies;
        # its media_url, preview_url and poster_url are null until then.
        "processing": processing,
    }


def _publish_once(
    req: PublishRequest,
    request: Request,
    context: AuthContext,
    db: Session,
    post_id: str | None,
) -> dict:
    """Copy the chosen file into output/uploads/ and create an owned post."""
    # Before anything is counted or stored. The caption is where its #hashtags are typed.
    word_filter.check("title", req.title)
    word_filter.check("caption", req.caption)
    word_filter.check("tags", *req.tags)
    word_filter.check_location(req.location.model_dump())
    trace_id = req.stage_id or upload_log.trace_for_job(req.job_id)
    started = time.monotonic()
    try:
        body = _publish_upload(req, request, context, db, trace_id, post_id)
    except Exception as ex:
        upload_log.record(
            trace_id, "publish_failed", user_id=context.user.id, job_id=req.job_id,
            ms=round((time.monotonic() - started) * 1000),
            error=ex.detail if isinstance(ex, HTTPException) else repr(ex),
        )
        raise
    spatial = body.pop("spatial")
    render_index.published(
        [req.job_id, *(extra.job_id for extra in req.extras()), *req.spatial_job_ids], body["post_id"],
    )
    upload_log.record(
        # A dual-fisheye post is not published until its conversion lands.
        trace_id, "publish", post_id=body["post_id"], user_id=context.user.id, kind=req.kind,
        job_id=req.job_id, rel_path=body["rel_path"], ms=round((time.monotonic() - started) * 1000),
        spatial=spatial,
    )
    # The other images' own traces name the post too, so a purge of it finds their files.
    for extra in req.extras():
        upload_log.record(
            extra.stage_id or upload_log.trace_for_job(extra.job_id), "publish_slide",
            post_id=body["post_id"], user_id=context.user.id,
        )
    return body


def _publish_upload(
    req: PublishRequest,
    request: Request,
    context: AuthContext,
    db: Session,
    trace_id: str | None,
    post_id: str | None,
):
    from server.routers import reels as reels_router

    kill_switch.require_open(db, paid=False)
    _check_stereo_pointer(req, context)
    check_projection_kind(req.projection, req.kind)
    _check_fisheye(req)
    # Before the post is counted: a file that has expired must not use up a post of the hour.
    src_path, _orig = _resolve_source(req.kind, req.stage_id, req.job_id, request, context)
    extra_sources = _resolve_extra_images(req, request, context)
    hourly_cap = trust.limit(db, context.user, "publish_hourly")
    daily_cap = trust.limit(db, context.user, "publish_daily")
    quotas.check_identity(db, request, context, "publish-hour", hourly_cap, 60 * 60)
    quotas.check_identity(db, request, context, "publish-day", daily_cap, 24 * 60 * 60)
    if req.fisheye:
        # Alone: _check_fisheye refused any extras.
        _check_fisheye_frame(src_path, _fisheye_layout(req), req.kind)
    else:
        _check_stereo_sources(req, [src_path, *extra_sources])
    spatial_sources = _resolve_spatial_sources(req, request, context, 1 + len(extra_sources))
    stereo = req.stereo_layout if req.stereo_layout != "mono" else None
    half = stereo_half_for(req.stereo_half, req.stereo_layout, req.projection)
    src_ext = Path(src_path).suffix.lstrip(".").lower() or ("png" if req.kind == "image" else "mp4")
    geometry = _publish_geometry(req, src_path)
    storage_quota.check(
        db, context.user, sum(Path(path).stat().st_size for path in (src_path, *extra_sources, *spatial_sources)),
    )

    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    base_name = f"{_slugify(req.title)}-{stamp}-{uuid.uuid4().hex[:6]}"
    dest = UPLOAD_DIR / f"{base_name}.{src_ext}"
    extra_dests = [
        UPLOAD_DIR / f"{base_name}-{index}.{Path(extra).suffix.lstrip('.').lower() or 'png'}"
        for index, extra in enumerate(extra_sources, start=2)
    ]
    copied: list[Path] = []
    spatial_files: list[Path] = []
    try:
        for index, (source, target) in enumerate([(src_path, dest), *zip(extra_sources, extra_dests)]):
            # Copy to a hidden part file; commit uploads it to R2 (when on)
            # before it appears under its real name.
            part = target.with_name(f".{target.name}.part")
            try:
                shutil.copy2(source, part)
                if req.kind == "video":
                    SM.make_faststart(part, src_ext)
                    SM.add_silent_audio(part, src_ext)
                media_store.commit(part, target)
            finally:
                part.unlink(missing_ok=True)
            copied.append(target)
            if spatial_sources:
                depth = SM.depth_sibling_path(str(target))
                depth_part = depth.with_name(f".{depth.name}.part")
                try:
                    # copyfile, not copy2: media_files leaves out a sibling older than its original.
                    shutil.copyfile(spatial_sources[index], depth_part)
                    media_store.commit(depth_part, depth)
                finally:
                    depth_part.unlink(missing_ok=True)
                spatial_files.append(depth)
    except media_store.MediaStoreError as ex:
        _discard_stored(copied)
        raise HTTPException(
            status_code=503,
            detail={"code": "STORAGE_UNAVAILABLE", "message": "Media storage is unavailable. Try again shortly."},
        ) from ex
    except OSError as ex:
        _discard_stored(copied)
        raise HTTPException(status_code=500, detail=f"Could not store upload: {ex}") from ex

    # Stereo stills: every 2D surface shows the left-eye rendition, so the
    # post is only created once each stored image has one (a fast PIL crop).
    # A video's copies are the media worker's (server/media_worker.py).
    if stereo and req.kind == "image":
        for target in (dest, *extra_dests):
            if not SM.make_left_eye_rendition(str(target), stereo, req.projection, half=half):
                _discard_stored((dest, *extra_dests))
                raise HTTPException(status_code=500, detail="Could not build the 2D view of this 3D upload.")
    # 2D posters/previews come from the left eye of a stereo upload.
    def grid_source(stored: Path) -> str:
        return str(SM.mono_sibling_path(str(stored))) if stereo else str(stored)

    for extra_dest in extra_dests:
        try:
            SM.make_image_poster(grid_source(extra_dest))
        except Exception:
            pass

    # WebP renditions of every image (Explore tile, 2D, VR), from the left eye
    # of a stereo still, whose VR view is the stereo file. Best-effort: a
    # missing one leaves that surface on the original.
    cover_renditions: dict[str, str] = {}
    if req.kind == "image":
        for target in (dest, *extra_dests):
            try:
                built = SM.make_image_renditions(grid_source(target), vr=not stereo)
            except Exception:
                logger.exception("Building the image renditions of %s raised", target.name)
                built = {}
            if target == dest:
                cover_renditions = built

    preview_url: str | None = None
    root = OUTPUT_DIR.resolve()
    try:
        if req.kind == "image":
            try:
                poster = SM.make_image_poster(grid_source(dest))
                tile = cover_renditions.get("tile") or poster
                if tile:
                    preview_url = media_store.public_url(Path(tile).resolve().relative_to(root).as_posix())
            except Exception:
                pass
    except ValueError:
        pass

    try:
        rel = dest.resolve().relative_to(root).as_posix()
    except (OSError, ValueError) as ex:
        raise HTTPException(status_code=500, detail=f"Could not resolve upload path: {ex}") from ex

    # Auto-merge #hashtags found in the caption into the tag list.
    caption_tags = [t.lower() for t in re.findall(r"#([A-Za-z0-9_]{1,30})", req.caption or "")]
    tags = list(req.tags)
    for t in caption_tags:
        if t not in tags and len(tags) < _TAGS_MAX:
            tags.append(t)

    loc = req.location
    try:
        post = create_or_update_post(
            db,
            media_path=rel,
            media_type=req.kind,
            owner=context.user,
            title=req.title.strip(),
            caption=(req.caption or "").strip(),
            tags=tags,
            location={
                "city": (loc.city or "").strip(),
                "country": (loc.country or "").strip(),
                "display_name": (loc.display_name or "").strip(),
                "lat": loc.lat,
                "lon": loc.lon,
                "osm_id": str(loc.osm_id) if loc.osm_id is not None else None,
            },
            source="converted" if _converted_layout(req, context) else "extended" if req.job_id else "upload",
            slide_paths=[target.resolve().relative_to(root).as_posix() for target in extra_dests] if req.kind == "image" else None,
            stereo_layout=req.stereo_layout,
            stereo_half=half,
            projection=req.projection,
            visibility=req.visibility,
            post_id=post_id,
        )
        post.geometry = geometry
        post.comments_enabled = req.comments_enabled
        if req.kind == "video" and req.stereo_layout == "sbs" and post.width and staged_is_spatial(req.stage_id):
            # An Apple spatial video's frame is both views side by side (the worker stacks them).
            post.width *= 2
        if req.kind == "video":
            post.copies_state, post.copies_attempts = "pending", 0
            if not original_stands_in(post):
                # Hidden until the media worker has made its copies and poster:
                # every reader shows published posts only.
                post.status = "processing"
                context.user.post_count = max(0, int(context.user.post_count or 0) - 1)
        db.commit()
        db.refresh(post)
    except Exception as ex:
        db.rollback()
        _discard_stored((dest, *extra_dests))
        if isinstance(ex, ValueError):
            raise HTTPException(status_code=400, detail=str(ex)) from ex
        raise

    if req.kind == "video":
        _submit_captions(dest)
    reels_router.invalidate_scan_cache()
    answer = _publish_answer(post, db, context.user.id, preview_url)
    if req.kind == "image":
        # No background job reads them: R2 holds the post from here on.
        media_store.drop_local([path for stored in (dest, *extra_dests) for path in SM.derived_files(stored)])
    return {
        **answer,
        # For the upload log only (_publish_once pops it).
        "spatial": {
            "files": [path.name for path in spatial_files],
            "bytes": sum(Path(source).stat().st_size for source in spatial_sources),
        } if spatial_files else None,
    }
