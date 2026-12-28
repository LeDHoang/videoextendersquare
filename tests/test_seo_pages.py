"""Route to PageMeta for crawler pages (server/seo/pages.py)."""

import pytest

from seo_fixtures import seo_world  # noqa: F401  (fixture)
from server.seo.pages import resolve

ROOT = "https://echo.test"


def page(world, path, query=None):
    with world.session_factory() as db:
        return resolve(path, query or {}, ROOT, db)


def test_public_video_reel(seo_world):
    m = page(seo_world, f"/reels/{seo_world.posts.video.id}")
    assert m.status == 200 and m.robots == "index,follow"
    assert m.title == "Rain in Tokyo by @alice · ECHO"
    assert m.canonical == f"{ROOT}/reels/{seo_world.posts.video.id}"
    ld = {d["@type"]: d for d in m.json_ld}
    v = ld["VideoObject"]
    assert {"name", "description", "thumbnailUrl", "uploadDate", "contentUrl", "duration", "author", "interactionStatistic"} <= v.keys()
    assert v["duration"] == "PT5.1S" and v["author"]["url"] == f"{ROOT}/profile/alice"
    assert "BreadcrumbList" in ld
    assert m.image.endswith("rain-poster.jpg") and m.video.endswith("rain-explore.mp4")
    text = " ".join(t for t, _ in m.body)
    assert "Rain in Tokyo" in text and "@alice" in text and "#tokyo" in text and "Tokyo, Japan" in text
    assert "35.68" not in repr(m) and "139.76" not in repr(m)
    assert "#banned" not in text


def test_query_form_has_path_canonical(seo_world):
    pid = seo_world.posts.video.id
    assert page(seo_world, "/reels", {"post": pid}).canonical == f"{ROOT}/reels/{pid}"


@pytest.mark.parametrize("name", ["deleted", "draft", "bobs"])
def test_hidden_reels_are_404(seo_world, name):
    m = page(seo_world, f"/reels/{getattr(seo_world.posts, name).id}")
    assert m.status == 404 and m.robots == "noindex,follow"


def test_unknown_reel_is_404(seo_world):
    assert page(seo_world, "/reels/00000000-0000-0000-0000-000000000000").status == 404


def test_private_reel_is_generic(seo_world):
    m = page(seo_world, f"/reels/{seo_world.posts.private.id}")
    assert m.status == 200 and m.robots == "noindex,follow" and m.title == "Private reel · ECHO"
    assert m.json_ld == () and m.video == "" and m.image == f"{ROOT}/og-card.png"
    assert "Secret sunset" not in repr(m) and "alice" not in repr(m).lower() and "secret" not in repr(m).lower()


def test_image_post_uses_image_object(seo_world):
    m = page(seo_world, f"/reels/{seo_world.posts.image.id}")
    assert "ImageObject" in {d["@type"] for d in m.json_ld} and m.video == ""


def test_reel_without_poster_falls_back_to_logo(seo_world):
    m = page(seo_world, f"/reels/{seo_world.posts.noposter.id}")
    assert m.image == f"{ROOT}/og-card.png"
    assert next(d for d in m.json_ld if d["@type"] in ("VideoObject", "ImageObject"))["thumbnailUrl"] == m.image


def test_reel_with_empty_title_and_caption_uses_template(seo_world):
    m = page(seo_world, f"/reels/{seo_world.posts.noposter.id}")
    assert m.title.startswith("A reel by @alice") and m.description


def test_profile_page(seo_world):
    m = page(seo_world, "/profile/alice")
    assert m.status == 200 and m.title == "Alice Ng (@alice) · ECHO"
    pp = next(d for d in m.json_ld if d["@type"] == "ProfilePage")
    assert pp["mainEntity"]["@type"] == "Person" and pp["mainEntity"]["alternateName"] == "@alice"
    links = [h for _, h in m.body if h]
    assert f"/reels/{seo_world.posts.video.id}" in links
    assert f"/reels/{seo_world.posts.private.id}" not in links
    assert f"/reels/{seo_world.posts.deleted.id}" not in links


def test_profile_lookup_is_case_insensitive_and_canonical_lowercase(seo_world):
    m = page(seo_world, "/profile/Alice")
    assert m.status == 200 and m.canonical == f"{ROOT}/profile/alice"


@pytest.mark.parametrize("path", ["/profile/bob", "/profile/nobody"])
def test_missing_or_suspended_profile_is_404(seo_world, path):
    assert page(seo_world, path).status == 404


