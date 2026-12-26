from __future__ import annotations

import base64
import json
import os
import re
import threading
import uuid
from datetime import timedelta

from argon2 import PasswordHasher
from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import joinedload, sessionmaker

from verified_signup import register_verified
from server.routers import reels, social
from server.social import auth, database, safety
from server.social.recommendations import service
from server.social.recommendations.relatedness import text_scores
from server.social.recommendations.sources import TextRelatedSource
from server.social.database import Base, get_db
from server.social.models import (
    ActorCreatorAffinity,
    ActorItemAffinity,
    ActorTagAffinity,
    CoWatchPair,
    EngagementEvent,
    Follow,
    ItemSimilarity,
    Post,
    PostRecommendationDailyStats,
    PostRecommendationStats,
    PostTag,
    RecommendationDismissal,
    RecommendationImpression,
    RecommendationRequest,
    RecommendationSession,
    Tag,
    User,
    UserBlock,
    utcnow,
)


PASSWORD = "correct-horse-battery"
# Set to a throwaway PostgreSQL database (tables are dropped and recreated per
# test) to run the tests parametrized with the "postgres" dialect.
POSTGRES_URL = os.environ.get("SX_TEST_POSTGRES_URL", "")
BOTH_DIALECTS = pytest.mark.parametrize("app", ["sqlite", "postgres"], indirect=True)
# The `app` fixture swaps in a stub payload builder; keep the real one for wire-format tests.
_REAL_BUILD_PAYLOAD = reels._build_payload


@pytest.fixture
def app(request, tmp_path, monkeypatch):
    # SQLite unless a test opts in with BOTH_DIALECTS (indirect parametrization).
    dialect = getattr(request, "param", "sqlite")
    monkeypatch.setattr(
        auth,
        "PASSWORD_HASHER",
        PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1),
    )
    if dialect == "postgres":
        if not POSTGRES_URL:
            pytest.skip("set SX_TEST_POSTGRES_URL to run on PostgreSQL")
        test_engine = create_engine(POSTGRES_URL)
        Base.metadata.drop_all(test_engine)
    else:
        test_engine = create_engine(
            "sqlite:///" + str(tmp_path / "recommendations.db"),
            connect_args={"check_same_thread": False},
        )
    testing_session = sessionmaker(bind=test_engine, autoflush=False, expire_on_commit=False)
    Base.metadata.create_all(test_engine)
    # Helpers that open their own session must hit the test database too.
    monkeypatch.setattr(database, "SessionLocal", testing_session)
    monkeypatch.setattr(safety, "SessionLocal", testing_session)

    application = FastAPI()
    application.include_router(social.router)
    application.include_router(reels.router)

    def override_get_db():
        db = testing_session()
        try:
            yield db
        finally:
            db.close()

    application.dependency_overrides[get_db] = override_get_db
    application.state.testing_session = testing_session
    application.state.scan_rows = []

    monkeypatch.setattr(reels, "unavailable_media_paths_for_viewer", lambda _viewer_id, db=None, **_reveal: set())
    monkeypatch.setattr(reels, "_scan_cached", lambda db=None: list(application.state.scan_rows))

    def payload(items, _codec, tunnel="", viewer_id=None, db=None):
        paths = [item["rel_path"] for item in items]
        with testing_session() as db:
            posts = (
                db.query(Post)
                .options(joinedload(Post.owner))
                .filter(Post.media_path.in_(paths) if paths else False)
                .all()
            )
            by_path = {post.media_path: post for post in posts}
        result = []
        for item in items:
            post = by_path[item["rel_path"]]
            result.append(
                {
                    "post_id": post.id,
                    "path": post.media_path,
                    "url": f"/media/{post.media_path}",
                    "media_type": post.media_type,
                    "title": post.title,
                    "filename": item["filename"],
                    "folder": item["folder"],
                    "size": "1 KB",
                    "codec": "IMG",
                    "likes": post.like_count,
                    "views": post.view_count,
                    "comments": [],
                    "creator": {
                        "id": post.owner.id,
                        "username": post.owner.username,
                        "display_name": post.owner.display_name,
                    },
                    "viewer_state": {
                        "liked": False,
                        "saved": False,
                        "following_creator": False,
                        "can_edit": viewer_id == post.owner_id,
                    },
                    "tunnel_url": tunnel,
                }
            )
        return result

    monkeypatch.setattr(reels, "_build_payload", payload)
    yield application
    Base.metadata.drop_all(test_engine)
    test_engine.dispose()


def register(client: TestClient, username: str) -> dict:
    response = register_verified(client,
        json={
            "email": f"{username}@example.com",
            "username": username,
            "password": PASSWORD,
            "accept_terms": True,
            "display_name": username.title(),
        },
    )
    assert response.status_code == 200, response.text
    return response.json()["user"]


def csrf_headers(client: TestClient) -> dict[str, str]:
    return {"x-csrf-token": client.cookies.get("echo_csrf")}


def seed_catalog(app: FastAPI, creators: int = 4, posts_per_creator: int = 3) -> list[Post]:
    scan_rows = []
    with app.state.testing_session() as db:
        tag = Tag(name="cinematic", slug="cinematic")
        db.add(tag)
        db.flush()
        posts = []
        for creator_index in range(creators):
            creator = User(
                username=f"creator_{creator_index}",
                username_norm=f"creator_{creator_index}",
                display_name=f"Creator {creator_index}",
                account_type="real",
                status="active",
            )
            db.add(creator)
            db.flush()
            for post_index in range(posts_per_creator):
                number = creator_index * posts_per_creator + post_index
                path = f"tests/reel-{number}.jpg"
                post = Post(
                    owner_id=creator.id,
                    media_path=path,
                    media_type="image",
                    title=f"Reel {number}",
                    caption="cinematic test",
                    location={},
                    source="upload",
                    status="published",
                    created_at=utcnow() - timedelta(minutes=number),
                    view_count=number * 10,
                    like_count=number,
                )
                db.add(post)
                db.flush()
                db.add(PostTag(post_id=post.id, tag_id=tag.id))
                posts.append(post)
                scan_rows.append(
                    {
                        "rel_path": path,
                        "path": f"output/{path}",
                        "filename": f"reel-{number}.jpg",
                        "folder": "tests",
                        "mtime": 1000 - number,
                        "media_type": "image",
                        "size_human": "1 KB",
                    }
                )
        db.commit()
        post_ids = [post.id for post in posts]
    app.state.scan_rows = scan_rows
    with app.state.testing_session() as db:
        return db.query(Post).filter(Post.id.in_(post_ids)).order_by(Post.created_at.desc()).all()


def test_feed_cursor_is_stable_private_and_non_repeating(app):
    seed_catalog(app)
    with TestClient(app) as client:
        first = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 4},
        )
        assert first.status_code == 200, first.text
        first_body = first.json()
        assert len(first_body["items"]) == 4
        assert first_body["next_cursor"]
        assert client.cookies.get("echo_anon")

        second = client.get(
            "/api/reels/feed",
            params={
                "folder": "ALL FOLDERS",
                "sort": "for_you",
                "limit": 4,
                "cursor": first_body["next_cursor"],
            },
        )
        retry = client.get(
            "/api/reels/feed",
            params={
                "folder": "ALL FOLDERS",
                "sort": "for_you",
                "limit": 4,
                "cursor": first_body["next_cursor"],
            },
        )
        assert second.status_code == retry.status_code == 200
        second_ids = [item["post_id"] for item in second.json()["items"]]
        assert second_ids == [item["post_id"] for item in retry.json()["items"]]
        assert set(second_ids).isdisjoint(item["post_id"] for item in first_body["items"])

        with app.state.testing_session() as db:
            assert db.query(RecommendationRequest).count() == 2
            positions = [
                row[0]
                for row in db.query(RecommendationImpression.position)
                .order_by(RecommendationImpression.position)
                .all()
            ]
            assert positions == list(range(8))

        with TestClient(app) as other_client:
            stolen = other_client.get(
                "/api/reels/feed",
                params={
                    "folder": "ALL FOLDERS",
                    "sort": "for_you",
                    "limit": 4,
                    "cursor": first_body["next_cursor"],
                },
            )
            assert stolen.status_code == 422
            assert stolen.json()["detail"]["code"] == "INVALID_CURSOR"


def test_cursor_restarts_when_algorithm_version_changes(app):
    seed_catalog(app)
    with TestClient(app) as client:
        first = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 4},
        )
        assert first.status_code == 200, first.text
        first_body = first.json()

        with app.state.testing_session() as db:
            original = db.get(RecommendationSession, first_body["session_id"])
            original.algorithm_version = "retired-algorithm"
            db.commit()

        restarted = client.get(
            "/api/reels/feed",
            params={
                "folder": "ALL FOLDERS",
                "sort": "for_you",
                "limit": 4,
                "cursor": first_body["next_cursor"],
            },
        )
        assert restarted.status_code == 200, restarted.text
        restarted_body = restarted.json()
        assert restarted_body["restarted"] is True
        assert restarted_body["session_id"] != first_body["session_id"]

        with app.state.testing_session() as db:
            original = db.get(RecommendationSession, first_body["session_id"])
            replacement = db.get(RecommendationSession, restarted_body["session_id"])
            assert original.status == "expired"
            assert replacement.restart_reason == "algorithm_version_changed"


def test_attributed_events_update_quality_affinity_and_co_watch(app):
    seed_catalog(app, creators=3, posts_per_creator=2)
    with TestClient(app) as client:
        feed = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 4},
        ).json()
        first, second = feed["items"][:2]

        visible = client.post(
            "/api/events",
            json={
                "event_type": "impression",
                "post_id": first["post_id"],
                "source": "reels",
                "client_event_id": "visible-1",
                "recommendation_impression_id": first["recommendation"]["impression_id"],
            },
        )
        duplicate = client.post(
            "/api/events",
            json={
                "event_type": "impression",
                "post_id": first["post_id"],
                "source": "reels",
                "client_event_id": "visible-1-retry",
                "recommendation_impression_id": first["recommendation"]["impression_id"],
            },
        )
        assert visible.json()["accepted"] is True
        assert duplicate.json()["accepted"] is False

        for index, item in enumerate((first, second), start=1):
            viewed = client.post(
                f"/api/posts/{item['post_id']}/view",
                json={
                    "watch_ms": 8000,
                    "foreground_ms": 8000,
                    "duration_ms": 10000,
                    "watch_ratio": 0.8,
                    "source": "reels",
                    "client_event_id": f"view-{index}",
                    "recommendation_impression_id": item["recommendation"]["impression_id"],
                    "playback_quality": {"dropped_frames": 0, "total_frames": 240},
                },
            )
            assert viewed.status_code == 200, viewed.text

        with app.state.testing_session() as db:
            event = db.query(EngagementEvent).filter(EngagementEvent.client_event_id == "view-1").one()
            assert event.recommendation_session_id == feed["session_id"]
            assert event.watch_ratio == pytest.approx(0.8)
            stats = db.get(PostRecommendationStats, first["post_id"])
            assert stats.impressions == 1
            assert stats.qualified_views == 1
            assert db.query(CoWatchPair).count() == 1
            assert db.query(ItemSimilarity).count() == 2


def test_co_watch_scores_match_support_and_viewers_in_fixed_queries(app):
    from server.social.recommendations.events import _update_co_watch

    posts = seed_catalog(app, creators=3, posts_per_creator=2)
    p0, p1, p2 = (post.id for post in posts[:3])
    with app.state.testing_session() as db:
        for actor, watched in (("a:one", (p0, p1, p2)), ("a:two", (p0, p1))):
            for post_id in watched:
                db.add(ActorItemAffinity(actor_key=actor, post_id=post_id, qualified_watches=1))
        db.flush()
        _update_co_watch(db, "a:one", p0)

        statements = []
        listener = lambda *args: statements.append(args[2])
        event.listen(db.get_bind(), "before_cursor_execute", listener)
        try:
            _update_co_watch(db, "a:two", p0)
            _update_co_watch(db, "a:one", p0)
        finally:
            event.remove(db.get_bind(), "before_cursor_execute", listener)
        db.commit()

        # Repeat views with existing rows: 5 selects plus the flushed updates,
        # never a query per pair.
        assert len(statements) <= 2 * 8, statements
        assert db.query(CoWatchPair).count() == 3
        sims = {(row.source_post_id, row.target_post_id): row for row in db.query(ItemSimilarity)}
        assert len(sims) == 4
        # (p0, p1): watched together by both actors; each post has 2 viewers.
        for key in ((p0, p1), (p1, p0)):
            assert sims[key].support == 2
            assert sims[key].score == pytest.approx(1.0 * 2 / 5)
        # (p0, p2): one actor; p0 has 2 viewers, p2 has 1.
        for key in ((p0, p2), (p2, p0)):
            assert sims[key].support == 1
            assert sims[key].score == pytest.approx((1 / 2 ** 0.5) * 1 / 4)


