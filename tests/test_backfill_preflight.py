"""scripts/backfill_preflight.py: what the prod backfill will have to do, read-only."""

from __future__ import annotations

import importlib.util
from datetime import datetime, timezone
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from server.social.database import Base
from server.social.models import Post, User

_SPEC = importlib.util.spec_from_file_location(
    "backfill_preflight", Path(__file__).resolve().parents[1] / "scripts" / "backfill_preflight.py")
backfill_preflight = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(backfill_preflight)

GONE = datetime(2026, 12, 1, tzinfo=timezone.utc)


@pytest.fixture
def db():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)
    with Session() as session:
        session.add(User(id="u1", username="u1", username_norm="u1"))
        session.commit()
        yield session


def _add(db, pid, media_path, media_type="video", duration_ms=60_000, copies_state="pending", deleted_at=None):
    db.add(Post(id=pid, owner_id="u1", media_path=media_path, media_type=media_type, status="published",
                copies_state=copies_state, duration_ms=duration_ms, deleted_at=deleted_at))
    db.commit()


def test_counts_live_videos_and_minutes(db, tmp_path):
    _add(db, "a", "uploads/a.mp4", duration_ms=90_000)
    _add(db, "b", "pairs/b.mp4", duration_ms=30_000, copies_state="failed")
    _add(db, "c", "c.mp4", duration_ms=None, copies_state="ready")
    _add(db, "img", "uploads/i.jpg", media_type="image")
    _add(db, "gone", "uploads/g.mp4", duration_ms=600_000, deleted_at=GONE)
    report = backfill_preflight.preflight(db, tmp_path, stored=lambda rel: True)
    assert report["videos"] == 3
    assert report["minutes"] == 2.0
    assert report["outside_uploads"] == 2
    assert report["pending"] == 1
    assert report["failed"] == 1


def test_master_on_disk_or_in_r2_is_reachable(db, tmp_path):
    (tmp_path / "uploads").mkdir()
    (tmp_path / "uploads" / "disk.mp4").write_bytes(b"x")
    _add(db, "disk", "uploads/disk.mp4")
    _add(db, "r2", "FAL Playground test 4K/r2.mp4")
    asked = []

    def stored(rel):
        asked.append(rel)
        return rel == "FAL Playground test 4K/r2.mp4"

    report = backfill_preflight.preflight(db, tmp_path, stored=stored)
    assert report["unreachable"] == []
    assert asked == ["FAL Playground test 4K/r2.mp4"], "a master on disk needs no R2 check"


def test_counts_only_the_posts_the_migration_marks(db, tmp_path):
    # Migration 0033 queues published and processing videos, not failed ones.
    _add(db, "live", "uploads/live.mp4")
    _add(db, "broken", "uploads/broken.mp4")
    db.get(Post, "broken").status = "failed"
    db.commit()
    report = backfill_preflight.preflight(db, tmp_path, stored=lambda rel: False)
    assert report["videos"] == 1
    assert report["unreachable"] == [{"id": "live", "media_path": "uploads/live.mp4"}]


def test_runs_before_the_copies_migration(tmp_path):
    # Before promotion prod runs the old image: posts have no copies_state.
    from types import SimpleNamespace

    old = SimpleNamespace(id="a", media_path="uploads/a.mp4", duration_ms=60_000)

    class Query:
        def filter(self, *args):
            return self

        def order_by(self, *args):
            return self

        def all(self):
            return [old]

    report = backfill_preflight.preflight(SimpleNamespace(query=lambda model: Query()), tmp_path,
                                          stored=lambda rel: True)
    assert (report["videos"], report["pending"], report["failed"]) == (1, None, None)


def test_missing_master_is_listed(db, tmp_path):
    _add(db, "lost", "uploads/lost.mp4")
    _add(db, "gone", "uploads/gone.mp4", deleted_at=GONE)
    report = backfill_preflight.preflight(db, tmp_path, stored=lambda rel: False)
    assert report["unreachable"] == [{"id": "lost", "media_path": "uploads/lost.mp4"}]
