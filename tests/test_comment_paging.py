"""Comments in pages, in the API and in the player feed, and who may delete one."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
import sqlalchemy as sa
from alembic import command
from fastapi.testclient import TestClient

from test_admin_console import app, code, create_post, mutate, register  # noqa: F401  (app is a fixture)
from test_migration_stereo_layout import _alembic, _reset_postgres, _urls
from server.routers import reels
from server.social import services, staff
from server.social.models import Comment, Post, User, UserBlock

START = datetime(2026, 12, 1, tzinfo=timezone.utc)


@pytest.fixture
def people(app):  # noqa: F811
    """The post's creator, a commenter and a bystander, each signed in."""
    with TestClient(app) as ann, TestClient(app) as bob, TestClient(app) as cat:
        yield {
            "ann": (ann, register(ann, "ann_user")),
            "bob": (bob, register(bob, "bob_user")),
            "cat": (cat, register(cat, "cat_user")),
        }


def add_comments(app, post_id, author_id, count, *, offset=0, same_time=False):  # noqa: F811
    with app.state.Session() as db:
        db.add_all([
            Comment(
                id=f"c{offset + index:03d}", post_id=post_id, author_id=author_id, text=f"n{offset + index}",
                created_at=START + timedelta(seconds=0 if same_time else offset + index),
            )
            for index in range(count)
        ])
        db.get(Post, post_id).comment_count += count
        db.commit()


def walk(client, post_id, **params):
    pages, cursor = [], None
    while True:
        query = {**params, **({"cursor": cursor} if cursor else {})}
        response = client.get(f"/api/posts/{post_id}/comments", params=query)
        assert response.status_code == 200, response.text
        pages.append([row["id"] for row in response.json()["comments"]])
        cursor = response.json()["next_cursor"]
        if not cursor:
            return pages


@pytest.mark.parametrize("same_time", [False, True])
def test_comments_come_in_pages_oldest_first(app, people, same_time):  # noqa: F811
    client, ann = people["ann"]
    post_id = create_post(app, ann["id"])
    add_comments(app, post_id, ann["id"], 75, same_time=same_time)

    pages = walk(client, post_id)

    assert [len(page) for page in pages] == [services.COMMENTS_PAGE, services.COMMENTS_PAGE, 75 - 2 * services.COMMENTS_PAGE]
    assert sum(pages, []) == [f"c{index:03d}" for index in range(75)]
    assert len(walk(client, post_id, limit=5000)[0]) == 75
    add_comments(app, post_id, ann["id"], 60, offset=75)
    assert len(walk(client, post_id, limit=5000)[0]) == services.COMMENTS_PAGE_MAX


def test_a_page_is_full_though_a_blocked_or_suspended_author_wrote_in_it(app, people):  # noqa: F811
    client, ann = people["ann"]
    _, bob = people["bob"]
    _, cat = people["cat"]
    post_id = create_post(app, ann["id"])
    add_comments(app, post_id, bob["id"], 10)
    add_comments(app, post_id, cat["id"], 10, offset=10)
    add_comments(app, post_id, ann["id"], 10, offset=20)
    with app.state.Session() as db:
        db.add(UserBlock(blocker_id=ann["id"], blocked_id=bob["id"]))
        db.get(User, cat["id"]).status = "suspended"
        db.commit()

    assert walk(client, post_id, limit=5) == [
        [f"c{index:03d}" for index in range(start, start + 5)] for start in (20, 25)
    ]


def test_a_bad_comment_cursor_is_refused(app, people):  # noqa: F811
    client, ann = people["ann"]
    post_id = create_post(app, ann["id"])
    for bad in ("nope", "e30", "!!!"):
        response = client.get(f"/api/posts/{post_id}/comments", params={"cursor": bad})
        assert response.status_code == 422 and code(response) == "INVALID_CURSOR"


