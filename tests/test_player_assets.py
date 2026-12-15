"""Vendored player scripts are linked outside /api/, so the Cloudflare edge caches them.

The zone's first Cache Rule bypasses the cache for every /api/ path
(docs/deploy-runbook.md), so under /api/reels/player-script/ the 12 scripts of a
cold /reels open reached the single writer process on every first visit
(docs/perf-probes/2026-12-14/README.md, cause 1). Outside /api/ Cloudflare's
default caching applies to .js, as it does for the SPA's /assets/ bundles.
"""

from __future__ import annotations

from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

with patch("dotenv.load_dotenv"):
    from server import app as app_module
from server.routers import reels
from server.social.auth import get_optional_auth
from server.social.database import get_db

IMMUTABLE = "public, max-age=31536000, immutable"


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("SX_ENV", raising=False)
    monkeypatch.setattr(app_module, "mount_spa", lambda *_: None)
    monkeypatch.setattr(reels, "_recommendation_feed_data", lambda **_: {"items": []})
    application = app_module.create_app()
    application.dependency_overrides[get_db] = lambda: None
    application.dependency_overrides[get_optional_auth] = lambda: None
    return TestClient(application)


def _linked(client) -> list[str]:
    return [e["src"] for e in client.get("/api/reels/player-inline").json()["scripts"] if isinstance(e, dict)]


def test_player_routes_link_every_script_outside_api(client):
    linked = _linked(client)
    assert linked and all(src.startswith("/player-assets/") and "?v=" in src for src in linked)
    page = client.get("/api/reels/player").text
    assert "/api/reels/player-script/" not in page
    assert page.count('src="/player-assets/') == len(reels.PLAYER_SCRIPTS)


def test_current_script_is_public_and_immutable_with_or_without_a_session(client):
    for src in _linked(client):
        anonymous = client.get(src)
        assert anonymous.status_code == 200
        assert anonymous.headers["content-type"].startswith("text/javascript")
        assert anonymous.headers["cache-control"] == IMMUTABLE
        assert "set-cookie" not in anonymous.headers
        # Static code: the same bytes for every visitor, so one cached copy is safe.
        client.cookies.set("echo_session", "anything")
        signed_in = client.get(src)
        client.cookies.clear()
        assert signed_in.content == anonymous.content
        assert "set-cookie" not in signed_in.headers


def test_stale_or_missing_version_is_not_long_cached(client):
    src = _linked(client)[0].split("?")[0]
    assert client.get(src + "?v=old").headers["cache-control"] == "no-cache"
    assert client.get(src).headers["cache-control"] == "no-cache"


@pytest.mark.parametrize("name", ["reels.html", "missing.js", "..%2Freels.html", "..%2F..%2Fserver%2Fapp.py"])
def test_only_listed_scripts_are_served(client, name):
    assert client.get(f"/player-assets/{name}").status_code == 404


def test_on_demand_scripts_and_old_urls_still_work(client):
    # ui/assets/vr_qr_scan.js and a page loaded before the deploy still ask the old path.
    for name in ("jsqr.min.js", "vr_qr_worker.js", "three.min.js"):
        for prefix in ("/player-assets/", "/api/reels/player-script/"):
            response = client.get(prefix + name)
            assert response.status_code == 200, prefix + name
            assert response.headers["content-type"].startswith("text/javascript")
