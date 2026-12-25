"""Transactional services for ECHO Credits and Fal-backed generation billing."""

from __future__ import annotations

import os
import secrets
import uuid
from datetime import date, timedelta
from typing import Any

from sqlalchemy import func, inspect as sa_inspect, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from core.pricing import QUOTE_TTL_SECONDS, PricingError, parameter_hash, quote_extend_plus, quote_image, quote_video
from server.settings import env_int
from server.social.auth import aware
from server.social.models import (
    BillingQuote,
    CloudGenerationBilling,
    CloudGenerationStage,
    CreditAccount,
    CreditLedgerEntry,
    EngagementEvent,
    Post,
    RecommendationImpression,
    RecommendationSession,
    ReelRewardClaim,
    User,
    utcnow,
)


class BillingError(RuntimeError):
    code = "BILLING_ERROR"


class InsufficientCredits(BillingError):
    code = "INSUFFICIENT_CREDITS"


class QuoteError(BillingError):
    code = "INVALID_QUOTE"


class PricingUnavailable(QuoteError):
    """The job cannot be priced as configured (model limit, BYOK-only chain,
    spend cap). Unlike a stale quote, the message says why and is safe to show."""

    code = "PRICING_UNAVAILABLE"


class RewardError(BillingError):
    code = "REWARD_INELIGIBLE"

    def __init__(self, message: str, reason: str):
        super().__init__(message)
        # Machine-readable cause: the client retries only timing reasons.
        self.reason = reason


class DailySpendCapExceeded(BillingError):
    code = "DAILY_SPEND_CAP"


class BillingNotConfigured(BillingError):
    code = "BILLING_MISCONFIGURED"


def flag_enabled(name: str) -> bool:
    return os.environ.get(name, "0").strip().casefold() in {"1", "true", "yes", "on"}


_BILLING_FLAGS = ("SX_CREDITS_ENABLED", "SX_STRIPE_ENABLED", "SX_REEL_REWARDS_ENABLED")
_DEV_SECURITY_SECRET = "echo-development-secret-change-me"
_REEL_REWARD_IP_DAILY_DEFAULT = 25


def reel_reward_ip_cap() -> int:
    """Daily per-IP cap on reward credits (not claims). Honors low operator values (min 1)."""
    try:
        return max(1, int(os.environ.get("SX_REEL_REWARD_IP_DAILY_CREDITS", str(_REEL_REWARD_IP_DAILY_DEFAULT))))
    except (TypeError, ValueError):
        return _REEL_REWARD_IP_DAILY_DEFAULT


def require_billing_secrets() -> None:
    """Fail closed (Option B) when billing features are on with placeholder secrets.

    Only the billing surface refuses work (503); free local processing and
    reels keep running. Callers map BillingNotConfigured to 503; startup also
    logs the offending variable names loudly (see server/app.py lifespan).
    """
    if not any(flag_enabled(name) for name in _BILLING_FLAGS):
        return
    problems = []
    # Read env directly (not the auth module constant, which binds at import)
    # so tests and late configuration take effect.
    _secret = os.environ.get("SX_SECURITY_SECRET", "").strip()
    if not _secret or _secret == _DEV_SECURITY_SECRET:
        problems.append("SX_SECURITY_SECRET")
    fal_secret = os.environ.get("SX_FAL_KEY_ENCRYPTION_KEY", "").strip()
    if len(fal_secret) < 16 or "change-this" in fal_secret.casefold():
        problems.append("SX_FAL_KEY_ENCRYPTION_KEY")
    if problems:
        raise BillingNotConfigured(
            "Billing is misconfigured (" + ", ".join(problems) + "); refusing paid work"
        )


def stage_fingerprint(
    path: str,
    *,
    width: int,
    height: int,
    duration: float | None = None,
) -> dict[str, Any]:
    """Content fingerprint binding a quote to the exact staged bytes.

    Size + mtime catch byte swaps; dimensions/duration catch semantic swaps
    that preserve size. Compared with plain dict equality at submit time.
    """
    try:
        stat = os.stat(path)
        size_bytes, mtime_ns = stat.st_size, stat.st_mtime_ns
    except OSError:
        size_bytes, mtime_ns = -1, -1
    return {
        "size_bytes": size_bytes,
        "mtime_ns": mtime_ns,
        "width": int(width),
        "height": int(height),
        "duration": None if duration is None else float(duration),
    }


def _insert_ignore(db: Session, model, values: dict[str, Any]):
    table = model.__table__
    dialect = db.get_bind().dialect.name
    if dialect == "postgresql":
        from sqlalchemy.dialects.postgresql import insert as dialect_insert

        return db.execute(dialect_insert(table).values(**values).on_conflict_do_nothing())
    if dialect == "sqlite":
        from sqlalchemy.dialects.sqlite import insert as dialect_insert

        return db.execute(dialect_insert(table).values(**values).on_conflict_do_nothing())
    existing = db.get(model, values.get("user_id")) if "user_id" in values else None
    if existing is None:
        db.add(model(**values))
        db.flush()
    return None


def ensure_account(db: Session, user_id: str) -> CreditAccount:
    now = utcnow()
    _insert_ignore(
        db,
        CreditAccount,
        {
            "user_id": user_id,
            "available_balance": 0,
            "reserved_balance": 0,
            "lifetime_purchased": 0,
            "lifetime_earned": 0,
            "lifetime_spent": 0,
            "created_at": now,
            "updated_at": now,
        },
    )
    account = db.get(CreditAccount, user_id)
    if account is None:
        raise BillingError("Unable to initialize credit account")
    return account


