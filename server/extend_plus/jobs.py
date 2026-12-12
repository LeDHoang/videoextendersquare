"""Durable Extend+ job state machine and queue claim. Callers commit."""
from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import func
from sqlalchemy.orm import Session

from server.extend_plus import config
from server.social.auth import aware
from server.social.models import ExtendPlusJob, utcnow

TERMINAL = {"complete", "failed", "cancelled"}
ACTIVE_REMOTE = {"submitting", "submitted", "running"}
# The jobs that hold a GPU slot (SX_EXTEND_PLUS_MAX_RUNNING). Finalizing is not one: its GPU run is over.
IN_FLIGHT = {"preparing"} | ACTIVE_REMOTE
LEASE = timedelta(minutes=5)

ALLOWED = {
    "queued": {"preparing", "cancelled", "failed"},
    "preparing": {"submitting", "queued", "failed", "cancelled"},
    "submitting": {"submitted", "failed", "cancelled", "submitting"},
    "submitted": {"running", "finalizing", "submitting", "failed", "cancelled"},
    "running": {"finalizing", "submitting", "failed", "cancelled"},
    "finalizing": {"complete", "failed"},
}


class IllegalTransition(Exception):
    pass


def create(db: Session, *, job_id: str, user_id: str, params: dict, source_rel: str, now: datetime) -> ExtendPlusJob:
    job = ExtendPlusJob(
        id=job_id,
        user_id=user_id,
        status="queued",
        params=params,
        source_rel=source_rel,
        created_at=now,
        updated_at=now,
        expires_at=now + config.EXPIRES,
    )
    db.add(job)
    db.flush()
    return job


def transition(db: Session, job: ExtendPlusJob, to: str, **fields) -> None:
    if to not in ALLOWED.get(job.status, ()):
        raise IllegalTransition(f"{job.status} -> {to}")
    now = utcnow()
    for key, value in fields.items():
        setattr(job, key, value)
    job.status = to
    job.updated_at = now
    if to in TERMINAL:
        job.finished_at = now
    db.flush()


def in_flight(db: Session) -> int:
    return db.query(ExtendPlusJob).filter(ExtendPlusJob.status.in_(IN_FLIGHT)).count()


def waiting(db: Session, now: datetime) -> list[ExtendPlusJob]:
    """The queued jobs in the order the dispatcher takes them: each next one belongs to the user with
    the fewest jobs in flight (those just taken included), the oldest first among equals. So one user's
    jobs never hold every GPU slot while another user waits, and a lone user still gets every free slot."""
    rows = (
        db.query(ExtendPlusJob)
        .filter(
            ExtendPlusJob.status == "queued",
            ExtendPlusJob.expires_at > now,
            # A cancel whose release failed leaves the row queued: enforce settles it, never dispatch.
            ExtendPlusJob.cancel_requested.is_(False),
        )
        .order_by(ExtendPlusJob.created_at, ExtendPlusJob.id)
        .all()
    )
    load = dict(
        db.query(ExtendPlusJob.user_id, func.count())
        .filter(ExtendPlusJob.status.in_(IN_FLIGHT))
        .group_by(ExtendPlusJob.user_id)
        .all()
    )
    order = []
    while rows:
        job = min(rows, key=lambda row: load.get(row.user_id, 0))  # min keeps the first (oldest) of a tie
        rows.remove(job)
        order.append(job)
        load[job.user_id] = load.get(job.user_id, 0) + 1
    return order


def claim_next(db: Session, now: datetime) -> ExtendPlusJob | None:
    if in_flight(db) >= config.max_running():
        return None
    for candidate in waiting(db, now):
        if candidate.claimed_at is not None and aware(candidate.claimed_at) >= now - LEASE:
            continue
        job = (
            db.query(ExtendPlusJob)
            .filter(ExtendPlusJob.id == candidate.id, ExtendPlusJob.status == "queued")
            .with_for_update(skip_locked=True)
            .populate_existing()
            .first()
        )
        if job is None:
            continue
        job.claimed_at = now
        job.heartbeat_at = now
        db.flush()
        return job
    return None


def counts(db: Session, user_id: str | None = None) -> dict[str, int]:
    query = db.query(ExtendPlusJob).filter(ExtendPlusJob.status.notin_(TERMINAL))
    return {
        "non_terminal": query.count(),
        "user_non_terminal": query.filter(ExtendPlusJob.user_id == user_id).count() if user_id else 0,
    }


def queue_position(db: Session, job: ExtendPlusJob, now: datetime) -> int | None:
    """1 for the next job the dispatcher takes; None for a job not waiting (expired or cancelled too)."""
    if job.status != "queued":
        return None
    ids = [row.id for row in waiting(db, now)]
    return ids.index(job.id) + 1 if job.id in ids else None


def release_stale_leases(db: Session) -> int:
    rows = (
        db.query(ExtendPlusJob)
        .filter(ExtendPlusJob.status.in_({"queued", "preparing"}), ExtendPlusJob.claimed_at.isnot(None))
        .all()
    )
    for job in rows:
        job.claimed_at = None
        if job.status == "preparing":
            job.status = "queued"
    db.flush()
    return len(rows)


def result_withheld(job_id: str) -> bool:
    """True for an Extend+ job that is not complete: its result is not paid for, or was refunded.

    The download and publish routes read results through JobManager, which may hold (or
    rebuild from a job.json left in R2) a record of a job whose credits were given back.
    A job id with no Extend+ row is never withheld.
    """
    from server.social import database

    with database.SessionLocal() as db:
        status = db.query(ExtendPlusJob.status).filter(ExtendPlusJob.id == job_id).scalar()
    return status is not None and status != "complete"


def is_live(db: Session, job_id: str) -> bool:
    job = db.get(ExtendPlusJob, job_id)
    return job is not None and job.status not in TERMINAL
