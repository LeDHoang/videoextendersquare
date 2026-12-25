"""The age question of the phone app: under 13 is refused, the band is stored, the birth date is not.

The migration round trip runs on SQLite always, and on PostgreSQL too when
SX_TEST_POSTGRES_URL is set (that database must be disposable).
"""
from __future__ import annotations

from datetime import datetime, timezone

from alembic import command
import pytest
import sqlalchemy as sa

from server.routers import social
from server.social.models import User
from tests.test_migration_post_projection import _alembic, _reset_postgres, _urls
from tests.test_terms_acceptance import _register, _user_columns, client_and_session  # noqa: F401


@pytest.fixture(autouse=True)
def december_2026(monkeypatch):
    monkeypatch.setattr(social, "utcnow", lambda: datetime(2026, 12, 25, tzinfo=timezone.utc))
    monkeypatch.setenv("SX_REGISTER_DEVICE_HOURLY", "50")


def _band(Session, username):
    with Session() as db:
        return db.query(User.age_band).filter(User.username_norm == username).scalar()


@pytest.mark.parametrize("fields, band", [
    ({"confirm_age": True}, None),  # the web form
    ({"birth_year": 2013, "birth_month": 11}, "13-15"),
    ({"birth_year": 2010, "birth_month": 11}, "16-17"),
    ({"birth_year": 2008, "birth_month": 12}, "16-17"),  # 18 this month, the day is not known
    ({"birth_year": 2008, "birth_month": 11}, "18+"),
    ({"birth_year": 1990, "birth_month": 6, "age_band": "13-15"}, "13-15"),
    ({"birth_year": 2010, "birth_month": 6, "age_band": "18+"}, "16-17"),
])
def test_the_lower_age_counts_and_only_the_band_is_stored(client_and_session, fields, band):  # noqa: F811
    client, Session = client_and_session
    response = _register(client, "somebody", accept_terms=True, **fields)
    assert response.status_code == 202, response.text
    assert _band(Session, "somebody") == band
    with Session() as db:
        assert db.query(User).one().age_confirmed_at is not None
    assert not {name for name in _user_columns(Session.kw["bind"]) if "birth" in name}


@pytest.mark.parametrize("fields", [
    {"birth_year": 2013, "birth_month": 12},
    {"birth_year": 2013},
    {"birth_year": 2020, "birth_month": 1, "age_band": "18+"},
    {"birth_year": 2030, "birth_month": 1},
])
def test_under_13_is_refused_without_the_reason(client_and_session, fields):  # noqa: F811
    client, Session = client_and_session
    response = _register(client, "somebody", accept_terms=True, **fields)
    assert response.status_code == 403
    assert response.json()["detail"] == {
        "code": "UNDER_AGE", "message": "You can't create an account.", "field": "birth_year",
    }
    with Session() as db:
        assert db.query(User).count() == 0


@pytest.mark.parametrize("fields", [{"birth_year": 1200}, {"birth_year": 2000, "birth_month": 13}, {"age_band": "12"}])
def test_nonsense_is_refused(client_and_session, fields):  # noqa: F811
    client, _Session = client_and_session
    assert _register(client, "somebody", accept_terms=True, **fields).status_code == 422


def test_the_migration_round_trips(tmp_path, monkeypatch):
    for url in _urls(tmp_path):
        config = _alembic(url, monkeypatch)
        engine = sa.create_engine(url)
        _reset_postgres(engine)
        try:
            command.upgrade(config, "20261225_0041")
            assert "age_band" in _user_columns(engine)
            command.downgrade(config, "20261225_0040")
            assert "age_band" not in _user_columns(engine) and "terms_version" in _user_columns(engine)
        finally:
            command.upgrade(config, "head")
            engine.dispose()
