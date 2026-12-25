"""Push notifications to the phone app: who gets one, what it says, and when a phone is forgotten. Nothing is sent."""

from __future__ import annotations

from alembic import command
from argon2 import PasswordHasher
from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest
import sqlalchemy as sa
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server.routers import account_safety, messages, push as push_routes, social, support
from server.social import auth, push
from server.social.database import Base, get_db
from server.social.models import AuthSession, PushToken, User, utcnow
from tests.test_account_data import PASSWORD, person, send
from tests.test_migration_post_projection import _alembic, _reset_postgres, _urls

ANN, BOB, BOB_TABLET = (f"ExponentPushToken[{name}]" for name in ("ann-1", "bob-1", "bob-2"))


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setenv("SX_MESSAGE_ENCRYPTION_KEY", "test-only-message-key-with-at-least-32-chars")
    monkeypatch.setenv("SX_PUSH_ENABLED", "1")
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    engine = create_engine("sqlite:///" + str(tmp_path / "push.db"), connect_args={"check_same_thread": False})
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    Base.metadata.create_all(engine)
    application = FastAPI()
    for module in (account_safety, messages, push_routes, social, support):
        application.include_router(module.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    application.state.Session = Session
    yield application
    engine.dispose()


@pytest.fixture
def sent(monkeypatch):
    """What would have gone to Expo. ``sent.answer`` changes the ticket of a token."""
    class Sent(list):
        answer = {}

    out = Sent()

    def post(url, *, json, timeout):
        assert url == push.SEND_URL
        out.extend(json)
        tickets = [out.answer.get(row["to"], {"status": "ok", "id": "t"}) for row in json]
        return httpx.Response(200, json={"data": tickets}, request=httpx.Request("POST", url))

    monkeypatch.setattr(push.httpx, "post", post)
    return out


def call(client, method, path, **kwargs):
    return client.request(method, path, headers={"x-csrf-token": client.cookies.get("echo_csrf")}, **kwargs)


def register(client, token):
    response = call(client, "PUT", "/api/push/token", json={"token": token})
    assert response.status_code == 200, response.text
    return response.json()["registered"]


def tokens(app) -> set[str]:
    with app.state.Session() as db:
        return {token for (token,) in db.query(PushToken.token)}


@pytest.fixture
def pair(app):
    ann, _ = person(app, "ann")
    bob, _ = person(app, "bob")
    assert register(ann, ANN) and register(bob, BOB)
    return ann, bob


def test_a_message_reaches_the_other_phone_without_its_text(pair, sent):
    ann, bob = pair
    send(ann, "bob", "the secret plan")
    [request] = sent
    conversation_id = request["data"]["conversation_id"]
    assert request == {
        "to": BOB, "title": "New message request", "body": "@ann wants to write to you.", "sound": "default",
        "channelId": "messages", "badge": 1, "data": {"type": "request", "conversation_id": conversation_id},
    }
    sent.clear()
    send(bob, "ann", "the secret answer")
    [message] = sent
    assert (message["to"], message["title"], message["body"]) == (ANN, "New message", "@bob sent you a message.")
    assert message["data"] == {"type": "message", "conversation_id": conversation_id}
    assert "secret" not in str(sent)


def test_a_notice_reaches_the_phone_without_its_text(app, pair, sent):
    ann, bob = pair
    with app.state.Session() as db:
        db.query(User).filter(User.username_norm == "ann").update({User.role: "moderator"})
        db.commit()
    assert call(bob, "POST", "/api/support", json={
        "category": "account", "subject": "Hello", "body": "A question", "email": "bob@example.com",
    }).status_code == 202
    request_id = bob.get("/api/support/mine").json()["requests"][0]["id"]
    reply = call(ann, "POST", f"/api/moderation/support/{request_id}/reply", json={"body": "A private answer"})
    assert reply.status_code == 200, reply.text
    assert [(row["to"], row["body"], row["data"]) for row in sent] == [(BOB, "You have a new notice.", {"type": "notice"})]


def test_off_by_default(app, pair, sent, monkeypatch):
    monkeypatch.delenv("SX_PUSH_ENABLED")
    ann, bob = pair
    assert ann.get("/api/messages/capabilities").json()["push"] == {"available": False}
    assert not register(bob, BOB_TABLET) and tokens(app) == {ANN, BOB}
    send(ann, "bob", "hello")
    assert sent == []


@pytest.mark.parametrize("ending", ["sign out", "revoked", "expired", "removed"])
def test_a_phone_that_is_signed_out_gets_nothing(app, pair, sent, ending):
    ann, bob = pair
    if ending == "sign out":
        assert call(bob, "POST", "/api/auth/logout").status_code == 200
        assert tokens(app) == {ANN}
    elif ending == "removed":
        assert call(bob, "DELETE", "/api/push/token").status_code == 200
        assert tokens(app) == {ANN}
    else:
        field = AuthSession.revoked_at if ending == "revoked" else AuthSession.expires_at
        with app.state.Session() as db:
            db.query(AuthSession).update({field: utcnow()})
            db.query(AuthSession).filter(
                AuthSession.user_id == db.query(User.id).filter(User.username_norm == "ann").scalar_subquery()
            ).update({AuthSession.revoked_at: None, AuthSession.expires_at: utcnow().replace(year=2099)}, synchronize_session=False)
            db.commit()
    send(ann, "bob", "hello")
    assert sent == []


def test_every_phone_of_a_person_and_the_last_person_of_a_phone(app, pair, sent):
    ann, bob = pair
    tablet = TestClient(app)
    assert tablet.post("/api/auth/login", json={"identifier": "bob", "password": PASSWORD}).status_code == 200
    register(tablet, BOB_TABLET)
    send(ann, "bob", "hello")
    assert {row["to"] for row in sent} == {BOB, BOB_TABLET}
    # Ann takes over the tablet, and Bob's phone gets a new address.
    register(ann, BOB_TABLET)
    register(bob, "ExponentPushToken[bob-3]")
    sent.clear()
    send(bob, "ann", "hello")
    assert {row["to"] for row in sent} == {BOB_TABLET}
    assert tokens(app) == {BOB_TABLET, "ExponentPushToken[bob-3]"}


def test_a_removed_app_is_forgotten_and_an_outage_is_not_an_error(app, pair, sent, monkeypatch, caplog):
    ann, bob = pair
    sent.answer = {BOB: {"status": "error", "message": "x", "details": {"error": "DeviceNotRegistered"}}}
    send(ann, "bob", "hello")
    assert tokens(app) == {ANN}

    def down(*_args, **_kwargs):
        raise httpx.ConnectError(f"no route for {ANN}")

    monkeypatch.setattr(push.httpx, "post", down)
    send(bob, "ann", "hello")
    assert tokens(app) == {ANN}
    assert "ConnectError" in caplog.text and ANN not in caplog.text


def test_a_closed_account_leaves_no_phone_and_no_age_group(app, pair):
    _ann, bob = pair
    with app.state.Session() as db:
        bob_id = db.query(User.id).filter(User.username_norm == "bob").scalar()
        db.query(User).filter(User.id == bob_id).update({User.age_band: "18+"})
        db.commit()
    response = call(bob, "DELETE", "/api/users/me", json={"confirmation": "DELETE", "current_password": PASSWORD})
    assert response.status_code == 200, response.text
    assert tokens(app) == {ANN}
    with app.state.Session() as db:
        assert db.get(User, bob_id).age_band is None


@pytest.mark.parametrize("token", ["", "abc", "ExponentPushToken[a b]", "ExponentPushToken[" + "a" * 200 + "]"])
def test_only_an_expo_token_is_taken(pair, token):
    assert call(pair[0], "PUT", "/api/push/token", json={"token": token}).status_code == 422


def test_the_migration_round_trips(tmp_path, monkeypatch):
    for url in _urls(tmp_path):
        config = _alembic(url, monkeypatch)
        engine = sa.create_engine(url)
        _reset_postgres(engine)
        try:
            command.upgrade(config, "20261225_0040")
            assert "push_tokens" in sa.inspect(engine).get_table_names()
            command.downgrade(config, "20261225_0039")
            assert "push_tokens" not in sa.inspect(engine).get_table_names()
        finally:
            command.upgrade(config, "head")
            engine.dispose()
