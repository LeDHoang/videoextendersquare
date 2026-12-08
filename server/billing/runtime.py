"""Runtime helpers shared by image and video cloud job routes."""

from __future__ import annotations

import os
from collections.abc import Callable
from datetime import timedelta
from cryptography.exceptions import InvalidTag

from sqlalchemy.orm import Session

from server.social.models import FalCredential, utcnow

from .crypto import FalKeyConfigurationError, decrypt_fal_key
from .service import (
    BillingError,
    capture_stage,
    fail_stage,
    finalize_job_failure,
    finalize_job_success,
    finalize_reconciled_job,
    flag_enabled,
    mark_stage_submitted,
)


def resolve_fal_key(db: Session, *, user_id: str, payment_source: str) -> str:
    source = str(payment_source or "").casefold()
    if source == "credits":
        if not flag_enabled("SX_CREDITS_ENABLED"):
            raise BillingError("ECHO Credits are disabled")
        key = os.environ.get("FAL_KEY", "").strip()
        if not key:
            raise BillingError("Platform Fal processing is temporarily unavailable")
        return key
    if source != "byok":
        raise BillingError("payment_source must be credits or byok")
    row = db.get(FalCredential, user_id)
    if not row:
        raise BillingError("Save a personal Fal key before using My Fal Key")
    try:
        return decrypt_fal_key(user_id, row.ciphertext)
    except (FalKeyConfigurationError, InvalidTag, ValueError) as exc:
        raise BillingError("The saved Fal key could not be decrypted") from exc


def lifecycle_callback(job_id: str) -> Callable[[str, str, str | None], None]:
    def callback(event: str, stage: str, request_id: str | None = None) -> None:
        from server.social.database import SessionLocal

        with SessionLocal() as db:
            try:
                if event == "submitted":
                    mark_stage_submitted(db, job_id, stage, request_id)
                elif event == "completed":
                    capture_stage(db, job_id, stage)
                elif event == "failed":
                    fail_stage(db, job_id, stage, definitive=True)
            except BillingError:
                # Fire-and-forget background callback: a lost settlement race
                # is already resolved (winner committed); anything else is
                # picked up by reconcile_pending_requests / the stale reaper.
                pass

    return callback


def success_callback(job_id: str) -> Callable[[object], None]:
    def callback(_result: object) -> None:
        from server.social.database import SessionLocal

        with SessionLocal() as db:
            try:
                finalize_job_success(db, job_id)
            except BillingError:
                pass

    return callback


def failure_callback(job_id: str) -> Callable[[Exception], None]:
    def callback(exc: Exception) -> None:
        from server.social.database import SessionLocal

        with SessionLocal() as db:
            try:
                error_code = "provider_timeout" if isinstance(exc, TimeoutError) else "pipeline_failed"
                finalize_job_failure(db, job_id, error_code=error_code)
            except BillingError:
                pass

    return callback



def reconcile_pending_requests() -> dict[str, int]:
    """Reconcile submitted Fal stages after a process restart.

    A completed remote request is captured. A provider-confirmed failure is
    released. Network/auth ambiguity intentionally leaves the reservation in
    ``submitted`` so credits are never returned while Fal may still be running.
    """
    import fal_client

    from server.social.database import SessionLocal
    from server.social.models import CloudGenerationBilling, CloudGenerationStage, FalCredential

    stats = {"checked": 0, "captured": 0, "released": 0, "pending": 0}
    with SessionLocal() as db:
        rows = (
            db.query(CloudGenerationStage, CloudGenerationBilling)
            .join(CloudGenerationBilling, CloudGenerationBilling.id == CloudGenerationStage.billing_id)
            .filter(
                CloudGenerationStage.status.in_(("submitted", "capturing", "releasing")),
                CloudGenerationStage.fal_request_id.is_not(None),
                # Extend+ (gpu) stages are settled by the dispatcher, never by fal.
                CloudGenerationStage.provider == "fal",
            )
            .all()
        )
        for stage, billing in rows:
            stats["checked"] += 1
            try:
                if billing.payment_source == "credits":
                    key = os.environ.get("FAL_KEY", "").strip()
                else:
                    credential = db.get(FalCredential, billing.user_id)
                    key = decrypt_fal_key(billing.user_id, credential.ciphertext) if credential else ""
                if not key:
                    stats["pending"] += 1
                    continue
                client = fal_client.SyncClient(key=key)
                handle = client.get_handle(stage.model_id, stage.fal_request_id)
                status = handle.status(with_logs=False)
                status_name = type(status).__name__.casefold()
                if (isinstance(status, fal_client.Completed) or status_name == "completed") and not getattr(
                    status, "error", None
                ):
                    try:
                        handle.get()
                    except fal_client.FalClientHTTPError as exc:
                        # A stored error result is a failure; auth, rate limit
                        # and server errors stay ambiguous and are retried.
                        if exc.status_code >= 500 or exc.status_code in {401, 403, 408, 429}:
                            raise
                        fail_stage(db, billing.job_id, stage.stage_name, definitive=True)
                        finalize_reconciled_job(db, billing.job_id)
                        stats["released"] += 1
                        continue
                    capture_stage(db, billing.job_id, stage.stage_name)
                    finalize_reconciled_job(db, billing.job_id)
                    stats["captured"] += 1
                elif status_name in {"completed", "failed", "error", "cancelled", "canceled"}:
                    # fal_client reports a failed request as Completed with an error.
                    fail_stage(db, billing.job_id, stage.stage_name, definitive=True)
                    finalize_reconciled_job(db, billing.job_id)
                    stats["released"] += 1
                else:
                    stats["pending"] += 1
            except Exception:
                db.rollback()
                stats["pending"] += 1
    return stats