def test_system_account_profile_is_indexed(seo_world):
    assert page(seo_world, "/profile/echo_archive").robots == "index,follow"


@pytest.mark.parametrize("path", ["/profile/carol", "/explore/tag/vr180", "/explore/location/oslo--norway"])
def test_empty_profiles_and_thin_lists_open_but_are_noindex(seo_world, path):
    # Google spent its first visits on test accounts and one-reel tags (Search Console, 2026-12-24).
    m = page(seo_world, path)
    assert m.status == 200 and m.robots == "noindex,follow"


@pytest.mark.parametrize("path", ["/profile/alice", "/explore/tag/tokyo", "/explore/location/tokyo--japan"])
def test_profiles_and_lists_with_enough_reels_are_indexed(seo_world, path):
    assert page(seo_world, path).robots == "index,follow"


def test_public_pack_lists_only_public_items(seo_world):
    m = page(seo_world, f"/packs/{seo_world.packs.public_pack.id}")
    assert m.status == 200 and m.title.endswith("· Reel Pack by @alice · ECHO")
    items = next(d for d in m.json_ld if d["@type"] == "ItemList")["itemListElement"]
    assert [i["url"] for i in items] == [f"{ROOT}/reels/{seo_world.posts.video.id}"]
    assert "Secret sunset" not in repr(m) and "Bob clip" not in repr(m)


def test_unlisted_pack_is_generic(seo_world):
    m = page(seo_world, f"/packs/{seo_world.packs.unlisted_pack.id}")
    assert m.status == 200 and m.robots == "noindex,follow" and m.title == "Reel Pack · ECHO" and m.json_ld == ()
    assert "Friends only" not in repr(m)


def test_draft_pack_is_404(seo_world):
    assert page(seo_world, f"/packs/{seo_world.packs.draft_pack.id}").status == 404


def test_tag_page(seo_world):
    m = page(seo_world, "/explore/tag/tokyo")
    assert m.status == 200 and m.title == "#tokyo spatial video and VR reels · ECHO"
    assert m.canonical == f"{ROOT}/explore/tag/tokyo"
    links = [h for _, h in m.body if h]
    assert f"/reels/{seo_world.posts.video.id}" in links and f"/reels/{seo_world.posts.private.id}" not in links


def test_percent_encoded_tag_resolves(seo_world):
    # resolve() gets the path already decoded by the router (see test_tag_path_is_decoded_once).
    assert page(seo_world, "/explore/tag/東京").status == 404
    assert page(seo_world, "/explore/tag/Tokyo").canonical == f"{ROOT}/explore/tag/tokyo"


@pytest.mark.parametrize("tag", ["banned", "nosuchtag"])
def test_blocked_or_unknown_tag_is_404(seo_world, tag):
    assert page(seo_world, f"/explore/tag/{tag}").status == 404


def test_place_page_and_unknown_place(seo_world):
    m = page(seo_world, "/explore/location/tokyo--japan")
    assert m.status == 200 and m.title == "Tokyo, Japan reels · ECHO" and "35.68" not in repr(m)
    assert f"/reels/{seo_world.posts.image.id}" in [h for _, h in m.body]
    assert page(seo_world, "/explore/location/atlantis--sea").status == 404


def test_about_and_home(seo_world):
    about = page(seo_world, "/about")
    assert about.title == "About ECHO Multiverse" and {"Organization", "FAQPage"} <= {d["@type"] for d in about.json_ld}
    home = page(seo_world, "/")
    assert {"WebSite", "Organization"} <= {d["@type"] for d in home.json_ld}
    assert any(h == "/about" for _, h in home.body)


@pytest.mark.parametrize("path", ["/login", "/signup", "/upload", "/messages/abc", "/settings/profile", "/wallet", "/packs/new"])
def test_account_routes_are_noindex(seo_world, path):
    m = page(seo_world, path)
    assert m.status == 200 and m.robots == "noindex,follow"


@pytest.mark.parametrize("path", ["/explore", "/reels", "/pricing", "/terms", "/privacy", "/rules", "/support"])
def test_fixed_public_routes(seo_world, path):
    m = page(seo_world, path)
    assert m.status == 200 and m.robots == "index,follow" and m.canonical == ROOT + path


@pytest.mark.parametrize("path", ["/nope", "/reels/a/b", "/profile/alice/extra"])
def test_unknown_routes_are_404(seo_world, path):
    assert page(seo_world, path).status == 404


