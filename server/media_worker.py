"""The media worker: builds every video post's copies outside the app.

Runs as its own container (compose service media-worker, SX_ROLE=media-worker)
with its own memory limit, so a heavy encode can never stall the app. It
claims a post whose copies are pending (server/copy_queue.py), runs the one
ffmpeg pass of server/media_copies.py on the original, stores the copies,
records them on the post and publishes a post that was waiting on them.

    python -m server.media_worker
"""
from __future__ import annotations

import logging
import os
import re
import signal
import subprocess
import tempfile
import threading
import time
from datetime import datetime, timezone
from fractions import Fraction
from pathlib import Path

from pipeline.utils import get_video_dimensions_and_duration
from server import copy_queue, media_store, mvhevc
from server import media as SM
from server.media_copies import CopySource, copies_command, copy_paths, poster_command
from server.social.database import SessionLocal
from server.social.models import Post
from server.stage_convert import pixel_aspect

logger = logging.getLogger("sx.media_worker")

OUTPUT_DIR = Path("output")
JOB_TIMEOUT_S = 6600
# Seconds of work allowed per second of video: the Q360 sample ran about 11x
# realtime under the SIT limit. One worker runs, so a job past LEASE_S is
# never claimed twice (release_claims_at_start clears leases on restart).
TIMEOUT_PER_SECOND = 20
IDLE_SLEEP_S = 5.0
_stop = threading.Event()


def request_stop(*_args) -> None:
    """Stop after (or, for a running ffmpeg, instead of finishing) the current job."""
    _stop.set()


def _source(src: Path, post: dict) -> CopySource:
    layout = post["layout"] if post["layout"] in ("sbs", "tb") else "mono"
    # An Apple spatial video posted in 2D plays its first view, as decoded.
    spatial = layout == "sbs" and mvhevc.spatial_probe(str(src)) is not None
    width, height, duration = get_video_dimensions_and_duration(str(src), display=True)
    if spatial:
        width *= 2
    return CopySource(
        src=src, width=width, height=height, sar=pixel_aspect(src) or Fraction(1), duration=duration,
        has_audio=SM._audio_state(str(src)) is not False, layout=layout, projection=post["projection"] or "flat",
        half=post["half"], geometry=post["geometry"], mvhevc=spatial,
    )


def _timeout(duration: float | None) -> float:
    return max(JOB_TIMEOUT_S, (duration or 0) * TIMEOUT_PER_SECOND)


def _run(cmd: list[str], timeout: float = JOB_TIMEOUT_S) -> str:
    """"ok", "failed" or "stopped" (a stop request ended it; not the job's fault)."""
    # stderr goes to a file: a pipe read only at exit fills and stalls ffmpeg.
    with tempfile.TemporaryFile() as err:
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=err)
        except OSError as ex:
            logger.error("Could not start ffmpeg: %s", ex)
            return "failed"
        started = time.monotonic()
        while True:
            try:
                proc.wait(timeout=1)
                break
            except subprocess.TimeoutExpired:
                if _stop.is_set() or time.monotonic() - started > timeout:
                    proc.kill()
                    proc.wait()
                    return "stopped" if _stop.is_set() else "failed"
        if proc.returncode != 0:
            start = err.seek(max(0, err.seek(0, 2) - 400))
            tail = err.read().decode(errors="replace")
            if start:
                # The cut word may be the end of a presigned URL, which _scrub cannot recognise.
                tail = re.sub(r"^\S+", "", tail)
            logger.warning("ffmpeg exit %s: %s", proc.returncode, tail.strip())
            return "failed"
    return "ok"


def _unlink(paths) -> None:
    for path in paths:
        Path(path).unlink(missing_ok=True)


def _discard(paths: dict) -> None:
    """Remove stored copies a job may no longer record, here and in R2."""
    _unlink(paths.values())
    media_store.delete([media_store.rel_path(path) for path in paths.values()], any_path=True)


def _release(post_id: str, *, count_attempt: bool = True) -> None:
    with SessionLocal() as db:
        post = db.query(Post).filter(Post.id == post_id).with_for_update().first()
        if post is None:
            return
        if not count_attempt:
            post.copies_attempts = max(0, (post.copies_attempts or 0) - 1)
        copy_queue.release(db, post)
        db.commit()


def _view(post: Post) -> tuple:
    """What the copies are built for; labels alone never change them."""
    return post.stereo_layout, post.projection, post.stereo_half


def _view_of(job: dict) -> tuple:
    return job["layout"], job["projection"], job["half"]


