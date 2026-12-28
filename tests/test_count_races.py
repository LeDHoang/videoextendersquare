"""Likes, saves, comments, followers, views and posts are counted next to their rows. People acting at the
same moment must all be counted, and one action sent twice must count once.

The first tests give two sessions the same old count, which any database shows. The races need PostgreSQL,
because SQLite runs one writer at a time:

    SX_TEST_POSTGRES_URL=postgresql+psycopg://localhost:55432/race_test pytest -q tests/test_count_races.py

The database must be disposable: its tables are dropped and created again.
"""

from __future__ import annotations

import os
import threading
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server.routers import packs, social
from server.social import staff
from server.social.auth import AuthContext
from server.social.database import Base
from server.social.models import (
    Comment,
    CommentLike,
    Follow,
    Post,
    PostLike,
    PostSave,
    ReelPack,
    ReelPackItem,
    ReelPackLike,
    User,
)

POSTGRES_URL = os.environ.get("SX_TEST_POSTGRES_URL", "")
postgres_only = pytest.mark.skipif(not POSTGRES_URL, reason="SX_TEST_POSTGRES_URL is not set")

PEOPLE = 8
ROUNDS = 10
REQUEST = SimpleNamespace(headers={}, cookies={}, client=None)


@pytest.fixture
def Session(tmp_path, monkeypatch):
    engine = create_engine(POSTGRES_URL, pool_size=PEOPLE * 2) if POSTGRES_URL else create_engine(f"sqlite:///{tmp_path / 'counts.db'}")
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    monkeypatch.setattr(social.rate_limiter, "check", lambda *args, **kwargs: None)
    yield sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    engine.dispose()


@pytest.fixture
def ids(Session):
    """PEOPLE accounts, and a post, a comment and a collection of the owner."""
    with Session() as db:
        names = ["owner", *(f"person{index}" for index in range(PEOPLE))]
        users = [User(username=name, username_norm=name, display_name=name, status="active") for name in names]
        db.add_all(users)
        db.flush()
        owner = users[0]
        owner.post_count = 1
        post = Post(owner_id=owner.id, media_path="uploads/a.mp4", media_type="video", status="published", location={}, comment_count=1)
        pack = ReelPack(owner_id=owner.id, title="Pack", status="published", visibility="public")
        db.add_all([post, pack])
        db.flush()
        db.add(ReelPackItem(pack_id=pack.id, post_id=post.id, position=0))
        comment = Comment(post_id=post.id, author_id=owner.id, text="first")
        db.add(comment)
        db.commit()
        return SimpleNamespace(owner=owner.id, people=[user.id for user in users[1:]], post=post.id, comment=comment.id, pack=pack.id)


def _context(db, user_id):
    return SimpleNamespace(user=db.get(User, user_id))


def _read(db, model, row_id):
    """Load a row and keep it in the session, as a request that came earlier has it."""
    row = db.info.setdefault("read", {})[row_id] = db.get(model, row_id)
    return row


# What a person does, as (what is read before the action, the action). The routes read the same rows first.
def like(db, ids, user_id, on=True):
    post = db.get(Post, ids.post)
    return lambda: social.set_post_like(db, post, user_id, on)


def save(db, ids, user_id, on=True):
    post = db.get(Post, ids.post)
    return lambda: social.set_post_save(db, post, user_id, on)


def like_comment(db, ids, user_id, on=True):
    comment = db.get(Comment, ids.comment)
    return lambda: social.set_comment_like(db, comment, user_id, on)


def follow(db, ids, user_id, on=True):
    context, _owner = _context(db, user_id), _read(db, User, ids.owner)
    route = social.follow_user if on else social.unfollow_user
    return lambda: route("owner", REQUEST, context, db)


def like_pack(db, ids, user_id, on=True):
    context, _pack = _context(db, user_id), _read(db, ReelPack, ids.pack)
    if on:
        return lambda: packs.like_pack(ids.pack, context, db)
    return lambda: packs.unlike_pack(ids.pack, context, db)


