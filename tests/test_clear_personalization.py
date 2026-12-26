"""DELETE /api/users/me/personalization: the recommender forgets one person, and nothing else changes."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from server.routers import account_data
from server.social.models import (
    ActorCreatorAffinity,
    ActorItemAffinity,
    ActorTagAffinity,
    Comment,
    CoWatchPair,
    EngagementEvent,
    Follow,
    Post,
    PostLike,
    PostSave,
    RecommendationDismissal,
    RecommendationImpression,
    RecommendationRequest,
    RecommendationSession,
    User,
    ViewDedup,
)
from server.social.recommendations import actor_identity, service
from test_recommendations import BOTH_DIALECTS, app, csrf_headers, register, seed_catalog  # noqa: F401 (app: fixture)

URL = "/api/users/me/personalization"
FEED = {"folder": "ALL FOLDERS", "sort": "for_you", "limit": 4}
LEARNED = (
    RecommendationSession, RecommendationDismissal, ActorItemAffinity, ActorCreatorAffinity, ActorTagAffinity, CoWatchPair,
)


@pytest.fixture
def site(app):  # noqa: F811
    app.include_router(account_data.router)
    return app


def feed(client, **params) -> dict:
    response = client.get("/api/reels/feed", params={**FEED, **params})
    assert response.status_code == 200, response.text
    return response.json()


def view(client, post_id, impression=None) -> dict:
    response = client.post(f"/api/posts/{post_id}/view", json={
        "watch_ms": 8000, "foreground_ms": 8000, "duration_ms": 10000, "completed": True, "source": "reels",
        "recommendation_impression_id": impression,
    })
    assert response.status_code == 200, response.text
    return response.json()


def clear(client, **kwargs):
    return client.delete(URL, headers=csrf_headers(client), **kwargs)


def live_a_little(client) -> dict:
    """Two watched reels, one liked and saved with a comment, one creator followed, one hidden."""
    items = feed(client)["items"]
    by_creator = {item["creator"]["username"]: item for item in items}
    first, second = items[:2]
    for item in (first, second):
        view(client, item["post_id"], item["recommendation"]["impression_id"])
    headers = csrf_headers(client)
    hidden = next(item for name, item in by_creator.items() if name != first["creator"]["username"])
    for method, path, body in (
        ("PUT", f"/api/posts/{first['post_id']}/like", None),
        ("PUT", f"/api/posts/{first['post_id']}/save", None),
        ("POST", f"/api/posts/{first['post_id']}/comments", {"text": "Lovely light."}),
        ("PUT", f"/api/users/{first['creator']['username']}/follow", None),
        ("POST", "/api/recommendations/feedback", {"action": "hide_creator", "post_id": hidden["post_id"]}),
    ):
        response = client.request(method, path, json=body, headers=headers)
        assert response.status_code == 200, (path, response.text)
    return {"first": first, "second": second, "hidden": hidden}


def context_of(db, user_id):
    return service._pipeline_context(
        db, actor=actor_identity(user_id, None), session=None, surface="for_you", seed_post_id=None,
        allowed_post_ids=None, manual_order=None,
    )


def public_counts(db) -> dict:
    return {post.id: (post.view_count, post.like_count, post.save_count, post.comment_count) for post in db.query(Post)}


@BOTH_DIALECTS
def test_clear_removes_what_was_learned_and_keeps_what_the_person_did(site):
    seed_catalog(site)
    with TestClient(site) as client, TestClient(site) as bystander:
        me, other = register(client, "viewer"), register(bystander, "bystander")
        live_a_little(client)
        live_a_little(bystander)
        with site.state.testing_session() as db:
            for model in LEARNED:
                assert db.query(model).filter(model.actor_key == f"u:{me['id']}").count(), model.__tablename__
            kept_before = {
                model: db.query(model).count() for model in (Follow, PostLike, PostSave, Comment, ViewDedup, EngagementEvent)
            }
            counts = public_counts(db)
            other_rows = {model: db.query(model).filter(model.actor_key == f"u:{other['id']}").count() for model in LEARNED}
            other_events = db.query(EngagementEvent).filter(EngagementEvent.user_id == other["id"]).count()

        response = clear(client)

        assert response.status_code == 200, response.text
        with site.state.testing_session() as db:
            for model in LEARNED:
                assert db.query(model).filter(model.actor_key == f"u:{me['id']}").count() == 0, model.__tablename__
                assert db.query(model).filter(model.actor_key == f"u:{other['id']}").count() == other_rows[model]
            sessions = {row.id for row in db.query(RecommendationSession)}
            for model in (RecommendationRequest, RecommendationImpression):
                assert {row.session_id for row in db.query(model)} <= sessions
            # The raw events stay as anonymous counts: no person, no session.
            assert db.query(EngagementEvent).filter(EngagementEvent.user_id == me["id"]).count() == 0
            assert db.query(EngagementEvent).filter(EngagementEvent.user_id == other["id"]).count() == other_events
            loose = db.query(EngagementEvent).filter(EngagementEvent.user_id.is_(None)).all()
            assert loose and not any(row.anonymous_id or row.recommendation_session_id for row in loose)
            assert {model: db.query(model).count() for model in kept_before} == kept_before
            assert public_counts(db) == counts
            assert db.get(User, me["id"]).status == "active"
        assert client.get("/api/auth/me").json()["user"]["id"] == me["id"]


def test_feed_after_a_clear_is_the_feed_of_a_new_account(site):
    seed_catalog(site)
    with TestClient(site) as client, TestClient(site) as newcomer:
        me, new = register(client, "viewer"), register(newcomer, "newcomer")
        done = live_a_little(client)
        # Follows stay and still count, so the new account follows the same person.
        newcomer.put(f"/api/users/{done['first']['creator']['username']}/follow", headers=csrf_headers(newcomer))
        with site.state.testing_session() as db:
            db.query(ActorCreatorAffinity).filter(ActorCreatorAffinity.user_id == new["id"]).delete()
            db.commit()
            before = context_of(db, me["id"])
            assert before.watched_post_ids and before.item_affinity and before.tag_affinity and before.creator_affinity
            assert done["hidden"]["post_id"] not in before.items

        assert clear(client).status_code == 200

        with site.state.testing_session() as db:
            after, fresh = context_of(db, me["id"]), context_of(db, new["id"])
            assert not after.watched_post_ids
            assert done["hidden"]["post_id"] in after.items
            for field in (
                "item_affinity", "tag_affinity", "creator_affinity", "related_scores", "watched_post_ids",
                "following_ids", "session_creator_affinity", "session_tag_affinity",
            ):
                assert getattr(after, field) == getattr(fresh, field), field
            assert set(after.items) == set(fresh.items)


def test_the_cleared_history_does_not_come_back_with_the_next_watch(site):
    posts = seed_catalog(site)
    with TestClient(site) as client:
        me = register(client, "viewer")
        done = live_a_little(client)
        assert clear(client).status_code == 200
        seen = {done["first"]["post_id"], done["second"]["post_id"], done["hidden"]["post_id"]}
        next_one = next(post for post in posts if post.id not in seen)
        view(client, next_one.id)
        with site.state.testing_session() as db:
            assert [row.post_id for row in db.query(ActorItemAffinity).filter_by(user_id=me["id"])] == [next_one.id]
            assert db.query(CoWatchPair).filter_by(actor_key=f"u:{me['id']}").count() == 0
            assert context_of(db, me["id"]).watched_post_ids == {next_one.id}


def test_watching_the_same_reel_again_that_day_is_still_one_view(site):
    seed_catalog(site)
    with TestClient(site) as client:
        register(client, "viewer")
        post_id = live_a_little(client)["first"]["post_id"]
        views = view(client, post_id)["views"]
        assert clear(client).status_code == 200
        assert view(client, post_id) == {"post_id": post_id, "views": views, "counted": False}


def test_the_ranked_grid_kept_in_memory_is_not_served_after_a_clear(site, monkeypatch):
    """The grid order is kept for ten minutes in every process; a clear reaches only the writer's memory."""
    posts = seed_catalog(site)
    ranked = []
    real = service.rank_pool
    monkeypatch.setattr(service, "rank_pool", lambda *a, **k: ranked.append(1) or real(*a, **k))
    with TestClient(site) as client:
        me = register(client, "viewer")
        live_a_little(client)

        def grid():
            with site.state.testing_session() as db:
                return service.rank_grid(
                    db, actor=actor_identity(me["id"], None), allowed_post_ids={post.id for post in posts},
                    filters_key="f", seed=1,
                )

        grid(), grid()
        assert len(ranked) == 1
        assert clear(client).status_code == 200
        # Watching goes on before the old order would have expired.
        view(client, posts[-1].id)
        grid(), grid()
        assert len(ranked) == 2


def test_a_player_left_open_carries_on_after_a_clear(site):
    seed_catalog(site)
    with TestClient(site) as client:
        register(client, "viewer")
        first = feed(client)
        assert clear(client).status_code == 200
        page = feed(client, cursor=first["next_cursor"])
        assert page["restarted"] is True and page["items"]


def test_only_the_signed_in_person_with_their_csrf_token_can_clear(site):
    seed_catalog(site)
    with TestClient(site) as client, TestClient(site) as visitor:
        me = register(client, "viewer")
        live_a_little(client)
        assert visitor.delete(URL).status_code == 401
        assert client.delete(URL).status_code == 403
        assert client.delete(URL, headers={"x-csrf-token": "guess"}).status_code == 403
        with site.state.testing_session() as db:
            assert db.query(ActorItemAffinity).filter_by(user_id=me["id"]).count()


def test_clearing_is_limited_per_day(site):
    with TestClient(site) as client:
        register(client, "viewer")
        codes = [clear(client).status_code for _ in range(account_data.CLEARS_PER_DAY + 1)]
    assert codes == [200] * account_data.CLEARS_PER_DAY + [429]
