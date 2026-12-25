"""Stored files that must go: one queue for account deletion, PURGE MEDIA and the retention job.

Whoever deletes something queues it here in the same transaction (``file_deletions``
rows), so a bucket that is down never blocks an account deletion and never loses the
work: a row stays, with its error, until its files are gone. :func:`run_due` works the
queue right after the request and again from the app's cleanup loop.

What a row deletes comes from the database row it names, never from a guess:

- ``post``: the post's recorded media and its generated siblings (public bucket, this disk);
- ``trace``: one upload's log files, ``files/<trace id>/`` and its trace (log bucket);
- ``render``: one job's kept result, ``jobs/<hash of the job id>/`` (public bucket);
- ``gpu``: one Extend+ job's files, ``extend-plus/<job id>/`` (GPU bucket);
- ``incoming``: one direct upload's exact key (log bucket);
- ``avatar``: one profile photo (this disk).

Evidence is kept apart (:func:`evidence`): what staff removed, and what an open report
is about, is ``held`` until staff purge the post or close the report. A file another
post still uses is never deleted (:func:`_in_use`).

Runs only in the ``app`` process: the log writer, the job manager and the staged
uploads live there.
"""

from __future__ import annotations

import logging
import os
import shutil
import threading
from collections import Counter
from collections.abc import Iterable
from datetime import datetime, timedelta
from pathlib import Path

from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from server import copy_queue, media, media_store, output, upload_log
from server.extend_plus import jobs as extend_plus_jobs
from server.settings import env_int
from server.social.auth import aware
from server.social.models import (
    ExtendPlusJob,
    FileDeletion,
    Post,
    PostSlide,
    Report,
    StaffAction,
    UploadTrace,
    User,
    UserRender,
    utcnow,
)
from server.social.staff import PURGE_ACTION, REMOVE_ACTION

logger = logging.getLogger(__name__)

AVATAR_DIR = Path("data/avatars")
RETRY_FIRST = timedelta(minutes=15)
RETRY_MAX = timedelta(days=1)
# Failed tries after which each further one is an error log (Sentry), not a warning.
ALERT_AFTER = 3
HELD_AGAIN = timedelta(hours=1)
# A media worker job that was running when the post went can still store copies until
# its lease ends, so a post is cleaned once more after that.
POST_AGAIN = timedelta(seconds=copy_queue.LEASE_S + 600)
JOB_AGAIN = timedelta(minutes=30)
# A job still "working" after this long died with its process.
JOB_MAX = timedelta(days=1)
# A direct upload nobody claimed, and how long its signed link can still store the file.
UNCLAIMED_AFTER = timedelta(days=1)
LINK_VALID = timedelta(minutes=20)
RETENTION_BATCH = 100
# The period the staff report uses while the job is off (docs/storage-design.md).
SUGGESTED_DAYS = 30

REMOVED_BY_STAFF = "removed_by_staff"
OPEN_REPORT = "open_report"
SOURCE_KEPT = "source_kept"

_RUNNING = threading.Lock()


class Held(Exception):
    """Evidence: not deleted until staff are done with it."""


def retention_days() -> int:
    """Days after which a deleted post's media is deleted; 0 (the default) keeps it."""
    return env_int("SX_DELETED_MEDIA_PURGE_DAYS", 0, minimum=0)


# --- queueing (the caller commits) ----------------------------------------------


def enqueue(
    db: Session, kind: str, targets: Iterable[str], *, user_id: str | None, reason: str, not_before: datetime | None = None,
) -> None:
    """Queue *targets*; one already queued is made due again."""
    targets = sorted({str(target) for target in targets if target})
    due = not_before or utcnow()
    for start in range(0, len(targets), 500):
        batch = targets[start:start + 500]
        queued = {
            row.target: row
            for row in db.query(FileDeletion).filter(FileDeletion.kind == kind, FileDeletion.target.in_(batch))
        }
        for target in batch:
            row = queued.get(target)
            if row is None:
                db.add(FileDeletion(kind=kind, target=target, user_id=user_id, reason=reason, not_before=due))
            else:
                row.reason, row.status, row.not_before = reason, "pending", due
    db.flush()


