"""Settlement races on PostgreSQL: capture, release, refund and the reaper on one reservation, each on its own
connection. SQLite runs one writer at a time, so only PostgreSQL can show these interleavings.

    SX_TEST_POSTGRES_URL=postgresql+psycopg://localhost:55432/race_test pytest -q tests/test_settlement_race.py

The database must be disposable: its tables are dropped and created again.
"""

from __future__ import annotations

import os
import threading
from datetime import timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server.billing import runtime, service, stripe_service
from server.billing.service import BillingError
from server.extend_plus import config, dispatcher
from server.routers import extend_plus as extend_plus_router
from server.social import database
from server.social.database import Base
from server.social.models import (
    CloudGenerationBilling,
    CloudGenerationStage,
    CreditAccount,
    CreditLedgerEntry,
    ExtendPlusJob,
    StripePurchase,
    User,
    utcnow,
)

POSTGRES_URL = os.environ.get("SX_TEST_POSTGRES_URL", "")
pytestmark = pytest.mark.skipif(not POSTGRES_URL, reason="SX_TEST_POSTGRES_URL is not set")

ROUNDS = 25
PACK = 500
HOLD = 60  # per stage


@pytest.fixture
def Session(monkeypatch):
    engine = create_engine(POSTGRES_URL, pool_size=12)
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr(database, "SessionLocal", session)
    yield session
    engine.dispose()


def _reservation(Session, job_id: str, stages=("extend_plus",), provider="gpu") -> None:
    """A user who bought PACK credits, and a job past the reaper's age holding HOLD of them per stage."""
    with Session() as db:
        user = User(username=job_id, username_norm=job_id, display_name=job_id)
        db.add(user)
        db.commit()
        db.add(StripePurchase(
            user_id=user.id, pack_id="starter", stripe_price_id="price", checkout_session_id=f"cs_{job_id}",
            payment_intent_id=f"pi_{job_id}", amount_total_cents=500, currency="usd", credits=PACK, status="fulfilled",
        ))
        service.grant_credits(db, user.id, PACK, source="purchase", idempotency_key=f"purchase:{job_id}")
        service.reserve_credits(db, user.id, HOLD * len(stages), job_id=job_id)
        billing = CloudGenerationBilling(
            job_id=job_id, user_id=user.id, kind="extend_plus", payment_source="credits", status="submitted",
            reserved_credits=HOLD * len(stages), created_at=utcnow() - timedelta(hours=2),
        )
        db.add(billing)
        db.flush()
        for index, name in enumerate(stages):
            db.add(CloudGenerationStage(billing_id=billing.id, stage_name=name, sequence=index, model_id="m",
                                        status="submitted", provider_cost_microusd=1, reserved_credits=HOLD,
                                        provider=provider))
        db.commit()


def _race(Session, *actors) -> None:
    """Run every actor at once, each in its own thread and session. A settler that lost may raise
    BillingError (it leaves the job to reconciliation); anything else, a deadlock included, fails the test."""
    start, errors = threading.Barrier(len(actors)), []

    def run(actor):
        with Session() as db:
            start.wait(10)
            try:
                actor(db)
            except BillingError:
                pass
            except Exception as exc:  # noqa: BLE001 - collected, asserted below
                errors.append(repr(exc))

    threads = [threading.Thread(target=run, args=(actor,)) for actor in actors]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(60)
    assert not any(thread.is_alive() for thread in threads), "a settler hangs"
    assert not errors, errors


def _read_before_anyone_writes(monkeypatch, readers: int) -> None:
    """The worst interleaving: every settler has read the stage as open before the first one claims it."""
    real, gate, seen = service._load_stage, threading.Barrier(readers), threading.local()

    def load(db, job_id, stage_name):
        row = real(db, job_id, stage_name)
        if not getattr(seen, "done", False):
            seen.done = True
            try:
                gate.wait(2)
            except threading.BrokenBarrierError:
                pass
        return row
    monkeypatch.setattr(service, "_load_stage", load)


def _capture(job_id, stage="extend_plus"):
    def actor(db):
        service.capture_stage(db, job_id, stage)
        service.finalize_job_success(db, job_id)
    return actor


def _release(job_id, stage="extend_plus"):
    def actor(db):
        service.fail_stage(db, job_id, stage, definitive=True)
        service.finalize_job_failure(db, job_id, "TIMEOUT")
    return actor


def _refund(job_id, event_type="charge.refunded", cents=500):
    def actor(db):
        stripe_service._reverse_payment(db, f"pi_{job_id}", event_type, event_id=f"evt_{event_type}_{cents}",
                                        amount_cents=cents)
        db.commit()
    return actor


def _reap(db):
    runtime.reap_stale_reservations(db)