@BOTH_DIALECTS
def test_first_co_watch_of_many_posts_adds_its_rows_in_one_statement(app):
    from server.social.recommendations.events import _update_co_watch

    posts = [post.id for post in seed_catalog(app, creators=4, posts_per_creator=3)]
    with app.state.testing_session() as db:
        for post_id in posts:
            db.add(ActorItemAffinity(actor_key="a:one", post_id=post_id, qualified_watches=1))
        db.flush()
        statements = []
        listener = lambda *args: statements.append(args[2])
        event.listen(db.get_bind(), "before_cursor_execute", listener)
        try:
            _update_co_watch(db, "a:one", posts[0])
            db.flush()
        finally:
            event.remove(db.get_bind(), "before_cursor_execute", listener)
        db.commit()

        # 11 new pairs and 22 new similarities: not three statements for each row.
        assert len(statements) <= 12, statements
        assert db.query(CoWatchPair).count() == 11
        sims = db.query(ItemSimilarity).all()
        assert {(row.source_post_id, row.target_post_id) for row in sims} == (
            {(posts[0], other) for other in posts[1:]} | {(other, posts[0]) for other in posts[1:]}
        )
        assert all(row.support == 1 and row.score == pytest.approx(1 / 4) for row in sims)


def test_feedback_hard_excludes_items_and_creators(app):
    posts = seed_catalog(app, creators=3, posts_per_creator=3)
    with TestClient(app) as client:
        first_feed = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 6},
        ).json()
        target = first_feed["items"][0]
        creator_id = target["creator"]["id"]
        feedback = client.post(
            "/api/recommendations/feedback",
            json={
                "action": "hide_creator",
                "post_id": target["post_id"],
                "recommendation_impression_id": target["recommendation"]["impression_id"],
                "client_event_id": "hide-creator-1",
            },
        )
        assert feedback.status_code == 200, feedback.text

        fresh = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 12},
        ).json()
        assert all(item["creator"]["id"] != creator_id for item in fresh["items"])
        with app.state.testing_session() as db:
            dismissal = db.query(RecommendationDismissal).one()
            assert dismissal.creator_id == creator_id
            assert dismissal.expires_at is None


def test_personalization_safety_and_creator_suggestions(app):
    posts = seed_catalog(app, creators=4, posts_per_creator=2)
    with TestClient(app) as client:
        viewer = register(client, "recommend_viewer")
        with app.state.testing_session() as db:
            preferred = db.get(Post, posts[-1].id)
            db.add(
                ActorCreatorAffinity(
                    actor_key=f"u:{viewer['id']}",
                    user_id=viewer["id"],
                    creator_id=preferred.owner_id,
                    score=30.0,
                )
            )
            blocked_owner = db.get(Post, posts[0].id).owner_id
            db.add(UserBlock(blocker_id=viewer["id"], blocked_id=blocked_owner))
            followed_owner = db.get(Post, posts[2].id).owner_id
            db.add(Follow(follower_id=viewer["id"], followee_id=followed_owner))
            db.commit()

        feed = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 8},
        )
        assert feed.status_code == 200, feed.text
        items = feed.json()["items"]
        assert items[0]["creator"]["id"] == preferred.owner_id
        assert all(item["creator"]["id"] != blocked_owner for item in items)

        creators = client.get("/api/recommendations/creators", params={"limit": 8})
        assert creators.status_code == 200, creators.text
        creator_ids = {item["creator"]["id"] for item in creators.json()["items"]}
        assert viewer["id"] not in creator_ids
        assert followed_owner not in creator_ids
        assert blocked_owner not in creator_ids
        assert all(item["recommendation"]["impression_id"] for item in creators.json()["items"])


def test_only_a_cookieless_anonymous_request_is_a_fresh_actor(app, monkeypatch):
    seed_catalog(app)
    seen = []
    real = reels.get_reel_page
    monkeypatch.setattr(reels, "get_reel_page", lambda *a, **k: seen.append(k["fresh_actor"]) or real(*a, **k))
    params = {"folder": "ALL FOLDERS", "sort": "for_you", "limit": 4}
    with TestClient(app) as client:
        assert client.get("/api/reels/feed", params=params).status_code == 200  # no cookie yet
        assert client.get("/api/reels/feed", params=params).status_code == 200  # the cookie it was given
        client.cookies.clear()
        client.cookies.set("echo_anon", "forged.signature")
        assert client.get("/api/reels/feed", params=params).status_code == 200  # rejected, so minted anew
        register(client, "freshness")
        # Signed in with no anonymous cookie at all: still not fresh.
        for cookie in list(client.cookies.jar):
            if cookie.name == "echo_anon":
                client.cookies.jar.clear(cookie.domain, cookie.path, cookie.name)
        assert client.get("/api/reels/feed", params=params).status_code == 200  # signed in
    assert seen == [True, False, True, False]


def test_cookieless_feed_request_reads_no_actor_or_session_rows(app):
    seed_catalog(app)
    statements = []
    listener = lambda *args: statements.append(args[2])
    engine = app.state.testing_session.kw["bind"]
    event.listen(engine, "before_cursor_execute", listener)
    try:
        with TestClient(app) as client:
            params = {"folder": "ALL FOLDERS", "sort": "for_you", "limit": 4}
            assert client.get("/api/reels/feed", params=params).status_code == 200
    finally:
        event.remove(engine, "before_cursor_execute", listener)
    selects = " ".join(sql for sql in statements if sql.lstrip().upper().startswith("SELECT"))
    skipped = (
        "FROM actor_item_affinit", "FROM actor_creator_affinit", "FROM actor_tag_affinit",
        "FROM engagement_events", "FROM recommendation_dismissals", "FROM recommendation_impressions",
        "FROM follows",
    )
    assert [table for table in skipped if table in selects] == []


def test_inline_player_bootstraps_only_first_page_and_preserves_anonymous_cookie(app):
    seed_catalog(app, creators=5, posts_per_creator=4)
    with TestClient(app) as client:
        response = client.get(
            "/api/reels/player-inline",
            params={"folder": "ALL FOLDERS", "sort": "for_you"},
        )
        assert response.status_code == 200, response.text
        body = response.json()

        assert body["count"] == 12
        assert body["feed"]["has_more"] is True
        assert body["feed"]["next_cursor"]
        assert client.cookies.get("echo_anon")

        init_script = body["scripts"][-1]
        items_match = re.search(
            r"let videoData = (.*?);\n\s*const initialFeedState =",
            init_script,
            re.S,
        )
        state_match = re.search(
            r"const initialFeedState = (.*?);\n\s*const FeedState =",
            init_script,
            re.S,
        )
        assert items_match
        assert state_match
        bootstrap_items = json.loads(items_match.group(1))
        bootstrap_state = json.loads(state_match.group(1))
        assert len(bootstrap_items) == 12
        assert bootstrap_state["items"] == bootstrap_items
        assert bootstrap_state["next_cursor"] == body["feed"]["next_cursor"]
        assert bootstrap_state["feed_params"]["limit"] == 12

        with app.state.testing_session() as db:
            assert db.query(RecommendationRequest).count() == 1
            assert db.query(RecommendationImpression).count() == 12


def test_materialized_creator_page_reapplies_hard_exclusions(app):
    seed_catalog(app, creators=5, posts_per_creator=1)
    with TestClient(app) as client:
        first = client.get("/api/recommendations/creators", params={"limit": 2})
        assert first.status_code == 200, first.text
        cursor = first.json()["next_cursor"]
        assert cursor

        second = client.get(
            "/api/recommendations/creators",
            params={"limit": 2, "cursor": cursor},
        )
        assert second.status_code == 200, second.text
        target = second.json()["items"][0]

        dismissed = client.post(
            "/api/recommendations/feedback",
            json={
                "action": "dismiss_creator",
                "creator_id": target["creator"]["id"],
                "recommendation_impression_id": target["recommendation"]["impression_id"],
                "client_event_id": "dismiss-materialized-creator",
            },
        )
        assert dismissed.status_code == 200, dismissed.text

        retried = client.get(
            "/api/recommendations/creators",
            params={"limit": 2, "cursor": cursor},
        )
        assert retried.status_code == 200, retried.text
        assert target["creator"]["id"] not in {
            item["creator"]["id"] for item in retried.json()["items"]
        }


def _feed_ids(body: dict) -> list[str]:
    return [item["post_id"] for item in body["items"]]


def test_replayed_page_refills_after_an_item_turns_ineligible(app):
    """Asking for a page again after one of its reels was dismissed gives a full
    page (the gap filled with an undelivered reel), the same page on every later
    replay, and a feed that still pages to a clean end."""
    seed_catalog(app, creators=4, posts_per_creator=3)
    params = {"folder": "ALL FOLDERS", "sort": "for_you", "limit": 4}
    with TestClient(app) as client:
        first = client.get("/api/reels/feed", params=params).json()
        cursor = first["next_cursor"]
        second = client.get("/api/reels/feed", params={**params, "cursor": cursor}).json()
        assert len(second["items"]) == 4
        target = second["items"][1]
        dismissed = client.post(
            "/api/recommendations/feedback",
            json={
                "action": "not_interested",
                "post_id": target["post_id"],
                "recommendation_impression_id": target["recommendation"]["impression_id"],
                "client_event_id": "dismiss-on-a-materialized-page",
            },
        )
        assert dismissed.status_code == 200, dismissed.text

        replay = client.get("/api/reels/feed", params={**params, "cursor": cursor}).json()
        ids = _feed_ids(replay)
        assert len(ids) == 4
        assert target["post_id"] not in ids
        kept = [post_id for post_id in _feed_ids(second) if post_id != target["post_id"]]
        assert [post_id for post_id in ids if post_id in kept] == kept
        assert set(ids).isdisjoint(_feed_ids(first))
        assert replay["has_more"] is True and replay["next_cursor"]
        positions = [item["recommendation"]["position"] for item in replay["items"]]
        assert positions == [item["recommendation"]["position"] for item in second["items"]]

        again = client.get("/api/reels/feed", params={**params, "cursor": cursor}).json()
        assert _feed_ids(again) == ids

        seen = _feed_ids(first) + ids
        body = replay
        while body["has_more"]:
            body = client.get("/api/reels/feed", params={**params, "cursor": body["next_cursor"]}).json()
            assert body["items"], "has_more promised a page with items"
            seen.extend(_feed_ids(body))
    assert len(seen) == len(set(seen)) == 11
    assert body["next_cursor"] is None


def _reel_pages(db, actor, limit: int, cursor: str | None = None):
    from server.social.recommendations import get_reel_page

    return get_reel_page(
        db,
        actor=actor,
        surface="for_you",
        filters={"folder": "ALL FOLDERS", "limit": limit},
        cursor=cursor,
        limit=limit,
    )


def _dismiss(db, actor, post_ids) -> None:
    for post_id in post_ids:
        service.dismiss_recommendation(db, actor=actor, action="not_interested", post=db.get(Post, post_id))
    db.commit()


def test_replayed_last_page_stays_short_and_ends(app):
    from server.social.recommendations import actor_identity

    seed_catalog(app, creators=4, posts_per_creator=3)
    actor = actor_identity(None, "last-page-probe")
    with app.state.testing_session() as db:
        page = _reel_pages(db, actor, 5)
        cursors = []
        while page.has_more:
            cursors.append(page.next_cursor)
            page = _reel_pages(db, actor, 5, page.next_cursor)
        assert len(page.items) == 2 and page.next_cursor is None
        _dismiss(db, actor, [page.items[0].target_id])

        replay = _reel_pages(db, actor, 5, cursors[-1])
        assert [item.target_id for item in replay.items] == [page.items[1].target_id]
        assert replay.has_more is False and replay.next_cursor is None


def test_replay_has_more_turns_false_when_the_rest_is_ineligible(app):
    from server.social.recommendations import actor_identity

    posts = seed_catalog(app, creators=4, posts_per_creator=3)
    actor = actor_identity(None, "stale-has-more-probe")
    with app.state.testing_session() as db:
        first = _reel_pages(db, actor, 4)
        second = _reel_pages(db, actor, 4, first.next_cursor)
        assert second.has_more is True
        delivered = {item.target_id for item in [*first.items, *second.items]}
        _dismiss(db, actor, [post.id for post in posts if post.id not in delivered])

        replay = _reel_pages(db, actor, 4, first.next_cursor)
        assert [item.target_id for item in replay.items] == [item.target_id for item in second.items]
        assert replay.has_more is False and replay.next_cursor is None


def test_next_page_ranks_again_when_a_refill_took_one_of_its_reels(app):
    """A refill of an earlier page can commit a reel the next page was about to
    write; that page then has no request yet, so it is ranked again, not a 500."""
    from server.social.recommendations import actor_identity

    seed_catalog(app, creators=4, posts_per_creator=3)
    actor = actor_identity(None, "refill-vs-next-page-probe")
    real = service._materialize_reel_page
    calls = []

    def collides_once(db, **kwargs):
        calls.append(kwargs["page_index"])
        if len(calls) == 1:
            raise service.IntegrityError("INSERT", {}, Exception("uq_recommendation_impression_session_post"))
        return real(db, **kwargs)

    with app.state.testing_session() as db:
        first = _reel_pages(db, actor, 4)
        service._materialize_reel_page = collides_once
        try:
            second = _reel_pages(db, actor, 4, first.next_cursor)
        finally:
            service._materialize_reel_page = real
    assert calls == [1, 1]
    assert len(second.items) == 4

