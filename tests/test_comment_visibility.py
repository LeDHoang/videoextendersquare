"""One comment number everywhere: what the comments list shows this viewer.

The list leaves out deleted comments, inactive authors and people on either side of a block.
Every number a post or a Reel Pack shows must do the same, at a fixed number of queries a page,
and a post with comments off shows none.
"""
from __future__ import annotations

from contextlib import contextmanager
from types import SimpleNamespace

import pytest
import sqlalchemy as sa
from alembic import command
from fastapi.testclient import TestClient
from sqlalchemy import event

from server import account_export
from server.routers import reels, uploads
from server.social import services
from server.social.models import Comment, Post, ReelPack, ReelPackItem, User, UserBlock, utcnow
from test_migration_post_visibility import _alembic, _insert_post, _reset_postgres, _urls
from test_private_posts import app, csrf_headers, make_post, register  # noqa: F401  (app is a fixture)


@pytest.fixture
def people(app):  # noqa: F811
    """ann creates; bob, cat and dan comment; viv blocks bob, cat blocks viv, dan is suspended."""
    clients = {name: TestClient(app) for name in ("ann", "bob", "cat", "dan", "viv")}
    ids = {name: register(client, name, f"{name}@example.com")["id"] for name, client in clients.items()}
    clients["anyone"] = TestClient(app)
    with app.state.testing_session() as db:
        db.add_all([
            UserBlock(blocker_id=ids["viv"], blocked_id=ids["bob"]),
            UserBlock(blocker_id=ids["cat"], blocked_id=ids["viv"]),
        ])
        db.get(User, ids["dan"]).status = "suspended"
        db.commit()
    yield SimpleNamespace(clients=clients, ids=ids)
    for client in clients.values():
        client.close()


# Whoever is asked: ann's own, her reply under bob's, bob's, cat's; not the deleted one, not dan's.
EXPECTED = {"anyone": 4, "bob": 4, "ann": 4, "viv": 2}


def talk(app, people, post_id):  # noqa: F811
    """Comments of every kind on one post, with a stored count nobody should see."""
    ids = people.ids
    with app.state.testing_session() as db:
        db.add_all([
            Comment(id=post_id + "-ann", post_id=post_id, author_id=ids["ann"], text="mine"),
            Comment(id=post_id + "-bob", post_id=post_id, author_id=ids["bob"], text="hi"),
            Comment(id=post_id + "-cat", post_id=post_id, author_id=ids["cat"], text="hi"),
            Comment(id=post_id + "-dan", post_id=post_id, author_id=ids["dan"], text="suspended"),
            Comment(id=post_id + "-gone", post_id=post_id, author_id=ids["ann"], text="x", deleted_at=utcnow()),
        ])
        db.flush()
        # A reply stays listed, so it stays counted, when the comment it answers is hidden from the viewer.
        db.add(Comment(post_id=post_id, author_id=ids["ann"], parent_id=post_id + "-bob", text="thanks"))
        db.get(Post, post_id).comment_count = 99
        db.commit()


def make_pack(app, people, post_ids) -> str:  # noqa: F811
    with app.state.testing_session() as db:
        pack = ReelPack(owner_id=people.ids["ann"], title="Pack", status="published")
        pack.items = [ReelPackItem(post_id=post_id, position=index) for index, post_id in enumerate(post_ids)]
        db.add(pack)
        db.commit()
        return pack.id


def scan_items(posts) -> list[dict]:
    return [{
        "rel_path": post.media_path, "path": "output/" + post.media_path, "filename": post.media_path.split("/")[-1],
        "folder": "uploads", "size_human": "1 KB", "mtime": 1.0, "media_type": post.media_type,
    } for post in posts]


def drawer(client, post_id) -> int:
    response = client.get(f"/api/posts/{post_id}/comments")
    assert response.status_code == 200, response.text
    return len(response.json()["comments"])


def test_every_place_shows_the_number_of_comments_the_list_shows(app, people, monkeypatch):  # noqa: F811
    posts = [make_post(app, people.ids["ann"], f"p{index}", title=f"Dune {index}") for index in range(3)]
    monkeypatch.setattr(reels, "_scan_cached", lambda db=None: scan_items(posts))
    post_id = posts[0].id
    talk(app, people, post_id)
    pack_id = make_pack(app, people, [post.id for post in posts])

    def card(rows, key="id"):
        return next(row for row in rows if row[key] == post_id)["comments_count"]

    for _ in range(2):  # the second round reads the shared caches the first one filled
        for name, expected in EXPECTED.items():
            client = people.clients[name]
            pack = client.get(f"/api/packs/{pack_id}").json()["pack"]
            shown = {
                "list": drawer(client, post_id),
                "post": client.get(f"/api/posts/{post_id}").json()["post"]["comments_count"],
                "profile": card(client.get("/api/users/ann/posts").json()["items"]),
                "search": card(client.get("/api/search/suggestions", params={"q": "dune"}).json()["posts"]),
                "explore": card(client.get("/api/reels").json()["videos"], "post_id"),
                "feed": card(client.get("/api/reels/feed").json()["items"], "post_id"),
                "pack": pack["comments"],
                "pack item": card([item["post"] for item in pack["items"]]),
                "pack cover": card(pack["cover_items"]),
                "pack player": card(
                    client.get("/api/reels/feed", params={"pack_id": pack_id}).json()["items"], "post_id"),
            }
            assert shown == dict.fromkeys(shown, expected), name


