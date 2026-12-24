"""Extend+ (4K 180° from a short clip): submit, status and cancel.

The job runs on a rented GPU through the gpu-dispatcher (server/extend_plus),
not in JobManager. This router only holds the credits, copies the source to
the shared output volume and queues the job row.
"""

from __future__ import annotations

import shutil
import statistics
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from server import kill_switch, media_store, render_index, trust
from server.billing.parameters import extend_plus_parameters
from server.billing.service import BillingError, create_billing_job, finalize_job_failure, require_billing_secrets, stage_fingerprint
from server.extend_plus import config, jobs
from server.routers.billing import _staged_metadata, require_extend_plus
from server.social.auth import AuthContext, aware, require_auth, require_auth_csrf, validate_origin
from server.social.database import get_db
from server.social.models import ExtendPlusJob, utcnow

router = APIRouter(prefix="/api/extend-plus", tags=["extend-plus"])

# Seconds: one clip's run (until enough clips have finished to measure it), and the GPU start
# before the first clip in line.
RUN_S = 480
START_S = 120
# Postgres advisory lock key: one Extend+ admission at a time, so the caps' count and the new row agree.
ADMISSION_LOCK = 0x45585450  # "EXTP"
MESSAGES = {
    "failed": "Extend+ could not finish this clip. Your credits were returned.",
    "cancelled": "Cancelled. Your credits were returned.",
}


class SubmitRequest(BaseModel):
    stage_id: str = Field(min_length=1, max_length=64)
    quote_id: str = Field(min_length=1, max_length=64)
    trim_start: float
    trim_duration: float


def run_s(db: Session) -> float:
    """A GPU slot's hold per job: the median of the last 10 completed jobs (claim to complete, so a wait
    for a GPU counts), RUN_S until 3 have completed."""
    rows = (
        db.query(ExtendPlusJob.started_at, ExtendPlusJob.finished_at)
        .filter(ExtendPlusJob.status == "complete", ExtendPlusJob.started_at.isnot(None),
                ExtendPlusJob.finished_at.isnot(None))
        .order_by(ExtendPlusJob.finished_at.desc())
        .limit(10)
        .all()
    )
    if len(rows) < 3:
        return float(RUN_S)
    return statistics.median((aware(end) - aware(start)).total_seconds() for start, end in rows)