def enqueue_account(db: Session, user_id: str, *, avatar: str | None = None) -> None:
    """Queue every stored file of a closed account, and blank the names its index rows held."""
    ids = lambda column, *where: [row[0] for row in db.query(column).filter(*where)]  # noqa: E731
    enqueue(db, "post", ids(Post.id, Post.owner_id == user_id, Post.media_purged_at.is_(None)), user_id=user_id, reason="account")
    enqueue(db, "trace", ids(UploadTrace.id, UploadTrace.user_id == user_id), user_id=user_id, reason="account")
    enqueue(db, "render", ids(UserRender.id, UserRender.user_id == user_id), user_id=user_id, reason="account")
    enqueue(db, "gpu", ids(ExtendPlusJob.id, ExtendPlusJob.user_id == user_id), user_id=user_id, reason="account")
    enqueue(db, "avatar", [avatar] if avatar else [], user_id=user_id, reason="account")
    enqueue(
        db, "incoming", ids(FileDeletion.target, FileDeletion.kind == "incoming", FileDeletion.user_id == user_id),
        user_id=user_id, reason="account",
    )
    # post_id stays until the files are gone: it tells whether the upload is evidence.
    db.query(UploadTrace).filter(UploadTrace.user_id == user_id).update(
        {"user_id": None, "filename": None, "error": None, "status": upload_log.ERASED}, synchronize_session=False,
    )
    db.query(UserRender).filter(UserRender.user_id == user_id).update({"filename": None}, synchronize_session=False)
    # The dispatcher cancels the remote run, releases the credits and clears the job's files.
    db.query(ExtendPlusJob).filter(
        ExtendPlusJob.user_id == user_id, ExtendPlusJob.status.notin_(extend_plus_jobs.TERMINAL),
    ).update({"cancel_requested": True}, synchronize_session=False)


def enqueue_post_uploads(db: Session, post: Post, *, reason: str, sources: bool = True) -> list[FileDeletion]:
    """Queue what processing left behind for *post*: its uploads' log files (*sources*) and its job results."""
    renders = {row.id: row for row in db.query(UserRender).filter(UserRender.post_id == post.id, UserRender.user_id == post.owner_id)}
    pending = list(renders.values())
    while pending:  # a 3D version was made from another job's result
        source = db.get(UserRender, pending.pop().source_job_id or "")
        if source and source.id not in renders and source.user_id == post.owner_id and source.post_id in (None, post.id):
            renders[source.id] = source
            pending.append(source)
    enqueue(db, "render", renders, user_id=post.owner_id, reason=reason)
    if sources:
        named = {*renders, *(row.source_stage_id for row in renders.values() if row.source_stage_id)}
        traces = db.query(UploadTrace).filter(
            or_(UploadTrace.post_id == post.id, UploadTrace.id.in_(named)),
            or_(UploadTrace.user_id == post.owner_id, UploadTrace.user_id.is_(None)),
        ).all()
        others = {trace.post_id for trace in traces if trace.post_id and trace.post_id != post.id}
        live = {row[0] for row in db.query(Post.id).filter(Post.id.in_(others), Post.deleted_at.is_(None))}
        enqueue(
            db, "trace", [trace.id for trace in traces if trace.post_id not in live],
            user_id=post.owner_id, reason=reason,
        )
    kinds = ("render", "trace") if sources else ("render",)
    targets = {*renders, *(trace.id for trace in traces)} if sources else set(renders)
    return db.query(FileDeletion).filter(FileDeletion.kind.in_(kinds), FileDeletion.target.in_(targets)).all()


def job_result_keys(db: Session, job_ids: list[str]) -> set[str]:
    """Public keys of these jobs' kept results, for the URLs an admin purges at the edge."""
    return {
        output._r2_prefix(row.id) + name
        for row in db.query(UserRender).filter(UserRender.id.in_(job_ids))
        for name in (row.file_name, row.preview_name, row.thumb_name) if name
    }


