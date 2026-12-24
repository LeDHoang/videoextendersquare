"""The gpu-dispatcher: runs Extend+ jobs on a rented GPU.

Runs as its own container (compose service gpu-dispatcher, SX_ROLE=gpu-dispatcher).
Every 5 s tick does three passes, in this order:

1. Enforce: cancel requests, our queue's expiry (also while paused), the provider
   deadlines, stale ``finalizing`` jobs, and rows a crash left in ``preparing`` or
   ``submitting``.
2. Poll: provider status of each submitted job every 15 s. A success is validated,
   then delivered and charged by ``settle``; a failure that may pass next time is retried once
   (never while paused or without room under the daily ceiling), any other is released.
3. Dispatch: claim the next queued job when a slot is free (one per tick, so a slow upload
   never holds back the other jobs' polls for long), upload the source to the private GPU
   bucket, mint presigned URLs and submit.

Only one dispatcher runs: on Postgres it holds an advisory lock for its life (_singleton).

Each step commits before the next outside call, so a restart resumes from the
database. Presigned URLs are never logged or stored.

    python -m server.extend_plus.dispatcher
"""
from __future__ import annotations

import logging
import os
import re
import signal
import threading
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from typing import Callable

from sqlalchemy import func, text
from sqlalchemy.engine import Connection
from sqlalchemy.orm import Session

from core import pricing
from server import media as SM
from server import media_store
from server.billing import service as billing
from server.extend_plus import config, jobs, settle, validate
from server.extend_plus.backends import get_backend
from server.extend_plus.backends.base import BackendError, GpuBackend, RemoteState
from server.social import database
from server.social.auth import aware
from server.social.models import AppSetting, ExtendPlusJob, utcnow

logger = logging.getLogger("sx.extend_plus")

TICK_S = 5.0
SINGLETON_LOCK = 0x45585044  # "EXPD": the Postgres advisory lock one dispatcher holds
DEADLINE_S = 1800
WARM_EVERY = timedelta(minutes=1)
ICT = timezone(timedelta(hours=7))
OUTPUTS = (("master", "master.mp4", "video/mp4"), ("preview", "preview.mp4", "video/mp4"),
           ("poster", "poster.jpg", "image/jpeg"))
_stop = threading.Event()
_last_warm: datetime | None = None
_warm_n: int | None = None  # the min workers last set on the provider; None until the first set
_warm_since: datetime | None = None  # when the warm workers' time was last added to today's spend


# A running worker's stage (RemoteStatus.stage) as the job's phase.
STAGES = {"starting": "starting", "download": "downloading", "normalise": "downloading", "render": "generating",
          "encode": "encoding", "upload": "uploading"}

# A worker idles this long after its job before it scales down, and is billed for it.
IDLE_S = 30.0


def _float_env(name: str) -> float | None:
    try:
        return float(os.environ[name])
    except (KeyError, ValueError):
        return None


def frames_for(trim_duration: float) -> int:
    return pricing.extend_plus_frames(trim_duration)  # the quote bills the same frames


# Pause and spend


def _beat(db: Session, now: datetime) -> None:
    """Tell the submit route that a dispatcher runs (config.dispatcher_alive)."""
    value = {"at": now.isoformat()}
    row = db.get(AppSetting, config.HEARTBEAT_KEY)
    if row:
        row.value = value
    else:
        db.add(AppSetting(key=config.HEARTBEAT_KEY, value=value))
    db.commit()


def _pause(db: Session, reason: str, now: datetime) -> None:
    """Stop new dispatches until an admin clears the pause; an existing pause is kept as is."""
    row = db.get(AppSetting, config.PAUSED_KEY)
    if row and row.value:
        return
    value = {"reason": reason, "at": now.isoformat()}
    if row:
        row.value = value
    else:
        db.add(AppSetting(key=config.PAUSED_KEY, value=value))
    db.commit()
    logger.error("Extend+ dispatch paused: %s", reason)