@BOTH_DIALECTS
def test_concurrent_replays_refill_a_page_once(app):
    from server.social.recommendations import actor_identity

    seed_catalog(app, creators=4, posts_per_creator=3)
    actor = actor_identity(None, "refill-race-probe")
    with app.state.testing_session() as db:
        first = _reel_pages(db, actor, 4)
        cursor = first.next_cursor
        second = _reel_pages(db, actor, 4, cursor)
        _dismiss(db, actor, [second.items[0].target_id, second.items[2].target_id])

    results, errors = [], []

    def worker():
        db = app.state.testing_session()
        try:
            page = _reel_pages(db, actor, 4, cursor)
            results.append(tuple(item.target_id for item in page.items))
        except Exception as exc:  # noqa: BLE001 — collected, asserted below
            errors.append(repr(exc))
        finally:
            db.close()

    threads = [threading.Thread(target=worker) for _ in range(5)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert not errors, errors
    assert len(results) == 5 and len(set(results)) == 1
    assert len(results[0]) == 4
    with app.state.testing_session() as db:
        # Two refill reels; the two dismissed rows keep their impressions.
        assert db.query(RecommendationImpression).count() == 10


@BOTH_DIALECTS
def test_concurrent_page_materialization_replays_winner(app):
    """Same unmaterialized cursor from N threads: all succeed, identical page."""
    from server.social.recommendations import actor_identity, get_reel_page

    seed_catalog(app, creators=3, posts_per_creator=3)
    with app.state.testing_session() as db:
        page0 = get_reel_page(
            db,
            actor=actor_identity(None, "race-probe"),
            surface="for_you",
            filters={"folder": "ALL FOLDERS", "limit": 3},
            cursor=None,
            limit=3,
        )
    cursor = page0.next_cursor
    assert cursor

    results, errors = [], []

    def worker():
        db = app.state.testing_session()
        try:
            page = get_reel_page(
                db,
                actor=actor_identity(None, "race-probe"),
                surface="for_you",
                filters={"folder": "ALL FOLDERS", "limit": 3},
                cursor=cursor,
                limit=3,
            )
            results.append(tuple(item.target_id for item in page.items))
        except Exception as exc:  # noqa: BLE001 — collected, asserted below
            errors.append(repr(exc))
        finally:
            db.close()

    threads = [threading.Thread(target=worker) for _ in range(5)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert not errors, errors
    assert len(results) == 5
    assert all(page_ids == results[0] for page_ids in results)


@BOTH_DIALECTS
def test_a_materialized_page_is_written_in_one_statement_per_table(app):
    """Request and impressions go in as one INSERT each, with no follow-up UPDATE
    (docs/perf-probes/2026-12-15-redesign.md, R3), and read back as before."""
    from server.social.recommendations import actor_identity, get_reel_page

    seed_catalog(app, creators=3, posts_per_creator=3)
    statements = []
    listener = lambda *args: statements.append(" ".join(args[2].split()).upper())
    engine = app.state.testing_session.kw["bind"]
    pages = []
    with app.state.testing_session() as db:
        cursor = None
        for _ in range(2):
            event.listen(engine, "before_cursor_execute", listener)
            try:
                page = get_reel_page(
                    db,
                    actor=actor_identity(None, "one-statement"),
                    surface="for_you",
                    filters={"folder": "ALL FOLDERS", "limit": 4},
                    cursor=cursor,
                    limit=4,
                )
            finally:
                event.remove(engine, "before_cursor_execute", listener)
            pages.append(page)
            cursor = page.next_cursor
            assert cursor
    writes = [sql for sql in statements if sql.startswith(("INSERT", "UPDATE", "DELETE"))]
    assert sum(sql.startswith("INSERT INTO RECOMMENDATION_IMPRESSIONS") for sql in writes) == 2
    assert sum(sql.startswith("INSERT INTO RECOMMENDATION_REQUESTS") for sql in writes) == 2
    assert not [sql for sql in writes if sql.startswith("UPDATE RECOMMENDATION_REQUESTS")]

    with app.state.testing_session() as db:
        for index, page in enumerate(pages):
            request = db.get(RecommendationRequest, page.request_id)
            assert (request.page_index, request.returned_count, request.requested_count) == (index, 4, 4)
            assert request.latency_ms >= 0 and request.diagnostics["has_more"] is True
            assert sum(request.diagnostics["source_counts"].values()) == 4
            for item in page.items:
                row = db.get(RecommendationImpression, item.impression_id)
                assert row is not None and row.request_id == page.request_id
                assert (row.post_id, row.position, row.reason_key) == (item.target_id, item.position, item.reason_key)
                assert row.session_id == page.session_id and row.delivered_at is not None
                assert row.first_visible_at is None and row.provenance == item.provenance
        assert [item.position for page in pages for item in page.items] == list(range(8))

    # The same cursor again replays the stored page.
    with app.state.testing_session() as db:
        again = get_reel_page(
            db,
            actor=actor_identity(None, "one-statement"),
            surface="for_you",
            filters={"folder": "ALL FOLDERS", "limit": 4},
            cursor=pages[0].next_cursor,
            limit=4,
        )
    assert again.request_id == pages[1].request_id
    assert [item.impression_id for item in again.items] == [item.impression_id for item in pages[1].items]


@BOTH_DIALECTS
def test_concurrent_affinity_upsert_dedupes(app):
    """Simultaneous view+like style writers create exactly one affinity row."""
    from server.social.models import ActorCreatorAffinity
    from server.social.recommendations.events import get_or_create

    # A real creator: PostgreSQL enforces the creator_id foreign key (SQLite does not).
    creator_id = seed_catalog(app, creators=2, posts_per_creator=1)[0].owner_id
    errors = []

    def worker():
        db = app.state.testing_session()
        try:
            row = get_or_create(
                db,
                ActorCreatorAffinity,
                ActorCreatorAffinity.actor_key == "u:race-affinity",
                ActorCreatorAffinity.creator_id == creator_id,
                actor_key="u:race-affinity",
                creator_id=creator_id,
            )
            row.score = float(row.score or 0.0) + 1.0
            db.commit()
        except Exception as exc:  # noqa: BLE001
            errors.append(repr(exc))
        finally:
            db.close()

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert not errors, errors
    with app.state.testing_session() as db:
        count = (
            db.query(ActorCreatorAffinity)
            .filter(
                ActorCreatorAffinity.actor_key == "u:race-affinity",
                ActorCreatorAffinity.creator_id == creator_id,
            )
            .count()
        )
        assert count == 1


def test_double_feedback_does_not_duplicate_dismissal(app):
    seed_catalog(app, creators=2, posts_per_creator=2)
    with TestClient(app) as client:
        feed = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 4},
        ).json()
        target = feed["items"][0]
        for index in range(2):
            response = client.post(
                "/api/recommendations/feedback",
                json={
                    "action": "not_interested",
                    "post_id": target["post_id"],
                    "recommendation_impression_id": target["recommendation"]["impression_id"],
                    "client_event_id": f"double-feedback-{index}",
                },
            )
            assert response.status_code == 200, response.text
        with app.state.testing_session() as db:
            count = (
                db.query(RecommendationDismissal)
                .filter(RecommendationDismissal.target_type == "post")
                .count()
            )
            assert count == 1


def test_recommendation_endpoints_are_rate_limited(app):
    seed_catalog(app)
    with TestClient(app) as client:
        last = None
        for _ in range(61):
            last = client.get("/api/reels/feed", params={"limit": 1})
        assert last.status_code == 429, last.text

        creators_last = None
        # Fresh client would share the same IP limiter; use creators budget
        # on the same client — 60 allowed, 61st rejected.
        for _ in range(61):
            creators_last = client.get("/api/recommendations/creators", params={"limit": 1})
        assert creators_last.status_code == 429, creators_last.text


def test_feedback_endpoint_is_rate_limited(app):
    posts = seed_catalog(app, creators=2, posts_per_creator=1)
    creator_id = posts[0].owner_id
    with TestClient(app) as client:
        last = None
        for index in range(31):
            last = client.post(
                "/api/recommendations/feedback",
                json={
                    "action": "dismiss_creator",
                    "creator_id": creator_id,
                    "client_event_id": f"rate-limit-feedback-{index}",
                },
            )
        assert last.status_code == 429, last.text


def test_stale_attribution_fails_open_on_like(app):
    posts = seed_catalog(app, creators=2, posts_per_creator=1)
    with TestClient(app) as client:
        viewer = register(client, "failopen_viewer")
        response = client.put(
            f"/api/posts/{posts[0].id}/like",
            headers={
                **csrf_headers(client),
                "x-recommendation-impression-id": "00000000-0000-0000-0000-000000000000",
            },
        )
        assert response.status_code == 200, response.text
        assert response.json()["liked"] is True
        with app.state.testing_session() as db:
            event = (
                db.query(EngagementEvent)
                .filter(
                    EngagementEvent.user_id == viewer["id"],
                    EngagementEvent.event_type == "like",
                    EngagementEvent.post_id == posts[0].id,
                )
                .one()
            )
            assert event.recommendation_impression_id is None


def test_limit_change_restarts_feed_instead_of_422(app):
    seed_catalog(app, creators=3, posts_per_creator=3)
    with TestClient(app) as client:
        first = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 4},
        )
        assert first.status_code == 200, first.text
        cursor = first.json()["next_cursor"]
        assert cursor
        changed = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 8, "cursor": cursor},
        )
        assert changed.status_code == 200, changed.text
        body = changed.json()
        assert body["restarted"] is True
        assert body["session_id"] != first.json()["session_id"]


def test_expired_sessions_and_dismissals_are_purged(app):
    from server.social.models import RecommendationDismissal, RecommendationSession
    from server.social.recommendations import actor_identity, get_reel_page

    posts = seed_catalog(app, creators=2, posts_per_creator=1)
    actor = actor_identity(None, "janitor-probe")
    with app.state.testing_session() as db:
        first = get_reel_page(
            db, actor=actor, surface="for_you",
            filters={"folder": "ALL FOLDERS", "limit": 2},
            cursor=None, limit=2,
        )
        assert first.items
        # Age a second session for the SAME actor so the next new session
        # (triggered by a filter change) purges it.
        stale = RecommendationSession(
            actor_key=actor.actor_key,
            surface="for_you",
            filter_hash="x",
            filters={},
            algorithm_version="reels-heuristic-v1",
            status="active",
            created_at=utcnow() - timedelta(hours=7),
            last_accessed_at=utcnow() - timedelta(hours=7),
            expires_at=utcnow() - timedelta(hours=1),
        )
        db.add(stale)
        db.flush()
        expired_dismissal = RecommendationDismissal(
            actor_key=actor.actor_key,
            target_type="post",
            post_id=posts[0].id,
            reason="not_interested",
            created_at=utcnow() - timedelta(days=100),
            expires_at=utcnow() - timedelta(days=10),
        )
        db.add(expired_dismissal)
        db.commit()
        stale_session_id = stale.id
    with app.state.testing_session() as db:
        # Different limit => different filter_hash => fresh session + purge.
        second = get_reel_page(
            db, actor=actor, surface="for_you",
            filters={"folder": "ALL FOLDERS", "limit": 3},
            cursor=None, limit=3,
        )
        assert second.items
    with app.state.testing_session() as db:
        assert db.get(RecommendationSession, stale_session_id) is None
        remaining = (
            db.query(RecommendationDismissal)
            .filter(RecommendationDismissal.actor_key == actor.actor_key)
            .count()
        )
        assert remaining == 0


def _expire_session(db, session_id: str, *, ago: timedelta) -> None:
    row = db.get(RecommendationSession, session_id)
    row.created_at = utcnow() - ago - timedelta(hours=6)
    row.last_accessed_at = row.created_at
    row.expires_at = utcnow() - ago


def _session_rows(db, session_id: str) -> tuple[bool, int, int]:
    return (
        db.get(RecommendationSession, session_id) is not None,
        db.query(RecommendationRequest).filter(RecommendationRequest.session_id == session_id).count(),
        db.query(RecommendationImpression).filter(RecommendationImpression.session_id == session_id).count(),
    )


@BOTH_DIALECTS
def test_sweep_purges_sessions_of_actors_who_never_return(app):
    from server.social.recommendations import actor_identity, get_reel_page

    seed_catalog(app, creators=2, posts_per_creator=2)
    filters = {"folder": "ALL FOLDERS", "limit": 2}
    session_ids = {}
    with app.state.testing_session() as db:
        for name in ("gone", "recent", "live"):
            page = get_reel_page(
                db, actor=actor_identity(None, f"sweep-{name}"), surface="for_you",
                filters=filters, cursor=None, limit=2,
            )
            assert page.items
            session_ids[name] = page.session_id
        gone = db.query(RecommendationImpression).filter(
            RecommendationImpression.session_id == session_ids["gone"]
        ).first()
        event = EngagementEvent(
            anonymous_id="sweep-gone",
            post_id=gone.post_id,
            recommendation_impression_id=gone.id,
            recommendation_request_id=gone.request_id,
            recommendation_session_id=gone.session_id,
            event_type="impression",
            source="recommendation",
        )
        db.add(event)
        # Past the grace window: nothing reads it any more.
        _expire_session(db, session_ids["gone"], ago=timedelta(hours=25))
        # Expired, but a late event from an open tab may still attribute to it.
        _expire_session(db, session_ids["recent"], ago=timedelta(hours=1))
        db.commit()
        event_id = event.id
        for name in ("gone", "recent", "live"):
            exists, requests, impressions = _session_rows(db, session_ids[name])
            assert exists and requests and impressions

    assert service.sweep_expired_sessions() == 1

    with app.state.testing_session() as db:
        assert _session_rows(db, session_ids["gone"]) == (False, 0, 0)
        for name in ("recent", "live"):
            exists, requests, impressions = _session_rows(db, session_ids[name])
            assert exists and requests and impressions
        # Engagement history is kept; the database nulls its links (SET NULL FKs).
        survivor = db.get(EngagementEvent, event_id)
        assert survivor is not None
        if db.bind.dialect.name == "postgresql":
            assert survivor.recommendation_impression_id is None
            assert survivor.recommendation_session_id is None


