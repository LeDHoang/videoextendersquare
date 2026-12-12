from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server.extend_plus import config, jobs
from server.social.database import Base
from server.social.models import ExtendPlusJob, User

NOW = datetime(2026, 12, 6, 12, 0, tzinfo=timezone.utc)


@pytest.fixture
def db():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    session.add(User(id="u1", username="u1", username_norm="u1"))
    session.commit()
    yield session
    session.close()


def _job(db, job_id, *, status="queued", at=NOW, user="u1", **kw):
    row = jobs.create(db, job_id=job_id, user_id=user, params={}, source_rel="uploads/a.mp4", now=at)
    row.status = status
    row.created_at = at
    for k, v in kw.items():
        setattr(row, k, v)
    db.commit()
    return row


def test_create_sets_queued_and_expiry(db):
    row = jobs.create(db, job_id="j1", user_id="u1", params={"a": 1}, source_rel="x.mp4", now=NOW)
    db.commit()
    assert row.status == "queued"
    assert row.expires_at.replace(tzinfo=timezone.utc) == NOW + config.EXPIRES  # SQLite drops tzinfo


def test_config_values(monkeypatch):
    monkeypatch.delenv("SX_EXTEND_PLUS_ENABLED", raising=False)
    monkeypatch.delenv("SX_EXTEND_PLUS_MAX_RUNNING", raising=False)
    monkeypatch.delenv("SX_EXTEND_PLUS_MAX_QUEUED", raising=False)
    assert config.enabled() is False
    assert (config.max_running(), config.max_queued()) == (3, 10)
    monkeypatch.setenv("SX_EXTEND_PLUS_ENABLED", "1")
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_RUNNING", "3")
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_QUEUED", "5")
    assert config.enabled() is True
    assert (config.max_running(), config.max_queued()) == (3, 5)
    assert config.PER_USER == 3 and config.MAX_ATTEMPTS == 2
    assert config.EXPIRES == timedelta(minutes=60)
    assert config.QUEUED_DEADLINE == timedelta(minutes=30)
    assert config.RUN_DEADLINE == timedelta(minutes=40)
    assert config.FINALIZE_STALE == timedelta(minutes=10)
    assert config.POLL == timedelta(seconds=5)


def test_every_allowed_transition(db):
    for src, targets in jobs.ALLOWED.items():
        for dst in targets:
            row = _job(db, f"{src}-{dst}", status=src)
            jobs.transition(db, row, dst)
            assert row.status == dst
            assert (row.finished_at is not None) == (dst in jobs.TERMINAL)


def test_illegal_transition_raises(db):
    row = _job(db, "j1", status="complete")
    with pytest.raises(jobs.IllegalTransition):
        jobs.transition(db, row, "running")
    assert row.status == "complete"


def test_transition_sets_fields(db):
    row = _job(db, "j1", status="submitting")
    jobs.transition(db, row, "submitted", remote_id="r1")
    assert row.remote_id == "r1"