def write_comment(db, ids, user_id):
    context, _post = _context(db, user_id), _read(db, Post, ids.post)
    return lambda: social.create_post_comment(ids.post, social.CommentRequest(text="hi"), REQUEST, context, db)


# action: (counted model, count, its id in ids, the rows counted, their link to it, rows there at the start)
TOGGLES = {
    like: (Post, "like_count", "post", PostLike, "post_id"),
    save: (Post, "save_count", "post", PostSave, "post_id"),
    like_comment: (Comment, "like_count", "comment", CommentLike, "comment_id"),
    follow: (User, "follower_count", "owner", Follow, "followee_id"),
    like_pack: (ReelPack, "like_count", "pack", ReelPackLike, "pack_id"),
}
toggles = pytest.mark.parametrize("action", list(TOGGLES), ids=lambda action: action.__name__)


def _shown_and_rows(Session, ids, action) -> tuple[int, int]:
    model, count, key, rows, link = TOGGLES[action]
    target = getattr(ids, key)
    with Session() as db:
        return getattr(db.get(model, target), count), db.query(rows).filter(getattr(rows, link) == target).count()


def _one_after_the_other(Session, *prepare) -> list:
    """Every session reads before the first one writes: the later ones act on an old count."""
    sessions = [Session() for _ in prepare]
    try:
        return [act() for act in [step(db) for step, db in zip(prepare, sessions)]]
    finally:
        for db in sessions:
            db.close()


