"""Age check, Terms notice, password-changed email, email change and signed-in devices.

Behaviour is written down in docs/account-security.md.
"""
from __future__ import annotations

from datetime import timedelta

from argon2 import PasswordHasher
from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
import sqlalchemy as sa
from alembic import command
from sqlalchemy.orm import sessionmaker

from server.routers import account_data, account_safety, account_security, social
from server.social import auth, email
from server.social.database import Base, get_db
from server.social.models import AuthSession, EmailChangeRequest, PasswordResetToken, User, utcnow
from tests.test_migration_post_projection import _alembic, _reset_postgres, _urls
from verified_signup import register_verified

PASSWORD = "correct-horse-battery-99"
NEW_PASSWORD = "another-horse-battery-77"
QUEST = (
    "Mozilla/5.0 (X11; Linux x86_64; Quest 3) AppleWebKit/537.36 (KHTML, like Gecko) "
    "OculusBrowser/35.2.0.1 Chrome/126.0.6478.122 VR Safari/537.36"
)
IPHONE = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) "
    "Version/18.1 Mobile/15E148 Safari/604.1"
)


@pytest.fixture
def mail(monkeypatch):
    """Every message the code hands to SMTP."""
    sent = []
    monkeypatch.setattr(email, "_deliver", lambda message: sent.append(message) or True)
    return sent


