"""The one way an Extend+ job ends: deliver and capture, or release the hold and clean up.

Idempotent: every step can run again after a crash, and a terminal job is left alone.
"""
from __future__ import annotations

from contextlib import suppress
from typing import Literal

from sqlalchemy.orm import Session

from server import media_store, output
from server.billing import service as billing
from server.extend_plus import jobs
from server.social.auth import aware
from server.social.models import CloudGenerationBilling, CloudGenerationStage, ExtendPlusJob, UserRender, utcnow

STAGE = "extend_plus"
FILES = ("master.mp4", "preview.mp4", "poster.jpg")
RELEASED = {"failed", "released"}


def _stage_status(db: Session, job_id: str) -> str | None:
    row = (
        db.query(CloudGenerationStage.status)
        .join(CloudGenerationBilling, CloudGenerationBilling.id == CloudGenerationStage.billing_id)
        .filter(CloudGenerationBilling.job_id == job_id, CloudGenerationStage.stage_name == STAGE)
        .first()
    )
    return row[0] if row else None


def settle(db: Session, job: ExtendPlusJob, outcome: Literal["success", "failure", "cancelled"], *,
           error_code: str | None = None) -> None:
    if job.status in jobs.TERMINAL:
        return
    stage = _stage_status(db, job.id)
    if outcome != "success" and stage == "captured":
        # Captured before a crash: the result is already public, so the job finishes as delivered.
        outcome = "success"
    elif outcome == "success" and stage in RELEASED:
        # Released before a crash: the hold is gone, so nothing is delivered for free.
        outcome, error_code = "failure", "RELEASED"
    if outcome == "success":
        _deliver(db, job)
    else:
        _release(db, job, outcome, error_code)


def _deliver(db: Session, job: ExtendPlusJob) -> None:
    src, dst = job.result_prefix, output._r2_prefix(job.id)
    for name in FILES:
        media_store.copy_to_public(media_store.gpu_bucket(), src + name, dst + name)
    master = ((job.result or {}).get("files") or {}).get("master") or {}
    media_store.put_json(dst + "job.json", {  # last: the job is restorable only once its files are stored
        "kind": "video",
        "owner_id": job.user_id,
        "elapsed": round((utcnow() - aware(job.started_at or job.created_at)).total_seconds(), 1),
        "files": {"path": "master.mp4", "preview": "preview.mp4"},
        "result": {"kind": "video", "projection": "equirect180", "width": 3840, "height": 3840,
                   "bytes": master.get("bytes")},
    })
    now = utcnow()
    row = db.get(UserRender, job.id)
    if row is not None:
        row.status, row.kept = "ready", True
        row.file_name, row.preview_name, row.thumb_name = "master.mp4", "preview.mp4", "poster.jpg"
        row.updated_at = row.finished_at = now
    # Capture and close the billing before the job turns complete: the reaper refunds
    # a billing that is still open once its job is terminal.
    billing.capture_stage(db, job.id, STAGE)
    billing.finalize_job_success(db, job.id)
    jobs.transition(db, job, "complete", phase="complete", progress=1.0)
    db.commit()


def _release(db: Session, job: ExtendPlusJob, outcome: str, error_code: str | None) -> None:
    if job.attempts:
        # A submitted gpu stage must be failed first: finalize_job_failure leaves it pending,
        # and neither the reaper nor the fal reconcile settles gpu stages.
        billing.fail_stage(db, job.id, STAGE, definitive=True)
    billing.finalize_job_failure(db, job.id, error_code or outcome)
    # A delivery that stopped after the public copy left a restorable result: nothing is kept for free.
    media_store.delete_prefix(media_store._bucket(), output._r2_prefix(job.id))
    media_store.delete_prefix(media_store.gpu_bucket(), f"extend-plus/{job.id}/")
    if job.source_rel:
        local = media_store.OUTPUT_ROOT / job.source_rel
        local.unlink(missing_ok=True)
        with suppress(OSError):  # the job's folder, once empty; never in the way of the release
            local.parent.rmdir()
    status = "cancelled" if outcome == "cancelled" else "failed"
    row = db.get(UserRender, job.id)
    if row is not None:
        row.status = status
        row.updated_at = row.finished_at = utcnow()
    jobs.transition(db, job, status, phase=status, error_code=error_code)
    db.commit()
