"""Files the SPA handler serves from web/public (robots.txt, security.txt, llms.txt,
the web app manifest) and the env-driven app link files in /.well-known/."""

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
    # it saw empty lists and called both pages soft 404s (2026-12-14). With the profile, session and
    # price calls blocked it saw error messages in place of those pages (2026-12-24).
    from urllib.robotparser import RobotFileParser

    robots = RobotFileParser()
    robots.parse(_client().get("/robots.txt").text.splitlines())
    for url in ("/api/reels?folder=ALL+FOLDERS&limit=48", "/api/reels/player-inline?start=0", "/api/reels/tags/tokyo",
                "/api/reels/locations/tokyo--japan", "/api/packs?search=&offset=0", "/api/packs/abc",
                "/api/recommendations/creators", "/api/config", "/api/users/alice", "/api/users/alice/posts?sort=newest",
                "/api/auth/me", "/api/billing/catalog", "/api/billing/price-examples"):
        assert robots.can_fetch("Googlebot", "https://echo.test" + url), url
    for url in ("/api/auth/sessions", "/api/billing/wallet", "/api/messages/capabilities", "/api/users/me/saved",
                "/api/moderation/reports", "/api/video/upload", "/messages", "/settings/profile"):
        assert not robots.can_fetch("Googlebot", "https://echo.test" + url), url


def test_web_app_manifest_is_served_as_manifest_json():
    response = _client().get("/manifest.webmanifest")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/manifest+json")
    manifest = response.json()
    assert manifest["name"] == "ECHO"
    assert manifest["short_name"] == "ECHO"
    assert manifest["start_url"] == "/reels"
    assert manifest["scope"] == "/"
    assert manifest["display"] == "standalone"
    assert manifest["background_color"] == "#08090a"


def _png_size(path: Path) -> tuple[int, int]:
    header = path.read_bytes()[:24]
    assert header[:8] == b"\x89PNG\r\n\x1a\n"
    return int.from_bytes(header[16:20], "big"), int.from_bytes(header[20:24], "big")


def test_manifest_icons_exist_at_their_declared_sizes():
    import json

    manifest = json.loads((PUBLIC / "manifest.webmanifest").read_text())
    purposes = set()
    for icon in manifest["icons"]:
        width, height = (int(n) for n in icon["sizes"].split("x"))
        assert _png_size(PUBLIC / icon["src"].lstrip("/")) == (width, height)
        purposes.add((icon["purpose"], width))
    assert {("any", 192), ("any", 512), ("maskable", 512)} <= purposes


def test_index_html_links_the_manifest_outside_the_seo_block():
    html = (PUBLIC.parent / "index.html").read_text()
    head_seo = html[html.index("<!--seo:head-->") : html.index("<!--/seo:head-->")]
    assert '<link rel="manifest" href="/manifest.webmanifest" />' in html
    assert "manifest" not in head_seo


CERT = "3b:06:a1:" + ":".join(["ff"] * 29)


def _app_client() -> TestClient:
    """The production order: well-known and crawler routes, then the SPA catch-all."""
    from server.app import include_seo_routes

    application = FastAPI()
    include_seo_routes(application)
    mount_spa(application, PUBLIC)
    return TestClient(application)


def test_assetlinks_is_404_until_configured(monkeypatch):
    monkeypatch.delenv("SX_ANDROID_PACKAGE_ID", raising=False)
    monkeypatch.delenv("SX_ANDROID_CERT_SHA256", raising=False)
    assert _app_client().get("/.well-known/assetlinks.json").status_code == 404
    monkeypatch.setenv("SX_ANDROID_PACKAGE_ID", "com.echomultiverse.echo")
    assert _app_client().get("/.well-known/assetlinks.json").status_code == 404
    monkeypatch.delenv("SX_ANDROID_PACKAGE_ID")
    monkeypatch.setenv("SX_ANDROID_CERT_SHA256", CERT)
    assert _app_client().get("/.well-known/assetlinks.json").status_code == 404