def test_a_pack_reel_the_scan_missed_still_has_its_comments(app, people, monkeypatch):  # noqa: F811
    posts = [make_post(app, people.ids["ann"], f"p{index}") for index in range(3)]
    monkeypatch.setattr(reels, "_scan_cached", lambda db=None: [])
    talk(app, people, posts[0].id)
    pack_id = make_pack(app, people, [post.id for post in posts])
    entry = people.clients["viv"].get("/api/reels/feed", params={"pack_id": pack_id}).json()["items"][0]
    # No "comments": the player then fetches the list itself.
    assert entry["comments_count"] == EXPECTED["viv"] and "comments" not in entry


def test_the_number_follows_a_comment_added_and_deleted(app, people):  # noqa: F811
    post_id = make_post(app, people.ids["ann"], "p").id
    talk(app, people, post_id)
    viv = people.clients["viv"]

    def shown():
        return viv.get("/api/users/ann/posts").json()["items"][0]["comments_count"]

    added = viv.post(f"/api/posts/{post_id}/comments", json={"text": "new"}, headers=csrf_headers(viv))
    assert added.status_code == 200, added.text
    assert shown() == drawer(viv, post_id) == EXPECTED["viv"] + 1
    assert viv.delete(f"/api/comments/{added.json()['id']}", headers=csrf_headers(viv)).status_code == 200
    assert shown() == drawer(viv, post_id) == EXPECTED["viv"]


@contextmanager
def counted(app):  # noqa: F811
    """The statements a request sends, with nothing kept from an earlier one."""
    services.invalidate_reel_records()
    reels._payload_cache.update(records=None, entries={})
    statements = []
    engine = app.state.testing_session.kw["bind"]
    note = lambda *args: statements.append(args[2])  # noqa: E731
    event.listen(engine, "before_cursor_execute", note)
    try:
        yield statements
    finally:
        event.remove(engine, "before_cursor_execute", note)


@pytest.mark.parametrize("media_type", ["video", "image"])
@pytest.mark.parametrize("viewer", ["viv", "anyone"])
def test_a_page_costs_the_same_number_of_queries_however_many_posts(app, people, monkeypatch, viewer, media_type):  # noqa: F811
    client, viv = people.clients[viewer], people.clients["viv"]
    posts, costs = [], []
    monkeypatch.setattr(reels, "_scan_cached", lambda db=None: scan_items(posts))
    for size in (3, 12):
        for index in range(len(posts), size):
            post = make_post(app, people.ids["ann"], f"p{index}", title=f"Dune {index}", media_type=media_type)
            talk(app, people, post.id)
            assert viv.put(f"/api/posts/{post.id}/save", headers=csrf_headers(viv)).status_code == 200
            posts.append(post)
        pack_id = make_pack(app, people, [post.id for post in posts])
        cost = {}
        paths = ["/api/users/ann/posts", "/api/search/suggestions?q=dune&limit=12", "/api/reels", f"/api/packs/{pack_id}"]
        if viewer == "viv":
            paths.append("/api/users/me/saved")
        for path in paths:
            with counted(app) as statements:
                response = client.get(path)
            assert response.status_code == 200, response.text
            cost[path.replace(pack_id, "id")] = len(statements)
        costs.append(cost)
    assert costs[0] == costs[1]


def test_a_page_of_packs_counts_comments_in_one_query(app, people):  # noqa: F811
    posts = [make_post(app, people.ids["ann"], f"p{index}") for index in range(3)]
    for post in posts:
        talk(app, people, post.id)
    made = 0
    for size in (2, 6):
        while made < size:
            make_pack(app, people, [post.id for post in posts])
            made += 1
        for viewer in ("viv", "anyone"):
            for path in ("/api/packs", "/api/users/ann/packs"):
                with counted(app) as statements:
                    items = people.clients[viewer].get(path).json()["items"]
                assert [item["comments"] for item in items] == [EXPECTED[viewer] * 3] * size
                assert len([text for text in statements if "FROM comments" in text]) == 1, (viewer, path)