def forget_staged(user_id: str) -> None:
    """Drop the user's uploads still on this machine and cancel their running jobs."""
    from server import upload_parts, upload_work
    from server.jobs import job_manager
    from server.routers import image, video

    upload_parts.drop_owner(user_id)
    upload_work.drop_owner(user_id)
    owner = f"user:{user_id}"
    for staged in (image.STAGED_UPLOADS, video.STAGED_UPLOADS):
        for stage_id in [key for key, entry in list(staged.items()) if len(entry) > 2 and entry[2] == owner]:
            entry = staged.pop(stage_id, None) or ("",)
            # entry[4]: the SBS copy of an Apple spatial video, if any.
            for path in (entry[0], entry[4] if len(entry) > 4 else None):
                if path:
                    Path(path).unlink(missing_ok=True)
    job_manager.cancel_where(lambda record: record.owner_id == user_id, "The account was closed.")


# --- what may not be deleted ----------------------------------------------------


def evidence(db: Session, post: Post | None, user_id: str | None = None, *, source: bool = False) -> str | None:
    """Why this post's files (or, without a post, the user's) must stay for now, or None.

    *source* asks about the staff-only copy of the upload, which an admin can
    keep when purging the rest (an S1 report to the authorities)."""
    reported = [and_(Report.target_type == "user", Report.target_id == (post.owner_id if post else user_id))]
    if post is not None:
        last = db.query(StaffAction.action, StaffAction.details).filter(
            StaffAction.target_type == "post", StaffAction.target_id == post.id,
            StaffAction.action.in_((REMOVE_ACTION, "content.restore", PURGE_ACTION)),
        ).order_by(StaffAction.created_at.desc(), StaffAction.id.desc()).first()
        if last and last[0] == REMOVE_ACTION:
            return REMOVED_BY_STAFF
        if last and last[0] == PURGE_ACTION:
            # An admin decided what goes, whatever is still reported.
            return SOURCE_KEPT if source and (last[1] or {}).get("kept_source") else None
        reported.append(and_(Report.target_type == "post", Report.target_id == post.id))
    if db.query(Report.id).filter(Report.status == "open", or_(*reported)).first():
        return OPEN_REPORT
    return None


def _originals(post: Post) -> list[str]:
    return [rel for rel in (post.media_path, *(slide.media_path for slide in post.slides)) if rel]


def _derived(rels: Iterable[str]) -> set[str]:
    paths = (path for rel in rels for path in media.derived_files(media_store.OUTPUT_ROOT / rel))
    return {path.relative_to(media_store.OUTPUT_ROOT).as_posix() for path in paths}


def _in_use(db: Session, post: Post, keys: set[str]) -> set[str]:
    """The *keys* some other post whose media was not purged also uses."""
    # A shared name starts with both originals' stems, and no generated suffix is
    # longer than 32 characters, so only names starting like this one can collide.
    starts = set()
    for rel in _originals(post):
        folder, stem = len(Path(rel).parent.as_posix()) + 1, rel.removesuffix(Path(rel).suffix)
        starts.add(stem[:max(folder, len(stem) - 32)])
    near = lambda column: or_(column.in_(keys), *(column.startswith(start, autoescape=True) for start in starts))  # noqa: E731
    slide_posts = select(PostSlide.post_id).where(near(PostSlide.media_path))
    others = db.query(Post).filter(
        Post.id != post.id, Post.media_purged_at.is_(None), or_(near(Post.media_path), Post.id.in_(slide_posts)),
    )
    used: set[str] = set()
    for other in others:
        used |= keys & (_derived(_originals(other)) | set(other.media_files or {}))
    return used


# --- deleting -------------------------------------------------------------------


def delete_post_media(db: Session, post: Post) -> tuple[set[str], int]:
    """Delete a deleted post's published files here and in the bucket; the caller commits.

    Returns their keys and how many objects were asked for. Raises MediaStoreError."""
    keys = _derived(_originals(post)) | set(post.media_files or {})
    keys -= _in_use(db, post, keys)
    # any_path: seeded posts can live outside uploads/.
    deleted = media_store.delete(keys, strict=True, any_path=True)
    for key in keys:
        (media_store.OUTPUT_ROOT / key).unlink(missing_ok=True)
    post.media_purged_at = post.media_purged_at or utcnow()
    return keys, deleted