def test_sweep_deletes_in_bounded_batches(app):
    with app.state.testing_session() as db:
        for index in range(5):
            db.add(RecommendationSession(
                actor_key=f"anon:sweep-batch-{index}",
                surface="for_you",
                filter_hash="x",
                filters={},
                algorithm_version="reels-heuristic-v1",
                status="active",
                created_at=utcnow() - timedelta(days=3),
                last_accessed_at=utcnow() - timedelta(days=3),
                expires_at=utcnow() - timedelta(days=2, minutes=index),
            ))
        db.commit()

    assert service.sweep_expired_sessions(batch_size=2, max_batches=2) == 4
    with app.state.testing_session() as db:
        assert db.query(RecommendationSession).count() == 1
    assert service.sweep_expired_sessions(batch_size=2, max_batches=2) == 1
    assert service.sweep_expired_sessions(batch_size=2, max_batches=2) == 0


# --- player-inline wire format: CSS scoping and keyboard wiring ---------------------------------


def test_scope_css_passes_keyframes_through_and_scopes_the_rest():
    css = """
    html, body { margin:0 }
    .a, .b { color:red; }
    @keyframes slideUpTicker { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; } }
    @media (max-width:480px) { .a { color:blue; } }
    @keyframes commentPulse { from { box-shadow: 0 0 0 1px #f00; } to { box-shadow: 0 0 9px #f00; } }
    """
    out = reels._scope_css(css)
    assert "#sxReelsRoot .a, #sxReelsRoot .b { color:red; }" in out
    assert "@media (max-width:480px) { #sxReelsRoot .a { color:blue; } }" in out
    # keyframes survive verbatim and their from/to steps are never treated as selectors
    assert "@keyframes slideUpTicker { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; } }" in out
    assert "@keyframes commentPulse" in out
    assert not re.search(r"#sxReelsRoot (from|to)\b", out)
    assert "margin:0" not in out  # html/body rules are still dropped


def test_player_css_keeps_the_ticker_and_comment_animations():
    html = (reels.ASSETS_DIR / "reels.html").read_text(encoding="utf-8")
    scoped = reels._scope_css(re.search(r"<style>(.*?)</style>", html, re.S).group(1))
    for name in ("slideUpTicker", "commentPulse"):
        assert f"@keyframes {name}" in scoped
        assert f"animation: {name}" in scoped
    assert not re.search(r"#sxReelsRoot (from|to)\b", scoped)


def test_inline_player_attaches_the_keyboard_handler_instead_of_orphaning_it(app):
    seed_catalog(app, creators=2, posts_per_creator=2)
    with TestClient(app) as client:
        body = client.get("/api/reels/player-inline", params={"folder": "ALL FOLDERS"}).json()
    init_script = body["scripts"][-1]
    # regression: the listener used to be rewritten into a bare assignment that nothing attached
    assert "window.__sxReelsKeydown = (e) => {" not in init_script
    assert "window.addEventListener('keydown', onKeydown);" in init_script
    assert "window.__sxReelsKeydown = onKeydown;" in init_script
    # and SPA teardown still detaches it
    assert "window.removeEventListener('keydown', window.__sxReelsKeydown);" in init_script


def test_inline_player_starts_on_a_deep_linked_file_that_has_no_post(app, monkeypatch):
    seed_catalog(app, creators=1, posts_per_creator=1)
    postless = {
        "rel_path": "tests/postless.jpg",
        "path": "output/tests/postless.jpg",
        "filename": "postless.jpg",
        "folder": "tests",
        "mtime": 2000,
        "media_type": "image",
        "size_human": "1 KB",
    }
    app.state.scan_rows = [postless, *app.state.scan_rows]
    stub = reels._build_payload

    def payload(items, codec, tunnel="", viewer_id=None, db=None):
        posted = [item for item in items if item is not postless]
        result = stub(posted, codec, tunnel=tunnel, viewer_id=viewer_id, db=db)
        if any(item is postless for item in items):
            result.insert(0, {"post_id": None, "path": postless["rel_path"], "filename": postless["filename"]})
        return result

    monkeypatch.setattr(reels, "_build_payload", payload)
    with TestClient(app) as client:
        # The page found the file at index 1 of /api/reels and used to send that as `start`.
        body = client.get(
            "/api/reels/player-inline",
            params={"folder": "ALL FOLDERS", "play": postless["rel_path"], "start": 1},
        ).json()
    init_script = body["scripts"][-1]
    items = json.loads(re.search(r"let videoData = (.*?);\n\s*const initialFeedState =", init_script, re.S).group(1))
    start = int(re.search(r"loadVideo\((\d+)\);", init_script).group(1))
    assert items[start]["path"] == postless["rel_path"]


def test_inline_player_items_carry_probed_duration_and_resolution(app, monkeypatch):
    posts = seed_catalog(app, creators=2, posts_per_creator=2)
    with app.state.testing_session() as db:
        probed = db.get(Post, posts[0].id)
        probed.duration_ms, probed.width, probed.height = 14000, 1920, 1080
        db.commit()
    # Run the real payload builder (and reel_records) against the test database.
    monkeypatch.setattr(reels, "_build_payload", _REAL_BUILD_PAYLOAD)
    monkeypatch.setattr("server.social.database.SessionLocal", app.state.testing_session)
    with TestClient(app) as client:
        body = client.get("/api/reels/player-inline", params={"folder": "ALL FOLDERS"}).json()
    match = re.search(r"let videoData = (.*?);\n\s*const initialFeedState =", body["scripts"][-1], re.S)
    items = {item["post_id"]: item for item in json.loads(match.group(1))}
    probed_item = items[posts[0].id]
    assert (probed_item["duration_ms"], probed_item["width"], probed_item["height"]) == (14000, 1920, 1080)
    # an unprobed reel reports null rather than a made-up number
    other = items[posts[1].id]
    assert other["duration_ms"] is None and other["width"] is None and other["height"] is None
    # sanity: this really is the real builder (it carries the caption/tags the stub omits)
    assert "caption" in probed_item and "tags" in probed_item


def test_every_player_selector_is_scoped_to_the_embed_root():
    """The SPA embed must never restyle the host app: each selector from reels.html has to come out
    prefixed with #sxReelsRoot (the naive scoper silently mis-handles some constructs)."""
    html = (reels.ASSETS_DIR / "reels.html").read_text(encoding="utf-8")
    scoped = reels._scope_css(re.search(r"<style>(.*?)</style>", html, re.S).group(1))
    rules, depth, current = [], 0, ""
    for char in scoped:
        current += char
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                rules.append(current.strip())
                current = ""
    assert len(rules) > 200
    leaks = []
    for rule in rules:
        selector = rule.split("{", 1)[0].strip()
        if selector.startswith("@"):
            continue
        leaks += [part.strip() for part in selector.split(",") if not part.strip().startswith("#sxReelsRoot")]
    assert leaks == []
    # the docked-column rules in particular must have survived scoping
    assert "#sxReelsRoot #sxReelsHost.sx-reels-docked #commentsDrawer" in scoped
    assert "#sxReelsRoot .reels-side-inner" in scoped


def test_a_reel_opened_from_a_creator_plays_that_creator_first(app):
    posts = seed_catalog(app, creators=3, posts_per_creator=3)
    with app.state.testing_session() as db:
        creator = db.query(User).filter(User.username == "creator_1").one()
        own = [post.id for post in posts if post.owner_id == creator.id]
    # Newest first: own[1] is the middle reel of the creator's three.
    with TestClient(app) as client:
        body = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "newest", "author": "creator_1", "post": own[1], "limit": 12},
        ).json()
    ids = [item["post_id"] for item in body["items"]]
    assert ids[:3] == [own[1], own[2], own[0]]
    assert len(ids) == 9 and set(ids[3:]).isdisjoint(own)



def test_after_the_creator_the_reels_related_to_the_opened_one_come_next(app):
    posts = seed_catalog(app, creators=3, posts_per_creator=3)
    with app.state.testing_session() as db:
        creator = db.query(User).filter(User.username == "creator_1").one()
        own = [post.id for post in posts if post.owner_id == creator.id]
        # posts[7] is an older reel of another creator; it shares a tag with the opened reel.
        neon = Tag(name="neon", slug="neon")
        db.add(neon)
        db.flush()
        db.add_all([PostTag(post_id=post_id, tag_id=neon.id) for post_id in (own[1], posts[7].id)])
        db.commit()
    with TestClient(app) as client:
        body = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "newest", "author": "creator_1", "post": own[1], "limit": 12},
        ).json()
    ids = [item["post_id"] for item in body["items"]]
    assert ids[:3] == [own[1], own[2], own[0]]
    assert ids[3] == posts[7].id

def test_a_reel_opened_from_a_tag_plays_that_tag_first(app):
    posts = seed_catalog(app, creators=3, posts_per_creator=3)
    tagged = [posts[1].id, posts[4].id, posts[7].id, posts[8].id]
    with app.state.testing_session() as db:
        neon = Tag(name="neon", slug="neon")
        db.add(neon)
        db.flush()
        db.add_all([PostTag(post_id=post_id, tag_id=neon.id) for post_id in tagged])
        db.commit()
    with TestClient(app) as client:
        body = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "newest", "tag": "neon", "post": tagged[2], "limit": 12},
        ).json()
    ids = [item["post_id"] for item in body["items"]]
    assert ids[:4] == [tagged[2], tagged[3], tagged[0], tagged[1]]
    assert len(ids) == 9


def test_feed_scope_ids_plays_given_order_then_related(app):
    posts = seed_catalog(app, creators=4, posts_per_creator=3)
    scope = [posts[5].id, posts[9].id, posts[1].id, posts[11].id]
    params = {
        "folder": "ALL FOLDERS", "post": posts[5].id, "scope_ids": ",".join(scope), "limit": 6,
    }
    with TestClient(app) as client:
        first = client.get("/api/reels/feed", params=params)
        assert first.status_code == 200, first.text
        body = first.json()
        ids = [item["post_id"] for item in body["items"]]
        assert ids[:4] == scope
        assert set(ids[4:]).isdisjoint(scope)
        assert all(item["recommendation"]["impression_id"] for item in body["items"])
        seen = list(ids)
        while body["has_more"]:
            body = client.get("/api/reels/feed", params={**params, "cursor": body["next_cursor"]}).json()
            seen.extend(item["post_id"] for item in body["items"])
    assert len(seen) == len(set(seen)) == 12


def test_feed_scope_ids_drops_junk(app, monkeypatch):
    posts = seed_catalog(app, creators=4, posts_per_creator=3)
    hidden = posts[7]
    with app.state.testing_session() as db:
        db.get(Post, hidden.id).status = "draft"
        db.commit()
    monkeypatch.setattr(reels, "unavailable_media_paths_for_viewer", safety.unavailable_media_paths_for_viewer)
    junk = ["nope", hidden.id, posts[2].id, posts[2].id, ""] + [str(uuid.uuid4()) for _ in range(250)]
    with TestClient(app) as client:
        response = client.get(
            "/api/reels/feed",
            params={
                "folder": "ALL FOLDERS", "post": posts[4].id, "scope_ids": ",".join(junk), "limit": 12,
            },
        )
    assert response.status_code == 200, response.text
    ids = [item["post_id"] for item in response.json()["items"]]
    assert ids[:2] == [posts[4].id, posts[2].id]
    assert hidden.id not in ids


def test_a_reel_opened_without_a_scope_still_gets_related_reels(app):
    posts = seed_catalog(app, creators=2, posts_per_creator=2)
    with TestClient(app) as client:
        body = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "newest", "post": posts[2].id, "limit": 12},
        ).json()
    ids = [item["post_id"] for item in body["items"]]
    assert ids[0] == posts[2].id and len(ids) == 4


def test_dm_share_records_share_sent_and_moves_affinity(app, monkeypatch):
    from server.routers import messages

    monkeypatch.setenv("SX_MESSAGE_ENCRYPTION_KEY", "test-only-message-key-with-at-least-32-chars")
    app.include_router(messages.router)
    post = seed_catalog(app, creators=1, posts_per_creator=1)[0]
    with TestClient(app) as sender_client, TestClient(app) as recipient_client:
        sender = register(sender_client, "dm_sender")
        recipient = register(recipient_client, "dm_recipient")
        shared = sender_client.post(
            "/api/messages/share-content",
            headers=csrf_headers(sender_client),
            json={
                "kind": "reel",
                "target_id": post.id,
                "usernames": [recipient["username"]],
                "note": "",
                "client_id": "dm-share-t1",
            },
        )
        assert shared.status_code == 200, shared.text
        assert shared.json()["succeeded"] == 1

    actor_key = f"u:{sender['id']}"
    with app.state.testing_session() as db:
        events = db.query(EngagementEvent).filter(EngagementEvent.post_id == post.id).all()
        assert [event.event_type for event in events] == ["share_sent"]
        assert events[0].source == "messages"
        item = db.query(ActorItemAffinity).filter_by(actor_key=actor_key, post_id=post.id).one()
        creator = db.query(ActorCreatorAffinity).filter_by(
            actor_key=actor_key, creator_id=post.owner_id
        ).one()
        assert item.score > 0
        assert creator.score > 0