@pytest.fixture
def app(tmp_path, monkeypatch, mail):
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setattr(social, "REGISTRATION_ENABLED", True)
    monkeypatch.setenv("SX_REGISTRATION_ENABLED", "1")
    monkeypatch.setenv("SX_MESSAGE_ENCRYPTION_KEY", "test-only-message-key-with-at-least-32-chars")
    engine = sa.create_engine("sqlite:///" + str(tmp_path / "account.db"), connect_args={"check_same_thread": False})
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    Base.metadata.create_all(engine)
    application = FastAPI()
    for module in (account_data, account_safety, account_security, social):
        application.include_router(module.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    application.state.Session = Session
    yield application
    engine.dispose()


def person(app, name) -> TestClient:
    client = TestClient(app)
    response = register_verified(client, json={
        "email": f"{name}@example.com", "username": name, "password": PASSWORD, "accept_terms": True,
    })
    assert response.status_code == 200, response.text
    return client


def sign_in(app, name, password=PASSWORD, user_agent=None) -> TestClient:
    client = TestClient(app, headers={"user-agent": user_agent} if user_agent else None)
    response = client.post("/api/auth/login", json={"identifier": name, "password": password})
    assert response.status_code == 200, response.text
    return client


def mutate(client, method, path, body=None):
    return client.request(method, path, headers={"x-csrf-token": client.cookies.get("echo_csrf")}, json=body)


def code(response) -> str:
    return response.json()["detail"]["code"]


def set_user(app, name, **values):
    with app.state.Session() as db:
        db.query(User).filter(User.username_norm == name).update(values, synchronize_session=False)
        db.commit()


def get_user(app, name) -> User:
    with app.state.Session() as db:
        return db.query(User).filter(User.username_norm == name).one()


def notice(client):
    return client.get("/api/auth/me").json()["user"]["terms_notice"]


# --- Age check -------------------------------------------------------------


@pytest.mark.parametrize("extra", [{}, {"confirm_age": False}, {"confirm_age": "yes"}, {"confirm_age": 1}])
def test_sign_up_without_the_age_confirmation_is_refused(app, extra):
    response = TestClient(app).post("/api/auth/register", json={
        "email": "kid@example.com", "username": "kid", "password": PASSWORD, "accept_terms": True, **extra,
    })
    assert response.status_code in {400, 422}
    if response.status_code == 400:
        assert response.json()["detail"] == {
            "code": "AGE_NOT_CONFIRMED", "message": "You must confirm that you are 13 or older.", "field": "confirm_age",
        }
    with app.state.Session() as db:
        assert db.query(User).count() == 0


def test_sign_up_stores_when_the_age_was_confirmed(app):
    before = utcnow()
    person(app, "ann")
    confirmed = auth.aware(get_user(app, "ann").age_confirmed_at)
    assert before <= confirmed <= utcnow()


# --- Terms notice ----------------------------------------------------------


def test_a_new_account_has_no_notice(app):
    client = TestClient(app)
    created = register_verified(client, json={
        "email": "ann@example.com", "username": "ann", "password": PASSWORD, "accept_terms": True,
    })
    assert created.json()["user"]["terms_notice"] is None
    assert notice(client) is None


@pytest.mark.parametrize("stored", ["2026-01-01", None])
def test_an_older_or_missing_terms_version_raises_the_notice_until_accepted(app, stored):
    ann = person(app, "ann")
    set_user(app, "ann", terms_version=stored, terms_accepted_at=None)
    assert notice(ann) == {"version": social.TERMS_VERSION, "accept_terms": True, "confirm_age": False}
    refused = mutate(ann, "POST", "/api/users/me/terms", {"version": social.TERMS_VERSION})
    assert refused.status_code == 400 and code(refused) == "TERMS_NOT_ACCEPTED"
    accepted = mutate(ann, "POST", "/api/users/me/terms", {"version": social.TERMS_VERSION, "accept_terms": True})
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["user"]["terms_notice"] is None and notice(ann) is None
    row = get_user(app, "ann")
    assert row.terms_version == social.TERMS_VERSION and row.terms_accepted_at is not None


def test_a_version_newer_than_the_server_is_not_due(app):
    """A rollback of the server must not ask people to accept an older text."""
    ann = person(app, "ann")
    set_user(app, "ann", terms_version="2999-01-01")
    assert notice(ann) is None


def test_an_account_without_an_age_confirmation_confirms_it_in_the_same_notice(app):
    ann = person(app, "ann")
    set_user(app, "ann", age_confirmed_at=None, terms_version=None)
    assert notice(ann) == {"version": social.TERMS_VERSION, "accept_terms": True, "confirm_age": True}
    body = {"version": social.TERMS_VERSION, "accept_terms": True}
    refused = mutate(ann, "POST", "/api/users/me/terms", body)
    assert refused.status_code == 400 and code(refused) == "AGE_NOT_CONFIRMED"
    assert get_user(app, "ann").terms_version is None
    assert mutate(ann, "POST", "/api/users/me/terms", {**body, "confirm_age": True}).status_code == 200
    assert get_user(app, "ann").age_confirmed_at is not None and notice(ann) is None


def test_confirming_only_the_age_leaves_the_terms_record_alone(app):
    ann = person(app, "ann")
    set_user(app, "ann", age_confirmed_at=None)
    before = get_user(app, "ann").terms_accepted_at
    assert notice(ann) == {"version": social.TERMS_VERSION, "accept_terms": False, "confirm_age": True}
    assert mutate(
        ann, "POST", "/api/users/me/terms", {"version": social.TERMS_VERSION, "confirm_age": True},
    ).status_code == 200
    assert get_user(app, "ann").terms_accepted_at == before


def test_only_the_version_that_was_shown_can_be_accepted(app):
    ann = person(app, "ann")
    set_user(app, "ann", terms_version=None)
    stale = mutate(ann, "POST", "/api/users/me/terms", {"version": "2026-01-01", "accept_terms": True})
    assert stale.status_code == 409 and code(stale) == "TERMS_CHANGED"
    assert get_user(app, "ann").terms_version is None


def test_the_notice_locks_nobody_out(app):
    ann = person(app, "ann")
    set_user(app, "ann", terms_version=None, age_confirmed_at=None)
    assert ann.get("/api/users/ann").status_code == 200
    exported = ann.get("/api/users/me/export")
    assert exported.status_code == 200 and exported.json()["profile"]["age_confirmed_at"] is None
    deleted = mutate(ann, "DELETE", "/api/users/me", {"current_password": PASSWORD, "confirmation": "DELETE"})
    assert deleted.status_code == 200, deleted.text


# --- "Your password was changed" -------------------------------------------


def change_password(client):
    return mutate(client, "PATCH", "/api/auth/password", {"current_password": PASSWORD, "new_password": NEW_PASSWORD})


def reset_password(client, address):
    token = client.post("/api/auth/password-reset/request", json={"email": address}).json()["debug_token"]
    return client.post("/api/auth/password-reset/confirm", json={"token": token, "new_password": NEW_PASSWORD})


def test_a_password_change_is_emailed_to_the_owner(app, mail):
    ann = person(app, "ann")
    mail.clear()
    assert change_password(ann).status_code == 200
    assert [(message["To"], message["Subject"]) for message in mail] == [
        ("ann@example.com", "Your ECHO password was changed"),
    ]
    assert "/forgot-password" in mail[0].get_content()


def test_a_password_reset_is_emailed_to_the_owner(app, mail):
    person(app, "ann")
    mail.clear()
    assert reset_password(TestClient(app), "ann@example.com").status_code == 200
    assert [message["Subject"] for message in mail] == ["Reset your ECHO password", "Your ECHO password was changed"]


def test_a_refused_password_change_sends_nothing(app, mail):
    ann = person(app, "ann")
    mail.clear()
    refused = mutate(ann, "PATCH", "/api/auth/password", {"current_password": "wrong", "new_password": NEW_PASSWORD})
    assert refused.status_code == 400 and mail == []


def test_password_changes_are_limited_and_wrong_guesses_count(app, mail):
    alice, bob = person(app, "alice"), person(app, "bob")
    mail.clear()
    guess = {"current_password": "not-the-password", "new_password": NEW_PASSWORD}
    codes = [mutate(alice, "PATCH", "/api/auth/password", guess).status_code for _ in range(5)]
    right = change_password(alice)
    assert codes + [right.status_code] == [400] * 5 + [429]
    assert mail == []
    assert change_password(bob).status_code == 200  # the limit is per account


@pytest.mark.parametrize("how", ["change", "reset"])
def test_a_failed_email_does_not_fail_the_password_change(app, monkeypatch, how):
    ann = person(app, "ann")

    def broken(_message):
        raise OSError("smtp down")

    monkeypatch.setattr(email, "_deliver", broken)
    response = change_password(ann) if how == "change" else reset_password(TestClient(app), "ann@example.com")
    assert response.status_code == 200, response.text
    sign_in(app, "ann", NEW_PASSWORD)


# --- Change email ----------------------------------------------------------


def ask(client, address, password=PASSWORD):
    return mutate(client, "POST", "/api/users/me/email-change", {"new_email": address, "current_password": password})


def confirm(client, token):
    return client.post("/api/auth/confirm-email-change", json={"token": token})


def pending(client):
    response = client.get("/api/users/me/email-change")
    assert response.status_code == 200, response.text
    return response.json()["pending_email"]


def test_the_new_address_replaces_the_old_one_only_after_its_link_is_used(app, mail):
    ann = person(app, "ann")
    mail.clear()
    asked = ask(ann, "New@Example.com")
    assert asked.status_code == 202, asked.text
    assert get_user(app, "ann").email == "ann@example.com" and pending(ann) == "new@example.com"
    assert [message["To"] for message in mail] == ["new@example.com", "ann@example.com"]
    token = asked.json()["debug_token"]
    assert "/confirm-email?token=" + token in mail[0].get_content()
    # The old address hears of it at once, without the link.
    assert token not in mail[1].get_content() and "new@example.com" in mail[1].get_content()
    mail.clear()
    # The link works in a browser that is not signed in.
    done = confirm(TestClient(app), token)
    assert done.status_code == 200 and done.json() == {"ok": True, "email": "new@example.com"}
    row = get_user(app, "ann")
    assert (row.email, row.email_norm) == ("new@example.com", "new@example.com")
    assert pending(ann) is None
    assert [(message["To"], message["Subject"]) for message in mail] == [
        ("ann@example.com", "Your ECHO email address was changed"),
    ]
    sign_in(app, "new@example.com")


def test_a_wrong_password_starts_nothing(app, mail):
    ann = person(app, "ann")
    mail.clear()
    refused = ask(ann, "new@example.com", "wrong")
    assert refused.status_code == 400 and refused.json()["detail"]["field"] == "current_password"
    assert mail == [] and pending(ann) is None


def test_the_current_address_is_not_a_change(app):
    refused = ask(person(app, "ann"), "ANN@example.com")
    assert refused.status_code == 422 and code(refused) == "EMAIL_UNCHANGED"


def test_an_address_in_use_is_not_revealed(app, mail):
    ann, _bob = person(app, "ann"), person(app, "bob")
    free = ask(ann, "free@example.com")
    mail.clear()
    # Without the dev switch the two answers are the same, and so is what Settings shows afterwards.
    taken = ask(ann, "bob@example.com")
    assert taken.status_code == free.status_code == 202
    assert set(free.json()) - {"debug_token"} == set(taken.json()) == {"pending_email", "expires_at"}
    assert pending(ann) == "bob@example.com"
    to_bob = [message for message in mail if message["To"] == "bob@example.com"]
    assert [message["Subject"] for message in to_bob] == ["Your email address already has an ECHO account"]
    assert "token=" not in to_bob[0].get_content()


def test_the_owner_of_an_address_in_use_is_not_flooded(app, mail):
    person(app, "bob")
    for name in ("ann", "cat", "dan", "eve"):
        assert ask(person(app, name), "bob@example.com").status_code == 202
    assert len([m for m in mail if m["Subject"] == "Your email address already has an ECHO account"]) == 3


def test_a_link_works_once(app):
    ann = person(app, "ann")
    token = ask(ann, "new@example.com").json()["debug_token"]
    assert confirm(ann, token).status_code == 200
    again = confirm(ann, token)
    assert again.status_code == 400 and code(again) == "INVALID_EMAIL_CHANGE_TOKEN"


def test_a_link_expires(app):
    ann = person(app, "ann")
    token = ask(ann, "new@example.com").json()["debug_token"]
    with app.state.Session() as db:
        db.query(EmailChangeRequest).update({EmailChangeRequest.expires_at: utcnow() - timedelta(seconds=1)})
        db.commit()
    assert pending(ann) is None
    assert code(confirm(ann, token)) == "INVALID_EMAIL_CHANGE_TOKEN"
    # The next request clears lapsed addresses, whoever asked for them.
    ask(person(app, "bob"), "other@example.com")
    with app.state.Session() as db:
        assert [row.new_email for row in db.query(EmailChangeRequest)] == ["other@example.com"]


def test_a_second_request_and_a_cancel_retire_the_first_link(app):
    ann = person(app, "ann")
    first = ask(ann, "one@example.com").json()["debug_token"]
    second = ask(ann, "two@example.com").json()["debug_token"]
    assert confirm(ann, first).status_code == 400 and pending(ann) == "two@example.com"
    assert mutate(ann, "DELETE", "/api/users/me/email-change").status_code == 200
    assert pending(ann) is None and confirm(ann, second).status_code == 400
    assert get_user(app, "ann").email == "ann@example.com"


@pytest.mark.parametrize("how", ["change", "reset"])
def test_a_new_password_stops_a_waiting_email_change(app, how):
    """Someone who got in and asked for their own address loses that link too."""
    ann = person(app, "ann")
    token = ask(ann, "thief@example.com").json()["debug_token"]
    done = change_password(ann) if how == "change" else reset_password(TestClient(app), "ann@example.com")
    assert done.status_code == 200
    assert confirm(TestClient(app), token).status_code == 400
    assert get_user(app, "ann").email == "ann@example.com"


def test_confirming_stops_reset_links_and_keeps_sessions(app):
    ann, phone = person(app, "ann"), sign_in(app, "ann")
    anon = TestClient(app)
    reset = anon.post("/api/auth/password-reset/request", json={"email": "ann@example.com"}).json()["debug_token"]
    assert confirm(ann, ask(ann, "new@example.com").json()["debug_token"]).status_code == 200
    # Sent to the old inbox, which may no longer be the owner's.
    refused = anon.post("/api/auth/password-reset/confirm", json={"token": reset, "new_password": NEW_PASSWORD})
    assert refused.status_code == 400
    with app.state.Session() as db:
        assert db.query(PasswordResetToken).filter(PasswordResetToken.used_at.is_(None)).count() == 0
    assert phone.get("/api/auth/me").json()["user"]["email"] == "new@example.com"


def test_an_address_taken_before_the_link_is_used_stays_with_its_account(app):
    ann = person(app, "ann")
    token = ask(ann, "new@example.com").json()["debug_token"]
    person(app, "new")
    refused = confirm(ann, token)
    assert refused.status_code == 400 and code(refused) == "INVALID_EMAIL_CHANGE_TOKEN"
    assert get_user(app, "ann").email == "ann@example.com" and get_user(app, "new").email == "new@example.com"


def test_an_address_taken_in_the_same_moment_is_refused(app):
    """The unique index decides when both writes pass the check."""
    ann = person(app, "ann")
    token = ask(ann, "new@example.com").json()["debug_token"]

    def rival(_mapper, connection, _user):
        connection.execute(User.__table__.insert().values(
            username="rival", username_norm="rival", email="new@example.com", email_norm="new@example.com",
        ))

    sa.event.listen(User, "before_update", rival)
    try:
        refused = confirm(ann, token)
    finally:
        sa.event.remove(User, "before_update", rival)
    assert refused.status_code == 400 and code(refused) == "INVALID_EMAIL_CHANGE_TOKEN"
    assert get_user(app, "ann").email == "ann@example.com"


def test_an_unconfirmed_sign_up_does_not_hold_an_address(app):
    """Whoever opens the link owns the inbox; a sign-up nobody confirmed proves nothing."""
    ann = person(app, "ann")
    started = TestClient(app).post("/api/auth/register", json={
        "email": "new@example.com", "username": "squatter", "password": PASSWORD, "accept_terms": True, "confirm_age": True,
    })
    assert started.status_code == 202
    token = ask(ann, "new@example.com").json()["debug_token"]
    assert confirm(ann, token).status_code == 200
    with app.state.Session() as db:
        assert db.query(User).filter(User.username_norm == "squatter").count() == 0


def test_a_suspended_account_cannot_use_its_link(app):
    ann = person(app, "ann")
    token = ask(ann, "new@example.com").json()["debug_token"]
    set_user(app, "ann", status="suspended")
    assert confirm(TestClient(app), token).status_code == 400


def test_email_change_requests_are_limited(app):
    ann = person(app, "ann")
    # Wrong passwords count, so the form is no way to guess one.
    codes = [ask(ann, f"n{index}@example.com", "wrong").status_code for index in range(6)]
    assert codes == [400] * 5 + [429]


def test_confirm_attempts_are_limited(app):
    client = TestClient(app)
    codes = [confirm(client, f"guess-{index}").status_code for index in range(13)]
    assert codes == [400] * 12 + [429]


def test_a_failed_email_does_not_fail_the_change(app, monkeypatch):
    ann = person(app, "ann")

    def broken(_message):
        raise OSError("smtp down")

    monkeypatch.setattr(email, "_deliver", broken)
    asked = ask(ann, "new@example.com")
    assert asked.status_code == 202
    assert confirm(ann, asked.json()["debug_token"]).status_code == 200


def test_export_and_deletion_cover_the_waiting_address(app):
    ann = person(app, "ann")
    ask(ann, "new@example.com")
    profile = ann.get("/api/users/me/export").json()["profile"]
    assert profile["pending_email"] == "new@example.com" and profile["age_confirmed_at"]
    mutate(ann, "DELETE", "/api/users/me", {"current_password": PASSWORD, "confirmation": "DELETE"})
    with app.state.Session() as db:
        assert db.query(EmailChangeRequest).count() == 0


# --- Signed-in devices -----------------------------------------------------


def devices(client) -> list[dict]:
    response = client.get("/api/users/me/sessions")
    assert response.status_code == 200, response.text
    return response.json()["sessions"]


def test_devices_are_listed_by_name_with_this_one_marked(app):
    person(app, "ann")
    sign_in(app, "ann", user_agent=QUEST)
    phone = sign_in(app, "ann", user_agent=IPHONE)
    rows = devices(phone)
    assert rows[0]["device"] == "Safari on iPhone" and rows[0]["current"] is True
    assert {row["device"] for row in rows} == {"Safari on iPhone", "Meta Quest Browser on Quest 3", "Unknown device"}
    assert [row["current"] for row in rows].count(True) == 1
    assert set(rows[0]) == {"id", "device", "current", "signed_in_at", "last_used_at"}


def test_the_list_never_shows_a_session_secret(app):
    ann = person(app, "ann")
    text = ann.get("/api/users/me/sessions").text
    with app.state.Session() as db:
        row = db.query(AuthSession).one()
    secrets = [row.token_hash, row.csrf_hash, row.ip_hash, row.device_hash, *ann.cookies.values()]
    assert not [secret for secret in secrets if secret and secret in text]


def test_one_device_can_be_signed_out(app):
    ann, phone, quest = person(app, "ann"), sign_in(app, "ann", user_agent=IPHONE), sign_in(app, "ann", user_agent=QUEST)
    phone_id = next(row["id"] for row in devices(ann) if row["device"] == "Safari on iPhone")
    assert mutate(ann, "DELETE", f"/api/users/me/sessions/{phone_id}").status_code == 200
    assert phone.get("/api/auth/me").json()["user"] is None
    assert quest.get("/api/auth/me").json()["user"] and ann.get("/api/auth/me").json()["user"]
    assert len(devices(ann)) == 2
    assert mutate(ann, "DELETE", f"/api/users/me/sessions/{phone_id}").status_code == 404


def test_all_other_devices_can_be_signed_out(app):
    ann, bob = person(app, "ann"), person(app, "bob")
    others = [sign_in(app, "ann") for _ in range(2)]
    response = mutate(ann, "DELETE", "/api/users/me/sessions")
    assert response.status_code == 200 and response.json() == {"signed_out": 2}
    assert [client.get("/api/auth/me").json()["user"] for client in others] == [None, None]
    assert [row["current"] for row in devices(ann)] == [True]
    assert bob.get("/api/auth/me").json()["user"]


def test_another_persons_device_is_not_found(app):
    ann, bob = person(app, "ann"), person(app, "bob")
    bobs = devices(bob)[0]["id"]
    refused = mutate(ann, "DELETE", f"/api/users/me/sessions/{bobs}")
    assert refused.status_code == 404 and code(refused) == "SESSION_NOT_FOUND"
    assert bob.get("/api/auth/me").json()["user"]


def test_this_device_is_signed_out_with_the_sign_out_button_only(app):
    ann = person(app, "ann")
    refused = mutate(ann, "DELETE", f"/api/users/me/sessions/{devices(ann)[0]['id']}")
    assert refused.status_code == 400 and code(refused) == "CURRENT_SESSION"
    assert ann.get("/api/auth/me").json()["user"]


def test_ended_sessions_are_not_listed(app):
    ann = person(app, "ann")
    sign_in(app, "ann")
    with app.state.Session() as db:
        newest = db.query(AuthSession).order_by(AuthSession.created_at.desc()).first()
        newest.expires_at = utcnow() - timedelta(seconds=1)
        db.commit()
    assert len(devices(ann)) == 1


@pytest.mark.parametrize("user_agent, name", [
    (QUEST, "Meta Quest Browser on Quest 3"),
    (QUEST.replace("Quest 3)", "Quest 3S)"), "Meta Quest Browser on Quest 3S"),
    (IPHONE, "Safari on iPhone"),
    (IPHONE.replace("Version/18.1", "CriOS/131.0"), "Chrome on iPhone"),
    ("Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/132.0 Mobile Safari/605.1.15", "Firefox on iPad"),
    ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "Chrome on Mac"),
    ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0", "Edge on Windows"),
    ("Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36", "Samsung Internet on Android"),
    ("Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "Chrome on ChromeOS"),
    ("Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0", "Firefox on Linux"),
    ("Mozilla/5.0 (Windows NT 10.0) Something/1.0", "Browser on Windows"),
    ("ECHO/1.0.0 (iPhone)", "ECHO app on iPhone"),
    ("ECHO/1.0.0 (Android)", "ECHO app on Android"),
    ("python-requests/2.32", "Unknown device"),
    ("", "Unknown device"),
])
def test_device_names(user_agent, name):
    assert account_security.device_name(user_agent) == name


# --- Migration 20261225_0039 -----------------------------------------------


@pytest.mark.parametrize("index", [0, 1])
def test_the_account_security_migration_round_trips(tmp_path, monkeypatch, index):
    urls = _urls(tmp_path)
    if index >= len(urls):
        pytest.skip("SX_TEST_POSTGRES_URL is not set")
    config = _alembic(urls[index], monkeypatch)
    engine = sa.create_engine(urls[index])
    _reset_postgres(engine)

    def state():
        inspector = sa.inspect(engine)
        columns = {column["name"] for column in inspector.get_columns("users")}
        return "age_confirmed_at" in columns, inspector.has_table("email_change_requests")

    try:
        command.upgrade(config, "20261224_0038")
        with engine.begin() as connection:
            connection.execute(sa.text(
                "INSERT INTO users (id, username, username_norm, display_name, bio, website, avatar_color, account_type,"
                " role, status, post_count, follower_count, following_count, created_at, updated_at)"
                " VALUES ('u1', 'old', 'old', '', '', '', '#fff', 'real', 'user', 'active', 0, 0, 0,"
                " '2026-10-01 00:00:00', '2026-10-01 00:00:00')"
            ))
        assert state() == (False, False)
        command.upgrade(config, "20261225_0039")
        assert state() == (True, True)
        with engine.connect() as connection:
            # Nobody is recorded as confirmed who never was.
            assert connection.execute(sa.text("SELECT age_confirmed_at FROM users")).scalar() is None
        command.downgrade(config, "20261224_0038")
        assert state() == (False, False)
        with engine.connect() as connection:
            assert connection.execute(sa.text("SELECT username FROM users")).scalar() == "old"
        command.upgrade(config, "head")
    finally:
        engine.dispose()