def _assert_balanced(Session, job_id: str, *, stages=1, revoked=0) -> None:
    with Session() as db:
        billing = db.query(CloudGenerationBilling).filter_by(job_id=job_id).one()
        rows = db.query(CloudGenerationStage).filter_by(billing_id=billing.id).all()
        entries = (db.query(CreditLedgerEntry).filter_by(user_id=billing.user_id)
                   .order_by(CreditLedgerEntry.created_at).all())
        settled = [row for row in entries if row.entry_type in ("capture", "release")]
        account = db.get(CreditAccount, billing.user_id)
        purchase = db.query(StripePurchase).filter_by(user_id=billing.user_id).one()

    # Each stage is settled once, and its row says what the ledger says.
    assert sorted(row.details["stage"] for row in settled) == sorted(row.stage_name for row in rows)
    for stage in rows:
        kind = next(row.entry_type for row in settled if row.details["stage"] == stage.stage_name)
        amounts = (stage.captured_credits, stage.released_credits)
        assert (stage.status, *amounts) == ("captured", HOLD, 0) if kind == "capture" else (
            stage.status in ("failed", "released") and amounts == (0, HOLD)), (kind, stage.status, amounts)
    captured = sum(HOLD for row in settled if row.entry_type == "capture")
    assert (billing.captured_credits, billing.released_credits) == (captured, HOLD * stages - captured)

    # The wallet is the sum of the ledger, and every entry's running balance follows from the one before.
    available = reserved = 0
    for row in entries:
        available, reserved = available + row.delta_available, reserved + row.delta_reserved
        assert (row.balance_available, row.balance_reserved) == (available, reserved), row.entry_type
    assert (account.available_balance, account.reserved_balance) == (available, reserved)
    assert (account.available_balance, account.reserved_balance) == (PACK - captured - revoked, 0)
    assert account.lifetime_spent == captured
    assert purchase.credits_revoked == revoked


@pytest.mark.parametrize("worst_case", [True, False], ids=["stale-reads", "free-running"])
def test_capture_release_refund_and_reaper_settle_once(Session, monkeypatch, worst_case):
    for number in range(ROUNDS):
        job_id = f"race{int(worst_case)}{number:04d}"
        _reservation(Session, job_id)
        with monkeypatch.context() as patch:
            if worst_case:
                _read_before_anyone_writes(patch, 4)
            _race(Session, _capture(job_id), _capture(job_id), _release(job_id), _reap, _refund(job_id))
        _assert_balanced(Session, job_id, revoked=PACK)


def test_two_stages_of_one_job_settle_at_once(Session, monkeypatch):
    for number in range(ROUNDS):
        job_id = f"pair{number:04d}"
        _reservation(Session, job_id, stages=("outpaint", "upscale"))
        with monkeypatch.context() as patch:
            _read_before_anyone_writes(patch, 2)
            _race(Session, lambda db: service.capture_stage(db, job_id, "outpaint"),
                  lambda db: service.capture_stage(db, job_id, "upscale"))
        _assert_balanced(Session, job_id, stages=2)


def test_two_reversals_of_one_purchase_revoke_it_once(Session):
    """A refund and a dispute of the same payment arrive together: the pack is taken back once."""
    for number in range(ROUNDS):
        job_id = f"rev{number:04d}"
        _reservation(Session, job_id)
        _race(Session, _refund(job_id), _refund(job_id, "charge.dispute.created"), _refund(job_id, cents=200),
              _capture(job_id))
        _assert_balanced(Session, job_id, revoked=PACK)


def test_a_cancel_and_the_delivery_never_both_win(Session, monkeypatch):
    """Extend+: an accepted cancel is never charged, and a refused one always goes with a delivery."""
    monkeypatch.setattr(extend_plus_router, "validate_origin", lambda request: None)
    monkeypatch.setattr(dispatcher.media_store, "gpu_bucket", lambda: "gpu")
    monkeypatch.setattr(dispatcher.validate, "check_outputs", lambda *args, **kwargs: (True, None))
    outcomes = {}
    monkeypatch.setattr(dispatcher.settle, "settle", lambda db, job, outcome, **kw: outcomes.update({job.id: outcome}))
    answers = {}
    for number in range(ROUNDS):
        job_id = f"cancel{number:04d}"
        with Session() as db:
            user = User(username=job_id, username_norm=job_id, display_name=job_id)
            db.add(user)
            db.commit()
            now = utcnow()
            db.add(ExtendPlusJob(id=job_id, user_id=user.id, status="running", attempts=1, result_prefix="p/",
                                 params={"trim_duration": 1.0}, created_at=now, updated_at=now,
                                 expires_at=now + config.EXPIRES))
            db.commit()
        context = SimpleNamespace(user=user)

        def cancel(db):
            try:
                answers[job_id] = extend_plus_router.cancel_job(job_id, None, context, db)["cancel_requested"]
            except extend_plus_router.HTTPException as exc:
                assert exc.status_code == 409
                answers[job_id] = False

        _race(Session, cancel, lambda db: dispatcher._check_and_finish(db, db.get(ExtendPlusJob, job_id), utcnow()))
        assert answers[job_id] == (outcomes[job_id] == "cancelled"), (answers[job_id], outcomes[job_id])