def _reserved_ttl() -> timedelta:
    try:
        minutes = max(5, int(os.environ.get("SX_BILLING_RESERVED_TTL_MIN", "30")))
    except ValueError:
        minutes = 30
    return timedelta(minutes=minutes)


def _job_running(job_id: str) -> bool:
    """Whether this process still runs the job (its record is live and not finished)."""
    from server.jobs import TERMINAL_STATUSES, job_manager

    if not job_manager.is_live(job_id):
        return False
    record = job_manager.get_job(job_id)
    return record is not None and record.status not in TERMINAL_STATUSES


def reap_stale_reservations(db: Session | None = None) -> dict[str, int]:
    """Release credit reservations stranded by a crash before Fal submission.

    Covers the two gaps reconcile_pending_requests cannot see: billings whose
    stages never left ``reserved`` (crash between reserve_credits and the
    first mark_stage_submitted), and ``submitted`` stages with no
    fal_request_id (nothing remote to reconcile). ``submitted`` stages WITH a
    request id are left alone — Fal may still be running them. A ``reserved``
    stage behind settled ones (crash between two stages) is released once no
    stage is still at Fal. A job still queued or running in this process is
    never reaped, however old: its own callbacks settle it.

    A billing with a non-fal (Extend+ gpu) stage is left alone while its
    Extend+ job is not terminal: the dispatcher's deadlines time it out.
    Without a live job row it is reaped, and a submitted gpu stage is
    released even with a remote id (nothing else will settle it).
    """
    from server.extend_plus.jobs import TERMINAL as EXTEND_PLUS_TERMINAL
    from server.social.database import SessionLocal
    from server.social.models import CloudGenerationBilling, CloudGenerationStage, ExtendPlusJob

    stats = {"checked": 0, "released_billings": 0, "released_stages": 0}
    owned = db is None
    session = db if db is not None else SessionLocal()
    try:
        cutoff = utcnow() - _reserved_ttl()
        rows = (
            session.query(CloudGenerationBilling)
            .filter(
                CloudGenerationBilling.status.in_(("reserved", "submitted")),
                CloudGenerationBilling.created_at < cutoff,
            )
            .all()
        )
        for billing in rows:
            stats["checked"] += 1
            stages = (
                session.query(CloudGenerationStage)
                .filter(CloudGenerationStage.billing_id == billing.id)
                .all()
            )
            if not stages:
                continue
            if any(stage.provider != "fal" for stage in stages) and (
                session.query(ExtendPlusJob.id)
                .filter(ExtendPlusJob.id == billing.job_id, ExtendPlusJob.status.not_in(EXTEND_PLUS_TERMINAL))
                .first()
                is not None
            ):
                continue
            if _job_running(billing.job_id):
                # Still queued or running here: its own callbacks settle it.
                continue
            if all(stage.status == "reserved" for stage in stages):
                finalize_job_failure(session, billing.job_id, error_code="reservation_expired")
                stats["released_billings"] += 1
                stats["released_stages"] += len(stages)
            else:
                released = 0
                for stage in stages:
                    if stage.status == "submitted" and (not stage.fal_request_id or stage.provider != "fal"):
                        fail_stage(session, billing.job_id, stage.stage_name, definitive=True)
                        released += 1
                stats["released_stages"] += released
                # A crash between stages leaves a later stage reserved behind a
                # settled one. Release it once nothing is left at fal.
                reserved = [stage for stage in stages if stage.status == "reserved"]
                active = any(stage.status in {"submitted", "capturing", "releasing"} for stage in stages)
                if reserved and not active:
                    finalize_job_failure(session, billing.job_id, error_code="reservation_expired")
                    stats["released_stages"] += len(reserved)
                    stats["released_billings"] += 1
                elif released and finalize_reconciled_job(session, billing.job_id):
                    stats["released_billings"] += 1
        return stats
    finally:
        if owned:
            session.close()