def test_about_copy_matches_react():
    import json
    from pathlib import Path

    from server.seo.about_text import ABOUT_FAQ, ABOUT_INTRO, ABOUT_SECTIONS

    js = (Path(__file__).resolve().parents[1] / "web/src/pages/aboutText.js").read_text()
    for text in (ABOUT_INTRO, *(part for pair in ABOUT_SECTIONS + ABOUT_FAQ for part in pair)):
        assert json.dumps(text, ensure_ascii=False)[1:-1] in js, text


def _set(world, post_or_user, **fields):
    with world.session_factory() as db:
        row = db.merge(post_or_user)
        for key, value in fields.items():
            setattr(row, key, value)
        db.commit()


def test_profile_avatar_uses_avatars_route(seo_world):
    _set(seo_world, seo_world.users.alice, avatar_path="alice.webp")
    m = page(seo_world, "/profile/alice")
    assert m.image == f"{ROOT}/avatars/alice.webp"


def test_vr180_label_from_real_projection_value(seo_world):
    _set(seo_world, seo_world.posts.noposter, projection="equirect180")
    assert page(seo_world, f"/reels/{seo_world.posts.noposter.id}").description.startswith("VR180 video by @alice")


def test_video_without_preview_copy_has_no_og_video(seo_world):
    m = page(seo_world, f"/reels/{seo_world.posts.noposter.id}")
    assert m.video == ""
    assert "contentUrl" not in next(d for d in m.json_ld if d["@type"] == "VideoObject")


def test_brand_name_on_home_and_about(seo_world):
    # Google showed the bare domain as the site name while it was "ECHO", a name many brands share (2026-12-23).
    for path in ("/", "/about"):
        org = next(d for d in page(seo_world, path).json_ld if d["@type"] == "Organization")
        assert org["name"] == "ECHO Multiverse" and "ECHO" in org["alternateName"]
    site = next(d for d in page(seo_world, "/").json_ld if d["@type"] == "WebSite")
    assert site["name"] == "ECHO Multiverse" and "ECHO" in site["alternateName"]


def test_organization_links_its_social_profiles(seo_world):
    org = next(d for d in page(seo_world, "/").json_ld if d["@type"] == "Organization")
    assert org["sameAs"] == ["https://x.com/EchoMultiHQ", "https://www.instagram.com/echomultiversehq/"]


@pytest.mark.parametrize("path, canonical", [
    ("/About", "/about"), ("/Explore", "/explore"), ("/Profile/alice", "/profile/alice"),
    ("/EXPLORE/TAG/tokyo", "/explore/tag/tokyo"),
])
def test_mixed_case_route_words_resolve(seo_world, path, canonical):
    m = page(seo_world, path)
    assert m.status == 200 and m.canonical == ROOT + canonical


def test_reel_declares_no_image_size(seo_world):
    m = page(seo_world, f"/reels/{seo_world.posts.video.id}")
    assert m.image_width is None and m.image_height is None


def test_home_shares_the_card_and_organization_keeps_the_logo(seo_world):
    m = page(seo_world, "/")
    assert m.image == f"{ROOT}/og-card.png"
    org = next(d for d in m.json_ld if d["@type"] == "Organization")
    assert org["logo"] == f"{ROOT}/logo-echo-glass.png"


def test_explore_hub_links_reels_tags_places_and_packs(seo_world):
    # A hub with only a heading reads as a soft 404 to Google (seen on /explore, 2026-12-14).
    from server.social.geo import location_key

    path = "/explore"
    m = page(seo_world, path)
    hrefs = {href for _, href in m.body if href}
    assert f"/reels/{seo_world.posts.video.id}" in hrefs and f"/reels/{seo_world.posts.image.id}" in hrefs
    assert f"/reels/{seo_world.posts.private.id}" not in hrefs and f"/reels/{seo_world.posts.draft.id}" not in hrefs
    assert "/explore/tag/tokyo" in hrefs and "/explore/tag/banned" not in hrefs
    assert f"/explore/location/{location_key('Tokyo', 'Japan')}" in hrefs
    assert f"/packs/{seo_world.packs.public_pack.id}" in hrefs
    assert f"/packs/{seo_world.packs.unlisted_pack.id}" not in hrefs
    collection = next(d for d in m.json_ld if d["@type"] == "CollectionPage")
    assert f"{ROOT}/reels/{seo_world.posts.video.id}" in {part["url"] for part in collection["hasPart"]}