def _wallet_payload(account: CreditAccount) -> dict[str, Any]:
    return {
        "available_credits": int(account.available_balance or 0),
        "reserved_credits": int(account.reserved_balance or 0),
        "total_credits": int(account.available_balance or 0) + int(account.reserved_balance or 0),
        "lifetime_purchased": int(account.lifetime_purchased or 0),
        "lifetime_earned": int(account.lifetime_earned or 0),
        "lifetime_spent": int(account.lifetime_spent or 0),
        "can_spend": int(account.available_balance or 0) >= 0,
        "currency": "ECHO Credits",
    }


def get_wallet(db: Session, user_id: str) -> dict[str, Any]:
    account = ensure_account(db, user_id)
    db.commit()
    db.refresh(account)
    return _wallet_payload(account)


def list_transactions(db: Session, user_id: str, *, limit: int = 50, before: str | None = None) -> list[dict]:
    query = db.query(CreditLedgerEntry).filter(CreditLedgerEntry.user_id == user_id)
    if before:
        cursor = db.get(CreditLedgerEntry, before)
        if cursor is None or cursor.user_id != user_id:
            raise BillingError("Transaction cursor is invalid")
        query = query.filter(CreditLedgerEntry.created_at < cursor.created_at)
    rows = query.order_by(CreditLedgerEntry.created_at.desc(), CreditLedgerEntry.id.desc()).limit(max(1, min(limit, 100))).all()
    return [
        {
            "id": row.id,
            "type": row.entry_type,
            "source": row.source,
            "delta_available": row.delta_available,
            "delta_reserved": row.delta_reserved,
            "balance_available": row.balance_available,
            "balance_reserved": row.balance_reserved,
            "reference_type": row.reference_type,
            "reference_id": row.reference_id,
            "details": row.details or {},
            "created_at": row.created_at.isoformat(),
        }
        for row in rows
    ]


def _ledger(
    db: Session,
    account: CreditAccount,
    *,
    entry_type: str,
    source: str,
    delta_available: int,
    delta_reserved: int,
    idempotency_key: str,
    reference_type: str | None = None,
    reference_id: str | None = None,
    details: dict | None = None,
) -> CreditLedgerEntry:
    db.refresh(account)
    row = CreditLedgerEntry(
        user_id=account.user_id,
        entry_type=entry_type,
        source=source,
        delta_available=int(delta_available),
        delta_reserved=int(delta_reserved),
        balance_available=int(account.available_balance),
        balance_reserved=int(account.reserved_balance),
        reference_type=reference_type,
        reference_id=reference_id,
        idempotency_key=idempotency_key,
        details=dict(details or {}),
    )
    db.add(row)
    db.flush()
    return row


def grant_credits(
    db: Session,
    user_id: str,
    amount: int,
    *,
    source: str,
    idempotency_key: str,
    reference_type: str | None = None,
    reference_id: str | None = None,
    details: dict | None = None,
) -> tuple[CreditAccount, bool]:
    amount = int(amount)
    if amount <= 0:
        raise BillingError("Credit grant must be positive")
    existing = db.query(CreditLedgerEntry.id).filter(CreditLedgerEntry.idempotency_key == idempotency_key).first()
    account = ensure_account(db, user_id)
    if existing:
        return account, False
    values: dict[Any, Any] = {
        CreditAccount.available_balance: CreditAccount.available_balance + amount,
        CreditAccount.updated_at: utcnow(),
    }
    if source == "purchase":
        values[CreditAccount.lifetime_purchased] = CreditAccount.lifetime_purchased + amount
    elif source == "earned":
        values[CreditAccount.lifetime_earned] = CreditAccount.lifetime_earned + amount
    db.execute(update(CreditAccount).where(CreditAccount.user_id == user_id).values(values))
    db.expire(account)
    if not _insert_ledger_once(
        db,
        account,
        entry_type="credit",
        source=source,
        delta_available=amount,
        delta_reserved=0,
        idempotency_key=idempotency_key,
        reference_type=reference_type,
        reference_id=reference_id,
        details=details,
    ):
        # Concurrent duplicate grant won the race; its commit holds the
        # single credit. Roll back our balance move and report no-op.
        db.rollback()
        return ensure_account(db, user_id), False
    return account, True


def debit_credits(
    db: Session,
    user_id: str,
    amount: int,
    *,
    source: str,
    idempotency_key: str,
    reference_type: str | None = None,
    reference_id: str | None = None,
    details: dict | None = None,
) -> tuple[CreditAccount, bool]:
    """Apply an idempotent debit, allowing a negative balance for reversals."""
    amount = int(amount)
    if amount <= 0:
        raise BillingError("Credit debit must be positive")
    existing = db.query(CreditLedgerEntry.id).filter(CreditLedgerEntry.idempotency_key == idempotency_key).first()
    account = ensure_account(db, user_id)
    if existing:
        return account, False
    db.execute(
        update(CreditAccount)
        .where(CreditAccount.user_id == user_id)
        .values(available_balance=CreditAccount.available_balance - amount, updated_at=utcnow())
    )
    db.expire(account)
    if not _insert_ledger_once(
        db,
        account,
        entry_type="debit",
        source=source,
        delta_available=-amount,
        delta_reserved=0,
        idempotency_key=idempotency_key,
        reference_type=reference_type,
        reference_id=reference_id,
        details=details,
    ):
        # Concurrent duplicate debit won the race; roll back our move.
        db.rollback()
        return ensure_account(db, user_id), False
    return account, True