def test_replay_event_counts_once_per_impression(app):
    seed_catalog(app, creators=3, posts_per_creator=2)
    with TestClient(app) as client:
        viewer = register(client, "replay_viewer")
        feed = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 4},
        ).json()
        item = feed["items"][0]
        actor_key = f"u:{viewer['id']}"

        def score() -> float:
            with app.state.testing_session() as db:
                row = db.query(ActorItemAffinity).filter_by(
                    actor_key=actor_key, post_id=item["post_id"]
                ).first()
                return row.score if row else 0.0

        before = score()
        scores = []
        for index in range(2):
            response = client.post(
                "/api/events",
                headers=csrf_headers(client),
                json={
                    "event_type": "replay",
                    "post_id": item["post_id"],
                    "source": "reels",
                    "client_event_id": f"replay-{index}",
                    "recommendation_impression_id": item["recommendation"]["impression_id"],
                },
            )
            assert 200 <= response.status_code < 300, response.text
            scores.append(score())
        assert scores[0] > before
        assert scores[1] == scores[0]


def test_session_context_counts_unattributed_likes(app):
    posts = seed_catalog(app, creators=4, posts_per_creator=3)
    with TestClient(app) as client:
        viewer = register(client, "unattributed_viewer")
        feed = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 2},
        )
        assert feed.status_code == 200, feed.text
        session_id = feed.json()["session_id"]
        with app.state.testing_session() as db:
            owners = {
                row.username: row.id
                for row in db.query(User).filter(User.username.in_(["creator_2", "creator_3"]))
            }
        target = next(post for post in posts if post.owner_id == owners["creator_3"])
        other = next(post for post in posts if post.owner_id == owners["creator_2"])
        liked = client.put(f"/api/posts/{target.id}/like", headers=csrf_headers(client))
        assert liked.status_code == 200, liked.text

        actor = service.actor_identity(viewer["id"], None)

        def context():
            with app.state.testing_session() as db:
                session = db.get(RecommendationSession, session_id)
                return service._pipeline_context(
                    db,
                    actor=actor,
                    session=session,
                    surface=session.surface,
                    seed_post_id=None,
                    allowed_post_ids=None,
                    manual_order=None,
                )

        # Session affinity uses the same event weights as the stored affinity (a like is 3).
        assert context().session_creator_affinity[owners["creator_3"]] == 3.0

        with app.state.testing_session() as db:
            other_session = service._new_session(
                db,
                actor=actor,
                surface="for_you",
                seed_post_id=None,
                filters={"other": True},
                algorithm_version="test",
            )
            db.add(
                EngagementEvent(
                    event_type="like",
                    user_id=viewer["id"],
                    post_id=other.id,
                    recommendation_session_id=other_session.id,
                    source="reels",
                    client_event_id="other-session-like",
                )
            )
            db.commit()
        assert owners["creator_2"] not in context().session_creator_affinity


def test_catalog_base_carries_text_and_location(app):
    posts = seed_catalog(app, creators=1, posts_per_creator=2)
    with app.state.testing_session() as db:
        first = db.get(Post, posts[0].id)
        first.title = "Sunset ride"
        first.caption = "#motorbike over Hanoi"
        # Hanoi is not in CITY_COORDS, so the reel carries its own lat/lon.
        first.location = {"city": "Hanoi", "country": "Vietnam", "lat": 21.0285, "lon": 105.8542}
        db.commit()
        service._catalog_base_cache["entry"] = (None, ())
        items = {item.post_id: item for item in service._catalog_base(db)}
    item = items[posts[0].id]
    assert {"sunset", "ride", "motorbike", "hanoi"} <= set(item.text_tokens)
    assert item.location.slug == "hanoi--vietnam"
    assert item.location.coords == (21.0285, 105.8542)
    assert items[posts[1].id].location is None


def test_text_related_works_on_page_two_when_seed_was_delivered(app):
    posts = seed_catalog(app, creators=3, posts_per_creator=3)
    captions = [
        "saigon night market neon", "night market neon lights", "night market food stalls",
        "mountain hiking sunrise", "coffee brewing morning", "guitar practice session",
        "beach volleyball summer", "city skyline timelapse", "forest waterfall drone",
    ]
    with app.state.testing_session() as db:
        for post, caption in zip(posts, captions):
            db.get(Post, post.id).caption = caption
            db.get(Post, post.id).title = ""
        db.commit()
        service._catalog_base_cache["entry"] = (None, ())
    seed = posts[0]
    with TestClient(app) as client:
        viewer = register(client, "text_viewer")
        params = {"folder": "ALL FOLDERS", "sort": "newest", "post": seed.id, "limit": 2}
        first = client.get("/api/reels/feed", params=params)
        assert first.status_code == 200, first.text
        body = first.json()
        assert body["items"][0]["post_id"] == seed.id and body["next_cursor"]
        second = client.get("/api/reels/feed", params={**params, "cursor": body["next_cursor"]})
        assert second.status_code == 200, second.text
        actor = service.actor_identity(viewer["id"], None)
        with app.state.testing_session() as db:
            session = db.get(RecommendationSession, body["session_id"])
            context = service._pipeline_context(
                db,
                actor=actor,
                session=session,
                surface="related",
                seed_post_id=seed.id,
                allowed_post_ids=None,
                manual_order=None,
            )
    assert seed.id not in context.items
    assert [item.post_id for item, _ in context.seed_items] == [seed.id]
    # Scored against the whole catalog, whichever reels page 0 happened to deliver.
    with app.state.testing_session() as db:
        full = text_scores(list(context.seed_items), service._catalog_index(db), service._catalog_idf(db)[0])
    assert seed.id not in full
    for post in posts[1:3]:
        assert full[post.id][1] == (seed.id,) and full[post.id][0] > 0
    assert posts[3].id not in full
    # The pipeline's own scores are that same result restricted to undelivered reels.
    assert context.text_scores == {k: v for k, v in full.items() if k in context.items}
    hits = {post_id: hit for post_id, hit in TextRelatedSource().generate(context)}
    assert set(hits) == set(context.text_scores) & set(context.items)
    assert all(hit.source == "text_related" and hit.seed_post_ids == (seed.id,) for hit in hits.values())


def _seed_creator_heavy_catalog(app, extra=5, creators=4):
    """Creator X (creator_0) with 7 reels, three other creators with 2 reels each."""
    posts = seed_catalog(app, creators=creators, posts_per_creator=2)
    with app.state.testing_session() as db:
        creator = db.query(User).filter(User.username == "creator_0").one()
        tag = db.query(Tag).filter(Tag.slug == "cinematic").one()
        extra_ids = []
        for number in range(100, 100 + extra):
            path = f"tests/reel-{number}.jpg"
            post = Post(
                owner_id=creator.id,
                media_path=path,
                media_type="image",
                title=f"Reel {number}",
                caption="cinematic test",
                location={},
                source="upload",
                status="published",
                created_at=utcnow() - timedelta(minutes=number),
                view_count=number,
                like_count=1,
            )
            db.add(post)
            db.flush()
            db.add(PostTag(post_id=post.id, tag_id=tag.id))
            extra_ids.append(post.id)
            app.state.scan_rows.append(
                {
                    "rel_path": path,
                    "path": f"output/{path}",
                    "filename": f"reel-{number}.jpg",
                    "folder": "tests",
                    "mtime": 1000 - number,
                    "media_type": "image",
                    "size_human": "1 KB",
                }
            )
        db.commit()
        owner_of = {post.id: post.owner_id for post in db.query(Post).all()}
    newest = max(
        (post for post in posts if post.owner_id == creator.id), key=lambda post: post.created_at
    )
    return creator.id, newest.id, owner_of


def test_related_page_spreads_creator_other_reels(app):
    creator_id, seed_id, owner_of = _seed_creator_heavy_catalog(app)
    with TestClient(app) as client:
        viewer = register(client, "spread_viewer")
        with app.state.testing_session() as db:
            db.add(
                ActorCreatorAffinity(
                    actor_key=f"u:{viewer['id']}",
                    user_id=viewer["id"],
                    creator_id=creator_id,
                    score=60.0,
                )
            )
            db.commit()
        related = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "newest", "post": seed_id, "limit": 8},
        )
        assert related.status_code == 200, related.text
        body = related.json()
        ids = [item["post_id"] for item in body["items"]]
        assert ids[0] == seed_id
        owners = [owner_of[post_id] for post_id in ids]
        x_count = owners.count(creator_id)
        assert x_count > 3, owners
        assert any(owner != creator_id for owner in owners)
        back_to_back = sum(1 for a, b in zip(owners, owners[1:]) if a == b == creator_id)
        assert back_to_back < x_count - 1, owners
        with app.state.testing_session() as db:
            impressions = (
                db.query(RecommendationImpression)
                .filter(RecommendationImpression.session_id == body["session_id"])
                .all()
            )
        assert any(
            owner_of[row.post_id] == creator_id
            and any(source["name"] == "creator_other_reels" for source in row.provenance["sources"])
            for row in impressions
            if row.post_id != seed_id
        )
        # Guard: with no seed, for_you penalties keep each creator to 3 or fewer here.
        feed = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 8},
        )
        assert feed.status_code == 200, feed.text
        feed_owners = [owner_of[item["post_id"]] for item in feed.json()["items"]]
        assert max(feed_owners.count(owner) for owner in set(feed_owners)) <= 3, feed_owners


def test_algorithm_version_bump_restarts_session(app):
    seed_catalog(app)
    with TestClient(app) as client:
        first = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 4},
        )
        assert first.status_code == 200, first.text
        first_body = first.json()
        with app.state.testing_session() as db:
            db.get(RecommendationSession, first_body["session_id"]).algorithm_version = "reels-heuristic-v1"
            db.commit()
        second = client.get(
            "/api/reels/feed",
            params={
                "folder": "ALL FOLDERS",
                "sort": "for_you",
                "limit": 4,
                "cursor": first_body["next_cursor"],
            },
        )
        assert second.status_code == 200, second.text
        assert second.json()["restarted"] is True
        with app.state.testing_session() as db:
            replacement = db.get(RecommendationSession, second.json()["session_id"])
            assert replacement.restart_reason == "algorithm_version_changed"


def test_related_later_pages_keep_seed_creator_uncapped(app):
    creator_id, seed_id, owner_of = _seed_creator_heavy_catalog(app, extra=16, creators=9)
    with TestClient(app) as client:
        viewer = register(client, "later_viewer")
        with app.state.testing_session() as db:
            for post in db.query(Post).filter(Post.owner_id == creator_id):
                post.like_count, post.view_count = 5000, 50000
            service._catalog_base_cache["entry"] = (None, ())
            db.add(
                ActorCreatorAffinity(
                    actor_key=f"u:{viewer['id']}",
                    user_id=viewer["id"],
                    creator_id=creator_id,
                    score=60.0,
                )
            )
            db.commit()
        params = {"folder": "ALL FOLDERS", "sort": "newest", "post": seed_id, "limit": 8}
        first = client.get("/api/reels/feed", params=params)
        assert first.status_code == 200, first.text
        second = client.get("/api/reels/feed", params={**params, "cursor": first.json()["next_cursor"]})
        assert second.status_code == 200, second.text
        owners = [owner_of[item["post_id"]] for item in second.json()["items"]]
        assert second.json()["items"] and owners.count(creator_id) > 3, ["X" if o == creator_id else "o" for o in owners]
        feed = client.get(
            "/api/reels/feed", params={"folder": "ALL FOLDERS", "sort": "for_you", "limit": 8}
        )
        feed_owners = [owner_of[item["post_id"]] for item in feed.json()["items"]]
        assert max(feed_owners.count(owner) for owner in set(feed_owners)) <= 3, feed_owners


def test_catalog_extras_survive_cap_and_replay(app, monkeypatch):
    from server.social.recommendations import actor_identity, get_reel_page

    posts = seed_catalog(app, creators=2, posts_per_creator=3)
    oldest_id = min(posts, key=lambda post: post.created_at).id
    with app.state.testing_session() as db:
        oldest = db.get(Post, oldest_id)
        oldest.view_count = oldest.like_count = 0  # seeded engagement grows with age; make it weakest
        db.commit()
    monkeypatch.setattr(service, "MAX_CATALOG_SIZE", 3)
    service._catalog_base_cache["entry"] = (None, ())
    actor = actor_identity(None, "extras-probe")
    kwargs = dict(actor=actor, allowed_post_ids=None, excluded_post_ids=set(), surface="for_you")
    with app.state.testing_session() as db:
        capped = service._catalog(db, **kwargs)
        assert len(capped) == 3 and oldest_id not in capped
        with_extra = service._catalog(db, **kwargs, extra_post_ids=frozenset({oldest_id}))
        assert set(with_extra) == set(capped) | {oldest_id}
        assert len(service._catalog(db, **kwargs, capped=False)) == 6

        filters = {"folder": "ALL FOLDERS", "limit": 1}
        recorded, cursor, page_cursor = [], None, None
        while True:
            page = get_reel_page(
                db, actor=actor, surface="for_you", filters=filters, cursor=cursor,
                limit=1, extra_post_ids=frozenset({oldest_id}),
            )
            recorded.append((page_cursor, tuple(item.target_id for item in page.items)))
            if not page.has_more:
                break
            page_cursor = cursor = page.next_cursor
        extra_page = next(i for i, (_, ids) in enumerate(recorded) if oldest_id in ids)
        assert extra_page > 0

        for page_cursor, ids in recorded[1:]:
            replay = get_reel_page(
                db, actor=actor, surface="for_you", filters=filters, cursor=page_cursor, limit=1
            )
            assert tuple(item.target_id for item in replay.items) == ids