def test_reels_feed_page_has_its_own_text_not_a_copy_of_explore(seo_world):
    # Google left /reels "Crawled - currently not indexed" on 2026-12-16: its text was /explore's list.
    reels, explore = page(seo_world, "/reels"), page(seo_world, "/explore")
    assert reels.title != explore.title and reels.description != explore.description
    assert reels.body[0][0] != explore.body[0][0]
    texts = [text for text, _ in reels.body]
    shared = set(texts) & {text for text, _ in explore.body}
    assert len(shared) <= len(texts) // 3, shared
    # Each reel in the feed shows its creator and its caption, which /explore does not.
    assert "Rain in Tokyo by @alice" in texts
    assert "Night rain in Shinjuku #tokyo #vr180" in texts
    hrefs = {href for _, href in reels.body if href}
    assert f"/reels/{seo_world.posts.video.id}" in hrefs and f"/reels/{seo_world.posts.image.id}" in hrefs
    assert f"/reels/{seo_world.posts.private.id}" not in hrefs and f"/reels/{seo_world.posts.draft.id}" not in hrefs
    assert "Secret sunset" not in " ".join(texts) and "only for friends" not in " ".join(texts)
    assert "/explore" in hrefs and "/about" in hrefs
    assert len(reels.description) <= 160
    collection = next(d for d in reels.json_ld if d["@type"] == "CollectionPage")
    assert collection["name"] != "Explore spatial video and VR reels"
    assert f"{ROOT}/reels/{seo_world.posts.video.id}" in {part["url"] for part in collection["hasPart"]}


def test_home_says_what_echo_is_and_links_the_landing_pages(seo_world):
    m = page(seo_world, "/")
    assert m.title == "ECHO Multiverse: VR social media for VR180 and 360° video"
    assert len(m.title) <= 60 and len(m.description) <= 160
    assert "ECHO Multiverse" in m.body[0][0]
    text = " ".join(t for t, _ in m.body)
    assert "VR180" in text and "360°" in text
    assert {"/share-vr180-360-video", "/vr-social-media", "/reels", "/explore", "/about"} <= {h for _, h in m.body}


@pytest.mark.parametrize("path", ["/share-vr180-360-video", "/vr-social-media"])
def test_landing_pages_are_indexable_and_distinct(seo_world, path):
    from server.seo.meta import Heading
    from server.seo.sitemap import STATIC_PATHS

    m = page(seo_world, path)
    assert m.status == 200 and m.robots == "index,follow" and m.canonical == ROOT + path
    assert len(m.title) <= 60 and len(m.description) <= 160
    assert path in STATIC_PATHS
    faq = next(d for d in m.json_ld if d["@type"] == "FAQPage")
    questions = [q["name"] for q in faq["mainEntity"]]
    assert questions and set(questions) <= {t for t, _ in m.body}
    assert any(isinstance(t, Heading) for t, _ in m.body)
    other = page(seo_world, "/vr-social-media" if path != "/vr-social-media" else "/share-vr180-360-video")
    shared = {t for t, h in m.body if h is None} & {t for t, h in other.body if h is None}
    assert shared == {"Questions"}


def test_landing_copy_matches_react():
    import json
    from pathlib import Path

    from server.seo import landing_text

    def strings(value):
        return [value] if isinstance(value, str) else [text for part in value for text in strings(part)]

    copy = [text for name in dir(landing_text) if name.startswith(("HOME_", "SHARE_", "SOCIAL_"))
            for text in strings(getattr(landing_text, name))]
    js = (Path(__file__).resolve().parents[1] / "web/src/pages/landingText.js").read_text()
    assert len(copy) > 30
    for text in copy:
        assert json.dumps(text, ensure_ascii=False) in js, text
    assert js.count('"') == 2 * len(copy)  # and React says nothing more


@pytest.mark.parametrize("projection, stereo_layout, label", [
    ("equirect360", "mono", "360° video"), ("equirect180", "sbs", "VR180 video"), ("flat", "sbs", "3D video"),
])
def test_vr_reel_names_its_format(seo_world, projection, stereo_layout, label):
    # People search for the format; most captions do not say it.
    _set(seo_world, seo_world.posts.video, projection=projection, stereo_layout=stereo_layout)
    m = page(seo_world, f"/reels/{seo_world.posts.video.id}")
    assert m.title == f"Rain in Tokyo · {label} by @alice · ECHO"
    assert m.description.startswith(f"{label} by @alice: Night rain")
    media = next(d for d in m.json_ld if d["@type"] == "VideoObject")
    assert media["keywords"].split(", ")[0] == label
    assert (f"{label} by Alice Ng (@alice)", "/profile/alice") in m.body