def wait_s(ahead: int, run: float) -> int:
    """Seconds until a job is done, with *ahead* jobs before it (those in flight and those queued
    in front): the GPU slots take them in rounds of SX_EXTEND_PLUS_MAX_RUNNING jobs, then this one
    runs. A job in flight counts as a whole run, so this errs long."""
    return round(START_S + (ahead // max(1, config.max_running()) + 1) * run)


def _refusal(db: Session, user_id: str) -> HTTPException | None:
    """Why a new job may not join now: the user's cap, the total cap, or a queue so long that the job
    would expire (config.EXPIRES) before a slot takes it."""
    counts = jobs.counts(db, user_id)
    if counts["user_non_terminal"] >= config.PER_USER:
        return HTTPException(
            status_code=429,
            detail={"code": "EXTEND_PLUS_USER_LIMIT", "message": f"You already have {config.PER_USER} Extend+ jobs going."},
        )
    busy = HTTPException(
        status_code=429,
        detail={"code": "EXTEND_PLUS_BUSY", "message": "Extend+ is busy. Try again in a few minutes."},
    )
    if counts["non_terminal"] >= config.max_queued():
        return busy
    # Its start: the done estimate less its own run.
    run = run_s(db)
    if wait_s(jobs.in_flight(db) + len(jobs.waiting(db, utcnow())), run) - run >= config.EXPIRES.total_seconds():
        return busy
    return None


def _lock_admission(db: Session) -> None:
    """Held until the transaction ends: two submits never both pass the caps on the same count."""
    if db.get_bind().dialect.name == "postgresql":
        db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": ADMISSION_LOCK})


def _owned(db: Session, job_id: str, context: AuthContext) -> ExtendPlusJob:
    job = db.get(ExtendPlusJob, job_id)
    if job is None or job.user_id != context.user.id:
        raise HTTPException(status_code=404, detail={"code": "JOB_NOT_FOUND", "message": "Job not found."})
    return job


@router.post("/jobs", status_code=202)
def submit_job(
    body: SubmitRequest,
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    validate_origin(request)
    require_extend_plus(db, context)
    kill_switch.require_open(db, paid=True)
    if config.paused(db):
        raise HTTPException(
            status_code=503,
            detail={"code": "EXTEND_PLUS_PAUSED", "message": "Extend+ is paused for now. Try again later."},
        )
    if not config.dispatcher_alive(db, utcnow()):
        # Nothing would run the job or release its credits until a dispatcher is back.
        raise HTTPException(
            status_code=503,
            detail={"code": "EXTEND_PLUS_OFFLINE", "message": "Extend+ is not running right now. Try again in a few minutes."},
        )
    # The stage check and the flat mono check of the quote route.
    src_path, width, height, duration, _fps, _frames = _staged_metadata("extend_plus", body.stage_id, request, context)
    # A cheap refusal before any credits are held; checked again under the lock below.
    refused = _refusal(db, context.user.id)
    if refused:
        raise refused

    owner_id = context.user.id
    job_id = uuid.uuid4().hex[:12]
    params = extend_plus_parameters(body.model_dump())
    try:
        require_billing_secrets()
        create_billing_job(
            db,
            user_id=owner_id,
            job_id=job_id,
            kind="extend_plus",
            # Credits only: there is no fal key for our own GPU (spec 5.10).
            payment_source="credits",
            stage_id=body.stage_id,
            params=params,
            quote_id=body.quote_id,
            fingerprint=stage_fingerprint(src_path, width=width, height=height, duration=duration),
            daily_credit_cap=trust.limit(db, context.user, "daily_credits"),
        )
    except BillingError as ex:
        db.rollback()
        code = getattr(ex, "code", "")
        status = 402 if code == "INSUFFICIENT_CREDITS" else 429 if code == "DAILY_SPEND_CAP" else 503 if code == "BILLING_MISCONFIGURED" else 409
        raise HTTPException(status_code=status, detail={"code": code or "BILLING_ERROR", "message": str(ex)}) from ex
    except IntegrityError as ex:
        db.rollback()
        raise HTTPException(status_code=409, detail={"code": "BILLING_CONFLICT", "message": "This job was already submitted."}) from ex

    # From here the credits are held: any failure releases them.
    source_rel = f"extend_plus/{job_id}/source.mp4"
    job_dir = media_store.OUTPUT_ROOT / "extend_plus" / job_id
    try:
        job_dir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src_path, media_store.OUTPUT_ROOT / source_rel)
        # The billing commits released any lock: the count and the new row share this one.
        _lock_admission(db)
        refused = _refusal(db, owner_id)
        if refused:
            db.rollback()  # ends the lock
            finalize_job_failure(db, job_id, error_code="admission_refused")
            shutil.rmtree(job_dir, ignore_errors=True)
            raise refused
        from server.routers.video import STAGED_UPLOADS

        staged = STAGED_UPLOADS.get(body.stage_id) or ()
        render_index.started(
            job_id, user_id=owner_id, kind="video", role="ext180", stage_id=body.stage_id,
            filename=staged[3] if len(staged) > 3 else None, projection="equirect180",
        )
        # The part of the trim the clip has, as priced: the worker renders no more, so the
        # dispatcher expects no more. The billing params keep the request (the quote's hash).
        job_params = dict(params)
        if duration:
            job_params["trim_duration"] = min(params["trim_duration"], float(duration) - params["trim_start"])
        jobs.create(db, job_id=job_id, user_id=owner_id, params=job_params, source_rel=source_rel, now=utcnow())
        db.commit()
    except HTTPException:
        raise
    except Exception as exc:
        db.rollback()
        finalize_job_failure(db, job_id, error_code="enqueue_failed")
        shutil.rmtree(job_dir, ignore_errors=True)
        raise HTTPException(
            status_code=503,
            detail={"code": "JOB_ENQUEUE_FAILED", "message": "Extend+ could not be queued. Reserved credits were released."},
        ) from exc
    return {"job_id": job_id}


def _eta_s(db: Session, job: ExtendPlusJob, position: int | None, run: float) -> int | None:
    if job.status == "queued" and position is not None:
        return wait_s(jobs.in_flight(db) + position - 1, run)
    if job.status == "running":
        elapsed = (utcnow() - aware(job.started_at)).total_seconds() if job.started_at else 0
        return max(0, round(run - elapsed))
    return None


@router.get("/jobs/{job_id}")
def job_status(job_id: str, context: AuthContext = Depends(require_auth), db: Session = Depends(get_db)):
    job = _owned(db, job_id, context)
    position = jobs.queue_position(db, job, utcnow())
    return {
        "job_id": job.id,
        "status": job.status,
        "phase": job.phase,
        "progress": job.progress,
        "queue_position": position,
        "eta_s": _eta_s(db, job, position, run_s(db)),
        "error_code": job.error_code,
        "message": MESSAGES.get(job.status),
    }


@router.post("/jobs/{job_id}/cancel", status_code=202)
def cancel_job(
    job_id: str,
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    validate_origin(request)
    job = _owned(db, job_id, context)
    # One statement checks and sets: the dispatcher may start the delivery at any moment, and it
    # honours every flag set before that (_check_and_finish). It then cancels the remote run and
    # releases the credits. Once the delivery has started the job is charged, so the answer is 409.
    accepted = db.execute(
        update(ExtendPlusJob)
        .where(ExtendPlusJob.id == job_id, ExtendPlusJob.status.notin_(jobs.TERMINAL | {"finalizing"}))
        .values(cancel_requested=True, updated_at=utcnow())
        .execution_options(synchronize_session=False)
    ).rowcount
    db.commit()
    db.refresh(job)
    if not accepted and job.status == "finalizing":
        raise HTTPException(
            status_code=409,
            detail={"code": "EXTEND_PLUS_FINALIZING", "message": "The result is being saved and can no longer be cancelled."},
        )
    if not accepted and job.status != "cancelled":
        raise HTTPException(
            status_code=409, detail={"code": "EXTEND_PLUS_FINISHED", "message": "This job already finished."},
        )
    return {"job_id": job.id, "cancel_requested": True}