# --- Comments off --------------------------------------------------------------


def switch(client, post_id, on: bool):
    return client.patch(f"/api/posts/{post_id}", json={"comments_enabled": on}, headers=csrf_headers(client))


def test_comments_off_hides_and_refuses_them_and_on_brings_them_back(app, people, monkeypatch):  # noqa: F811
    ann, bob = people.clients["ann"], people.clients["bob"]
    post = make_post(app, people.ids["ann"], "p")
    monkeypatch.setattr(reels, "_scan_cached", lambda db=None: scan_items([post]))
    talk(app, people, post.id)
    pack_id = make_pack(app, people, [post.id])
    comment_id = post.id + "-ann"

    refused = switch(bob, post.id, False)
    assert refused.status_code == 403
    off = switch(ann, post.id, False)
    assert off.status_code == 200, off.text
    assert off.json()["post"]["comments_enabled"] is False and off.json()["post"]["comments_count"] == 0

    for client in (ann, bob, people.clients["anyone"]):
        listed = client.get(f"/api/posts/{post.id}/comments").json()
        assert listed["comments"] == [] and listed["comments_enabled"] is False
        tile = client.get("/api/reels").json()["videos"][0]
        assert (tile["comments_count"], tile["comments_enabled"]) == (0, False)
        reel = client.get("/api/reels/feed").json()["items"][0]
        assert (reel["comments"], reel["comments_count"], reel["comments_enabled"]) == ([], 0, False)
        assert client.get(f"/api/packs/{pack_id}").json()["pack"]["comments"] == 0
    for client in (ann, bob):  # the creator too
        for body in ({"text": "hello"}, {"text": "hello", "parent_id": comment_id}):
            answer = client.post(f"/api/posts/{post.id}/comments", json=body, headers=csrf_headers(client))
            # Not 401 or 403: the player reads those as "signed out".
            assert answer.status_code == 409 and answer.json()["detail"]["code"] == "COMMENTS_OFF"
    liked = bob.put(f"/api/comments/{comment_id}/like", headers=csrf_headers(bob))
    assert liked.status_code == 404 and liked.json()["detail"]["code"] == "COMMENT_NOT_FOUND"
    # The creator can still delete one, and so can its author.
    assert ann.delete(f"/api/comments/{post.id}-cat", headers=csrf_headers(ann)).status_code == 200
    assert bob.delete(f"/api/comments/{post.id}-bob", headers=csrf_headers(bob)).status_code == 200

    # An edit that does not name the setting keeps it.
    renamed = ann.patch(f"/api/posts/{post.id}", json={"title": "x"}, headers=csrf_headers(ann))
    assert renamed.json()["post"]["comments_enabled"] is False
    assert switch(ann, post.id, True).json()["post"]["comments_count"] == EXPECTED["ann"] - 2
    assert drawer(bob, post.id) == EXPECTED["bob"] - 2
    assert bob.post(f"/api/posts/{post.id}/comments", json={"text": "back"}, headers=csrf_headers(bob)).status_code == 200


def test_comments_are_on_by_default_and_the_export_carries_the_setting(app, people):  # noqa: F811
    post_id = make_post(app, people.ids["ann"], "p").id
    ann = people.clients["ann"]
    assert ann.get(f"/api/posts/{post_id}").json()["post"]["comments_enabled"] is True
    assert ann.get(f"/api/posts/{post_id}/comments").json()["comments_enabled"] is True
    assert uploads.PublishRequest(title="t", kind="video", stage_id="s").comments_enabled is True
    switch(ann, post_id, False)
    with app.state.testing_session() as db:
        assert account_export._posts(db, people.ids["ann"])[0]["comments_enabled"] is False


@pytest.mark.parametrize("index", [0, 1])
def test_the_comments_enabled_migration_round_trips(tmp_path, monkeypatch, index):
    urls = _urls(tmp_path)
    if index >= len(urls):
        pytest.skip("SX_TEST_POSTGRES_URL is not set")
    config = _alembic(urls[index], monkeypatch)
    engine = sa.create_engine(urls[index])
    _reset_postgres(engine)

    def columns():
        return {column["name"] for column in sa.inspect(engine).get_columns("posts")}

    try:
        command.upgrade(config, "20261225_0039")
        assert "comments_enabled" not in columns()
        _insert_post(engine)
        command.upgrade(config, "20261225_0040")
        with engine.connect() as connection:
            assert bool(connection.execute(sa.text("SELECT comments_enabled FROM posts")).scalar_one()) is True
        command.downgrade(config, "20261225_0039")
        assert "comments_enabled" not in columns()
        command.upgrade(config, "20261225_0040")
        assert "comments_enabled" in columns()
    finally:
        engine.dispose()
