"""robots.txt and security.txt ship in web/public and the SPA handler serves them as text."""

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from server.app import mount_spa

PUBLIC = Path(__file__).resolve().parents[1] / "web" / "public"


def _client() -> TestClient:
    application = FastAPI()
    mount_spa(application, PUBLIC)
    return TestClient(application)


def test_robots_txt_is_plain_text_and_keeps_crawlers_off_the_api():
    response = _client().get("/robots.txt")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")
    assert "Disallow: /api/" in response.text


def test_security_txt_is_served_from_well_known():
    response = _client().get("/.well-known/security.txt")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")
    fields = dict(line.split(": ", 1) for line in response.text.splitlines() if line)
    assert fields["Contact"].startswith("https://")
    assert fields["Expires"].endswith("Z")


def test_llms_txt_is_plain_text():
    response = _client().get("/llms.txt")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")


def test_webp_has_an_image_type_on_every_python(monkeypatch):
    # Python 3.12 (the production image) does not know .webp; avatars are .webp.
    import mimetypes

    from server import app as app_module

    for table in mimetypes.types_map, mimetypes._db.types_map[True] if mimetypes._db else {}:
        monkeypatch.delitem(table, ".webp", raising=False)
    app_module.register_media_types()
    assert mimetypes.guess_type("a.webp")[0] == "image/webp"


def test_robots_lets_crawlers_render_public_pages_but_not_private_api():
    # Google renders Explore and Reels with JavaScript; with the public read API blocked
    # it saw empty lists and called both pages soft 404s (2026-12-14).
    from urllib.robotparser import RobotFileParser

    robots = RobotFileParser()
    robots.parse(_client().get("/robots.txt").text.splitlines())
    for url in ("/api/reels?folder=ALL+FOLDERS&limit=48", "/api/reels/player-inline?start=0", "/api/reels/tags/tokyo",
                "/api/reels/locations/tokyo--japan", "/api/packs?search=&offset=0", "/api/packs/abc",
                "/api/recommendations/creators", "/api/config"):
        assert robots.can_fetch("Googlebot", "https://echo.test" + url), url
    for url in ("/api/auth/me", "/api/billing/catalog", "/api/messages/capabilities", "/api/users/me",
                "/api/moderation/reports", "/api/video/upload", "/messages", "/settings/profile"):
        assert not robots.can_fetch("Googlebot", "https://echo.test" + url), url
