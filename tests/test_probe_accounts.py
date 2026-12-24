"""scripts/probe_accounts.py: signed-in load-probe accounts, active only while a probe runs."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server.seo import sitemap
from server.social.auth import SESSION_COOKIE, get_optional_auth, token_hash
from server.social.database import Base
from server.social.models import AuthSession, Post, User


def _module():
    spec = importlib.util.spec_from_file_location(
        "probe_accounts", Path(__file__).resolve().parents[1] / "scripts" / "probe_accounts.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


probe_accounts = _module()


@pytest.fixture
def Session(tmp_path):
    engine = create_engine("sqlite:///" + str(tmp_path / "probe.db"))
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def _signed_in_user(db, token):
    context = get_optional_auth(SimpleNamespace(cookies={SESSION_COOKIE: token}), db)
    return context.user if context else None


def _real_user(db, username="maker"):
    user = User(username=username, username_norm=username, display_name=username, status="active")
    db.add(user)
    db.commit()
    return user


def test_enable_creates_probe_accounts_whose_tokens_sign_in(Session):
    with Session() as db:
        tokens = probe_accounts.enable(db, 3)
        assert [username for username, _, _ in tokens] == ["probe_001", "probe_002", "probe_003"]
        for username, token, csrf in tokens:
            assert db.query(AuthSession).filter(AuthSession.csrf_hash == token_hash(csrf)).count() == 1
            user = _signed_in_user(db, token)
            assert user is not None and user.username == username
            assert user.account_type == "probe" and user.status == "active"
            assert user.email is None and user.password_hash is None


def test_enable_again_reuses_the_accounts_and_revokes_the_old_tokens(Session):
    with Session() as db:
        first = {name: token for name, token, _ in probe_accounts.enable(db, 2)}
        second = {name: token for name, token, _ in probe_accounts.enable(db, 3)}
        assert db.query(User).filter(User.account_type == "probe").count() == 3
        for username, token in first.items():
            assert _signed_in_user(db, token) is None
            assert _signed_in_user(db, second[username]).username == username


def test_disable_hides_the_accounts_and_revokes_every_token(Session):
    with Session() as db:
        real = _real_user(db)
        tokens = probe_accounts.enable(db, 2)
        for user in db.query(User).all():  # the sitemap lists only profiles with a public reel
            db.add(Post(owner_id=user.id, media_path=f"uploads/{user.username}/a.mp4", media_type="video"))
        db.commit()
        assert probe_accounts.disable(db) == 2
        for _, token, _ in tokens:
            assert _signed_in_user(db, token) is None
        assert db.query(User).filter(User.account_type == "probe", User.status == "active").count() == 0
        assert [entry["loc"] for entry in sitemap._entries(db, "https://x", "profiles")] == [
            f"https://x/profile/{real.username_norm}"
        ]


def test_real_accounts_and_their_sessions_are_never_touched(Session):
    with Session() as db:
        real = _real_user(db, "probe_002")
        db.add(AuthSession(user_id=real.id, token_hash=token_hash("real-token"), csrf_hash="c",
                           expires_at=probe_accounts.utcnow() + probe_accounts.SESSION_TTL))
        db.commit()
        with pytest.raises(SystemExit, match="probe_002"):
            probe_accounts.enable(db, 3)
        probe_accounts.disable(db)
        db.refresh(real)
        assert real.status == "active" and real.account_type == "real"
        assert _signed_in_user(db, "real-token").id == real.id