def test_tag_feed_keeps_set_and_orders_by_affinity(app, monkeypatch):
    posts = seed_catalog(app, creators=4, posts_per_creator=3)
    tagged_ids = {post.id for post in posts}
    oldest_owner = min(posts, key=lambda post: post.created_at).owner_id
    with app.state.testing_session() as db:
        for number in (12, 13):
            path = f"tests/reel-{number}.jpg"
            db.add(
                Post(
                    owner_id=oldest_owner,
                    media_path=path,
                    media_type="image",
                    title=f"Reel {number}",
                    caption="plain",
                    location={},
                    source="upload",
                    status="published",
                    created_at=utcnow() - timedelta(minutes=number),
                )
            )
            app.state.scan_rows.append(
                {
                    "rel_path": path,
                    "path": f"output/{path}",
                    "filename": f"reel-{number}.jpg",
                    "folder": "tests",
                    "mtime": 1000 - number,
                    "media_type": "image",
                    "size_human": "1 KB",
                }
            )
        db.commit()
    monkeypatch.setattr(service, "MAX_CATALOG_SIZE", 3)
    service._catalog_base_cache["entry"] = (None, ())
    with TestClient(app) as client:
        viewer = register(client, "tag_feed_viewer")
        with app.state.testing_session() as db:
            db.add(
                ActorCreatorAffinity(
                    actor_key=f"u:{viewer['id']}",
                    user_id=viewer["id"],
                    creator_id=oldest_owner,
                    score=30.0,
                )
            )
            db.commit()
        params = {"folder": "ALL FOLDERS", "tag": "cinematic", "sort": "for_you", "limit": 4}
        pages, cursor = [], None
        while True:
            page_params = dict(params, **({"cursor": cursor} if cursor else {}))
            response = client.get("/api/reels/feed", params=page_params)
            assert response.status_code == 200, response.text
            body = response.json()
            pages.append(body)
            cursor = body["next_cursor"]
            if not cursor:
                break
        ids = [item["post_id"] for body in pages for item in body["items"]]
        assert len(ids) == len(set(ids)) == 12
        assert set(ids) == tagged_ids
        assert pages[0]["items"][0]["creator"]["id"] == oldest_owner
        with app.state.testing_session() as db:
            rows = db.query(RecommendationImpression).all()
        names = {source["name"] for row in rows for source in row.provenance["sources"]}
        assert names.isdisjoint({"fresh_exploration", "global_quality_trending"}), names


def test_author_feed_keeps_newest_order(app):
    posts = seed_catalog(app, creators=4, posts_per_creator=3)
    with app.state.testing_session() as db:
        owner = db.get(User, next(p.owner_id for p in posts if p.title in {"Reel 3", "Reel 4", "Reel 5"}))
        username = owner.username
    expected = [p.id for p in sorted(posts, key=lambda p: p.created_at, reverse=True) if p.owner_id == owner.id]
    assert len(expected) == 3
    with TestClient(app) as client:
        response = client.get(
            "/api/reels/feed",
            params={"folder": "ALL FOLDERS", "author": username, "sort": "for_you", "limit": 12},
        )
        assert response.status_code == 200, response.text
        assert [item["post_id"] for item in response.json()["items"]] == expected


def _seed_following(app, viewer_id, reels, affinity):
    """reels: {key: (creator_key, age)}; affinity: {creator_key: score}. Viewer follows every creator."""
    scan_rows = []
    post_ids, creator_ids = {}, {}
    with app.state.testing_session() as db:
        for key, (creator_key, age) in reels.items():
            if creator_key not in creator_ids:
                creator = User(
                    username=f"fol_{creator_key}",
                    username_norm=f"fol_{creator_key}",
                    display_name=creator_key,
                    account_type="real",
                    status="active",
                )
                db.add(creator)
                db.flush()
                db.add(Follow(follower_id=viewer_id, followee_id=creator.id))
                creator_ids[creator_key] = creator.id
            path = f"tests/fol-{key}.jpg"
            post = Post(
                owner_id=creator_ids[creator_key],
                media_path=path,
                media_type="image",
                title=f"Reel {key}",
                caption="following test",
                location={},
                source="upload",
                status="published",
                created_at=utcnow() - age,
            )
            db.add(post)
            db.flush()
            post_ids[key] = post.id
            scan_rows.append(
                {
                    "rel_path": path,
                    "path": f"output/{path}",
                    "filename": f"fol-{key}.jpg",
                    "folder": "tests",
                    "mtime": 1000 - len(scan_rows),
                    "media_type": "image",
                    "size_human": "1 KB",
                }
            )
        for creator_key, score in affinity.items():
            db.add(
                ActorCreatorAffinity(
                    actor_key=f"u:{viewer_id}",
                    user_id=viewer_id,
                    creator_id=creator_ids[creator_key],
                    score=score,
                )
            )
        db.commit()
    app.state.scan_rows = scan_rows
    service._catalog_base_cache["entry"] = (None, ())
    return post_ids


def _following_ids(client, limit):
    ids, cursor = [], None
    while True:
        params = {"folder": "ALL FOLDERS", "feed": "following", "limit": limit}
        if cursor:
            params["cursor"] = cursor
        response = client.get("/api/reels/feed", params=params)
        assert response.status_code == 200, response.text
        body = response.json()
        ids += [item["post_id"] for item in body["items"]]
        cursor = body["next_cursor"]
        if not cursor:
            return ids


def test_following_blends_recency_and_affinity(app):
    with TestClient(app) as client:
        viewer = register(client, "blend_viewer")
        posts = _seed_following(
            app,
            viewer["id"],
            {
                "A": ("a", timedelta(days=3)),
                "B": ("b", timedelta(hours=1)),
                "C": ("c", timedelta(hours=2)),
                "D": ("d", timedelta(hours=10)),
                "Dw": ("d", timedelta(minutes=30)),
            },
            {"a": 60.0, "c": 12.0, "d": 12.0},
        )
        with app.state.testing_session() as db:
            db.add(
                EngagementEvent(
                    user_id=viewer["id"],
                    post_id=posts["Dw"],
                    event_type="complete",
                    source="test",
                    created_at=utcnow() - timedelta(days=1),
                )
            )
            db.commit()
        ids = _following_ids(client, 2)
        assert sorted(ids) == sorted(posts.values())
        assert ids.index(posts["A"]) < ids.index(posts["B"]), ids
        assert ids.index(posts["C"]) < ids.index(posts["D"]), ids
        assert ids[-1] == posts["Dw"], ids


def test_following_new_reel_not_buried_by_diversity(app):
    with TestClient(app) as client:
        viewer = register(client, "diversity_viewer")
        posts = _seed_following(
            app,
            viewer["id"],
            {
                "A1": ("a", timedelta(hours=1)),
                "A2": ("a", timedelta(hours=2)),
                "B": ("b", timedelta(days=5)),
                "C": ("c", timedelta(days=6)),
            },
            {"a": 10.0, "b": 10.0, "c": 10.0},
        )
        ids = _following_ids(client, 4)
        assert sorted(ids) == sorted(posts.values())
        assert ids[0] == posts["A1"], ids
        assert ids.index(posts["A2"]) < ids.index(posts["C"]), ids


def _add_posts(app, specs):
    """specs: (owner_id, age_days, like_count, view_count) newest-first not required; returns ids in spec order."""
    ids = []
    with app.state.testing_session() as db:
        for number, (owner_id, age_days, likes, views) in enumerate(specs):
            post = Post(
                owner_id=owner_id,
                media_path=f"tests/age-{number}.jpg",
                media_type="image",
                title=f"Age {number}",
                caption="plain",
                location={},
                source="upload",
                status="published",
                created_at=utcnow() - timedelta(days=age_days, minutes=number),
                view_count=views,
                like_count=likes,
            )
            db.add(post)
            db.flush()
            ids.append(post.id)
        db.commit()
    return ids


def _add_creators(app, count):
    ids = []
    with app.state.testing_session() as db:
        for index in range(count):
            creator = User(
                username=f"age_creator_{index}",
                username_norm=f"age_creator_{index}",
                display_name=f"Age Creator {index}",
                account_type="real",
                status="active",
            )
            db.add(creator)
            db.flush()
            ids.append(creator.id)
        db.commit()
    return ids


def test_old_banger_enters_pool_and_can_win(app, monkeypatch):
    from server.social.recommendations import actor_identity, get_reel_page

    owner = _add_creators(app, 1)[0]
    specs = [(owner, 0, 0, 0)] * 10 + [(owner, 730, 300, 5000)]
    ids = _add_posts(app, specs)
    banger = ids[-1]
    with app.state.testing_session() as db:
        db.add(
            PostRecommendationStats(
                post_id=banger, impressions=1000, qualified_views=800, completions=600, likes=300, saves=50
            )
        )
        db.commit()
    monkeypatch.setattr(service, "MAX_CATALOG_SIZE", 4)
    service._catalog_base_cache["entry"] = (None, ())
    actor = actor_identity(None, "banger-probe")
    with app.state.testing_session() as db:
        assert banger in {item.post_id for item in service._catalog_pool_order(db)[:4]}
        catalog = service._catalog(
            db, actor=actor, allowed_post_ids=None, excluded_post_ids=set(), surface="for_you"
        )
        assert banger in catalog
        page = get_reel_page(
            db, actor=actor, surface="for_you", filters={"folder": "ALL FOLDERS", "limit": 4}, cursor=None, limit=4
        )
        assert banger in {item.target_id for item in page.items}


def test_long_tail_post_can_be_recommended(app, monkeypatch):
    from server.social.recommendations import actor_identity, get_reel_page

    a, b, z = _add_creators(app, 3)
    # Newest first by index; the three oldest belong to Z.
    owners = [a, b] * 6 + [z] * 3
    ids = _add_posts(app, [(owner, 0, 0, 0) for owner in owners])
    oldest = ids[-1]
    monkeypatch.setattr(service, "MAX_CATALOG_SIZE", 10)
    service._catalog_base_cache["entry"] = (None, ())
    actor = actor_identity(None, "long-tail-probe")
    with app.state.testing_session() as db:
        db.add(
            ActorCreatorAffinity(
                actor_key=actor.actor_key, anonymous_id="long-tail-probe", creator_id=z, score=40.0
            )
        )
        db.commit()
        assert oldest not in {item.post_id for item in service._catalog_pool_order(db)[:10]}
        context = service._pipeline_context(
            db, actor=actor, session=None, surface="for_you", seed_post_id=None,
            allowed_post_ids=None, manual_order=None,
        )
        assert oldest in context.items
        page = get_reel_page(
            db, actor=actor, surface="for_you", filters={"folder": "ALL FOLDERS", "limit": 15}, cursor=None, limit=15
        )
        assert oldest in {item.target_id for item in page.items}

        monkeypatch.setattr(service, "LONG_TAIL_MAX", 2)
        outside = service._catalog_pool_order(db)[10:]
        assert len(service._long_tail_ids(db, actor=actor, outside=outside, seed_ids=[])) == 2


def test_grid_for_you_puts_affine_creator_first(app):
    posts = seed_catalog(app, creators=4, posts_per_creator=3)
    first_creator = next(post.owner_id for post in posts if post.media_path == "tests/reel-11.jpg")  # oldest creator
    with TestClient(app) as client:
        viewer = register(client, "grid_viewer")
        with app.state.testing_session() as db:
            db.add(
                ActorCreatorAffinity(
                    actor_key=f"u:{viewer['id']}", user_id=viewer["id"], creator_id=first_creator, score=40.0
                )
            )
            db.commit()
        for extra in ({}, {"search": "cinematic"}):
            response = client.get("/api/reels", params={"sort": "for_you", "limit": 24, **extra})
            assert response.status_code == 200, response.text
            items = response.json()["videos"]
            assert len(items) == 12
            assert [item["creator"]["id"] for item in items[:3]] == [first_creator] * 3
        seen, cursor = [], None
        while True:
            params = {"sort": "for_you", "limit": 5, **({"cursor": cursor} if cursor else {})}
            body = client.get("/api/reels", params=params).json()
            seen += [item["post_id"] for item in body["videos"]]
            cursor = body["next_cursor"]
            if not cursor:
                break
        assert len(seen) == len(set(seen)) == 12
        assert {post.id for post in posts} == set(seen)


