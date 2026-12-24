"""What people get about themselves: GET /api/users/me/export and /api/users/me/storage."""

from __future__ import annotations

import json
from uuid import uuid4

from argon2 import PasswordHasher
from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from verified_signup import register_verified
from server.routers import account_data, account_safety, messages, social
from server.social import auth
from server.social.database import Base, get_db
from server.social.models import (
    AuthSession, Comment, CommentLike, CreditLedgerEntry, DirectMessage, FalCredential, Follow, Notice, Post, PostLike,
    PostSave, ReelPack, ReelPackItem, ReelPackSave, Report, StaffAction, StripePurchase, SupportReply, SupportRequest,
    UploadTrace, User, UserBlock, utcnow,
)

PASSWORD = "correct-horse-battery-99"


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setenv("SX_MESSAGE_ENCRYPTION_KEY", "test-only-message-key-with-at-least-32-chars")
    monkeypatch.setenv("SX_MEDIA_BASE_URL", "https://media.example.com")
    monkeypatch.setenv("R2_PUBLIC_BUCKET", "bucket")
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    engine = create_engine("sqlite:///" + str(tmp_path / "data.db"), connect_args={"check_same_thread": False})
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    Base.metadata.create_all(engine)
    application = FastAPI()
    for module in (account_data, account_safety, messages, social):
        application.include_router(module.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    application.state.Session = Session
    yield application
    engine.dispose()


def person(app, name) -> tuple[TestClient, str]:
    client = TestClient(app)
    response = register_verified(client, json={
        "email": f"{name}@example.com", "username": name, "password": PASSWORD, "accept_terms": True,
    })
    assert response.status_code == 200, response.text
    return client, response.json()["user"]["id"]


def send(client, to, text):
    response = client.post(
        "/api/messages/direct", json={"username": to, "kind": "text", "text": text, "client_id": str(uuid4())},
        headers={"x-csrf-token": client.cookies.get("echo_csrf")},
    )
    assert response.status_code == 200, response.text


def a_post(db, owner_id, name, **fields) -> Post:
    row = Post(**{
        "owner_id": owner_id, "media_path": f"uploads/{name}.mp4", "media_type": "video", "title": name,
        "caption": f"{name} caption", "location": {}, "source": "upload", "status": "published",
        "media_files": {f"uploads/{name}.mp4": {"bytes": 7}}, **fields,
    })
    db.add(row)
    db.flush()
    return row


@pytest.fixture
def filled(app):
    """ann with something in every section, and bob and eve around them."""
    ann, ann_id = person(app, "ann")
    bob, bob_id = person(app, "bob")
    eve, eve_id = person(app, "eve")
    send(ann, "bob", "hello bob")
    send(bob, "ann", "hi ann")
    send(eve, "bob", "eve-to-bob-private")
    with app.state.Session() as db:
        mine, theirs = a_post(db, ann_id, "mine"), a_post(db, bob_id, "theirs", caption="bob-private-caption")
        gone = a_post(db, ann_id, "gone", status="deleted", deleted_at=utcnow(), media_purged_at=utcnow())
        comment = Comment(post_id=theirs.id, author_id=ann_id, text="nice one")
        their_comment = Comment(post_id=mine.id, author_id=bob_id, text="bob-comment-text")
        pack = ReelPack(owner_id=ann_id, title="My pack", status="published")
        request = SupportRequest(
            category="bug", user_id=ann_id, email="ann@example.com", subject="Help", body="It broke",
            moderator_note="SECRET-staff-note", handled_by_id=bob_id, ip_hash="SECRET-ip-hash",
        )
        db.add_all([comment, their_comment, pack, request])
        db.flush()
        db.add_all([
            ReelPackItem(pack_id=pack.id, post_id=mine.id, position=0),
            PostLike(user_id=ann_id, post_id=theirs.id), PostSave(user_id=ann_id, post_id=theirs.id),
            PostLike(user_id=eve_id, post_id=mine.id),
            CommentLike(user_id=ann_id, comment_id=their_comment.id), ReelPackSave(user_id=ann_id, pack_id=pack.id),
            Follow(follower_id=ann_id, followee_id=bob_id), Follow(follower_id=eve_id, followee_id=ann_id),
            UserBlock(blocker_id=ann_id, blocked_id=eve_id), UserBlock(blocker_id=bob_id, blocked_id=ann_id),
            SupportReply(request_id=request.id, author_id=bob_id, body="Fixed now", email_status="sent"),
            Notice(user_id=ann_id, kind="k", title="A notice", body="Its text", link="/x", email_status="none"),
            CreditLedgerEntry(
                user_id=ann_id, entry_type="grant", source="admin", delta_available=50, balance_available=50,
                balance_reserved=0, idempotency_key="SECRET-idempotency", reference_type="staff_action",
                details={"actor": "SECRET-staff-name", "reason": "SECRET-staff-reason"},
            ),
            StripePurchase(
                user_id=ann_id, pack_id="starter", stripe_price_id="SECRET-price", checkout_session_id="SECRET-session",
                amount_total_cents=500, credits=500,
            ),
            FalCredential(user_id=ann_id, ciphertext="SECRET-fal"),
            Report(reporter_id=ann_id, target_type="post", target_id=theirs.id, reason="spam", details="my words",
                   status="dismissed", resolution="SECRET-resolution"),
            Report(reporter_id=bob_id, target_type="user", target_id=ann_id, reason="spam", details="SECRET-about-ann"),
            StaffAction(action="user.suspend", target_type="user", target_id=ann_id, reason="SECRET-audit"),
            UploadTrace(id="t1", user_id=ann_id, filename="holiday.mp4", kind="video", status="published",
                        error="SECRET-/srv/path"),
            UploadTrace(id="t2", user_id=bob_id, filename="bob-private.mp4", kind="video"),
        ])
        db.commit()
        ids = {"mine": mine.id, "theirs": theirs.id, "gone": gone.id}
    return ann, ids


def test_the_export_holds_everything_the_person_did(filled):
    ann, ids = filled
    response = ann.get("/api/users/me/export")
    assert response.status_code == 200, response.text
    assert response.headers["content-disposition"].startswith('attachment; filename="echo-export-ann-')
    assert "no-store" in response.headers["cache-control"]
    data = response.json()
    assert data["profile"]["username"] == "ann" and data["profile"]["email"] == "ann@example.com"
    posts = {post["id"]: post for post in data["posts"]}
    assert set(posts) == {ids["mine"], ids["gone"]}
    assert posts[ids["mine"]]["media"] == ["https://media.example.com/uploads/mine.mp4"]
    assert posts[ids["mine"]]["caption"] == "mine caption"
    assert posts[ids["gone"]]["media"] == [] and posts[ids["gone"]]["deleted_at"]
    assert [row["text"] for row in data["comments"]] == ["nice one"]
    assert [row["post_id"] for row in data["likes"]["posts"]] == [ids["theirs"]]
    assert len(data["likes"]["comments"]) == 1
    assert [row["post_id"] for row in data["saved"]["posts"]] == [ids["theirs"]] and len(data["saved"]["packs"]) == 1
    assert [row["username"] for row in data["following"]] == ["bob"]
    assert [row["username"] for row in data["followers"]] == ["eve"]
    assert [row["username"] for row in data["blocked"]] == ["eve"]
    assert data["packs"][0]["title"] == "My pack" and data["packs"][0]["posts"] == [ids["mine"]]
    assert sorted((row["from"], row["to"], row["text"]) for row in data["messages"]) == [
        ("ann", "bob", "hello bob"), ("bob", "ann", "hi ann"),
    ]
    assert data["support_requests"][0]["body"] == "It broke"
    assert [reply["body"] for reply in data["support_requests"][0]["replies"]] == ["Fixed now"]
    assert [row["title"] for row in data["notices"]] == ["A notice"]
    assert [(row["type"], row["credits"]) for row in data["credits"]] == [("grant", 50)]
    assert data["purchases"][0]["credits"] == 500
    assert [(row["details"], row["status"]) for row in data["reports"]] == [("my words", "reviewed")]
    assert [row["filename"] for row in data["uploads"]] == ["holiday.mp4"]


def test_the_export_leaks_nothing_internal_and_nobody_elses_data(app, filled):
    ann, _ids = filled
    text = ann.get("/api/users/me/export").text
    assert "SECRET" not in text
    for private in ("eve-to-bob-private", "bob-private-caption", "bob-comment-text", "bob-private.mp4", "bob@example.com", "eve@example.com"):
        assert private not in text
    with app.state.Session() as db:
        stored = [user.password_hash for user in db.query(User)]
        stored += [value for row in db.query(AuthSession) for value in (row.token_hash, row.csrf_hash, row.ip_hash, row.device_hash)]
        stored += [row.payload_ciphertext for row in db.query(DirectMessage)]
    for secret in filter(None, stored):
        assert secret not in text
    keys = set()

    def walk(value):
        if isinstance(value, dict):
            keys.update(value)
            for item in value.values():
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    walk(json.loads(text))
    assert not [key for key in keys if any(word in key for word in ("hash", "token", "cipher", "secret", "note", "moderator", "resolution"))]


def test_deleted_messages_and_closed_accounts_stay_out(app, filled):
    ann, _ids = filled
    with app.state.Session() as db:
        db.query(DirectMessage).filter(DirectMessage.sender_id == db.query(User.id).filter(User.username == "ann").scalar()).update(
            {DirectMessage.deleted_at: utcnow()}, synchronize_session=False,
        )
        db.commit()
    assert [row["text"] for row in ann.get("/api/users/me/export").json()["messages"]] == ["hi ann"]
    with app.state.Session() as db:
        account_safety.erase_account(db, db.query(User).filter(User.username == "bob").one())
    data = ann.get("/api/users/me/export").json()
    assert data["messages"] == [] and data["following"] == []


def test_the_export_needs_a_sign_in_and_is_rate_limited(app, filled):
    ann, _ids = filled
    assert TestClient(app).get("/api/users/me/export").status_code == 401
    codes = [ann.get("/api/users/me/export").status_code for _ in range(account_data.EXPORTS_PER_DAY + 1)]
    assert codes == [200] * account_data.EXPORTS_PER_DAY + [429]


def test_storage_usage_is_the_callers_own(app, filled, monkeypatch):
    ann, _ids = filled
    assert ann.get("/api/users/me/storage").json() == {"used_bytes": 7, "limit_bytes": None}
    monkeypatch.setenv("SX_STORAGE_QUOTA_MB", "5")
    assert ann.get("/api/users/me/storage").json() == {"used_bytes": 7, "limit_bytes": 5 * 1024 * 1024}
    assert TestClient(app).get("/api/users/me/storage").status_code == 401