def reserve_credits(db: Session, user_id: str, amount: int, *, job_id: str) -> CreditAccount:
    amount = int(amount)
    account = ensure_account(db, user_id)
    if amount <= 0:
        return account
    existing = db.query(CreditLedgerEntry.id).filter(CreditLedgerEntry.idempotency_key == f"generation:{job_id}:reserve").first()
    if existing:
        return account
    result = db.execute(
        update(CreditAccount)
        .where(CreditAccount.user_id == user_id, CreditAccount.available_balance >= amount)
        .values(
            available_balance=CreditAccount.available_balance - amount,
            reserved_balance=CreditAccount.reserved_balance + amount,
            updated_at=utcnow(),
        )
    )
    if result.rowcount != 1:
        raise InsufficientCredits("Not enough ECHO Credits for this job")
    db.expire(account)
    if not _insert_ledger_once(
        db,
        account,
        entry_type="reserve",
        source="generation",
        delta_available=-amount,
        delta_reserved=amount,
        idempotency_key=f"generation:{job_id}:reserve",
        reference_type="cloud_job",
        reference_id=job_id,
    ):
        # Lost a same-job retry race after moving the balance: roll back our
        # move and treat as a no-op (the winner holds the reservation).
        db.rollback()
        return ensure_account(db, user_id)
    return account


def price_job(
    *,
    kind: str,
    width: int,
    height: int,
    duration: float | None,
    params: dict[str, Any],
    source_fps: float | None = None,
    source_frames: int | None = None,
    estimate: bool = False,
) -> dict[str, Any]:
    """Pricing snapshot for one staged item. Pure: no ledger, no quote row."""
    kind = str(kind).casefold()
    try:
        snapshot = (
            quote_video(
                width=width, height=height, duration=float(duration or 0), params=params,
                source_fps=source_fps, source_frames=source_frames, estimate=estimate,
            )
            if kind == "video"
            else quote_image(width=width, height=height, params=params)
            if kind == "image"
            else quote_extend_plus(duration=float(duration or 0), params=params)
            if kind == "extend_plus"
            else None
        )
    except PricingError as exc:
        raise PricingUnavailable(str(exc)) from exc
    if snapshot is None:
        raise PricingUnavailable("Unsupported quote kind")
    return snapshot


def estimate_payload(snapshot: dict[str, Any], *, kind: str, stage_id: str) -> dict[str, Any]:
    """Informational price for a staged item. Same numbers as a quote, but it
    is never persisted and carries no quote_id, so it cannot fund a render."""
    return {
        "quote_id": None,
        "estimate": True,
        "kind": str(kind).casefold(),
        "stage_id": stage_id,
        "pricing_version": snapshot.get("pricing_version"),
        "provider_cost_usd": snapshot.get("provider_cost_usd"),
        "provider_cost_microusd": int(snapshot.get("provider_cost_microusd", 0)),
        "credits": int(snapshot.get("credits", 0)),
        "approximate": any((stage.get("details") or {}).get("approximate") for stage in snapshot.get("stages", [])),
        "stages": snapshot.get("stages", []),
        "details": snapshot.get("details", {}),
    }


