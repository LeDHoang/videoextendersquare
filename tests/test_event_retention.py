"""SX_ENGAGEMENT_EVENT_KEEP_DAYS: old raw viewing events go, public numbers and the feed stay."""

from __future__ import annotations

from datetime import timedelta
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from server import event_retention
from server.routers import reels
from server.social.models import (
    ActorItemAffinity,
    CoWatchPair,
    EngagementEvent,
    ItemSimilarity,
    Post,
    PostRecommendationDailyStats,
    PostRecommendationStats,
    ReelPack,
    User,
    ViewDedup,
    utcnow,
)
from server.social.recommendations import actor_identity, service
from test_recommendations import BOTH_DIALECTS, app, csrf_headers, register, seed_catalog  # noqa: F401 (app: fixture)

# server.app calls load_dotenv() at import; keep the developer's .env out.
with patch("dotenv.load_dotenv"):
    from server import app as app_module

SETTING = "SX_ENGAGEMENT_EVENT_KEEP_DAYS"


def add_events(app, *ages_in_days, **fields):  # noqa: F811
    with app.state.testing_session() as db:
        db.add_all(
            EngagementEvent(event_type="view", source="reels", created_at=utcnow() - timedelta(days=age), **fields)
            for age in ages_in_days
        )
        db.commit()


def event_count(app) -> int:  # noqa: F811
    with app.state.testing_session() as db:
        return db.query(EngagementEvent).count()


@pytest.mark.parametrize("value", [None, "", "0", "-5", "soon"])
def test_nothing_is_deleted_without_a_period(app, monkeypatch, value):  # noqa: F811
    monkeypatch.delenv(SETTING, raising=False) if value is None else monkeypatch.setenv(SETTING, value)
    add_events(app, 1, 400)
    assert event_retention.purge_old_events() == 0
    assert event_count(app) == 2


@BOTH_DIALECTS
def test_only_events_older_than_the_period_go(app, monkeypatch):  # noqa: F811
    monkeypatch.setenv(SETTING, "30")
    add_events(app, 0, 29.9, 30.1, 90)
    assert event_retention.purge_old_events() == 2
    with app.state.testing_session() as db:
        oldest = min(service.aware(row.created_at) for row in db.query(EngagementEvent))
        assert oldest > utcnow() - timedelta(days=30)
        assert db.query(EngagementEvent).count() == 2


@BOTH_DIALECTS
def test_a_run_deletes_in_bounded_batches_oldest_first(app, monkeypatch):  # noqa: F811
    monkeypatch.setenv(SETTING, "30")
    add_events(app, 40, 50, 60, 70, 80)
    assert event_retention.purge_old_events(batch_size=2, max_batches=2) == 4
    with app.state.testing_session() as db:
        left = db.query(EngagementEvent).one()
        assert (utcnow() - service.aware(left.created_at)).days == 40
    assert event_retention.purge_old_events(batch_size=2, max_batches=2) == 1
    assert event_retention.purge_old_events(batch_size=2, max_batches=2) == 0


def test_public_numbers_and_the_feed_do_not_change(app, monkeypatch):  # noqa: F811
    """Everything is watched, liked, shared and followed 40 days ago, then the raw events go."""
    posts = seed_catalog(app)
    with TestClient(app) as client:
        me = register(client, "viewer")
        headers = csrf_headers(client)
        for post in posts[:4]:
            client.post(f"/api/posts/{post.id}/view", json={"watch_ms": 8000, "duration_ms": 10000, "source": "reels"})
            client.put(f"/api/posts/{post.id}/like", headers=headers)
            client.put(f"/api/posts/{post.id}/save", headers=headers)
            client.post("/api/events", json={"event_type": "share", "post_id": post.id, "source": "reels"})
        client.put("/api/users/creator_0/follow", headers=headers)
        with app.state.testing_session() as db:
            assert db.query(EngagementEvent).count() == 17
            db.query(EngagementEvent).update({"created_at": utcnow() - timedelta(days=40)})
            db.commit()
        # One share that is recent enough to count on the map.
        client.post("/api/events", json={"event_type": "share", "post_id": posts[0].id, "source": "reels"})

        def table(db, model):
            return sorted(
                (tuple(str(getattr(row, column.key)) for column in model.__table__.columns) for row in db.query(model)),
            )

        def numbers():
            service._post_stats_cache["entry"] = (0.0, {})
            service._recent_stats_cache["entry"] = (None, 0.0, {})
            with app.state.testing_session() as db:
                context = service._pipeline_context(
                    db, actor=actor_identity(me["id"], None), session=None, surface="for_you", seed_post_id=None,
                    allowed_post_ids=None, manual_order=None,
                )
                activity = reels._recent_activity_by_path(db, app.state.scan_rows, reels.RECENT_ACTIVITY_MAX_DAYS, now=now)
                return {
                    **{model.__tablename__: table(db, model) for model in (
                        Post, User, ReelPack, ViewDedup, PostRecommendationStats, PostRecommendationDailyStats,
                        ActorItemAffinity, CoWatchPair, ItemSimilarity,
                    )},
                    "watched": context.watched_post_ids,
                    "related": context.related_scores,
                    "stats": context.stats,
                    "recent_stats": context.recent_stats,
                    "activity": activity,
                    "profile": client.get("/api/users/creator_0").json(),
                    "post": client.get(f"/api/posts/{posts[0].id}").json(),
                }

        now = utcnow()
        before = numbers()
        monkeypatch.setenv(SETTING, "30")
        assert event_retention.purge_old_events() == 17
        assert event_count(app) == 1
        assert numbers() == before


def test_the_cleanup_loop_runs_it(monkeypatch):
    """The loop imports its steps when it starts; one pass must reach this one."""
    import asyncio

    ran = []
    monkeypatch.setattr(event_retention, "purge_old_events", lambda: ran.append(1))
    real_to_thread, calls = asyncio.to_thread, []

    async def to_thread(step, *args):
        if step is event_retention.purge_old_events:
            await real_to_thread(step, *args)

    async def sleep(_seconds):
        calls.append(1)
        if len(calls) > 1:
            raise asyncio.CancelledError

    monkeypatch.setattr(app_module.asyncio, "to_thread", to_thread)
    monkeypatch.setattr(app_module.asyncio, "sleep", sleep)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(app_module._cleanup_loop())
    assert ran == [1]
