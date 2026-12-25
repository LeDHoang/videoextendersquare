"""Site visits: who counts, once per day, and visitors and sign-ups per ad tag on the Overview."""
from __future__ import annotations

from datetime import timedelta

from fastapi.testclient import TestClient
import pytest

from server.routers import visits
from server.social import auth, database
from server.social.models import SiteVisit, User, utcnow
from test_moderation_stats import add_user, app, sign_in  # noqa: F401

PHONE = {"user-agent": "Mozilla/5.0 (iPhone)"}


@pytest.fixture
def site(app):  # noqa: F811
    app.include_router(visits.router)
    auth.rate_limiter._hits.clear()
    return app


def visit(app, source="", headers=PHONE, client=None):  # noqa: F811
    response = (client or TestClient(app)).post("/api/visits", json={"source": source}, headers=headers)
    assert response.status_code == 204, response.text
    return response


def rows(app):  # noqa: F811
    with app.state.testing_session() as db:
        return db.query(SiteVisit).all()


def test_a_browser_counts_once_a_day_and_gets_no_cookie(site):
    assert "set-cookie" not in visit(site).headers
    visit(site)
    visit(site, headers={"user-agent": "Mozilla/5.0 (Android)"})
    assert len(rows(site)) == 2
    assert "iPhone" not in rows(site)[0].visitor


def test_the_same_browser_is_a_new_visitor_the_next_day(site, monkeypatch):
    visit(site)
    monkeypatch.setattr(visits, "utcnow", lambda: utcnow() + timedelta(days=1))
    visit(site)
    assert len(rows(site)) == 2


def test_the_first_ad_tag_of_the_day_is_kept(site):
    visit(site)
    visit(site, "X/Xmas Film/")
    visit(site, "facebook")
    visit(site)
    assert [row.source for row in rows(site)] == ["x/xmas-film"]


@pytest.mark.parametrize("raw, stored", [
    (None, ""), ("", ""), ("///", ""), ("X", "x"), ("a/b/c/d", "a/b/c"), ("<script>", "script"),
    ("Giáng Sinh", "giáng-sinh"), ("y" * 500, "y" * 40),
])
def test_clean_source(raw, stored):
    assert visits.clean_source(raw) == stored


def test_bots_and_staff_are_not_counted(site):
    visit(site, headers={"user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)"})
    visit(site, headers={"user-agent": "facebookexternalhit/1.1"})
    add_user(site, "the_mod", role="moderator")
    visit(site, client=sign_in(site, "the_mod"))
    assert rows(site) == []


def test_a_signed_in_person_is_counted_as_signed_in(site):
    visit(site)
    add_user(site, "member")
    visit(site, client=sign_in(site, "member"))
    assert [row.signed_in for row in rows(site)] == [True]


def test_another_site_cannot_add_visits(site):
    response = TestClient(site).post("/api/visits", json={}, headers={**PHONE, "origin": "https://evil.example"})
    assert response.status_code == 403
    assert rows(site) == []


def test_a_sign_up_keeps_its_ad_tag(site, monkeypatch):
    monkeypatch.setattr("server.routers.social._deliver_verification_email", lambda *args: None)
    response = TestClient(site).post("/api/auth/register", json={
        "email": "new@example.com", "username": "newcomer", "password": "correct-horse-battery",
        "accept_terms": True, "confirm_age": True, "source": "X/xmas",
    })
    assert response.status_code == 202, response.text
    with site.state.testing_session() as db:
        assert db.query(User).filter(User.username == "newcomer").one().signup_source == "x/xmas"


def test_the_overview_counts_visitors_and_sign_ups_per_ad(site, monkeypatch):
    monkeypatch.setenv("SX_MOD_SPIKE_MIN", "5")
    add_user(site, "the_mod", role="moderator")
    for name, status, source in (("ann", "active", "x/xmas"), ("bob", "pending", "x/xmas"), ("cat", "pending", "tiktok")):
        user_id = add_user(site, name, status=status)
        with site.state.testing_session() as db:
            db.get(User, user_id).signup_source = source
            db.commit()
    now = utcnow()
    with site.state.testing_session() as db:
        for index in range(6):
            db.add(SiteVisit(visitor=f"v{index}", source="x/xmas" if index < 5 else "", signed_in=index == 5,
                             created_at=now - timedelta(hours=2)))
        db.add(SiteVisit(visitor="old", created_at=now - timedelta(hours=30)))
        db.commit()
    client = sign_in(site, "the_mod")
    day = client.get("/api/moderation/stats").json()["windows"]["24h"]["visitors"]
    assert (day["current"], day["previous"], day["spike"], day["signed_out"]) == (6, 1, True, 5)
    assert day["sources"] == [
        {"source": "x/xmas", "visitors": 5, "signups": 2, "verified": 1},
        {"source": "", "visitors": 1, "signups": 1, "verified": 1},  # the moderator's own account
        {"source": "tiktok", "visitors": 0, "signups": 1, "verified": 0},
    ]
    assert sum(client.get("/api/moderation/stats/hourly").json()["series"]["visitors"]) == 7


def test_old_visits_are_deleted(site, monkeypatch):
    monkeypatch.setattr(database, "SessionLocal", site.state.testing_session)
    with site.state.testing_session() as db:
        db.add(SiteVisit(visitor="old", created_at=utcnow() - timedelta(days=visits.KEEP_DAYS + 1)))
        db.add(SiteVisit(visitor="new"))
        db.commit()
    assert visits.prune() == 1
    assert [row.visitor for row in rows(site)] == ["new"]