@pytest.mark.parametrize("viewer", [None, "ann"])
def test_the_player_feed_embeds_the_first_page_and_a_cursor_for_the_rest(app, people, viewer):  # noqa: F811
    client, ann = people["ann"]
    busy, quiet = create_post(app, ann["id"]), create_post(app, ann["id"], title="Quiet")
    add_comments(app, busy, ann["id"], 40)
    add_comments(app, quiet, ann["id"], 2, offset=100)
    with app.state.Session() as db:
        items = [
            {"rel_path": path, "path": "output/" + path, "filename": path.split("/")[-1], "folder": "uploads",
             "size_human": "1 KB", "mtime": 1.0, "media_type": "image"}
            for path in (db.get(Post, busy).media_path, db.get(Post, quiet).media_path)
        ]
        for _ in range(2):  # the second time from the shared payload cache, which must stay whole
            first, second = reels._player_payload(items, "hevc", viewer_id=ann["id"] if viewer else None, db=db)
            assert [row["id"] for row in first["comments"]] == [f"c{index:03d}" for index in range(services.COMMENTS_PAGE)]
            assert first["comments_count"] == 40
            assert len(second["comments"]) == second["comments_count"] == 2
            assert second["comments_next_cursor"] is None

    rest = client.get(f"/api/posts/{busy}/comments", params={"cursor": first["comments_next_cursor"]}).json()
    assert [row["id"] for row in rest["comments"]] == [f"c{index:03d}" for index in range(services.COMMENTS_PAGE, 40)]
    assert rest["next_cursor"] is None


def test_the_creator_deletes_a_comment_on_their_post_and_nobody_else_does(app, people):  # noqa: F811
    ann_client, ann = people["ann"]
    bob_client, bob = people["bob"]
    cat_client, _ = people["cat"]
    post_id = create_post(app, ann["id"])
    comment = mutate(bob_client, "POST", f"/api/posts/{post_id}/comments", {"text": "rude"}).json()
    kept = mutate(ann_client, "POST", f"/api/posts/{post_id}/comments", {"text": "mine"}).json()

    def allowed(client):
        return {row["id"]: row["can_delete"] for row in client.get(f"/api/posts/{post_id}/comments").json()["comments"]}

    assert allowed(ann_client) == {comment["id"]: True, kept["id"]: True}
    assert allowed(bob_client) == {comment["id"]: True, kept["id"]: False}
    assert allowed(cat_client) == {comment["id"]: False, kept["id"]: False}
    with TestClient(app) as anonymous:
        assert allowed(anonymous) == {comment["id"]: False, kept["id"]: False}
    with app.state.Session() as db:
        path = db.get(Post, post_id).media_path
        feed = services.reel_records([path], viewer_id=ann["id"], db=db)[path]["comments"]
        assert [row["can_delete"] for row in feed] == [True, True]

    for client, target in ((cat_client, comment), (bob_client, kept)):
        refused = mutate(client, "DELETE", f"/api/comments/{target['id']}")
        assert refused.status_code == 403 and code(refused) == "FORBIDDEN"

    assert mutate(ann_client, "DELETE", f"/api/comments/{comment['id']}").status_code == 200
    assert list(allowed(bob_client)) == [kept["id"]]
    with app.state.Session() as db:
        assert db.get(Comment, comment["id"]).deleted_by_id == ann["id"]
        assert db.get(Post, post_id).comment_count == 1


def test_staff_see_whether_the_author_or_the_posts_creator_deleted_a_comment(app, people):  # noqa: F811
    ann_client, ann = people["ann"]
    bob_client, _ = people["bob"]
    post_id = create_post(app, ann["id"])
    ids = [
        mutate(bob_client, "POST", f"/api/posts/{post_id}/comments", {"text": f"t{index}"}).json()["id"]
        for index in range(3)
    ]
    assert mutate(ann_client, "DELETE", f"/api/comments/{ids[0]}").status_code == 200
    assert mutate(bob_client, "DELETE", f"/api/comments/{ids[1]}").status_code == 200
    with app.state.Session() as db:
        # As before the column: deleted, by nobody on record.
        db.get(Comment, ids[2]).deleted_at = START
        db.commit()
        states = [staff.removal_state(db, "comment", db.get(Comment, comment_id)) for comment_id in ids]
    assert [state["removed_by"] for state in states] == ["creator", "author", "author"]
    assert not any(state["restorable"] for state in states)


@pytest.mark.parametrize("index", [0, 1])
def test_the_deleted_by_migration_round_trips(tmp_path, monkeypatch, index):
    urls = _urls(tmp_path)
    if index >= len(urls):
        pytest.skip("SX_TEST_POSTGRES_URL is not set")
    config = _alembic(urls[index], monkeypatch)
    engine = sa.create_engine(urls[index])
    _reset_postgres(engine)

    def columns():
        return {column["name"] for column in sa.inspect(engine).get_columns("comments")}

    try:
        command.upgrade(config, "head")
        assert "deleted_by_id" in columns()
        command.downgrade(config, "20261224_0038")
        command.downgrade(config, "-1")
        assert "deleted_by_id" not in columns() and "deleted_at" in columns()
    finally:
        command.upgrade(config, "head")
        engine.dispose()