def _hold(reason: str | None) -> None:
    if reason:
        raise Held(reason)


# Each handler deletes one row's files. It returns None when nothing is left to do,
# or when to look once more; it raises Held for evidence and anything else to retry.


def _post(db: Session, row: FileDeletion, now: datetime) -> datetime | None:
    post = db.get(Post, row.target)
    if post is None or post.deleted_at is None:
        return None
    _hold(evidence(db, post))
    first = post.media_purged_at is None
    delete_post_media(db, post)
    return now + POST_AGAIN if first else None


def _trace(db: Session, row: FileDeletion, now: datetime) -> datetime | None:
    trace = db.get(UploadTrace, row.target)
    post = db.get(Post, trace.post_id) if trace and trace.post_id else None
    if row.reason != "purge" or post is not None:
        _hold(evidence(db, post, row.user_id, source=True))
    db.commit()  # no transaction stays open while the bucket works
    try:
        upload_log.erase(row.target, owner=row.user_id)
    except upload_log.NotOwner as ex:
        uploaded = upload_log.upload_event(ex.trace)
        if trace is not None:
            trace.user_id, trace.filename = str(uploaded["user_id"]), uploaded.get("filename")
            trace.status = next(
                (upload_log.STATUS_BY_EVENT[event["event"]] for event in reversed(ex.trace["events"])
                 if event.get("event") in upload_log.STATUS_BY_EVENT), "staged",
            )
        return None
    if trace is not None:
        trace.user_id = trace.filename = trace.error = trace.post_id = None
        trace.status, trace.file_count = upload_log.ERASED, 0
    return None


def _render(db: Session, row: FileDeletion, now: datetime) -> datetime | None:
    render = db.get(UserRender, row.target)
    if render is None:
        return None
    post = db.get(Post, render.post_id) if render.post_id else None
    if row.reason != "purge":
        _hold(evidence(db, post, row.user_id))
    db.commit()
    if media_store.enabled():
        media_store.delete_prefix(media_store._bucket(), output._r2_prefix(render.id), strict=True)
    else:
        shutil.rmtree(output.local_kept_dir(render.id), ignore_errors=True)
    if render.status == "working" and now - aware(render.created_at) < JOB_MAX:
        return now + JOB_AGAIN
    if row.reason == "account":
        db.delete(render)
    else:
        render.kept = False
        render.file_name = render.preview_name = render.thumb_name = None
    return None


def _gpu(db: Session, row: FileDeletion, now: datetime) -> datetime | None:
    job = db.get(ExtendPlusJob, row.target)
    if job is None:
        return None
    if job.status not in extend_plus_jobs.TERMINAL:
        return now + JOB_AGAIN
    job_id, source = job.id, job.source_rel
    db.commit()
    if media_store.gpu_bucket():
        media_store.delete_prefix(media_store.gpu_bucket(), f"extend-plus/{job_id}/", strict=True)
    if source:
        (media_store.OUTPUT_ROOT / source).unlink(missing_ok=True)
    return None


def _incoming(db: Session, row: FileDeletion, now: datetime) -> datetime | None:
    if not upload_log.enabled():
        raise RuntimeError("The upload log bucket is not configured (R2_LOG_BUCKET)")
    key, link_ends = row.target, aware(row.created_at) + LINK_VALID
    db.commit()
    upload_log.delete_object(key)
    return link_ends if now < link_ends else None


def _avatar(db: Session, row: FileDeletion, now: datetime) -> datetime | None:
    (AVATAR_DIR / row.target).unlink(missing_ok=True)
    return None


_HANDLERS = {"post": _post, "trace": _trace, "render": _render, "gpu": _gpu, "incoming": _incoming, "avatar": _avatar}