def test_assetlinks_delegates_to_the_signed_quest_app(monkeypatch):
    monkeypatch.setenv("SX_ANDROID_PACKAGE_ID", "com.echomultiverse.echo")
    # Comma-separated, any case, with or without colons; bad entries are dropped.
    monkeypatch.setenv("SX_ANDROID_CERT_SHA256", f" {CERT} , {'AB' * 32}, not-a-cert")
    response = _app_client().get("/.well-known/assetlinks.json")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("application/json")
    assert response.json() == [
        {
            "relation": ["delegate_permission/common.handle_all_urls"],
            "target": {
                "namespace": "android_app",
                "package_name": "com.echomultiverse.echo",
                "sha256_cert_fingerprints": [CERT.upper(), ":".join(["AB"] * 32)],
            },
        }
    ]


def test_assetlinks_is_404_when_no_cert_is_valid(monkeypatch):
    monkeypatch.setenv("SX_ANDROID_PACKAGE_ID", "com.echomultiverse.echo")
    monkeypatch.setenv("SX_ANDROID_CERT_SHA256", "3B:06")
    assert _app_client().get("/.well-known/assetlinks.json").status_code == 404


def test_assetlinks_names_the_phone_app_beside_the_quest_app(monkeypatch):
    monkeypatch.setenv("SX_MOBILE_ANDROID_PACKAGE_ID", "com.echomultiverse.app")
    monkeypatch.setenv("SX_MOBILE_ANDROID_CERT_SHA256", "CD" * 32)
    phone = _app_client().get("/.well-known/assetlinks.json").json()
    assert [entry["target"]["package_name"] for entry in phone] == ["com.echomultiverse.app"]

    monkeypatch.setenv("SX_ANDROID_PACKAGE_ID", "com.echomultiverse.echo")
    monkeypatch.setenv("SX_ANDROID_CERT_SHA256", CERT)
    quest, second = _app_client().get("/.well-known/assetlinks.json").json()
    assert quest["target"]["package_name"] == "com.echomultiverse.echo"
    assert quest["target"]["sha256_cert_fingerprints"] == [CERT.upper()]
    assert [second] == phone


def test_apple_app_site_association_is_404_until_configured(monkeypatch):
    monkeypatch.delenv("SX_IOS_APP_ID", raising=False)
    # Without the route the SPA would answer with its page and a 200.
    assert _app_client().get("/.well-known/apple-app-site-association").status_code == 404
    monkeypatch.setenv("SX_IOS_APP_ID", "com.echomultiverse.app")  # no team id
    assert _app_client().get("/.well-known/apple-app-site-association").status_code == 404


def test_apple_app_site_association_opens_only_pages_the_app_has(monkeypatch):
    from fnmatch import fnmatchcase

    monkeypatch.setenv("SX_IOS_APP_ID", "ABCDE12345.com.echomultiverse.app")
    response = _app_client().get("/.well-known/apple-app-site-association")
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/json"
    body = response.json()
    assert body["webcredentials"] == {"apps": ["ABCDE12345.com.echomultiverse.app"]}
    [detail] = body["applinks"]["details"]
    assert detail["appIDs"] == ["ABCDE12345.com.echomultiverse.app"]

    def opens(path: str) -> bool:
        # Apple's rule: the first component that matches decides.
        for component in detail["components"]:
            if fnmatchcase(path, component["/"]):
                return not component.get("exclude", False)
        return False

    for path in ("/reels", "/reels/2f0c", "/packs/abc/edit", "/profile/mina", "/explore/tag/tokyo", "/verify-email"):
        assert opens(path), path
    for path in ("/", "/reels/immersive-preview", "/vr-social-media", "/pricing", "/wallet", "/moderation", "/image", "/video",
                 "/api/reels", "/media/a.mp4", "/avatars/a.webp", "/terms"):
        assert not opens(path), path


def test_the_android_build_opens_the_same_links():
    import re

    from server.asset_links import APP_PATHS

    config = (PUBLIC.parents[1] / "mobile" / "app.config.ts").read_text()
    links = config[config.index("const LINK_PATHS") : config.index("];", config.index("const LINK_PATHS"))]
    found = re.findall(r"\{ (path|pathPrefix|pathPattern): ['`]([^'`]*?)(?:\$\{.*\})?['`] \}", links)
    assert [value if kind == "path" else value + "*" for kind, value in found] == list(APP_PATHS)
