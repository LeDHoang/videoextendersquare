"""check_page in scripts/verify_seo.py, run on HTML the real SPA handler serves."""

import importlib.util
import re

from seo_fixtures import REPO, seo_world, spa_client  # noqa: F401  (fixtures)

_spec = importlib.util.spec_from_file_location("verify_seo", REPO / "scripts" / "verify_seo.py")
verify_seo = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(verify_seo)


def _reel(spa_client, seo_world):
    url = f"http://testserver/reels/{seo_world.posts.video.id}"
    r = spa_client.get(url)
    return url, r.text, r.status_code


def test_public_reel_has_no_problems(spa_client, seo_world):
    assert verify_seo.check_page(*_reel(spa_client, seo_world)) == []


def test_missing_title_is_reported(spa_client, seo_world):
    url, html, status = _reel(spa_client, seo_world)
    problems = verify_seo.check_page(url, re.sub(r"<title>.*?</title>", "", html), status)
    assert "missing <title>" in problems


def test_broken_json_ld_is_reported(spa_client, seo_world):
    url, html, status = _reel(spa_client, seo_world)
    broken = re.sub(r"(<script[^>]*application/ld\+json[^>]*>)", r"\1{oops", html, count=1)
    assert broken != html
    assert "JSON-LD does not parse" in verify_seo.check_page(url, broken, status)


def test_noindex_on_indexable_page_is_reported(spa_client, seo_world):
    url, html, status = _reel(spa_client, seo_world)
    assert "noindex on indexable page" in verify_seo.check_page(url, html.replace("index,follow", "noindex,follow"), status)


def test_same_html_ignores_nonce():
    a = '<head>\n<meta property="csp-nonce" nonce="abc"><script nonce="abc">x</script>'
    b = '<head>\n<meta property="csp-nonce" nonce="xyz"><script nonce="xyz">x</script>'
    assert verify_seo.strip_nonce(a) == verify_seo.strip_nonce(b)


def test_unescaped_image_url_is_reported(spa_client, seo_world):
    url, html, status = _reel(spa_client, seo_world)
    bad = re.sub(r'(property="og:image" content=")[^"]*"', r'\1http://testserver/a b-poster.jpg"', html, count=1)
    assert bad != html
    assert "og:image is not a valid URL (unescaped space or control character)" in verify_seo.check_page(url, bad, status)
