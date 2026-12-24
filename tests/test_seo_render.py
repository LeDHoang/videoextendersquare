"""Head and body rendering for crawler pages (server/seo)."""

from server.seo.meta import PageMeta, describe
from server.seo.render import render_body, render_head, render_into


def test_render_head_has_all_tags():
    meta = PageMeta(
        title="Rain in Tokyo by @alice · ECHO",
        description="Night rain.",
        canonical="https://x.test/reels/p1",
        image="https://m.test/p.jpg",
        image_width=1080,
        image_height=1080,
        video="https://m.test/v.mp4",
        og_type="video.other",
        json_ld=({"@context": "https://schema.org", "@type": "VideoObject", "name": "Rain"},),
    )
    head = render_head(meta)
    assert "<title>Rain in Tokyo by @alice · ECHO</title>" in head
    assert '<link rel="canonical" href="https://x.test/reels/p1">' in head
    assert '<meta name="robots" content="index,follow">' in head
    for prop in ("og:title", "og:description", "og:url", "og:image", "og:image:width", "og:video", "og:type"):
        assert f'property="{prop}"' in head
    assert 'name="twitter:card" content="summary_large_image"' in head
    assert '<script type="application/ld+json">' in head


def test_hostile_text_cannot_break_out():
    evil = '</script><script>alert(1)</script> "q" __FEED_STATE_JSON__ \u2028'
    meta = PageMeta(title=evil, description=evil, json_ld=({"name": evil},), body=((evil, None),))
    out = render_head(meta) + render_body(meta)
    assert out.count("<script") == 1
    assert "</script><script>" not in out
    assert "\\u003c/script\\u003e" in out
    assert "\u2028" not in out


def test_description_truncates_on_word_boundary_with_unicode():
    text = "Mưa đêm ở Sài Gòn 🌧️ " * 30
    out = describe(text)
    assert len(out) <= 160 and out.endswith("…") and not out[:-1].endswith(" ")
    assert describe("  a\n\n b  ") == "a b"


def test_render_into_replaces_markers_and_leaves_unmarked_html_alone():
    shell = '<head><!--seo:head--><title>ECHO</title><!--/seo:head--></head><div id="root"><!--seo:body--></div>'
    out = render_into(shell, PageMeta(title="T", body=(("Hello", None), ("About", "/about"))))
    assert "<title>T</title>" in out and "<title>ECHO</title>" not in out
    assert '<div id="root"><main' in out and "<h1>Hello</h1>" in out and '<a href="/about">About</a>' in out
    assert render_into("<html>no markers</html>", PageMeta(title="T")) == "<html>no markers</html>"


def test_noindex_page_has_no_json_ld_or_video():
    head = render_head(PageMeta(robots="noindex,follow", video="https://m.test/v.mp4", json_ld=({"a": 1},)))
    assert 'content="noindex,follow"' in head and "ld+json" not in head and "og:video" not in head


def test_describe_never_splits_a_flag_or_joined_emoji():
    from server.seo.meta import describe

    flags = describe("🇻🇳" * 120)
    assert flags.endswith("…") and (len(flags) - 1) % 2 == 0
    assert all(0x1F1E6 <= ord(c) <= 0x1F1FF for c in flags[:-1])
    family = "👨‍👩‍👧"
    out = describe(family * 60)
    body = out[:-1]
    assert body.count("‍") == 2 * body.count("👧") and not body.endswith("‍")


def test_share_card_declares_its_size():
    head = render_head(PageMeta(image="https://x.test/og-card.png"))
    assert 'property="og:image:width" content="1200"' in head
    assert 'property="og:image:height" content="630"' in head


def test_share_card_file_is_1200_by_630():
    import struct

    from seo_fixtures import REPO

    data = (REPO / "web" / "public" / "og-card.png").read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    assert struct.unpack(">II", data[16:24]) == (1200, 630)


def test_absolute_escapes_spaces_and_keeps_existing_escapes():
    from server.seo.meta import absolute

    name = "/testpipeline/square_King Von - Back (Lyric Video) & Dre-poster.jpg"
    assert absolute("https://x.test", name) == "https://x.test/testpipeline/square_King%20Von%20-%20Back%20(Lyric%20Video)%20&%20Dre-poster.jpg"
    assert absolute("https://x.test", "/a%20b.jpg") == "https://x.test/a%20b.jpg"
    assert absolute("https://x.test", "https://m.test/u/a b.mp4?v=1 2") == "https://m.test/u/a%20b.mp4?v=1%202"
    assert absolute("https://x.test", "/tag/東京") == "https://x.test/tag/%E6%9D%B1%E4%BA%AC"


def test_section_headings_are_h2_and_paragraphs_stay_paragraphs():
    from server.seo.meta import Heading

    body = render_body(PageMeta(body=(("Page", None), (Heading("Files & sizes"), None), ("MP4", None))))
    assert "<h1>Page</h1><h2>Files &amp; sizes</h2><p>MP4</p>" in body
