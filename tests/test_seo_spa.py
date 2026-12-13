"""The SPA catch-all serves per-route crawler HTML (server/app.py mount_spa + server/seo)."""

import re
from contextlib import contextmanager
from types import SimpleNamespace

import pytest
from sqlalchemy import event

from seo_fixtures import REPO, seo_world, spa_client  # noqa: F401  (fixtures)
from server.social.models import Post, utcnow


@pytest.fixture
def count_queries(seo_world):
    @contextmanager
    def counter():
        box = SimpleNamespace(value=0)

        def bump(*_args, **_kwargs):
            box.value += 1

        event.listen(seo_world.engine, "before_cursor_execute", bump)
        try:
            yield box
        finally:
            event.remove(seo_world.engine, "before_cursor_execute", bump)

    return counter


def test_reel_page_in_html_with_nonce(spa_client, seo_world):
    r = spa_client.get(f"/reels/{seo_world.posts.video.id}")
    assert r.status_code == 200 and "<title>Rain in Tokyo by @alice · ECHO</title>" in r.text
    nonce = re.search(r'<meta property="csp-nonce" nonce="([^"]+)"', r.text).group(1)
    assert all(f'nonce="{nonce}"' in tag for tag in re.findall(r"<script[^>]*>", r.text))
    assert '<div id="root"><main class="sx-seo">' in r.text
    assert r.text.count("<title>") == 1
    assert r.headers["cache-control"] == "no-cache"


def test_unknown_route_is_404_with_shell(spa_client):
    r = spa_client.get("/no/such/page")
    assert r.status_code == 404 and '<div id="root">' in r.text and "noindex" in r.text


def test_head_matches_get_status(spa_client, seo_world):
    assert spa_client.head(f"/reels/{seo_world.posts.video.id}").status_code == 200
    assert spa_client.head("/no/such/page").status_code == 404


def test_trailing_slash_and_query_keep_canonical(spa_client):
    r = spa_client.get("/profile/alice/?utm_source=zalo")
    assert r.status_code == 200 and 'rel="canonical" href="http://testserver/profile/alice"' in r.text


def test_static_files_and_api_unchanged(spa_client):
    assert spa_client.get("/api/nothing").status_code == 404
    assert spa_client.get("/robots.txt").headers["content-type"].startswith("text/plain")


def test_cache_reuses_and_drops_on_takedown(spa_client, seo_world, count_queries):
    path = f"/reels/{seo_world.posts.video.id}"
    spa_client.get(path)
    with count_queries() as n:
        spa_client.get(path)
    assert n.value == 0
    with seo_world.session_factory() as db:
        db.get(Post, seo_world.posts.video.id).deleted_at = utcnow()
        db.commit()
    assert spa_client.get(path).status_code == 404


def test_view_count_write_keeps_cache(spa_client, seo_world, count_queries):
    path = f"/reels/{seo_world.posts.video.id}"
    spa_client.get(path)
    with seo_world.session_factory() as db:
        db.get(Post, seo_world.posts.video.id).view_count += 1
        db.commit()
    with count_queries() as n:
        spa_client.get(path)
    assert n.value == 0


def test_resolver_error_serves_plain_shell(spa_client, monkeypatch):
    from server.seo import pages

    def boom(*_args, **_kwargs):
        raise RuntimeError("resolver broke")

    monkeypatch.setattr(pages, "resolve", boom)
    r = spa_client.get("/profile/someone-new")
    assert r.status_code == 200 and "<title>ECHO</title>" in r.text


def test_index_html_has_markers():
    html = (REPO / "web" / "index.html").read_text()
    assert html.count("<!--seo:head-->") == 1 and html.count("<!--/seo:head-->") == 1 and "<!--seo:body-->" in html


def test_head_on_sitemaps(spa_client):
    assert spa_client.head("/sitemap.xml").status_code == 200
    assert spa_client.head("/sitemaps/reels-1.xml").status_code == 200


def test_unknown_places_do_not_rescan_posts(spa_client, count_queries):
    spa_client.get("/explore/location/tokyo--japan")
    with count_queries() as n:
        for i in range(5):
            assert spa_client.get(f"/explore/location/nowhere-{i}--sea").status_code == 404
    assert n.value == 0


def test_404_pages_are_not_cached(spa_client):
    from server.seo import cache

    before = len(cache._stores["pages"])
    for i in range(5):
        spa_client.get(f"/junk-{i}")
    assert len(cache._stores["pages"]) == before


def test_tag_path_is_decoded_once(spa_client, seo_world):
    # uvicorn hands the app the path decoded once, so the resolver must not decode it again.
    # (Starlette's TestClient decodes twice on its own, so this checks the resolver directly.)
    from server.seo.pages import resolve

    assert spa_client.get("/explore/tag/%74okyo").status_code == 200
    with seo_world.session_factory() as db:
        assert resolve("/explore/tag/%74okyo", {}, "http://testserver", db).status == 404


def test_pack_page_queries_do_not_grow_with_items(spa_client, seo_world, count_queries):
    from server.seo.cache import clear_cache
    from server.social.models import ReelPackItem

    path = f"/packs/{seo_world.packs.public_pack.id}"
    with count_queries() as small:
        spa_client.get(path)
    with seo_world.session_factory() as db:
        for position, post in enumerate((seo_world.posts.image, seo_world.posts.noposter, seo_world.posts.archived), start=3):
            db.add(ReelPackItem(pack_id=seo_world.packs.public_pack.id, post_id=post.id, position=position))
        db.commit()
    clear_cache()
    with count_queries() as large:
        assert "Street" in spa_client.get(path).text
    assert large.value == small.value


def test_caption_edit_keeps_sitemaps_but_takedown_drops_them(spa_client, seo_world, count_queries):
    spa_client.get("/sitemaps/reels-1.xml")
    with seo_world.session_factory() as db:
        db.merge(seo_world.posts.video).caption = "edited caption"
        db.commit()
    with count_queries() as n:
        spa_client.get("/sitemaps/reels-1.xml")
    assert n.value == 0
    with seo_world.session_factory() as db:
        db.merge(seo_world.posts.video).visibility = "private"
        db.commit()
    assert seo_world.posts.video.id not in spa_client.get("/sitemaps/reels-1.xml").text


def test_bulk_update_drops_the_page_cache(spa_client, seo_world):
    from server.social.models import Post as PostModel

    path = f"/reels/{seo_world.posts.video.id}"
    assert spa_client.get(path).status_code == 200
    with seo_world.session_factory() as db:
        db.query(PostModel).filter(PostModel.id == seo_world.posts.video.id).update({"deleted_at": utcnow()})
        db.commit()
    assert spa_client.get(path).status_code == 404
