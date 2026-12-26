"""Index space after a mass delete (server/social/index_bloat.py).

Cause and fix exist only on PostgreSQL: set SX_TEST_POSTGRES_URL to a throwaway
database (its tables are dropped and recreated per test).
"""

from __future__ import annotations

import asyncio
import os
from datetime import timedelta

import pytest
from sqlalchemy import create_engine, insert, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker

from server import app as app_module
from server.social import database, index_bloat
from server.social.database import Base
from server.social.models import (
    Post,
    RecommendationImpression,
    RecommendationRequest,
    RecommendationSession,
    User,
    utcnow,
    uuid4_string,
)
from server.social.recommendations.service import sweep_expired_sessions

POSTGRES_URL = os.environ.get("SX_TEST_POSTGRES_URL", "")


@pytest.fixture
def pg(monkeypatch):
    if not POSTGRES_URL:
        pytest.skip("SX_TEST_POSTGRES_URL is not set")
    engine = create_engine(POSTGRES_URL)
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    monkeypatch.setattr(database, "SessionLocal", sessionmaker(bind=engine, autoflush=False))
    # 12,000 impressions stand in for production's 2.2 million, so the floor shrinks too.
    monkeypatch.setattr(index_bloat, "FLOOR_BYTES", 128 * 1024)
    yield engine
    Base.metadata.drop_all(engine)
    engine.dispose()


def _burst(engine, sessions: int = 1000) -> None:
    """What a load probe leaves: one 12-reel page per new visitor, here already past the sweep's grace."""
    old = utcnow() - timedelta(days=3)
    owner = User(
        id=uuid4_string(), email="o@example.com", email_norm="o@example.com",
        username="o", username_norm="o", display_name="O", password_hash="x",
    )
    posts = [
        Post(id=uuid4_string(), owner_id=owner.id, media_path=f"uploads/{n}.png", media_type="image")
        for n in range(12)
    ]
    session_rows, request_rows, impression_rows = [], [], []
    for n in range(sessions):
        session_id, request_id = uuid4_string(), uuid4_string()
        session_rows.append({
            "id": session_id, "actor_key": f"a:{uuid4_string()}", "surface": "for_you", "filter_hash": "x" * 64,
            "algorithm_version": "v1", "created_at": old, "last_accessed_at": old, "expires_at": old,
        })
        request_rows.append({"id": request_id, "session_id": session_id, "page_index": 0, "requested_count": 12})
        impression_rows += [
            {
                "id": uuid4_string(), "request_id": request_id, "session_id": session_id,
                "post_id": post.id, "position": position, "primary_source": "trending",
            }
            for position, post in enumerate(posts)
        ]
    with database.SessionLocal() as db:
        db.add(owner)
        db.flush()
        db.add_all(posts)
        db.flush()
        db.execute(insert(RecommendationSession), session_rows)
        db.execute(insert(RecommendationRequest), request_rows)
        db.execute(insert(RecommendationImpression), impression_rows)
        db.commit()
    _vacuum(engine)


def _vacuum(engine) -> None:
    """What autovacuum does, without waiting for it."""
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:
        for table in index_bloat.TABLES:
            connection.execute(text(f"VACUUM ANALYZE {table}"))


def _index_bytes(engine) -> int:
    with engine.connect() as connection:
        return connection.scalar(text("SELECT pg_indexes_size('recommendation_impressions')"))


def _invalid_indexes(engine) -> list[str]:
    with engine.connect() as connection:
        return list(connection.scalars(text(
            "SELECT i.relname FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid WHERE NOT x.indisvalid"
        )))


def test_indexes_shrink_after_a_burst_is_swept(pg):
    _burst(pg)
    peak = _index_bytes(pg)
    assert index_bloat.rebuild_bloated_indexes() == 0  # big because the table is full

    assert sweep_expired_sessions() == 1000
    _vacuum(pg)
    assert _index_bytes(pg) >= peak  # the cause: VACUUM empties the pages and keeps the files

    assert index_bloat.rebuild_bloated_indexes() > 0
    assert _index_bytes(pg) < peak / 5
    assert _invalid_indexes(pg) == []
    assert index_bloat.rebuild_bloated_indexes() == 0  # and not again every 15 minutes


def test_a_failed_rebuild_is_cleaned_up_by_the_next_run(pg, monkeypatch):
    _burst(pg)
    sweep_expired_sessions()
    _vacuum(pg)
    bloated = _index_bytes(pg)
    monkeypatch.setattr(index_bloat, "LOCK_TIMEOUT", "300ms")
    with pg.connect() as writer:
        # The lock of an open transaction that wrote to the table: the rebuild has to wait for it.
        writer.execute(text("LOCK TABLE recommendation_impressions IN ROW EXCLUSIVE MODE"))
        with pytest.raises(OperationalError, match="lock timeout"):
            index_bloat.rebuild_bloated_indexes()
        assert [name for name in _invalid_indexes(pg) if name.endswith("_ccnew")]
        writer.rollback()

    assert index_bloat.rebuild_bloated_indexes() > 0
    assert _invalid_indexes(pg) == []
    assert _index_bytes(pg) < bloated / 5
    with pg.connect() as connection:  # the pooled connection does not keep the timeout
        assert connection.scalar(text("SHOW lock_timeout")) == "0"


def test_sqlite_is_left_alone():
    assert index_bloat.rebuild_bloated_indexes() == 0


def test_the_cleanup_loop_runs_it_after_the_sweep(monkeypatch):
    steps, sleeps = [], []

    async def sleep(_seconds):
        sleeps.append(1)
        if len(sleeps) > 1:
            raise asyncio.CancelledError

    async def to_thread(step):
        steps.append(step.__name__)

    monkeypatch.setattr(app_module.asyncio, "sleep", sleep)
    monkeypatch.setattr(app_module.asyncio, "to_thread", to_thread)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(app_module._cleanup_loop())
    assert steps.index("sweep_expired_sessions") < steps.index("rebuild_bloated_indexes")
