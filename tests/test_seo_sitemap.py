"""Sitemaps, robots.txt and llms.txt (server/seo/sitemap.py, web/public)."""

import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from seo_fixtures import seo_world, spa_client  # noqa: F401  (fixtures)
from server.seo import sitemap

PUBLIC = Path(__file__).resolve().parents[1] / "web" / "public"
SM = "{http://www.sitemaps.org/schemas/sitemap/0.9}"


@pytest.fixture
def sitemap_client(spa_client):
    return spa_client


def test_sitemap_index_lists_children(sitemap_client):
    r = sitemap_client.get("/sitemap.xml")
    assert r.status_code == 200 and r.headers["content-type"].startswith("application/xml")
    assert r.headers["cache-control"] == "public, max-age=3600"
    locs = [e.text for e in ET.fromstring(r.content).iter(f"{SM}loc")]
    assert any(l.endswith("/sitemaps/reels-1.xml") for l in locs)


def test_reel_sitemap_has_only_indexable(sitemap_client, seo_world):
    xml = sitemap_client.get("/sitemaps/reels-1.xml").content
    urls = [e.text for e in ET.fromstring(xml).iter(f"{SM}loc")]
    assert any(u.endswith(seo_world.posts.video.id) for u in urls)
    for hidden in ("private", "deleted", "draft", "bobs"):
        assert not any(u.endswith(getattr(seo_world.posts, hidden).id) for u in urls)
    assert b"<video:video>" in xml and b"<image:image>" in xml and b"35.68" not in xml


def test_other_sitemaps_exclude_hidden(sitemap_client, seo_world):
    profiles = sitemap_client.get("/sitemaps/profiles-1.xml").text
    packs = sitemap_client.get("/sitemaps/packs-1.xml").text
    tags = sitemap_client.get("/sitemaps/tags-1.xml").text
    places = sitemap_client.get("/sitemaps/places-1.xml").text
    assert "/profile/alice" in profiles and "/profile/bob" not in profiles
    assert seo_world.packs.public_pack.id in packs and seo_world.packs.unlisted_pack.id not in packs
    assert "/explore/tag/tokyo" in tags and "banned" not in tags
    assert "/explore/location/tokyo--japan" in places
    # Left out for having too few public reels, like their noindex pages.
    assert "/profile/carol" not in profiles and "/explore/tag/vr180" not in tags and "oslo" not in places


def test_paging(sitemap_client, monkeypatch):
    monkeypatch.setattr(sitemap, "SITEMAP_PAGE_SIZE", 2)
    assert sitemap_client.get("/sitemaps/reels-2.xml").status_code == 200
    assert sitemap_client.get("/sitemaps/reels-99.xml").status_code == 404
    assert sitemap_client.get("/sitemaps/nonsense-1.xml").status_code == 404
    locs = [e.text for e in ET.fromstring(sitemap_client.get("/sitemap.xml").content).iter(f"{SM}loc")]
    assert any(l.endswith("/sitemaps/reels-2.xml") for l in locs)


def test_robots_allows_all_with_sitemap():
    text = (PUBLIC / "robots.txt").read_text()
    assert text.startswith("User-agent: *\n") and "\nAllow: /\n" in text and "Sitemap: https://echomultiverse.com/sitemap.xml" in text
    for path in ("/api/", "/messages", "/settings/", "/wallet", "/moderation", "/upload", "/packs/new"):
        assert f"Disallow: {path}" in text


def test_robots_lets_google_render_public_pages():
    # A blocked call answers Google's renderer with "499 Client Closed Request": without these, every
    # profile rendered as "PROFILE UNAVAILABLE" and every page said "CAN'T REACH ECHO".
    lines = (PUBLIC / "robots.txt").read_text().splitlines()
    for path in ("/api/reels", "/api/packs", "/api/config", "/api/users/", "/api/auth/me",
                 "/api/billing/catalog", "/api/billing/price-examples"):
        assert f"Allow: {path}" in lines and lines.index(f"Allow: {path}") < lines.index("Disallow: /api/")


def test_llms_txt_links_key_pages():
    text = (PUBLIC / "llms.txt").read_text()
    assert text.startswith("# ECHO") and "/about" in text and "/sitemap.xml" in text


def test_control_characters_keep_sitemap_valid(sitemap_client, seo_world):
    with seo_world.session_factory() as db:
        post = db.merge(seo_world.posts.video)
        post.caption = "bad\x0bchar\x01 here"
        db.commit()
    ET.fromstring(sitemap_client.get("/sitemaps/reels-1.xml").content)


def test_reel_lastmod_ignores_counter_writes(sitemap_client, seo_world):
    with seo_world.session_factory() as db:
        db.merge(seo_world.posts.video).view_count += 5
        db.commit()
    xml = sitemap_client.get("/sitemaps/reels-1.xml").content
    url = next(u for u in ET.fromstring(xml).iter(f"{SM}url") if u.find(f"{SM}loc").text.endswith(seo_world.posts.video.id))
    assert url.find(f"{SM}lastmod").text == "2026-12-01T12:00:00Z"


def test_video_description_has_no_bare_colon(sitemap_client, seo_world):
    with seo_world.session_factory() as db:
        post = db.merge(seo_world.posts.video)
        post.caption, post.location = "", {}
        db.commit()
    assert b":</video:description>" not in sitemap_client.get("/sitemaps/reels-1.xml").content


def test_llms_txt_names_the_brand():
    assert "ECHO Multiverse" in (PUBLIC / "llms.txt").read_text()