def run_once(now: datetime | None = None) -> str | None:
    """Build the copies of one pending post; its id, or None when nothing waits."""
    from server.social.services import rerecord_media_files

    with SessionLocal() as db:
        post = copy_queue.claim_next(db, now or datetime.now(timezone.utc))
        if post is None:
            db.commit()
            return None
        job = {
            "id": post.id, "rel": post.media_path, "layout": post.stereo_layout, "projection": post.projection,
            "half": post.stereo_half, "geometry": post.geometry,
        }
        db.commit()

    src = OUTPUT_DIR / job["rel"]
    if not media_store.fetch_local(src):
        logger.warning("The original of post %s is gone: %s", job["id"], job["rel"])
        _release(job["id"])
        return job["id"]

    paths = copy_paths(src, job["layout"])
    parts = {key: path.with_name(f".{path.name}.part") for key, path in paths.items()}
    started = time.monotonic()
    try:
        source = _source(src, job)
        outcome = _run(copies_command(source, parts), _timeout(source.duration))
        if outcome == "ok":
            outcome = _run(poster_command(source, parts["grid"], parts["poster"]))
    except Exception:
        logger.exception("Could not build the copies of post %s", job["id"])
        outcome = "failed"
    if outcome != "ok" or not all(part.is_file() and part.stat().st_size > 0 for part in parts.values()):
        _unlink(parts.values())
        _release(job["id"], count_attempt=outcome != "stopped")
        return job["id"]

    # Stored before the row lock: uploads can take minutes.
    try:
        for key, part in parts.items():
            media_store.commit(part, paths[key], any_path=True)
    except (OSError, media_store.MediaStoreError) as ex:
        logger.warning("Could not store the copies of post %s: %s", job["id"], ex)
        _unlink(parts.values())
        _release(job["id"])
        return job["id"]

    with SessionLocal() as db:
        post = db.query(Post).filter(Post.id == job["id"]).with_for_update().first()
        if post is None or post.deleted_at is not None:
            _discard(paths)
            db.commit()
            return job["id"]
        if _view(post) != _view_of(job):
            # Edited while this job ran: these copies show the old view. The
            # post stays pending and the next claim builds anew, uncounted.
            _discard(paths)
            post.copies_attempts = max(0, (post.copies_attempts or 0) - 1)
            post.copies_claimed_at = None
            db.commit()
            return job["id"]
        rerecord_media_files(db, [job["rel"]])
        post = db.get(Post, job["id"])
        copy_queue.finish(db, post)
        db.commit()
    logger.info("Built the copies of post %s in %.1f s", job["id"], time.monotonic() - started)
    media_store.drop_local([src, *paths.values()])
    return job["id"]


def release_claims_at_start() -> None:
    with SessionLocal() as db:
        count = copy_queue.release_stale_claims(db)
        db.commit()
    if count:
        logger.info("Released %s claims a stopped worker held", count)


# A presigned query without the scheme and host before it, as urllib3 words its errors.
_SIGNED = re.compile(r"X-Amz-[^\s'\"]*")


def _scrub(value):
    """*value* with the query string cut from every URL in it. All texts, not chosen fields:
    ffmpeg's stderr and a failed command's argv reach messages, parameters and exceptions."""
    from server.extend_plus.dispatcher import _redact

    if isinstance(value, str):
        return _SIGNED.sub("<redacted>", _redact(value))
    if isinstance(value, dict):
        return {key: _scrub(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_scrub(item) for item in value]
    return value


def _init_sentry() -> None:
    """Errors and logs, as the GPU dispatcher sets them up; active only when SENTRY_DSN is set."""
    dsn = os.environ.get("SENTRY_DSN", "").strip()
    if not dsn:
        return
    import sentry_sdk

    from server.extend_plus.dispatcher import _scrub_breadcrumb, _scrub_event

    sentry_sdk.init(
        dsn=dsn,
        environment=os.environ.get("SENTRY_ENVIRONMENT", "").strip() or os.environ.get("SX_ENV", "development"),
        release=os.environ.get("GIT_SHA") or None,
        send_default_pii=False,
        enable_logs=True,
        include_local_variables=False,
        before_send=lambda event, hint: _scrub(_scrub_event(event, hint)),
        before_send_transaction=lambda event, hint: _scrub(_scrub_event(event, hint)),
        before_send_log=lambda log, hint: _scrub(log),
        before_breadcrumb=lambda crumb, hint: _scrub(_scrub_breadcrumb(crumb, hint)),
    )


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    _init_sentry()
    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    release_claims_at_start()
    logger.info("Media worker started")
    failing = False
    while not _stop.is_set():
        try:
            worked = run_once()
            failing = False
        except Exception:
            # One error per outage: a retry every IDLE_SLEEP_S would use up Sentry's shared quota.
            logger.log(logging.WARNING if failing else logging.ERROR, "Media worker loop error", exc_info=True)
            failing = True
            worked = None
        if worked is None:
            _stop.wait(IDLE_SLEEP_S)
    logger.info("Media worker stopped")


if __name__ == "__main__":
    main()