def test_anonymous_grid_keys_cannot_evict_signed_in_entries(app, monkeypatch):
    from server.social.recommendations import config

    monkeypatch.setattr(service, "rank_pool", lambda *a, **k: ([], frozenset()))
    signed_in = service.ActorIdentity(actor_key="u:someone", user_id="someone", anonymous_id=None)
    anonymous = service.ActorIdentity(actor_key="grid:anonymous", user_id=None, anonymous_id=None)
    with app.state.testing_session() as db:
        service.rank_grid(db, actor=signed_in, allowed_post_ids=set(), filters_key="f", seed=1)
        for seed in range(config.GRID_CACHE_ANON_MAX + 10):
            service.rank_grid(db, actor=anonymous, allowed_post_ids=set(), filters_key="f", seed=seed)
    assert ("u:someone", "f", 1) in service._grid_cache
    anon_keys = [k for k in service._grid_cache if k[0] == "grid:anonymous"]
    assert len(anon_keys) == config.GRID_CACHE_ANON_MAX


def _forget_grid_like_another_process():
    """What a second process does not have: the ranked order and the shared stats."""
    service._grid_cache.clear()
    service._post_stats_cache["entry"] = (0.0, {})
    service._recent_stats_cache["entry"] = (None, 0.0, {})
    service._catalog_base_cache["entry"] = (None, ())


def _upend_ranking(app, posts):
    """Make the reels ranked last the best ones, so a fresh ranking gives another order."""
    with app.state.testing_session() as db:
        for index, post in enumerate(posts):
            db.merge(PostRecommendationStats(
                post_id=post.id, impressions=1000, qualified_views=index * 40, completions=index * 40, likes=index * 40,
            ))
        db.commit()


def test_a_grid_cursor_gives_the_same_order_in_a_process_that_never_ranked_it(app):
    # Production answers /api/reels from one writer and three reader workers. The next page
    # comes from another of them, which ranks on newer stats.
    posts = seed_catalog(app, creators=6, posts_per_creator=6)
    params = {"sort": "for_you", "limit": 7}
    with TestClient(app) as client:
        expected = [row["post_id"] for row in client.get("/api/reels", params={**params, "limit": 100}).json()["videos"]]
        body = client.get("/api/reels", params=params).json()
        seen = [row["post_id"] for row in body["videos"]]
        _upend_ranking(app, posts)
        _forget_grid_like_another_process()
        fresh = [row["post_id"] for row in client.get("/api/reels", params={**params, "limit": 100}).json()["videos"]]
        assert fresh != expected, "the ranking inputs must really have moved"
        while body["next_cursor"]:
            _forget_grid_like_another_process()
            body = client.get("/api/reels", params={**params, "cursor": body["next_cursor"]}).json()
            seen += [row["post_id"] for row in body["videos"]]
    assert seen == expected


def test_a_grid_cursor_needs_no_ranking_and_never_expires(app, monkeypatch):
    seed_catalog(app, creators=4, posts_per_creator=3)
    params = {"sort": "for_you", "limit": 5}
    with TestClient(app) as client:
        cursor = client.get("/api/reels", params=params).json()["next_cursor"]
        _forget_grid_like_another_process()
        monkeypatch.setattr(reels, "rank_grid", lambda *a, **k: pytest.fail("a later page ranked again"))
        real = reels.time.time
        monkeypatch.setattr(reels.time, "time", lambda: real() + 7 * 86400)
        page = client.get("/api/reels", params={**params, "cursor": cursor})
        assert page.status_code == 200, page.text
        assert len(page.json()["videos"]) == 5


def test_a_grid_cursor_without_its_order_is_refused(app):
    # Cursors handed out before the order moved into them, and mangled ones.
    seed_catalog(app, creators=4, posts_per_creator=3)
    params = {"sort": "for_you", "limit": 5}
    with TestClient(app) as client:
        cursor = client.get("/api/reels", params=params).json()["next_cursor"]
        head, order = cursor.split(".")
        for bad in (head, head + ".", head + ".A", head + "." + "A" * 5000, head + ".????", head + "." + order + ".x"):
            response = client.get("/api/reels", params={**params, "cursor": bad})
            assert response.status_code == 400, bad[:200]
            assert response.json()["detail"]["code"] == "INVALID_CURSOR"


def _mark_watched(app, user_id, post_ids):
    with app.state.testing_session() as db:
        for post_id in post_ids:
            db.add(
                EngagementEvent(
                    user_id=user_id,
                    post_id=post_id,
                    event_type="complete",
                    source="test",
                    created_at=utcnow() - timedelta(days=1),
                )
            )
        db.commit()


def test_for_you_feed_puts_watched_reels_last(app):
    posts = seed_catalog(app, creators=4, posts_per_creator=3)
    by_path = {post.media_path: post.id for post in posts}
    # The most popular reels would lead the feed if they were not watched.
    watched = [by_path["tests/reel-11.jpg"], by_path["tests/reel-10.jpg"]]
    with TestClient(app) as client:
        viewer = register(client, "watched_for_you")
        _mark_watched(app, viewer["id"], watched)
        ids, cursor = [], None
        while True:
            params = {"folder": "ALL FOLDERS", "sort": "for_you", "limit": 5, **({"cursor": cursor} if cursor else {})}
            body = client.get("/api/reels/feed", params=params).json()
            ids += [item["post_id"] for item in body["items"]]
            cursor = body["next_cursor"]
            if not cursor:
                break
    assert sorted(ids) == sorted(by_path.values())
    assert set(ids[-2:]) == set(watched), ids


def test_grid_for_you_puts_watched_reels_last(app):
    posts = seed_catalog(app, creators=4, posts_per_creator=3)
    by_path = {post.media_path: post.id for post in posts}
    watched = [by_path["tests/reel-11.jpg"], by_path["tests/reel-10.jpg"]]
    with TestClient(app) as client:
        viewer = register(client, "watched_grid")
        _mark_watched(app, viewer["id"], watched)
        items = client.get("/api/reels", params={"sort": "for_you", "limit": 24}).json()["videos"]
    ids = [item["post_id"] for item in items]
    assert len(ids) == 12
    assert set(ids[-2:]) == set(watched), ids


def test_anonymous_grid_actor_has_no_watched_reels(app):
    posts = seed_catalog(app, creators=2, posts_per_creator=2)
    with TestClient(app) as client:
        viewer = register(client, "watched_signed_in")
    _mark_watched(app, viewer["id"], [posts[0].id])
    anonymous = service.ActorIdentity(actor_key="grid:anonymous", user_id=None, anonymous_id=None)
    with app.state.testing_session() as db:
        context = service._pipeline_context(
            db, actor=anonymous, session=None, surface="for_you", seed_post_id=None,
            allowed_post_ids=None, manual_order=None, pool_only=True, capped=True,
        )
    assert context.watched_post_ids == frozenset()


def test_events_upsert_one_daily_stats_row_per_post_and_day(app):
    from datetime import timezone

    from server.social.services import record_event

    post = seed_catalog(app, creators=1, posts_per_creator=1)[0]
    with app.state.testing_session() as db:
        # Several events for one post in one transaction share one daily row.
        for event_type in ("impression", "view", "view", "like"):
            record_event(db, event_type=event_type, post_id=post.id, anonymous_id="daily-probe", source="reels")
        db.commit()
        rows = db.query(PostRecommendationDailyStats).filter(PostRecommendationDailyStats.post_id == post.id).all()
    assert len(rows) == 1
    assert rows[0].day == utcnow().astimezone(timezone.utc).date()
    assert (rows[0].impressions, rows[0].qualified_views, rows[0].likes) == (1, 2, 1)


def test_pipeline_context_decays_recent_daily_stats(app):
    from server.social.recommendations import actor_identity

    post = seed_catalog(app, creators=1, posts_per_creator=1)[0]
    today = utcnow().date()
    with app.state.testing_session() as db:
        for days_ago, views in ((0, 4), (2, 4), (10, 100)):
            db.add(PostRecommendationDailyStats(post_id=post.id, day=today - timedelta(days=days_ago), qualified_views=views))
        db.commit()
        context = service._pipeline_context(
            db, actor=actor_identity(None, "recent-probe"), session=None, surface="for_you", seed_post_id=None,
            allowed_post_ids=None, manual_order=None,
        )
    # Today counts fully, two days ago at half weight, ten days ago not at all.
    assert context.recent_stats[post.id]["qualified_views"] == pytest.approx(6.0)


def test_recent_daily_stats_are_read_once_per_ttl(app, monkeypatch):
    from server.social.recommendations import actor_identity

    post = seed_catalog(app, creators=1, posts_per_creator=1)[0]
    today = utcnow().date()

    def views():
        context = service._pipeline_context(
            db, actor=actor_identity(None, "ttl-probe"), session=None, surface="for_you", seed_post_id=None,
            allowed_post_ids=None, manual_order=None,
        )
        return context.recent_stats.get(post.id, {}).get("qualified_views")

    with app.state.testing_session() as db:
        assert views() is None
        db.add(PostRecommendationDailyStats(post_id=post.id, day=today, qualified_views=3))
        db.commit()
        # Within the TTL the cached read is reused, so the new row is not seen yet.
        assert views() is None
        monkeypatch.setattr(service, "RECENT_STATS_TTL_S", 0.0)
        assert views() == pytest.approx(3.0)


def _trending_order(items, stats, recent_stats):
    from types import SimpleNamespace

    from server.social.recommendations.sources import TrendingSource

    context = SimpleNamespace(items={item.post_id: item for item in items}, stats=stats, recent_stats=recent_stats)
    return [post_id for post_id, _hit in TrendingSource().generate(context)]


def _trending_item(post_id, views=0, likes=0):
    from server.social.recommendations.types import CatalogItem

    return CatalogItem(post_id, "owner", (), utcnow(), likes, views)


def test_trending_prefers_recent_engagement_over_old_totals():
    from types import SimpleNamespace

    old = _trending_item("old", views=50000, likes=5000)
    fresh = _trending_item("fresh")
    stats = {"old": SimpleNamespace(impressions=1000, qualified_views=800, completions=600, likes=300, saves=50, shares=20)}
    recent = {"fresh": {"impressions": 40.0, "qualified_views": 30.0, "completions": 20.0, "likes": 10.0, "saves": 2.0, "shares": 1.0}}
    assert _trending_order([old, fresh], stats, recent) == ["fresh", "old"]


def test_trending_order_is_unchanged_without_recent_stats():
    from types import SimpleNamespace

    items = [_trending_item("low", views=10), _trending_item("high", views=10000, likes=500), _trending_item("mid", views=500)]
    stats = {"mid": SimpleNamespace(impressions=20, qualified_views=10, completions=5, likes=2, saves=0, shares=0)}
    assert _trending_order(items, stats, {}) == ["mid", "high", "low"]


def test_fast_skips_are_counted_apart_from_navigation_and_late_skips(app):
    from server.social.services import record_event

    post = seed_catalog(app, creators=1, posts_per_creator=1)[0]
    skips = (
        {"watch_ms": 500},  # fast
        {"watch_ms": 500, "navigation_reason": "filter_change"},  # navigation, not a judgment
        {"watch_ms": 5000},  # watched a while
        {"watch_ms": 1000, "watch_ratio": 0.6},  # most of a short reel
    )
    with app.state.testing_session() as db:
        for index, extra in enumerate(skips):
            record_event(db, event_type="skip", post_id=post.id, anonymous_id=f"skip-{index}", source="reels", **extra)
        db.commit()
        stats = db.get(PostRecommendationStats, post.id)
    assert (stats.skips, stats.fast_skips) == (4, 1)


def test_stats_quality_drops_with_fast_skips():
    from types import SimpleNamespace

    from server.social.recommendations.ranking import stats_quality

    clean = SimpleNamespace(impressions=100, qualified_views=50, completions=20, fast_skips=0)
    skipped = SimpleNamespace(impressions=100, qualified_views=50, completions=20, fast_skips=60)
    assert stats_quality(skipped, 0, 0) < stats_quality(clean, 0, 0)


def test_pool_order_uses_recommendation_stats_for_older_posts(app, monkeypatch):
    owner = _add_creators(app, 1)[0]
    # Newest first; with a cap of 2 the newest share is 1, the rest sort by quality x age.
    ids = _add_posts(app, [(owner, 0, 0, 0), (owner, 10, 5, 100), (owner, 20, 0, 0), (owner, 30, 1, 10)])
    proven = ids[2]
    with app.state.testing_session() as db:
        db.add(PostRecommendationStats(post_id=proven, impressions=200, qualified_views=180, completions=150, likes=60))
        db.commit()
    monkeypatch.setattr(service, "MAX_CATALOG_SIZE", 2)
    service._catalog_base_cache["entry"] = (None, ())
    with app.state.testing_session() as db:
        order = [item.post_id for item in service._catalog_pool_order(db)]
    # The proven post leads the older part; posts without stats keep their legacy order.
    assert order == [ids[0], proven, ids[1], ids[3]]


def test_one_shared_tag_does_not_beat_a_co_watch_similarity(app):
    from server.social.recommendations import actor_identity

    seed, tag_only, co_watched = seed_catalog(app, creators=1, posts_per_creator=3)
    with app.state.testing_session() as db:
        db.add(ItemSimilarity(source_post_id=seed.id, target_post_id=co_watched.id, score=0.6, support=10))
        db.commit()
        context = service._pipeline_context(
            db, actor=actor_identity(None, "tag-probe"), session=None, surface="related", seed_post_id=seed.id,
            allowed_post_ids=None, manual_order=None,
        )
    # Every post shares the seed's one tag; that alone is weak evidence.
    assert context.related_scores[tag_only.id][0] == pytest.approx(0.5)
    assert context.related_scores[co_watched.id][0] == pytest.approx(0.6)