@pytest.mark.parametrize("path, projection", [("/vr180-videos", "equirect180"), ("/360-videos", "equirect360")])
def test_watch_pages_link_the_videos_of_their_format(seo_world, path, projection):
    from server.seo.sitemap import STATIC_PATHS

    posts = seo_world.posts
    for post in (posts.video, posts.image, posts.private, posts.bobs):
        _set(seo_world, post, projection=projection)
    m = page(seo_world, path)
    assert m.status == 200 and m.robots == "index,follow" and m.canonical == ROOT + path and path in STATIC_PATHS
    assert len(m.title) <= 60 and len(m.description) <= 160
    # Public videos only: no photo, private reel or suspended owner's reel.
    assert [h for _, h in m.body if h and h.startswith("/reels/")] == [f"/reels/{posts.video.id}"]
    assert any(text.startswith("Every ") and text.endswith(" video on ECHO") for text, _ in m.body)
    other = "/360-videos" if path == "/vr180-videos" else "/vr180-videos"
    assert not [h for _, h in page(seo_world, other).body if h and h.startswith("/reels/")]
    assert path in {h for _, h in page(seo_world, f"/reels/{posts.video.id}").body}


def test_guides_are_articles_listed_on_one_page(seo_world):
    from server.seo.content import GUIDES
    from server.seo.sitemap import STATIC_PATHS

    index = page(seo_world, "/guides")
    assert index.status == 200 and set(GUIDES) <= {h for _, h in index.body}
    for path, guide in GUIDES.items():
        m = page(seo_world, path)
        assert m.status == 200 and m.canonical == ROOT + path and path in STATIC_PATHS
        assert len(m.title) <= 60 and len(m.description) <= 160, path
        assert m.json_ld[0]["@type"] == "Article" and m.json_ld[0]["datePublished"] == guide["published"]
        text = " ".join(t for t, _ in m.body)
        for section in guide["sections"]:
            assert section["heading"] in text
            for part in (*section.get("paragraphs", []), *section.get("steps", []), *section.get("after", [])):
                assert part in text
        # Questions on the page are in its text and in its FAQPage data; an answer page's own question leads.
        questions = [(guide["heading"], guide["intro"])] if guide.get("kind") == "answer" else []
        questions += [tuple(pair) for pair in guide.get("faq", [])]
        for question, answer in questions:
            assert question in text and answer in text
        faq_ld = [item for item in m.json_ld if item["@type"] == "FAQPage"]
        assert [(q["name"], q["acceptedAnswer"]["text"]) for d in faq_ld for q in d["mainEntity"]] == questions
        # Links inside the site lead somewhere.
        for _, href in m.body:
            if href and href.startswith("/"):
                assert page(seo_world, href).status == 200, href
    assert page(seo_world, "/guides/nope").status == 404


def test_pricing_page_states_prices_as_text(seo_world):
    # AI crawlers do not run JavaScript, and the React page loads every price from the billing API.
    from server.billing.price_examples import price_examples
    from server.billing.stripe_service import catalog

    m = page(seo_world, "/pricing")
    assert m.status == 200 and m.robots == "index,follow" and m.canonical == ROOT + "/pricing"
    text = " ".join(str(item) for item, _ in m.body)
    for pack in catalog():
        assert f"{pack['credits']:,} ECHO Credits for $" in text
    assert "1 credit = $0.01" in text
    for row in price_examples():
        assert f"{row['credits']:,} credits (${row['usd']})" in text


@pytest.mark.parametrize("credits, stripe, soon", [("1", "0", True), ("0", "1", True), ("1", "1", False)])
def test_pricing_page_says_when_credits_are_not_on_sale(seo_world, monkeypatch, credits, stripe, soon):
    monkeypatch.setenv("SX_CREDITS_ENABLED", credits)
    monkeypatch.setenv("SX_STRIPE_ENABLED", stripe)
    text = " ".join(str(item) for item, _ in page(seo_world, "/pricing").body)
    assert ("Buying credits opens soon." in text) is soon