def _race(Session, *prepare) -> list:
    """Every actor reads, then all act at once. Refusals (HTTPException) are returned; any other error fails the test."""
    start, results = threading.Barrier(len(prepare)), [None] * len(prepare)

    def run(index, step):
        with Session() as db:
            try:
                act = step(db)
                start.wait(20)
                results[index] = act()
            except Exception as exc:  # noqa: BLE001 - collected, asserted below
                results[index] = exc

    threads = [threading.Thread(target=run, args=item) for item in enumerate(prepare)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(60)
    assert not any(thread.is_alive() for thread in threads), "an action hangs"
    errors = [result for result in results if isinstance(result, Exception) and not isinstance(result, HTTPException)]
    assert not errors, errors
    return results


def _by(action, ids, user_id, on=True):
    return lambda db: action(db, ids, user_id, on)


@toggles
def test_an_old_count_loses_no_one(Session, ids, action):
    first, second = ids.people[:2]
    _one_after_the_other(Session, _by(action, ids, first), _by(action, ids, second))
    assert _shown_and_rows(Session, ids, action) == (2, 2)
    _one_after_the_other(Session, _by(action, ids, first, False), _by(action, ids, second, False))
    assert _shown_and_rows(Session, ids, action) == (0, 0)


def test_an_old_count_loses_no_comment(Session, ids):
    written = _one_after_the_other(Session, *(lambda db, person=person: write_comment(db, ids, person) for person in ids.people[:2]))
    with Session() as db:
        assert db.get(Post, ids.post).comment_count == 3
    author = ids.people[0]

    def delete(db):
        context, _post = _context(db, author), _read(db, Post, ids.post)
        return lambda: social.delete_social_comment(written[0]["id"], context, db)

    def staff_removal(db):
        _read(db, Post, ids.post)
        return lambda: (staff.remove_target(db, "comment", ids.comment), db.commit())

    _one_after_the_other(Session, delete, staff_removal)
    with Session() as db:
        assert db.get(Post, ids.post).comment_count == 1


def test_an_old_count_loses_no_view(Session, ids, monkeypatch):
    monkeypatch.setattr(social, "validate_origin", lambda request: None)
    monkeypatch.setattr(social, "ensure_anonymous_cookie", lambda request, response: "a" * 64)
    monkeypatch.setattr(social, "check_event_rate_limits", lambda *args: None)

    def view(person):
        def prepare(db):
            context, _post = AuthContext(user=db.get(User, person), session=None), _read(db, Post, ids.post)
            return lambda: social.record_view(ids.post, social.ViewRequest(completed=True), REQUEST, None, db, context)
        return prepare

    first, second = ids.people[:2]
    views = _one_after_the_other(Session, view(first), view(second), view(first))
    assert [reply["counted"] for reply in views] == [True, True, False]
    with Session() as db:
        assert db.get(Post, ids.post).view_count == 2


def test_the_reply_carries_the_new_count(Session, ids):
    first, second = ids.people[:2]
    likes = [reply["likes"] for reply in _one_after_the_other(Session, _by(like, ids, first), _by(like, ids, second))]
    follows = [reply["follower_count"] for reply in _one_after_the_other(Session, _by(follow, ids, first), _by(follow, ids, second))]
    assert likes == follows == [1, 2]


def test_an_unlike_never_goes_under_the_imported_likes(Session, ids):
    with Session() as db:
        post = db.get(Post, ids.post)
        post.legacy_like_count = post.like_count = 5
        db.add(PostLike(user_id=ids.people[0], post_id=ids.post))
        db.commit()
    with Session() as db:
        assert like(db, ids, ids.people[0], False)()["likes"] == 5


@postgres_only
@toggles
def test_people_at_the_same_moment_are_all_counted(Session, ids, action):
    _race(Session, *(_by(action, ids, person) for person in ids.people))
    assert _shown_and_rows(Session, ids, action) == (PEOPLE, PEOPLE)
    _race(Session, *(_by(action, ids, person, False) for person in ids.people))
    assert _shown_and_rows(Session, ids, action) == (0, 0)


@postgres_only
@toggles
def test_a_double_tap_counts_once(Session, ids, action):
    person = ids.people[0]
    for _ in range(ROUNDS):
        _race(Session, *[_by(action, ids, person)] * 3)
        assert _shown_and_rows(Session, ids, action) == (1, 1)
        # Someone else's stays counted while the double untap goes.
        _race(Session, _by(action, ids, ids.people[1]), *[_by(action, ids, person, False)] * 3)
        assert _shown_and_rows(Session, ids, action) == (1, 1)
        _race(Session, _by(action, ids, ids.people[1], False))


@postgres_only
def test_two_people_following_each_other_at_once(Session, ids):
    def follows(who, whom):
        def prepare(db):
            context = _context(db, ids.people[who])
            return lambda: social.follow_user(f"person{whom}", REQUEST, context, db)
        return prepare

    pairs = [(who, whom) for who in range(4) for whom in range(4) if who != whom]
    _race(Session, *(follows(*pair) for pair in pairs))
    with Session() as db:
        for person in ids.people[:4]:
            user = db.get(User, person)
            assert (user.follower_count, user.following_count) == (3, 3)


@postgres_only
def test_a_double_delete_counts_once(Session, ids):
    for _ in range(ROUNDS):
        with Session() as db:
            comment = Comment(post_id=ids.post, author_id=ids.people[0], text="again")
            post = Post(owner_id=ids.owner, media_path=f"uploads/{_}.mp4", media_type="video", status="published", location={})
            db.add_all([comment, post])
            db.get(Post, ids.post).comment_count += 1
            db.get(User, ids.owner).post_count += 1
            db.commit()
            comment_id, post_id = comment.id, post.id

        def by_author(db):
            context = _context(db, ids.people[0])
            return lambda: social.delete_social_comment(comment_id, context, db)

        def by_owner(db):
            context = _context(db, ids.owner)
            return lambda: social.delete_post(post_id, context, db)

        def by_staff(kind, target):
            return lambda db: lambda: (staff.remove_target(db, kind, target), db.commit())

        _race(Session, by_author, by_author, by_staff("comment", comment_id), by_owner, by_owner, by_staff("post", post_id))
        with Session() as db:
            assert db.get(Post, ids.post).comment_count == 1
            assert db.get(User, ids.owner).post_count == 1