def create_quote(
    db: Session,
    *,
    user_id: str,
    kind: str,
    stage_id: str,
    width: int,
    height: int,
    duration: float | None,
    params: dict[str, Any],
    source_fps: float | None = None,
    source_frames: int | None = None,
    fingerprint: dict[str, Any] | None = None,
) -> BillingQuote:
    kind = str(kind).casefold()
    snapshot = price_job(
        kind=kind, width=width, height=height, duration=duration, params=params,
        source_fps=source_fps, source_frames=source_frames,
    )
    try:
        max_quote_usd = float(os.environ.get("SX_FAL_MAX_QUOTE_USD", "10"))
    except (TypeError, ValueError):
        max_quote_usd = 10.0
    if max_quote_usd > 0 and float(snapshot.get("provider_cost_microusd", 0)) > max_quote_usd * 1_000_000:
        raise PricingUnavailable(
            f"Quote exceeds the per-job spend cap (${max_quote_usd:g}); "
            "reduce duration/resolution or choose a cheaper model."
        )
    now = utcnow()
    db.query(BillingQuote).filter(
        BillingQuote.user_id == user_id,
        BillingQuote.status == "active",
        BillingQuote.expires_at <= now,
    ).update({BillingQuote.status: "expired"}, synchronize_session=False)
    row = BillingQuote(
        user_id=user_id,
        kind=kind,
        stage_id=stage_id,
        parameter_hash=parameter_hash(kind=kind, stage_id=stage_id, params=params),
        parameters=params,
        pricing_snapshot=snapshot,
        provider_cost_microusd=int(snapshot["provider_cost_microusd"]),
        credits=int(snapshot["credits"]),
        stage_fingerprint=dict(fingerprint) if fingerprint else None,
        expires_at=now + timedelta(seconds=QUOTE_TTL_SECONDS),
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return row


def quote_payload(row: BillingQuote) -> dict[str, Any]:
    return {
        "quote_id": row.id,
        "kind": row.kind,
        "stage_id": row.stage_id,
        "pricing_version": (row.pricing_snapshot or {}).get("pricing_version"),
        "provider_cost_usd": (row.pricing_snapshot or {}).get("provider_cost_usd"),
        "provider_cost_microusd": row.provider_cost_microusd,
        "credits": row.credits,
        "stages": (row.pricing_snapshot or {}).get("stages", []),
        "details": (row.pricing_snapshot or {}).get("details", {}),
        "expires_at": row.expires_at.isoformat(),
    }


def _lock_and_sum_today(db: Session, user_id: str, now, credits) -> int:
    """Lock the wallet row and add up ``credits`` over the jobs started today (UTC)."""
    ensure_account(db, user_id)
    # Lock the wallet row first (no-op update) so two concurrent submits
    # cannot both read the same total and pass the cap together.
    db.execute(
        update(CreditAccount)
        .where(CreditAccount.user_id == user_id)
        .values(updated_at=CreditAccount.updated_at)
    )
    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    return int(db.query(
        func.coalesce(func.sum(credits), 0)
    ).filter(
        CloudGenerationBilling.user_id == user_id,
        CloudGenerationBilling.payment_source == "credits",
        CloudGenerationBilling.created_at >= day_start,
    ).scalar())


def daily_credits_offer(now) -> dict[str, Any] | None:
    """The running daily top-up offer, or None.

    ``SX_DAILY_FREE_CREDITS_UNTIL`` is the last UTC day (YYYY-MM-DD) with a top-up.
    Without a valid date the offer stays off, so it can never run without an end.
    """
    credits = env_int("SX_DAILY_FREE_CREDITS", 0, minimum=0)
    try:
        until = date.fromisoformat(os.environ.get("SX_DAILY_FREE_CREDITS_UNTIL", "").strip())
    except ValueError:
        return None
    if not credits or not flag_enabled("SX_CREDITS_ENABLED") or now.date() > until:
        return None
    return {"credits": credits, "until": until.isoformat()}


def top_up_daily_credits(db: Session, user: User) -> dict[str, Any] | None:
    """Bring the wallet back up to the offer's credits, once per UTC day. Returns the offer.

    What the user spent today counts as still there. Otherwise someone who starts
    the day with a full wallet could spend it and be topped up the same day. Held
    credits count too: a job from last night may still be refunded.
    Commits, so call it before any other work in the request.
    """
    now = utcnow()
    offer = daily_credits_offer(now)
    if offer is None or user.account_type != "real":
        return None
    key = f"daily:{user.id}:{now.date().isoformat()}"
    if db.query(CreditLedgerEntry.id).filter(CreditLedgerEntry.idempotency_key == key).first():
        return offer
    spent = _lock_and_sum_today(db, user.id, now, CloudGenerationBilling.captured_credits)
    account = ensure_account(db, user.id)
    db.refresh(account)
    missing = offer["credits"] - int(account.available_balance) - int(account.reserved_balance) - spent
    # A negative balance is a reversed payment; free credits must not pay it off.
    if missing > 0 and account.available_balance >= 0:
        grant_credits(db, user.id, missing, source="daily", idempotency_key=key, details={"reason": "daily"})
    db.commit()
    return offer


def _check_daily_spend(db: Session, user_id: str, credits: int, cap: int, now) -> None:
    """Credits held or spent today (UTC) plus this job must stay within ``cap``."""
    spent = _lock_and_sum_today(
        db, user_id, now, CloudGenerationBilling.reserved_credits - CloudGenerationBilling.released_credits
    )
    if spent + int(credits) > cap:
        raise DailySpendCapExceeded(
            f"This job would pass your daily limit of {cap} ECHO Credits. Try again tomorrow or use My Fal Key."
        )


def create_billing_job(
    db: Session,
    *,
    user_id: str,
    job_id: str,
    kind: str,
    payment_source: str,
    stage_id: str,
    params: dict[str, Any],
    quote_id: str | None = None,
    stage_specs: list[tuple[str, str]] | None = None,
    fingerprint: dict[str, Any] | None = None,
    daily_credit_cap: int | None = None,
) -> CloudGenerationBilling:
    payment_source = str(payment_source).casefold()
    if payment_source == "byok":
        billing = CloudGenerationBilling(
            job_id=job_id,
            user_id=user_id,
            kind=kind,
            payment_source="byok",
            status="queued",
        )
        db.add(billing)
        db.flush()
        for index, (stage_name, model_id) in enumerate(stage_specs or []):
            db.add(
                CloudGenerationStage(
                    billing_id=billing.id,
                    stage_name=stage_name,
                    sequence=index,
                    model_id=model_id,
                    provider_cost_microusd=0,
                    reserved_credits=0,
                )
            )
        db.commit()
        return billing
    if payment_source != "credits" or not quote_id:
        raise QuoteError("A valid quote is required for credit-funded work")

    now = utcnow()
    quote = db.get(BillingQuote, quote_id)
    if not quote or quote.user_id != user_id or quote.kind != kind or quote.stage_id != stage_id:
        raise QuoteError("Quote does not belong to this user, upload, or pipeline")
    if quote.status != "active":
        raise QuoteError("Quote has already been used or expired")
    if aware(quote.expires_at) <= now:
        quote.status = "expired"
        db.commit()
        raise QuoteError("Quote has expired; request a new quote")
    if quote.parameter_hash != parameter_hash(kind=kind, stage_id=stage_id, params=params):
        raise QuoteError("Processing parameters do not match the quote")
    if quote.stage_fingerprint and fingerprint and dict(quote.stage_fingerprint) != dict(fingerprint):
        raise QuoteError("Upload changed since the quote; request a new quote")
    if daily_credit_cap is not None:
        _check_daily_spend(db, user_id, quote.credits, daily_credit_cap, now)

    consumed = db.execute(
        update(BillingQuote)
        .where(BillingQuote.id == quote.id, BillingQuote.status == "active")
        .values(status="consumed", consumed_at=now)
    )
    if consumed.rowcount != 1:
        raise QuoteError("Quote has already been used")
    try:
        reserve_credits(db, user_id, quote.credits, job_id=job_id)
    except InsufficientCredits:
        # The quote was consumed but no billing row exists yet: hand the quote
        # back so the user can top up and retry instead of re-quoting. The
        # NOT EXISTS guard closes the reuse hole — if a concurrent submit
        # won this quote and created its billing row meanwhile, we must not
        # resurrect it.
        db.rollback()
        db.execute(
            update(BillingQuote)
            .where(
                BillingQuote.id == quote.id,
                BillingQuote.status == "consumed",
                ~db.query(CloudGenerationBilling.id)
                .filter(CloudGenerationBilling.quote_id == quote.id)
                .exists(),
            )
            .values(status="active", consumed_at=None)
        )
        db.commit()
        raise
    billing = CloudGenerationBilling(
        job_id=job_id,
        user_id=user_id,
        quote_id=quote.id,
        kind=kind,
        payment_source="credits",
        status="reserved",
        reserved_credits=quote.credits,
    )
    db.add(billing)
    db.flush()
    for index, stage in enumerate((quote.pricing_snapshot or {}).get("stages", [])):
        db.add(
            CloudGenerationStage(
                billing_id=billing.id,
                stage_name=str(stage["stage"]),
                sequence=index,
                model_id=str(stage["model"]),
                provider_cost_microusd=int(stage["provider_cost_microusd"]),
                reserved_credits=int(stage["credits"]),
                provider=str(stage.get("provider", "fal")),
            )
        )
    db.commit()
    db.refresh(billing)
    return billing


def _load_stage(db: Session, job_id: str, stage_name: str) -> tuple[CloudGenerationBilling, CloudGenerationStage]:
    billing = db.query(CloudGenerationBilling).filter(CloudGenerationBilling.job_id == job_id).first()
    if not billing:
        raise BillingError("Cloud billing job was not found")
    stage = db.query(CloudGenerationStage).filter(
        CloudGenerationStage.billing_id == billing.id,
        CloudGenerationStage.stage_name == stage_name,
    ).first()
    if not stage:
        raise BillingError(f"Billing stage {stage_name!r} was not found")
    return billing, stage


def mark_stage_submitted(db: Session, job_id: str, stage_name: str, request_id: str | None) -> None:
    billing, stage = _load_stage(db, job_id, stage_name)
    if stage.status in {"captured", "completed", "released", "failed", "capturing", "releasing"}:
        return
    stage.status = "submitted"
    stage.submitted_at = stage.submitted_at or utcnow()
    # Write-once: a retried submit must never orphan the first Fal request
    # (which may still be running and incurring provider cost).
    if request_id and not stage.fal_request_id:
        stage.fal_request_id = str(request_id)[:160]
    billing.status = "submitted"
    db.commit()


# Terminal stage states. "capturing"/"releasing" are interim states owned by
# exactly one settler via compare-and-swap below; a crash between the CAS
# flush and commit can strand them, so reconciliation treats them as
# unsettled (see finalize_reconciled_job and runtime.reconcile_pending_requests).
_STAGE_TERMINAL = frozenset({"captured", "completed", "released", "failed"})
_STAGE_CLAIMABLE = frozenset({"reserved", "submitted", "capturing", "releasing"})


def _claim_stage(db: Session, stage: CloudGenerationStage, interim: str) -> bool:
    """Atomically claim a stage for settlement (compare-and-swap on status).

    Returns True when this caller won the claim. Returns False when the stage
    is already terminal (a concurrent settler finished — treat as a no-op).
    Raises BillingError when the row cannot be claimed, so the caller defers
    to reconciliation instead of charging twice. No SELECT FOR UPDATE is
    needed: the guarded UPDATE is atomic on both PostgreSQL and SQLite, and
    the guarded balance move plus idempotent ledger insert below make the
    loser of any residual race roll back cleanly.
    """
    result = db.execute(
        update(CloudGenerationStage)
        .where(
            CloudGenerationStage.id == stage.id,
            CloudGenerationStage.status.in_(tuple(_STAGE_CLAIMABLE)),
        )
        .values(status=interim, updated_at=utcnow())
    )
    if result.rowcount == 1:
        db.refresh(stage)
        return True
    db.expire(stage)
    current = db.get(CloudGenerationStage, stage.id)
    if current is not None and current.status in _STAGE_TERMINAL:
        return False
    raise BillingError("Billing stage is being settled concurrently")


def _insert_ledger_once(db: Session, account: CreditAccount, **kwargs: Any) -> bool:
    """Insert a ledger entry; False means a concurrent settler already did.

    The savepoint confines the unique-violation rollback to this insert so a
    lost race does not discard the caller's other flushed (but uncommitted)
    work; the caller still rolls back its own settlement attempt and re-reads.
    """
    try:
        with db.begin_nested():
            _ledger(db, account, **kwargs)
        return True
    except IntegrityError:
        return False


def _capture_stage(db: Session, billing: CloudGenerationBilling, stage: CloudGenerationStage) -> None:
    if billing.payment_source != "credits":
        if stage.status not in {"completed", "failed"}:
            stage.status = "completed"
            stage.settled_at = utcnow()
        return
    if stage.status == "captured":
        return
    if not _claim_stage(db, stage, "capturing"):
        return  # already terminal elsewhere; idempotent no-op
    amount = int(stage.reserved_credits)
    account = ensure_account(db, billing.user_id)
    result = db.execute(
        update(CreditAccount)
        .where(CreditAccount.user_id == billing.user_id, CreditAccount.reserved_balance >= amount)
        .values(
            reserved_balance=CreditAccount.reserved_balance - amount,
            lifetime_spent=CreditAccount.lifetime_spent + amount,
            updated_at=utcnow(),
        )
    )
    if result.rowcount != 1:
        db.rollback()
        raise BillingError("Reserved credit balance is inconsistent")
    db.expire(account)
    if not _insert_ledger_once(
        db,
        account,
        entry_type="capture",
        source="generation",
        delta_available=0,
        delta_reserved=-amount,
        idempotency_key=f"generation:{billing.job_id}:capture:{stage.stage_name}",
        reference_type="cloud_job",
        reference_id=billing.job_id,
        details={"stage": stage.stage_name, "model": stage.model_id},
    ):
        # Lost the race: the winning settler committed the capture.
        db.rollback()
        current = db.get(CloudGenerationStage, stage.id)
        if current is not None and current.status in _STAGE_TERMINAL:
            return
        raise BillingError("Billing stage settlement conflicted; retry reconciliation")
    stage.status = "captured"
    stage.captured_credits = amount
    stage.settled_at = utcnow()
    # Added in SQL: another stage of this job may settle at the same moment.
    billing.captured_credits = CloudGenerationBilling.captured_credits + amount


def capture_stage(db: Session, job_id: str, stage_name: str) -> None:
    billing, stage = _load_stage(db, job_id, stage_name)
    _capture_stage(db, billing, stage)
    db.commit()


def _release_stage(db: Session, billing: CloudGenerationBilling, stage: CloudGenerationStage, reason: str) -> None:
    if billing.payment_source != "credits":
        stage.status = "failed"
        stage.settled_at = utcnow()
        return
    if stage.status in {"released", "failed"}:
        return
    if not _claim_stage(db, stage, "releasing"):
        return  # already terminal elsewhere; idempotent no-op
    amount = int(stage.reserved_credits)
    account = ensure_account(db, billing.user_id)
    result = db.execute(
        update(CreditAccount)
        .where(CreditAccount.user_id == billing.user_id, CreditAccount.reserved_balance >= amount)
        .values(
            available_balance=CreditAccount.available_balance + amount,
            reserved_balance=CreditAccount.reserved_balance - amount,
            updated_at=utcnow(),
        )
    )
    if result.rowcount != 1:
        db.rollback()
        raise BillingError("Reserved credit balance is inconsistent")
    db.expire(account)
    if not _insert_ledger_once(
        db,
        account,
        entry_type="release",
        source="generation",
        delta_available=amount,
        delta_reserved=-amount,
        idempotency_key=f"generation:{billing.job_id}:release:{stage.stage_name}",
        reference_type="cloud_job",
        reference_id=billing.job_id,
        details={"stage": stage.stage_name, "reason": reason},
    ):
        # Lost the race: the winning settler committed the release.
        db.rollback()
        current = db.get(CloudGenerationStage, stage.id)
        if current is not None and current.status in _STAGE_TERMINAL:
            return
        raise BillingError("Billing stage settlement conflicted; retry reconciliation")
    stage.status = "released"
    stage.released_credits = amount
    stage.settled_at = utcnow()
    billing.released_credits = CloudGenerationBilling.released_credits + amount


def fail_stage(db: Session, job_id: str, stage_name: str, *, definitive: bool = True) -> None:
    billing, stage = _load_stage(db, job_id, stage_name)
    if definitive:
        _release_stage(db, billing, stage, "provider_failed")
        # A stage another settler captured first stays captured: its credits are spent.
        if stage.status == "released":
            stage.status = "failed"
    db.commit()


def release_stage(db: Session, job_id: str, stage_name: str, reason: str) -> None:
    """Release one reserved stage and commit, leaving status "released".

    Used by finalize_job_failure for stages that never ran (distinct from
    fail_stage's definitive provider failure, which marks "failed").
    """
    billing, stage = _load_stage(db, job_id, stage_name)
    _release_stage(db, billing, stage, reason)
    db.commit()


def finalize_job_success(db: Session, job_id: str) -> None:
    billing = db.query(CloudGenerationBilling).filter(CloudGenerationBilling.job_id == job_id).first()
    if not billing:
        return
    if billing.payment_source == "credits":
        pending = False
        for stage in db.query(CloudGenerationStage).filter(CloudGenerationStage.billing_id == billing.id).all():
            if stage.status == "captured":
                continue
            try:
                # Per-stage commit: a lost settlement race rolls back only
                # this stage, never the stages already captured above.
                capture_stage(db, job_id, stage.stage_name)
            except BillingError:
                # Released/failed stage or a concurrent settler won: never
                # report half a pipeline as a successful charge. Defer to
                # reconciliation instead of raising into the job runner
                # (which would mis-mark a succeeded pipeline as failed).
                pending = True
        db.refresh(billing)
        stages = db.query(CloudGenerationStage).filter(CloudGenerationStage.billing_id == billing.id).all()
        if pending or any(stage.status != "captured" for stage in stages):
            billing.status = "pending_reconciliation"
            db.commit()
            return
    billing.status = "complete"
    billing.completed_at = utcnow()
    db.commit()


def finalize_job_failure(db: Session, job_id: str, error_code: str = "pipeline_failed") -> None:
    billing = db.query(CloudGenerationBilling).filter(CloudGenerationBilling.job_id == job_id).first()
    if not billing:
        return
    pending = False
    if billing.payment_source == "credits":
        for stage in db.query(CloudGenerationStage).filter(CloudGenerationStage.billing_id == billing.id).all():
            if stage.status == "reserved":
                try:
                    # Per-stage commit, mirroring finalize_job_success.
                    release_stage(db, job_id, stage.stage_name, error_code)
                except BillingError:
                    pending = True
            elif stage.status in {"submitted", "capturing", "releasing"}:
                pending = True
            # captured/completed/failed/released: leave as-is.
    db.refresh(billing)
    billing.status = "pending_reconciliation" if pending else "failed"
    billing.error_code = str(error_code)[:64]
    if not pending:
        billing.completed_at = utcnow()
    db.commit()


def finalize_reconciled_job(db: Session, job_id: str) -> bool:
    billing = db.query(CloudGenerationBilling).filter(CloudGenerationBilling.job_id == job_id).first()
    if not billing:
        return False
    stages = db.query(CloudGenerationStage).filter(CloudGenerationStage.billing_id == billing.id).all()
    if any(stage.status in {"reserved", "submitted", "capturing", "releasing"} for stage in stages):
        return False
    billing.status = "failed" if any(stage.status in {"failed", "released"} for stage in stages) else "complete"
    billing.completed_at = billing.completed_at or utcnow()
    db.commit()
    return True


def owns_job(db: Session, job_id: str, user_id: str) -> bool:
    return db.query(CloudGenerationBilling.id).filter(
        CloudGenerationBilling.job_id == job_id,
        CloudGenerationBilling.user_id == user_id,
    ).first() is not None


def roll_reel_reward() -> tuple[int, str | None]:
    """A milestone's credit amount: usually 1, rarely a jackpot (2% +20, 0.5% +50)."""
    roll = secrets.randbelow(1000)
    if roll < 5:
        return 50, "mega"
    if roll < 25:
        return 20, "big"
    return 1, None


def claim_reel_reward(
    db: Session,
    *,
    user_id: str,
    post_id: str,
    impression_id: str,
    ip_hash: str,
) -> dict[str, Any]:
    now = utcnow()
    today = now.date().isoformat()
    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    account = ensure_account(db, user_id)
    # A no-op update locks this user's wallet row on PostgreSQL and starts a
    # SQLite write transaction, serializing milestone assignment.
    db.execute(
        update(CreditAccount)
        .where(CreditAccount.user_id == user_id)
        .values(updated_at=CreditAccount.updated_at)
    )
    impression = db.get(RecommendationImpression, impression_id)
    session = db.get(RecommendationSession, impression.session_id) if impression else None
    post = db.get(Post, post_id)
    if not impression or not session or impression.post_id != post_id or session.user_id != user_id:
        raise RewardError("Recommendation impression is invalid or belongs to another viewer", "invalid_impression")
    if not impression.first_visible_at:
        raise RewardError("The reel must be visibly presented before it can earn rewards", "not_visible")
    visible_at = aware(impression.first_visible_at)
    if visible_at < day_start or session.status != "active" or aware(session.expires_at) <= now:
        raise RewardError("Recommendation impression is no longer eligible for rewards", "stale_impression")
    if not post or post.owner_id == user_id:
        raise RewardError("Self-views are not eligible for rewards", "self_view")

    existing = db.query(ReelRewardClaim).filter(
        ReelRewardClaim.user_id == user_id,
        ReelRewardClaim.post_id == post_id,
        ReelRewardClaim.utc_date == today,
    ).first()
    if existing:
        count = db.query(func.count(ReelRewardClaim.id)).filter(
            ReelRewardClaim.user_id == user_id, ReelRewardClaim.utc_date == today
        ).scalar() or 0
        awarded = db.query(func.count(ReelRewardClaim.id)).filter(
            ReelRewardClaim.user_id == user_id,
            ReelRewardClaim.utc_date == today,
            ReelRewardClaim.awarded_credit.is_(True),
        ).scalar() or 0
        return _reward_payload(count, awarded, False, duplicate=True)

    event = (
        db.query(EngagementEvent)
        .filter(
            EngagementEvent.user_id == user_id,
            EngagementEvent.post_id == post_id,
            EngagementEvent.recommendation_impression_id == impression_id,
            EngagementEvent.event_type == "reward_eligible",
            EngagementEvent.source == "reels",
            EngagementEvent.created_at >= impression.first_visible_at,
        )
        .order_by(EngagementEvent.created_at.desc())
        .first()
    )
    if not event:
        raise RewardError("Qualified foreground playback telemetry was not found", "no_telemetry")
    media_type = str(post.media_type or (event.context or {}).get("media_type") or "video").casefold()
    duration_ms = max(0, int(event.duration_ms or 0))
    threshold_ms = 3000 if media_type == "image" else min(10000, max(3000, round(duration_ms * 0.5)))
    foreground_ms = max(0, int(event.foreground_ms or 0))
    if foreground_ms < threshold_ms:
        raise RewardError(f"Watch at least {threshold_ms / 1000:g} seconds in the foreground", "below_threshold")
    server_elapsed_ms = max(0, int((aware(event.created_at) - visible_at).total_seconds() * 1000))
    if server_elapsed_ms + 500 < threshold_ms:
        raise RewardError("The reel was claimed before the server-observed viewing threshold", "too_early")

    user_count = db.query(func.count(ReelRewardClaim.id)).filter(
        ReelRewardClaim.user_id == user_id, ReelRewardClaim.utc_date == today
    ).scalar() or 0
    awarded_count = db.query(func.count(ReelRewardClaim.id)).filter(
        ReelRewardClaim.user_id == user_id,
        ReelRewardClaim.utc_date == today,
        ReelRewardClaim.awarded_credit.is_(True),
    ).scalar() or 0
    if user_count >= 50 or awarded_count >= 5:
        return _reward_payload(user_count, awarded_count, False, daily_cap=True)

    next_count = int(user_count) + 1
    should_award = next_count % 10 == 0 and int(awarded_count) < 5
    if should_award:
        # The network cap counts credits, so one heavy viewer cannot use up a
        # shared network's quota with claims that earn nothing.
        ip_credits = db.query(func.count(ReelRewardClaim.id)).filter(
            ReelRewardClaim.ip_hash == ip_hash,
            ReelRewardClaim.utc_date == today,
            ReelRewardClaim.awarded_credit.is_(True),
        ).scalar() or 0
        if ip_credits >= reel_reward_ip_cap():
            raise RewardError("Daily reward credit limit reached for this network", "ip_cap")
    claim = ReelRewardClaim(
        user_id=user_id,
        post_id=post_id,
        impression_id=impression_id,
        utc_date=today,
        ip_hash=ip_hash,
        media_type=media_type,
        foreground_ms=foreground_ms,
        duration_ms=duration_ms or None,
        awarded_credit=False,
    )
    db.add(claim)
    # Flush before moving money: a same-post duplicate fails here with
    # IntegrityError (mapped to 409 upstream) before any credit is granted.
    db.flush()
    awarded = False
    amount, jackpot = roll_reel_reward() if should_award else (0, None)
    if should_award:
        # Concurrent milestone claims for different posts serialize on the
        # ledger idempotency key, so exactly one of them is credited. The
        # milestone index derives from committed awards, not the racy count.
        _, awarded = grant_credits(
            db,
            user_id,
            amount,
            source="earned",
            idempotency_key=f"reel-reward:{user_id}:{today}:{int(awarded_count) + 1}",
            reference_type="reel_reward",
            reference_id=claim.id,
            details={"post_id": post_id, "impression_id": impression_id, "jackpot": jackpot},
        )
        if sa_inspect(claim).transient:
            # Lost the grant race: grant_credits rolled back this
            # transaction (including the claim insert above). Re-record the
            # claim without the credit — a sibling claim won this milestone.
            claim.awarded_credit = False
            db.add(claim)
            db.flush()
            awarded = False
        else:
            claim.awarded_credit = awarded
    db.commit()
    db.refresh(account)
    return {
        **_reward_payload(next_count, int(awarded_count) + (1 if awarded else 0), awarded),
        "credits_awarded_amount": amount if awarded else 0,
        "jackpot": jackpot if awarded else None,
        "wallet": _wallet_payload(account),
    }


def reel_reward_status(db: Session, user_id: str) -> dict[str, Any]:
    """Today's reel-reward progress, for wallets opened before any claim."""
    today = utcnow().date().isoformat()
    count = db.query(func.count(ReelRewardClaim.id)).filter(
        ReelRewardClaim.user_id == user_id, ReelRewardClaim.utc_date == today
    ).scalar() or 0
    awarded = db.query(func.count(ReelRewardClaim.id)).filter(
        ReelRewardClaim.user_id == user_id,
        ReelRewardClaim.utc_date == today,
        ReelRewardClaim.awarded_credit.is_(True),
    ).scalar() or 0
    return _reward_payload(count, awarded, False)


def _reward_payload(count: int, awarded: int, credit_awarded: bool, **extra: Any) -> dict[str, Any]:
    capped = int(awarded) >= 5 or int(count) >= 50
    progress = 10 if capped else int(count) % 10
    return {
        "eligible_reels_today": int(count),
        "credits_earned_today": int(awarded),
        "credit_awarded": bool(credit_awarded),
        "progress": progress,
        "target": 10,
        "remaining": 0 if capped else 10 - progress,
        "daily_cap_reached": capped,
        **extra,
    }