def test_claim_respects_max_running(db, monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_RUNNING", "1")
    _job(db, "run", status="running")
    _job(db, "q", status="queued")
    assert jobs.claim_next(db, NOW) is None
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_RUNNING", "2")
    assert jobs.claim_next(db, NOW).id == "q"


def test_claim_fifo_and_lease(db):
    _job(db, "b", at=NOW - timedelta(minutes=1))
    _job(db, "a", at=NOW - timedelta(minutes=2))
    first = jobs.claim_next(db, NOW)
    db.commit()
    assert first.id == "a"
    assert first.claimed_at is not None and first.heartbeat_at is not None
    assert jobs.claim_next(db, NOW).id == "b"


def test_claim_retakes_expired_lease(db):
    _job(db, "a", claimed_at=NOW - timedelta(minutes=6))
    assert jobs.claim_next(db, NOW).id == "a"
    _job(db, "b", claimed_at=NOW - timedelta(minutes=1))
    assert jobs.claim_next(db, NOW) is None


def test_release_stale_leases_requeues_preparing(db):
    _job(db, "p", status="preparing", claimed_at=NOW)
    _job(db, "q", status="queued", claimed_at=NOW)
    _job(db, "r", status="running", claimed_at=NOW)
    assert jobs.release_stale_leases(db) == 2
    db.commit()
    rows = {j.id: j for j in db.query(ExtendPlusJob)}
    assert rows["p"].status == "queued" and rows["p"].claimed_at is None
    assert rows["q"].claimed_at is None
    assert rows["r"].claimed_at is not None


def test_queue_position(db):
    _job(db, "a", at=NOW - timedelta(minutes=2))
    b = _job(db, "b", at=NOW - timedelta(minutes=1))
    c = _job(db, "c", status="running")
    assert jobs.queue_position(db, b, NOW) == 2
    assert jobs.queue_position(db, c, NOW) is None


def _user(db, user_id):
    db.add(User(id=user_id, username=user_id, username_norm=user_id))
    db.commit()


def _take(db, now=NOW):
    """Claim the next job and move it to preparing, as the dispatcher does."""
    job = jobs.claim_next(db, now)
    if job is not None:
        jobs.transition(db, job, "preparing")
        db.commit()
    return job


def test_claim_takes_the_user_with_fewer_in_flight(db, monkeypatch):
    monkeypatch.delenv("SX_EXTEND_PLUS_MAX_RUNNING", raising=False)
    _user(db, "u2")
    _job(db, "a-run1", status="running")
    _job(db, "a-run2", status="submitted")
    _job(db, "a-q", at=NOW - timedelta(minutes=2))
    _job(db, "b-q", at=NOW - timedelta(minutes=1), user="u2")
    assert _take(db).id == "b-q"


def test_lone_user_gets_every_slot_in_created_order(db, monkeypatch):
    monkeypatch.delenv("SX_EXTEND_PLUS_MAX_RUNNING", raising=False)
    _job(db, "c", at=NOW - timedelta(minutes=1))
    _job(db, "a", at=NOW - timedelta(minutes=3))
    _job(db, "b", at=NOW - timedelta(minutes=2))
    assert [_take(db).id for _ in range(3)] == ["a", "b", "c"]
    assert _take(db) is None


def test_claim_ties_by_created_then_id(db):
    _user(db, "u2")
    _job(db, "z", at=NOW - timedelta(minutes=1), user="u2")
    _job(db, "b", at=NOW - timedelta(minutes=2))
    _job(db, "a", at=NOW - timedelta(minutes=2), user="u2")
    assert [row.id for row in jobs.waiting(db, NOW)] == ["a", "b", "z"]


def test_waiting_counts_the_picks_already_made(db):
    _user(db, "u2")
    for index in range(3):
        _job(db, f"a{index}", at=NOW - timedelta(minutes=10 - index))
    _job(db, "b0", at=NOW - timedelta(minutes=1), user="u2")
    assert [row.id for row in jobs.waiting(db, NOW)] == ["a0", "b0", "a1", "a2"]


def test_queue_position_follows_the_fair_order_and_skips_dead_rows(db):
    _user(db, "u2")
    old = _job(db, "old", at=NOW - timedelta(minutes=90))  # expired: expires_at is 30 min ago
    gone = _job(db, "gone", at=NOW - timedelta(minutes=20), cancel_requested=True)
    a0 = _job(db, "a0", at=NOW - timedelta(minutes=10))
    a1 = _job(db, "a1", at=NOW - timedelta(minutes=9))
    b0 = _job(db, "b0", at=NOW - timedelta(minutes=1), user="u2")
    assert jobs.queue_position(db, old, NOW) is None
    assert jobs.queue_position(db, gone, NOW) is None
    assert [jobs.queue_position(db, row, NOW) for row in (a0, b0, a1)] == [1, 2, 3]


def test_finalizing_holds_no_gpu_slot(db, monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_RUNNING", "1")
    _job(db, "fin", status="finalizing")
    _job(db, "q")
    assert jobs.claim_next(db, NOW).id == "q"


def test_counts_and_is_live(db):
    _job(db, "a")
    _job(db, "b", status="running")
    _job(db, "c", status="complete")
    assert jobs.counts(db) == {"non_terminal": 2, "user_non_terminal": 0}
    assert jobs.counts(db, "u1") == {"non_terminal": 2, "user_non_terminal": 2}
    assert jobs.is_live(db, "a") and not jobs.is_live(db, "c") and not jobs.is_live(db, "zz")