def test_session_context_skips_events_without_a_signal(app):
    from server.social.recommendations import actor_identity

    posts = seed_catalog(app, creators=2, posts_per_creator=1)
    liked, noisy = posts
    actor = actor_identity(None, "session-noise")
    with app.state.testing_session() as db:
        session = service._new_session(
            db, actor=actor, surface="for_you", seed_post_id=None, filters={}, algorithm_version="test",
        )
        now = utcnow()
        db.add(EngagementEvent(
            event_type="like", anonymous_id="session-noise", post_id=liked.id,
            recommendation_session_id=session.id, source="reels", created_at=now - timedelta(minutes=10),
        ))
        # 100 newer events that carry no signal would push the like out of the last 100.
        for index in range(100):
            db.add(EngagementEvent(
                event_type="impression", anonymous_id="session-noise", post_id=noisy.id,
                recommendation_session_id=session.id, source="reels", created_at=now - timedelta(seconds=index),
            ))
        db.commit()
        context = service._pipeline_context(
            db, actor=actor, session=session, surface="for_you", seed_post_id=None,
            allowed_post_ids=None, manual_order=None,
        )
    assert context.session_creator_affinity.get(liked.owner_id) == 3.0


def test_recent_skips_count_as_seen_unless_navigation(app):
    from server.social.recommendations import actor_identity

    skipped, navigated, untouched = seed_catalog(app, creators=1, posts_per_creator=3)
    with app.state.testing_session() as db:
        for post, reason in ((skipped, None), (navigated, "background")):
            db.add(EngagementEvent(
                event_type="skip", anonymous_id="skip-probe", post_id=post.id, source="reels",
                watch_ms=400, navigation_reason=reason, created_at=utcnow() - timedelta(days=1),
            ))
        db.commit()
        context = service._pipeline_context(
            db, actor=actor_identity(None, "skip-probe"), session=None, surface="for_you", seed_post_id=None,
            allowed_post_ids=None, manual_order=None,
        )
    assert context.watched_post_ids == frozenset({skipped.id})


def test_negative_affinity_penalizes_disliked_creators_tags_and_reels():
    import math

    from server.social.recommendations import actor_identity, ranking
    from server.social.recommendations.types import CatalogItem, PipelineContext

    now = utcnow()
    item = CatalogItem("p1", "creator", ("tag",), now, 0, 0, (), None)

    def negative(creator=0.0, tag=0.0, reel=0.0):
        context = PipelineContext(
            actor=actor_identity(None, "neg-probe"), surface="for_you", now=now, session_id="",
            seed_post_id=None, manual_order=None, scope_order=None, items={"p1": item}, following_ids=set(),
            creator_affinity={"creator": creator}, tag_affinity={"tag": tag}, item_affinity={"p1": reel},
            related_scores={}, session_creator_affinity={}, session_tag_affinity={}, stats={},
            exposures_by_creator={},
        )
        return ranking._features(context, "p1", item, 0.0)[0]["negative_affinity"]

    assert negative() == 0.0
    assert negative(creator=5.0, tag=5.0, reel=5.0) == 0.0
    assert negative(creator=-12.0) == pytest.approx(math.tanh(2.0))
    # A disliked tag counts half: one dislike marks every reel that shares a broad tag.
    assert negative(tag=-3.0) == pytest.approx(math.tanh(0.25))
    # The most negative of the three counts.
    assert negative(creator=-3.0, reel=-8.0) == pytest.approx(math.tanh(8.0 / 6.0))
    assert negative(creator=-2.0, tag=-6.0) == pytest.approx(math.tanh(0.5))


def test_pipeline_context_loads_negative_reel_affinities(app):
    from server.social.recommendations import actor_identity

    posts = seed_catalog(app, creators=1, posts_per_creator=26)
    actor = actor_identity(None, "neg-rows")
    with app.state.testing_session() as db:
        # 24 liked reels fill the top-24 rows; the disliked one ranks below them all.
        for post in posts[:24]:
            db.add(ActorItemAffinity(actor_key=actor.actor_key, anonymous_id="neg-rows", post_id=post.id, score=4.0))
        db.add(ActorItemAffinity(actor_key=actor.actor_key, anonymous_id="neg-rows", post_id=posts[24].id, score=-8.0))
        db.commit()
        context = service._pipeline_context(
            db, actor=actor, session=None, surface="for_you", seed_post_id=None,
            allowed_post_ids=None, manual_order=None,
        )
    assert context.item_affinity[posts[24].id] == -8.0
    assert posts[25].id not in context.item_affinity


def test_pipeline_context_keeps_negative_reel_affinities_below_the_top_rows_limit(app):
    from server.social.recommendations import actor_identity

    posts = seed_catalog(app, creators=1, posts_per_creator=3)
    actor = actor_identity(None, "few-rows")
    with app.state.testing_session() as db:
        # Fewer than 24 rows: the top-rows read holds them all, the disliked one included.
        db.add(ActorItemAffinity(actor_key=actor.actor_key, anonymous_id="few-rows", post_id=posts[0].id, score=4.0))
        db.add(ActorItemAffinity(actor_key=actor.actor_key, anonymous_id="few-rows", post_id=posts[1].id, score=-8.0))
        db.commit()
        context = service._pipeline_context(
            db, actor=actor, session=None, surface="for_you", seed_post_id=None,
            allowed_post_ids=None, manual_order=None,
        )
    assert context.item_affinity[posts[1].id] == -8.0
    assert posts[2].id not in context.item_affinity


def test_decayed_affinity_halves_positives_and_fades_negatives_in_whole_days():
    from server.social.recommendations.config import AFFINITY_HALF_LIFE_DAYS, NEGATIVE_AFFINITY_FADE_DAYS
    from server.social.recommendations.events import decayed_affinity

    now = utcnow()
    assert decayed_affinity(10.0, now - timedelta(hours=20), now) == 10.0
    assert decayed_affinity(10.0, now - timedelta(days=AFFINITY_HALF_LIFE_DAYS), now) == pytest.approx(5.0)
    # Negatives fade in a straight line and are gone after NEGATIVE_AFFINITY_FADE_DAYS.
    assert decayed_affinity(-12.0, now - timedelta(hours=20), now) == -12.0
    assert decayed_affinity(-12.0, now - timedelta(days=NEGATIVE_AFFINITY_FADE_DAYS / 2), now) == pytest.approx(-6.0)
    assert decayed_affinity(-12.0, now - timedelta(days=NEGATIVE_AFFINITY_FADE_DAYS), now) == 0.0
    assert decayed_affinity(-12.0, now - timedelta(days=2 * NEGATIVE_AFFINITY_FADE_DAYS), now) == 0.0
    # Naive timestamps (SQLite) are UTC; a timestamp after now does not grow the score.
    assert decayed_affinity(10.0, (now - timedelta(days=AFFINITY_HALF_LIFE_DAYS)).replace(tzinfo=None), now) == pytest.approx(5.0)
    assert decayed_affinity(10.0, now + timedelta(days=3), now) == 10.0
    assert decayed_affinity(10.0, None, now) == 10.0


def test_affinity_update_decays_the_old_score_before_adding():
    from types import SimpleNamespace

    from server.social.recommendations.config import AFFINITY_HALF_LIFE_DAYS
    from server.social.recommendations.events import _update_affinity_row

    now = utcnow()
    row = SimpleNamespace(score=10.0, positive_count=0, negative_count=0, last_event_at=now - timedelta(days=AFFINITY_HALF_LIFE_DAYS), updated_at=None)
    _update_affinity_row(row, 1.0, SimpleNamespace(created_at=now))
    assert row.score == pytest.approx(6.0)
    assert row.last_event_at == now
    # An expired dislike does not stack onto a new one.
    row = SimpleNamespace(score=-8.0, positive_count=0, negative_count=0, last_event_at=now - timedelta(days=40), updated_at=None)
    _update_affinity_row(row, -1.0, SimpleNamespace(created_at=now))
    assert row.score == pytest.approx(-1.0)


def test_pipeline_context_decays_stored_affinities(app):
    from server.social.recommendations import actor_identity
    from server.social.recommendations.config import AFFINITY_HALF_LIFE_DAYS

    posts = seed_catalog(app, creators=1, posts_per_creator=2)
    actor = actor_identity(None, "decay-probe")
    old = utcnow() - timedelta(days=2 * AFFINITY_HALF_LIFE_DAYS)
    with app.state.testing_session() as db:
        tag_id = db.query(PostTag.tag_id).filter(PostTag.post_id == posts[0].id).scalar()
        db.add(ActorCreatorAffinity(actor_key=actor.actor_key, anonymous_id="decay-probe", creator_id=posts[0].owner_id, score=8.0, last_event_at=old))
        db.add(ActorTagAffinity(actor_key=actor.actor_key, anonymous_id="decay-probe", tag_id=tag_id, score=4.0, last_event_at=old))
        db.add(ActorItemAffinity(actor_key=actor.actor_key, anonymous_id="decay-probe", post_id=posts[0].id, score=-8.0, last_event_at=old))
        db.add(ActorItemAffinity(actor_key=actor.actor_key, anonymous_id="decay-probe", post_id=posts[1].id, score=6.0))
        db.commit()
        context = service._pipeline_context(
            db, actor=actor, session=None, surface="for_you", seed_post_id=None,
            allowed_post_ids=None, manual_order=None,
        )
    assert context.creator_affinity[posts[0].owner_id] == pytest.approx(2.0)
    assert context.tag_affinity[tag_id] == pytest.approx(1.0)
    assert context.item_affinity.get(posts[0].id, 0.0) == 0.0  # a dislike older than the fade is gone
    assert context.item_affinity[posts[1].id] == 6.0


def test_explore_grid_places_packs_by_their_member_reels(app):
    from server.social.models import ReelPack, ReelPackItem

    seed_catalog(app, creators=4, posts_per_creator=6)
    params = {"folder": "ALL FOLDERS", "sort": "for_you"}
    with TestClient(app) as client:
        full = client.get("/api/reels", params={**params, "limit": 100}).json()
        assert "packs" not in full
        order = [video["post_id"] for video in full["videos"]]
        assert len(order) == 24

        with app.state.testing_session() as db:
            owner_id = db.query(Post).first().owner_id
            # Published, but not in the scanned list the grid ranks.
            unlisted = [
                Post(owner_id=owner_id, media_path=f"tests/unlisted-{n}.jpg", media_type="image", title="Unlisted",
                     caption="", location={}, source="upload", status="published")
                for n in range(2)
            ]
            db.add_all(unlisted)
            db.flush()
            for title, members in (
                ("Low", order[-3:]), ("Top", order[:3]), ("Near", order[1:4]),
                ("Mixed", [order[8], *(post.id for post in unlisted)]),
            ):
                pack = ReelPack(owner_id=owner_id, title=title, status="published", visibility="public")
                db.add(pack)
                db.flush()
                for position, post_id in enumerate(members):
                    db.add(ReelPackItem(pack_id=pack.id, post_id=post_id, position=position))
            db.commit()

        pages, cursor = [], None
        while True:
            page = client.get(
                "/api/reels",
                params={**params, "limit": 8, "packs": True, **({"cursor": cursor} if cursor else {})},
            )
            assert page.status_code == 200, page.text
            pages.append([(pack["title"], pack["slot"]) for pack in page.json()["packs"]])
            cursor = page.json()["next_cursor"]
            if not cursor:
                break

    # A pack sits at the mean rank of its best three members (a member that is
    # not in the list counts as last), at least 8 tiles after the pack before
    # it, and comes once, on the page of its slot.
    assert pages == [[("Top", 1)], [("Near", 9)], [("Mixed", 18), ("Low", 26)]]


def test_explore_grid_search_puts_title_matches_first(app):
    from server.social.models import ReelPack, ReelPackItem

    seed_catalog(app, creators=4, posts_per_creator=6)
    # Every seeded caption says "cinematic"; no title does yet.
    params = {"folder": "ALL FOLDERS", "sort": "for_you", "search": "cinematic", "limit": 100, "packs": True}
    with TestClient(app) as client:
        order = [video["post_id"] for video in client.get("/api/reels", params=params).json()["videos"]]
        assert len(order) == 24
        titled = order[-2:]

        with app.state.testing_session() as db:
            for post_id in titled:
                db.get(Post, post_id).title = "Cinematic dawn"
            owner_id = db.query(Post).first().owner_id
            for title, description in (("Night walks", "cinematic"), ("Cinematic picks", "")):
                pack = ReelPack(
                    owner_id=owner_id, title=title, description=description, status="published", visibility="public",
                )
                db.add(pack)
                db.flush()
                for position, post_id in enumerate(order[10:13]):
                    db.add(ReelPackItem(pack_id=pack.id, post_id=post_id, position=position))
            db.commit()

        body = client.get("/api/reels", params=params).json()

    # Reels and packs with the search in the title lead; the pack sits right
    # after the two title-matched reels, though its members rank lower.
    assert {video["post_id"] for video in body["videos"][:2]} == set(titled)
    assert [(pack["title"], pack["slot"]) for pack in body["packs"]][0] == ("Cinematic picks", 2)
    assert [pack["title"] for pack in body["packs"]] == ["Cinematic picks", "Night walks"]
