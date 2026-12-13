"""IndexNow: tell Bing and other engines at once when a public reel or pack appears or goes away."""

from uuid import uuid4

import pytest

from seo_fixtures import seo_world, spa_client  # noqa: F401  (fixtures)
from seo_fixtures import T0
from server.seo import indexnow
from server.social.models import Post

KEY = "a1b2c3d4e5f60718"
ROOT = "https://echo.test"


@pytest.fixture
def enabled(monkeypatch):
    monkeypatch.setenv("SX_INDEXNOW_KEY", KEY)
    monkeypatch.setenv("SX_PUBLIC_URL", ROOT)
    monkeypatch.setattr(indexnow, "_start_worker", lambda: None)
    sent = []
    monkeypatch.setattr(indexnow, "_send", lambda payload: sent.append(payload))
    indexnow._pending.clear()
    yield sent
    indexnow._pending.clear()


def _new_post(world, **fields):
    with world.session_factory() as db:
        post = Post(owner_id=world.users.alice.id, media_path=f"uploads/alice/{uuid4()}.mp4", media_type="video",
                    created_at=T0, **fields)
        db.add(post)
        db.commit()
        return post.id


def test_key_file_served_only_when_configured(spa_client, monkeypatch):
    assert spa_client.get("/indexnow.txt").status_code == 404
    monkeypatch.setenv("SX_INDEXNOW_KEY", KEY)
    r = spa_client.get("/indexnow.txt")
    assert r.status_code == 200 and r.text == KEY and r.headers["content-type"].startswith("text/plain")


def test_new_public_post_is_submitted(seo_world, enabled):
    post_id = _new_post(seo_world)
    indexnow.drain()
    assert enabled == [{"host": "echo.test", "key": KEY, "keyLocation": f"{ROOT}/indexnow.txt",
                        "urlList": [f"{ROOT}/reels/{post_id}"]}]


def test_new_private_or_draft_post_is_not_submitted(seo_world, enabled):
    _new_post(seo_world, visibility="private")
    _new_post(seo_world, status="draft")
    indexnow.drain()
    assert enabled == []


def test_takedown_is_submitted_and_counters_are_not(seo_world, enabled):
    with seo_world.session_factory() as db:
        post = db.merge(seo_world.posts.video)
        post.view_count += 1
        db.commit()
    indexnow.drain()
    assert enabled == []
    with seo_world.session_factory() as db:
        db.merge(seo_world.posts.video).visibility = "private"
        db.commit()
    indexnow.drain()
    assert enabled[0]["urlList"] == [f"{ROOT}/reels/{seo_world.posts.video.id}"]


def test_pack_publish_is_submitted(seo_world, enabled):
    with seo_world.session_factory() as db:
        db.merge(seo_world.packs.draft_pack).status = "published"
        db.commit()
    indexnow.drain()
    assert enabled[0]["urlList"] == [f"{ROOT}/packs/{seo_world.packs.draft_pack.id}"]


def test_disabled_without_key(seo_world, monkeypatch):
    monkeypatch.delenv("SX_INDEXNOW_KEY", raising=False)
    indexnow._pending.clear()
    _new_post(seo_world)
    assert indexnow._pending == set()


def test_rolled_back_change_is_not_submitted(seo_world, enabled):
    with seo_world.session_factory() as db:
        db.merge(seo_world.posts.video).visibility = "private"
        db.flush()
        db.rollback()
    indexnow.drain()
    assert enabled == []