def daily_spend_microusd(db: Session, now: datetime) -> int:
    """GPU cost today (UTC): the jobs started today, and the workers kept warm (_accrue_warm)."""
    midnight = now.astimezone(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    total = (
        db.query(func.coalesce(func.sum(ExtendPlusJob.provider_cost_microusd), 0))
        .filter(ExtendPlusJob.started_at >= midnight)
        .scalar()
    )
    return int(total or 0) + _warm_spend(db, now)["microusd"]


def _idle_tail_s() -> float:
    idle = _float_env("SX_EXTEND_PLUS_IDLE_S")
    return IDLE_S if idle is None else max(0.0, idle)


def run_microusd() -> int:
    """The most one attempt may book: the GPU from its submit to its deadline, and the idle tail."""
    seconds = config.RUN_DEADLINE.total_seconds() + _idle_tail_s()
    return int(round(seconds * (_float_env("SX_EXTEND_PLUS_GPU_USD_PER_H") or 0) / 3600 * 1_000_000))


def in_flight_microusd(db: Session, exclude: str | None = None) -> int:
    """The attempts at the provider whose cost is not booked yet, each at its most. *exclude* is a job
    whose attempt is known to be over."""
    rows = db.query(ExtendPlusJob).filter(ExtendPlusJob.status.in_(jobs.ACTIVE_REMOTE)).all()
    unbooked = [job for job in rows if job.id != exclude and (job.result or {}).get("attempt") != job.attempts]
    return len(unbooked) * run_microusd()


def _warm_spend(db: Session, now: datetime) -> dict:
    day = now.astimezone(timezone.utc).date().isoformat()
    value = config._setting(db, config.WARM_SPEND_KEY)
    if isinstance(value, dict) and value.get("day") == day and isinstance(value.get("microusd"), int):
        return value
    return {"day": day, "microusd": 0}


def _accrue_warm(db: Session, now: datetime) -> None:
    """Add the warm workers' time since the last tick to today's spend: a worker kept warm
    (SX_EXTEND_PLUS_WARM) bills all window long, with or without jobs. Jobs that land on one add their
    own time too (_record_cost), so this errs high, never low."""
    global _warm_since
    since, _warm_since = _warm_since, now
    rate = _float_env("SX_EXTEND_PLUS_GPU_USD_PER_H")
    if not _warm_n or since is None or rate is None or now <= since:
        return
    spend = _warm_spend(db, now)
    added = int(round(_warm_n * (now - since).total_seconds() * rate / 3600 * 1_000_000))
    value = {"day": spend["day"], "microusd": spend["microusd"] + added}
    row = db.get(AppSetting, config.WARM_SPEND_KEY)
    if row:
        row.value = value
    else:
        db.add(AppSetting(key=config.WARM_SPEND_KEY, value=value))
    db.commit()


def day_is_full(db: Session, now: datetime) -> bool:
    """No room under today's ceiling for one more run after the booked spend, which only grows today."""
    ceiling = _float_env("SX_EXTEND_PLUS_DAILY_USD")
    if ceiling is None:
        return False
    booked = daily_spend_microusd(db, now)
    return booked >= ceiling * 1_000_000 or booked + run_microusd() > ceiling * 1_000_000


def _dispatch_blocked(db: Session, now: datetime, exclude: str | None = None) -> bool:
    """Whether no attempt may start now. A full day pauses dispatch. When only the runs in flight take
    the room that is left, it waits for their real cost instead."""
    if not media_store.gpu_bucket() or config.paused(db):
        return True
    if day_is_full(db, now):
        _pause(db, "daily_spend", now)
        return True
    ceiling = _float_env("SX_EXTEND_PLUS_DAILY_USD")
    committed = daily_spend_microusd(db, now) + in_flight_microusd(db, exclude)
    return ceiling is not None and committed + run_microusd() > ceiling * 1_000_000


def _num(value) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _record_cost(job: ExtendPlusJob, report: dict | None, now: datetime) -> None:
    """Add the attempt's billed seconds and their cost. The provider bills the container, not the job:
    its boot, its jobs, the idle gaps between them and the idle tail after the last one before it scales
    down (SX_EXTEND_PLUS_IDLE_S, default 30, Modal's scaledown_window). Each job adds its time (the worker's
    ``container.job_s``, else ``timings.total``) and the idle before it (``container.idle_before_s``, at
    most the tail: a longer gap is a warm-pool worker, counted by _accrue_warm). The container's first job
    (``container.cold``) also adds the boot and the one tail, so a container's jobs together add exactly
    what it bills. With no container report, or no report at all (a crash, a preemption, a timeout or a
    cancel: the wall clock since the attempt's submit, which holds the boot), the job adds a tail of its own."""
    tail = _idle_tail_s()
    box = (report or {}).get("container") or {}
    seconds = _num(box.get("job_s"))
    if seconds is not None:
        seconds += min(_num(box.get("idle_before_s")) or 0.0, tail)
        if box.get("cold") is not False:
            seconds += (_num(box.get("boot_s")) or 0.0) + tail
    else:
        seconds = _num(((report or {}).get("timings") or {}).get("total"))
        if seconds is None:
            if job.run_deadline_at is None:
                return
            # _submit sets run_deadline_at to the submit time + RUN_DEADLINE, once per attempt.
            seconds = max(0.0, (now - (aware(job.run_deadline_at) - config.RUN_DEADLINE)).total_seconds())
        seconds += tail
    job.gpu_seconds = (job.gpu_seconds or 0) + seconds
    rate = _float_env("SX_EXTEND_PLUS_GPU_USD_PER_H")
    if rate is not None:
        job.provider_cost_microusd = int(round(job.gpu_seconds * rate / 3600 * 1_000_000))


def _cost_unpolled(db: Session, job: ExtendPlusJob, now: datetime, *, stopped: bool = True) -> None:
    """A run that ends with no final poll (a timeout, a cancel, a lost submit) still counts toward the daily
    ceiling, once: until now, or to its deadline when it was not *stopped* and may go on without us."""
    if job.status in jobs.ACTIVE_REMOTE and (job.result or {}).get("attempt") != job.attempts:
        _record_cost(job, None, now if stopped else max(now, aware(job.run_deadline_at)))
        job.result = {"attempt": job.attempts}
        db.commit()


# Steps


def _each(db: Session, rows: list[ExtendPlusJob], step: Callable[[ExtendPlusJob], None]) -> None:
    """Run *step* per job; one job's error never stops the others (it is retried next tick)."""
    for job in rows:
        try:
            step(job)
        except Exception:
            db.rollback()
            logger.exception("Extend+ job %s: step failed", job.id)


def _fail(db: Session, job: ExtendPlusJob, code: str, detail: str | None = None) -> None:
    if detail:
        job.error_detail = detail[:500]
    logger.warning("Extend+ job %s failed: %s", job.id, code)
    settle.settle(db, job, "failure", error_code=code)


def _cancel_remote(job: ExtendPlusJob, backend_for: Callable[[str], GpuBackend]) -> bool:
    """False when a run may still go on at the provider: its cancel failed, or its id was lost."""
    if job.status not in jobs.ACTIVE_REMOTE:
        return True
    if not job.remote_id:
        return False
    try:
        backend_for(job.backend).cancel(job.remote_id)
    except BackendError as ex:
        logger.warning("Extend+ job %s: cancel of the remote job failed: %s", job.id, ex)
        return False
    return True


def _prepare(db: Session, job: ExtendPlusJob) -> None:
    """Upload the source to the GPU bucket once; a crash after the upload skips it."""
    gpu = media_store.gpu_bucket()
    if job.source_key and media_store.head(gpu, job.source_key):
        return
    key = f"extend-plus/{job.id}/source.mp4"
    local = media_store.OUTPUT_ROOT / job.source_rel
    has_audio = SM.has_audio(str(local))
    media_store.upload_to(gpu, local, key)
    job.source_key = key
    job.params = {**(job.params or {}), "source_has_audio": has_audio}
    db.commit()
    # media_store.drop_local checks the public bucket; this copy lives in the GPU bucket.
    if media_store.head(gpu, key) == local.stat().st_size:
        local.unlink()
        with suppress(OSError):  # the job's folder, once empty
            local.parent.rmdir()


def _submit(db: Session, job: ExtendPlusJob, now: datetime, backend: GpuBackend) -> None:
    """Start the next attempt under its own prefix, so a late upload of an earlier one is never read."""
    db.refresh(job, ["cancel_requested"])
    if job.cancel_requested:  # it came during the upload or the last poll: no GPU run for it
        settle.settle(db, job, "cancelled")
        return
    attempt = job.attempts + 1
    prefix = f"extend-plus/{job.id}/a{attempt}/"
    run_deadline = now + config.RUN_DEADLINE
    ttl = int((run_deadline - now).total_seconds())
    gpu = media_store.gpu_bucket()
    params = job.params or {}
    payload = {
        "contract": 1,
        "job_id": job.id,
        "preset": "speed_4k",
        "source": {"url": media_store.presign_get(gpu, job.source_key, ttl),
                   "trim_start": float(params.get("trim_start") or 0), "trim_duration": float(params["trim_duration"])},
        "outputs": {key: {"put_url": media_store.presign_put(gpu, prefix + name, ttl, ctype), "content_type": ctype}
                    for key, name, ctype in OUTPUTS},
        "deadline_s": DEADLINE_S,
    }
    jobs.transition(
        db, job, "submitting", attempts=attempt, backend=backend.name, remote_id=None, result_prefix=prefix,
        queued_deadline_at=now + config.QUEUED_DEADLINE, run_deadline_at=run_deadline, last_polled_at=None,
        phase="starting", progress=0.0, error_detail=None,
    )
    db.commit()
    billing.mark_stage_submitted(db, job.id, settle.STAGE, job.id)
    try:
        remote_id = backend.submit(job.id, payload)
    except BackendError as ex:
        if ex.auth:
            _pause(db, "auth", now)
        logger.warning("Extend+ job %s: submit of attempt %s failed: %s", job.id, attempt, ex)
        if ex.refused:
            # The provider turned the call down, so no run exists: another attempt is safe.
            _retry_or_fail(db, job, now, lambda _name: backend, "SUBMIT_FAILED", str(ex))
        # Else the run may exist without its id (a lost reply): left in submitting (see _enforce_one).
        return
    jobs.transition(db, job, "submitted", remote_id=remote_id, last_polled_at=now)
    db.commit()


def _released(db: Session, job: ExtendPlusJob) -> bool:
    """True once the hold was given back: a crash or error stopped the release before the job was terminal."""
    return settle._stage_status(db, job.id) in settle.RELEASED


def _retry_or_fail(db: Session, job: ExtendPlusJob, now: datetime, backend_for, code: str,
                   detail: str | None = None) -> None:
    # A released hold never runs again: the render would be delivered for free. A retry obeys the pause
    # and the daily ceiling like a first attempt; its own last attempt is over and booked.
    if job.attempts < config.MAX_ATTEMPTS and not _released(db, job) and not _dispatch_blocked(db, now, job.id):
        logger.warning("Extend+ job %s: attempt %s failed (%s), retrying", job.id, job.attempts, code)
        _submit(db, job, now, backend_for(job.backend))
    else:
        _fail(db, job, code, detail)


def _check_and_finish(db: Session, job: ExtendPlusJob, now: datetime) -> None:
    """Validate the attempt's files; deliver them, or fail the job. Never retried: the same clip on the
    same worker gives the same files. A check that could not run raises, and the next poll repeats it."""
    params = job.params or {}
    ok, reason = validate.check_outputs(
        media_store.gpu_bucket(), job.result_prefix, frames=frames_for(float(params["trim_duration"])),
        source_has_audio=bool(params.get("source_has_audio")),
    )
    if not ok:
        logger.warning("Extend+ job %s: attempt %s failed validation: %s", job.id, job.attempts, reason)
        _fail(db, job, "VALIDATION_FAILED", reason)
        return
    # The cancel route sets its flag only while the job is not finalizing (routers/extend_plus.py). This row
    # lock puts one of the two first: a cancel the route accepted is honoured, a later one is refused there.
    db.query(ExtendPlusJob).filter(ExtendPlusJob.id == job.id).with_for_update().populate_existing().one()
    if job.cancel_requested:
        settle.settle(db, job, "cancelled")
        return
    jobs.transition(db, job, "finalizing", phase="saving", heartbeat_at=now)
    db.commit()
    settle.settle(db, job, "success")


# Passes


def _enforce_one(db: Session, job: ExtendPlusJob, now: datetime, backend_for) -> None:
    status = job.status
    if status in jobs.TERMINAL:
        return
    if job.cancel_requested and status != "finalizing":
        _cost_unpolled(db, job, now, stopped=_cancel_remote(job, backend_for))
        settle.settle(db, job, "cancelled")
        return
    if status == "queued":
        if aware(job.expires_at) <= now:
            _fail(db, job, "EXPIRED")
        return
    if status == "preparing":
        # An upload that keeps failing never reaches the queued check: the job expires here.
        if aware(job.expires_at) <= now:
            _fail(db, job, "EXPIRED")
            return
        # An error during the upload leaves the claim; past its lease the job queues again.
        if job.claimed_at is None or aware(job.claimed_at) <= now - jobs.LEASE:
            jobs.transition(db, job, "queued", claimed_at=None)
            db.commit()
        return
    if status == "finalizing":
        if job.heartbeat_at is None or aware(job.heartbeat_at) <= now - config.FINALIZE_STALE:
            _fail(db, job, "FINALIZE_FAILED")
        return
    if job.run_deadline_at and aware(job.run_deadline_at) <= now:
        _cost_unpolled(db, job, now, stopped=_cancel_remote(job, backend_for))
        _fail(db, job, "TIMEOUT")
        return
    if status == "submitting":
        # A lost submit reply or a crash during the call: the provider may be running this
        # attempt, but there is no id to poll or cancel it. Never submit it again (two paid
        # runs): take its files once the master lands, else give up at the queued deadline.
        master = job.result_prefix and media_store.head(media_store.gpu_bucket(), job.result_prefix + "master.mp4")
        if master:
            _record_cost(job, None, now)  # no report: the wall clock since the submit
            jobs.transition(db, job, "submitted", result={"attempt": job.attempts})
            db.commit()
            _check_and_finish(db, job, now)
        elif job.queued_deadline_at is None or aware(job.queued_deadline_at) <= now:
            _cost_unpolled(db, job, now)  # it may have run and failed
            _fail(db, job, "SUBMIT_LOST")
        return
    if status == "submitted" and job.queued_deadline_at and aware(job.queued_deadline_at) <= now:
        try:
            state = backend_for(job.backend).status(job.remote_id).state
        except BackendError:
            return
        if state == RemoteState.QUEUED:
            _cancel_remote(job, backend_for)
            _fail(db, job, "NO_CAPACITY")


def _poll_one(db: Session, job: ExtendPlusJob, now: datetime, backend_for) -> None:
    if job.status == "finalizing":
        settle.settle(db, job, "success")  # a failed copy or a crash: try again each tick
        return
    if job.status not in ("submitted", "running"):
        return
    if job.last_polled_at and aware(job.last_polled_at) > now - config.POLL:
        return
    try:
        status = backend_for(job.backend).status(job.remote_id)
    except BackendError as ex:
        if ex.auth:
            _pause(db, "auth", now)
        # Keep polling; run_deadline_at ends it.
        logger.warning("Extend+ job %s: status failed: %s", job.id, ex)
        job.last_polled_at = now
        db.commit()
        return
    job.last_polled_at = now
    if status.progress is not None:
        job.progress = max(job.progress or 0.0, status.progress)  # never back within an attempt (_submit resets it)
    if status.state == RemoteState.RUNNING and job.status == "submitted":
        jobs.transition(db, job, "running", phase="generating")
    if status.state == RemoteState.RUNNING and job.status == "running" and status.stage in STAGES:
        job.phase = STAGES[status.stage]
    elif status.state == RemoteState.QUEUED and job.status == "submitted":  # a started run never goes back
        job.phase = "waiting_gpu"
    if status.state not in (RemoteState.SUCCEEDED, RemoteState.FAILED, RemoteState.CANCELLED):
        db.commit()  # QUEUED, RUNNING, UNKNOWN: keep polling until the deadlines
        return
    report = status.output if isinstance(status.output, dict) else None
    if (job.result or {}).get("attempt") != job.attempts:
        _record_cost(job, report, now)  # once per attempt: a re-poll after an error adds nothing
    job.result = {**(report or {}), "attempt": job.attempts}
    db.commit()
    if status.state == RemoteState.SUCCEEDED:
        _check_and_finish(db, job, now)
        return
    code = (report or {}).get("error_code") or "PROVIDER_FAILED"
    detail = (report or {}).get("detail") or status.error
    if report and report.get("retryable") is False:
        _fail(db, job, code, detail)
    else:  # retryable, or a crash / preemption / cancel with no report
        _retry_or_fail(db, job, now, backend_for, code, detail)


def _dispatch(db: Session, now: datetime, backend_for) -> None:
    """One job per tick: its upload runs inline, and the next tick's enforce and poll come first."""
    if _dispatch_blocked(db, now):
        return
    job = jobs.claim_next(db, now)
    if job is None:
        return
    # Committed before the next claim: claim_next counts preparing rows, not claimed queued ones.
    jobs.transition(db, job, "preparing", phase="preparing", started_at=job.started_at or now)
    db.commit()
    try:
        _prepare(db, job)
        _submit(db, job, now, backend_for(job.backend))
    except Exception:
        db.rollback()
        logger.exception("Extend+ job %s: dispatch failed", job.id)


def warm_workers(spec: str, now: datetime) -> int:
    """Workers to keep warm now under *spec* ("HH:MM-HH:MM=N, ..." in ICT); 0 outside every window."""
    minute = now.astimezone(ICT).hour * 60 + now.astimezone(ICT).minute
    for part in spec.split(","):
        try:
            span, count = part.strip().split("=")
            start, end = (int(h) * 60 + int(m) for h, m in (side.split(":") for side in span.split("-")))
            count = int(count)
        except ValueError:
            logger.warning("Ignored SX_EXTEND_PLUS_WARM part %r", part)
            continue
        if (start <= minute < end) if start <= end else (minute >= start or minute < end):
            return count
    return 0


def _set_warm(n: int, backend_for) -> None:
    """Set the provider's min workers when *n* differs from what was last set; a failure retries next time."""
    global _warm_n
    if n == _warm_n:
        return
    try:
        backend_for(None).set_min_workers(n)
    except Exception:
        logger.exception("Could not set the Extend+ warm workers")
        return
    _warm_n = n


def _warm(db: Session, now: datetime, backend_for) -> None:
    global _last_warm
    if _last_warm is not None and now - _last_warm < WARM_EVERY:
        return
    _last_warm = now
    spec = os.environ.get("SX_EXTEND_PLUS_WARM", "").strip()
    # Off, unscheduled or paused: 0, so workers kept warm earlier stop billing. The first set
    # after a start also clears whatever an earlier dispatcher left on the endpoint.
    n = warm_workers(spec, now) if spec and config.enabled() and not config.paused(db) else 0
    _set_warm(n, backend_for)


def tick(now: datetime, backend_for: Callable[[str], GpuBackend] = get_backend) -> None:
    with database.SessionLocal() as db:
        try:
            _beat(db, now)
        except Exception:
            db.rollback()
            logger.exception("Could not write the GPU dispatcher's heartbeat")
        rows = db.query(ExtendPlusJob).filter(ExtendPlusJob.status.notin_(jobs.TERMINAL)).all()
        _each(db, rows, lambda job: _enforce_one(db, job, now, backend_for))
        rows = (
            db.query(ExtendPlusJob)
            .filter(ExtendPlusJob.status.in_(("submitted", "running", "finalizing")))
            .order_by(ExtendPlusJob.created_at)
            .all()
        )
        _each(db, rows, lambda job: _poll_one(db, job, now, backend_for))
        try:
            _accrue_warm(db, now)
        except Exception:
            db.rollback()
            logger.exception("Could not count the Extend+ warm workers' spend")
        try:
            _dispatch(db, now, backend_for)
        except Exception:
            db.rollback()
            logger.exception("Extend+ dispatch pass failed")
        _warm(db, now, backend_for)


# Process


def _singleton() -> Connection | None:
    """Wait for the one-dispatcher lock (Postgres; another engine runs one process by hand) and return the
    connection that holds it: the lock lasts as long as that connection. None once a stop is asked."""
    if database.engine.dialect.name != "postgresql":
        return database.engine.connect()
    waited = False
    while not _stop.is_set():
        conn = database.engine.connect()
        if conn.execute(text("SELECT pg_try_advisory_lock(:key)"), {"key": SINGLETON_LOCK}).scalar():
            conn.commit()  # the lock is the session's, not the transaction's
            return conn
        conn.close()
        if not waited:
            logger.warning("Another GPU dispatcher holds the lock; waiting for it to stop")
            waited = True
        _stop.wait(TICK_S)
    return None


def _still_held(conn: Connection) -> bool:
    """False once the lock's connection is gone: the lock went with it, and another dispatcher may run."""
    try:
        conn.execute(text("SELECT 1"))
        conn.commit()
        return True
    except Exception:
        logger.exception("Lost the GPU dispatcher lock's connection")
        return False


def release_leases_at_start() -> None:
    with database.SessionLocal() as db:
        count = jobs.release_stale_leases(db)
        db.commit()
    if count:
        logger.info("Released %s Extend+ claims a stopped dispatcher held", count)


def request_stop(*_args) -> None:
    _stop.set()


# A URL's query string: the signature of a presigned URL (as the worker's media.redact).
_QUERY = re.compile(r"(\w+://[^\s?'\"]*)\?[^\s'\"]*")


def _redact(text):
    return _QUERY.sub(r"\1?<redacted>", text) if isinstance(text, str) else text


def _scrub_event(event, hint):
    # Outbound HTTP spans record the raw query: a presigned URL's signature. A subprocess
    # span is named after its command line, which holds ffprobe's presigned URL.
    for span in event.get("spans") or ():
        (span.get("data") or {}).pop("http.query", None)
        if "description" in span:
            span["description"] = _redact(span["description"])
    return event


def _scrub_breadcrumb(crumb, hint):
    (crumb.get("data") or {}).pop("http.query", None)
    if crumb.get("category") == "subprocess":
        crumb["message"] = _redact(crumb.get("message"))
    return crumb


def _init_sentry() -> None:
    """Errors and logs, as the app sets them up; active only when SENTRY_DSN is set."""
    dsn = os.environ.get("SENTRY_DSN", "").strip()
    if not dsn:
        return
    import sentry_sdk

    sentry_sdk.init(
        dsn=dsn,
        environment=os.environ.get("SENTRY_ENVIRONMENT", "").strip() or os.environ.get("SX_ENV", "development"),
        release=os.environ.get("GIT_SHA") or None,
        send_default_pii=False,
        enable_logs=True,
        include_local_variables=False,
        before_send=_scrub_event,
        before_send_transaction=_scrub_event,
        before_breadcrumb=_scrub_breadcrumb,
    )


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    if not os.environ.get("SX_EXTEND_PLUS_BACKEND", "").strip():
        # get_backend falls back to the fake backend, whose renders pass validation:
        # a missing setting must never charge credits for fake results.
        logger.error("SX_EXTEND_PLUS_BACKEND is not set; the GPU dispatcher will not start")
        raise SystemExit(1)
    _init_sentry()
    unset = [name for name in ("SX_EXTEND_PLUS_GPU_USD_PER_H", "SX_EXTEND_PLUS_DAILY_USD")
             if (_float_env(name) or 0) <= 0]
    if unset and os.environ["SX_EXTEND_PLUS_BACKEND"].strip() != "fake":
        # Without them GPU spend is not counted, so the daily ceiling never pauses dispatch.
        logger.error("%s not set (above 0): the GPU dispatcher will not start", " and ".join(unset))
        raise SystemExit(1)
    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    lock = _singleton()
    if lock is None:
        return
    try:
        # Only with the lock held: another dispatcher's claims are live, never stale.
        release_leases_at_start()
        logger.info("GPU dispatcher started")
        while not _stop.is_set():
            if not _still_held(lock):
                raise SystemExit(1)  # the container restarts and waits for the lock again
            try:
                tick(utcnow())
            except Exception:
                logger.exception("GPU dispatcher loop error")
            _stop.wait(TICK_S)
        _set_warm(0, get_backend)  # a stopped dispatcher keeps no worker warm
        logger.info("GPU dispatcher stopped")
    finally:
        # Not close(): that hands the connection back to the pool, session and lock still alive.
        with suppress(Exception):
            lock.invalidate()


if __name__ == "__main__":
    main()