def _process(db: Session, row_id: str, now: datetime) -> None:
    row = db.get(FileDeletion, row_id)
    if row is None:
        return
    kind, target = row.kind, row.target
    try:
        again = _HANDLERS[kind](db, row, now)
    except Held as ex:
        row.status, row.last_error, row.not_before = "held", str(ex), now + HELD_AGAIN
    except Exception as ex:
        db.rollback()
        row = db.get(FileDeletion, row_id)
        if row is None:
            return
        row.attempts += 1
        row.status, row.last_error = "failed", (str(ex) or repr(ex))[:300]
        row.not_before = now + min(RETRY_FIRST * 2 ** min(row.attempts - 1, 10), RETRY_MAX)
        log = logger.error if row.attempts >= ALERT_AFTER else logger.warning
        log("Could not delete the files of %s %s (try %d): %s", kind, target, row.attempts, ex)
    else:
        if again is None:
            db.delete(row)
        else:
            row.status, row.last_error, row.not_before = "pending", None, again
    db.commit()


def run(db: Session, *, now: datetime | None = None, only: list[str] | None = None) -> None:
    """Work the due rows (or just the ids in *only*). One run at a time; a second caller
    leaves the rows to the running one, or to the next pass of the cleanup loop."""
    if not _RUNNING.acquire(timeout=5):
        return
    try:
        if only is not None:
            for row_id in only:
                _process(db, row_id, now or utcnow())
            return
        while True:
            moment = now or utcnow()
            due = db.query(FileDeletion.id).filter(FileDeletion.not_before <= moment).order_by(
                FileDeletion.not_before,
            ).limit(100).all()
            if not due:
                return
            for (row_id,) in due:
                _process(db, row_id, moment)
    finally:
        _RUNNING.release()


def run_due(bind=None, *, now: datetime | None = None) -> None:
    """:func:`run` in its own session: a background task (on the request's *bind*) or the cleanup loop."""
    from server.social import database

    with Session(bind=bind, autoflush=False, expire_on_commit=False) if bind is not None else database.SessionLocal() as db:
        run(db, now=now)


# --- retention: media of posts deleted long ago ----------------------------------


def _queued(kind: str):
    return select(FileDeletion.target).where(FileDeletion.kind == kind)


def _expired(db: Session, days: int, now: datetime):
    """(post, why it is held or None) for posts deleted over *days* ago whose media is still stored."""
    posts = db.query(Post).filter(
        Post.deleted_at < now - timedelta(days=days), Post.media_purged_at.is_(None), Post.id.notin_(_queued("post")),
    ).order_by(Post.deleted_at, Post.id)
    for post in posts:
        yield post, evidence(db, post)


def retention_report(db: Session, days: int) -> dict:
    """What the retention job would delete with a period of *days*. Changes nothing."""
    report, held = {"days": days, "posts": 0, "bytes": 0, "held_bytes": 0}, Counter()
    for post, hold in _expired(db, days, utcnow()):
        size = sum(int(entry.get("bytes") or 0) for entry in (post.media_files or {}).values())
        if hold:
            held[hold] += 1
            report["held_bytes"] += size
        else:
            report["posts"] += 1
            report["bytes"] += size
    return {**report, "held": dict(held)}


def purge_expired_posts() -> int:
    """Delete the media of posts deleted over SX_DELETED_MEDIA_PURGE_DAYS ago; returns how many posts. Off by default."""
    from server.social import database

    days = retention_days()
    if not days:
        return 0
    count = 0
    with database.SessionLocal() as db:
        for post, hold in _expired(db, days, utcnow()):
            if hold:
                continue
            enqueue(db, "post", [post.id], user_id=post.owner_id, reason="retention")
            enqueue_post_uploads(db, post, reason="retention")
            count += 1
            if count >= RETENTION_BATCH:
                break
        db.commit()
        if count:
            logger.info("Retention: deleting the media of %d posts deleted over %d days ago", count, days)
            run(db)
    return count


def closed_accounts(db: Session) -> list[str]:
    """Accounts closed before this queue existed whose files are still stored and not queued."""
    found = set()
    for column, *where in (
        (Post.owner_id, Post.media_purged_at.is_(None), Post.id.notin_(_queued("post"))),
        (UploadTrace.user_id, UploadTrace.id.notin_(_queued("trace"))),
        (UserRender.user_id, UserRender.id.notin_(_queued("render"))),
    ):
        found |= {row[0] for row in db.query(column).join(User, User.id == column).filter(User.status == "deleted", *where).distinct()}
    return sorted(found)
