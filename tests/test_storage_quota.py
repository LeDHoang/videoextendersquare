"""Per-user storage quota on published media (server/storage_quota.py). Unset means no limit."""

from __future__ import annotations

from fastapi import HTTPException
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server import storage_quota
from server.routers import uploads
from server.social.database import Base
from server.social.models import Post, User, utcnow
from test_media_store import register
from test_publish_background import setup  # noqa: F401

MB = 1024 * 1024


@pytest.fixture
def db(tmp_path):
    engine = create_engine("sqlite:///" + str(tmp_path / "quota.db"))
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as session:
        yield session
    engine.dispose()


def user(db, name, account_type="real"):
    row = User(id=name, username=name, username_norm=name, account_type=account_type)
    db.add(row)
    db.flush()
    return row


def post(db, owner, name, files, *, deleted=False):
    db.add(Post(
        owner_id=owner.id, media_path=f"uploads/{name}.mp4", media_type="video", title=name, caption="", location={},
        source="upload", status="deleted" if deleted else "published", media_files=files,
        deleted_at=utcnow() if deleted else None,
    ))
    db.flush()


def test_usage_counts_every_stored_file_of_live_posts_only(db):
    ann, bob = user(db, "ann"), user(db, "bob")
    post(db, ann, "a", {"uploads/a.mp4": {"bytes": 5}, "uploads/a-poster.jpg": {"bytes": 2}})
    post(db, ann, "b", {"uploads/b.mp4": {"bytes": 1}})
    post(db, ann, "unrecorded", None)
    post(db, ann, "gone", {"uploads/gone.mp4": {"bytes": 100}}, deleted=True)
    post(db, bob, "c", {"uploads/c.mp4": {"bytes": 1000}})
    assert storage_quota.used_bytes(db, ann.id) == 8


@pytest.mark.parametrize("value", [None, "", "0", "-5", "lots"])
def test_no_limit_unless_one_is_set(db, monkeypatch, value):
    monkeypatch.delenv("SX_STORAGE_QUOTA_MB", raising=False)
    if value is not None:
        monkeypatch.setenv("SX_STORAGE_QUOTA_MB", value)
    ann = user(db, "ann")
    storage_quota.check(db, ann, 10**15)
    assert storage_quota.usage(db, ann) == {"used_bytes": 0, "limit_bytes": None}


def test_a_publish_over_the_limit_is_refused_with_the_numbers(db, monkeypatch):
    monkeypatch.setenv("SX_STORAGE_QUOTA_MB", "10")
    ann = user(db, "ann")
    post(db, ann, "a", {"uploads/a.mp4": {"bytes": 8 * MB}})
    storage_quota.check(db, ann, 2 * MB)
    with pytest.raises(HTTPException) as refused:
        storage_quota.check(db, ann, 2 * MB + 1)
    assert refused.value.status_code == 413
    detail = refused.value.detail
    assert detail["code"] == "STORAGE_QUOTA_EXCEEDED"
    assert detail["used_bytes"] == 8 * MB and detail["limit_bytes"] == 10 * MB
    assert "8 MB of 10 MB" in detail["message"] and "Delete" in detail["message"]


@pytest.mark.parametrize("account_type", ["demo", "system"])
def test_seeded_accounts_have_no_limit(db, monkeypatch, account_type):
    monkeypatch.setenv("SX_STORAGE_QUOTA_MB", "10")
    seeded = user(db, "seeded", account_type)
    post(db, seeded, "a", {"uploads/a.mp4": {"bytes": 9800 * MB}})
    storage_quota.check(db, seeded, 100 * MB)
    assert storage_quota.usage(db, seeded)["limit_bytes"] is None


def test_publish_stores_nothing_when_the_limit_is_reached(setup, tmp_path, monkeypatch):  # noqa: F811
    client, Session, s3, _ffmpeg, _futures = setup
    monkeypatch.setenv("SX_STORAGE_QUOTA_MB", "1")
    register(client, "quota_user")
    source = tmp_path / "clip.mp4"
    source.write_bytes(b"x" * (MB + 1))
    monkeypatch.setattr(uploads, "_resolve_source", lambda *args: (str(source), "clip.mp4"))
    before = dict(s3.objects)
    refused = client.post(
        "/api/uploads/publish", json={"kind": "video", "stage_id": "s1", "title": "Big"},
        headers={"x-csrf-token": client.cookies.get("echo_csrf")},
    )
    assert refused.status_code == 413 and refused.json()["detail"]["code"] == "STORAGE_QUOTA_EXCEEDED"
    assert s3.objects == before
    with Session() as session:
        assert session.query(Post).count() == 0
