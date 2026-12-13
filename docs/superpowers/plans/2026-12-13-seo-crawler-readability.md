# Search Engine and AI Crawler Readability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every public ECHO page answers crawlers and link-preview bots with its own title, description, canonical URL, preview image, JSON-LD, text body and correct status, plus `robots.txt`, `sitemap.xml`, `llms.txt` and an About page, all proven by tests and a reusable verify script.

**Architecture:** A new `server/seo/` package resolves a request path to a `PageMeta` (one indexed DB read, cached 60 s, dropped on any commit that changes content) and renders it into marked regions of the existing `index.html` inside the `spa()` catch-all, before the CSP nonce is stamped. Sitemaps are FastAPI routes registered before the catch-all. React still replaces `#root` on load, so people see no change.

**Tech Stack:** Python 3.12, FastAPI, SQLAlchemy, pytest (SQLite), stdlib `html`, `json`, `xml.etree`; React 18 + Vite + Vitest; no new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-13-seo-crawler-readability-design.md`

## Global Constraints

- Branch base `dev`. Work in a worktree; set `PYTHON_DOTENV_DISABLED=1` for pytest, alembic and uvicorn in worktrees (the main `.env` is otherwise loaded).
- No new Python or npm dependencies. Lighthouse runs through `npx` for checks only.
- Same HTML for every user agent. Never branch on `User-Agent`.
- Site root for absolute URLs: `SX_PUBLIC_URL` stripped of a trailing `/`, else `str(request.base_url).rstrip("/")` (same rule as `server/routers/social.py:1205`).
- Description at most 160 characters, whitespace collapsed, cut at a word boundary with `…`.
- Location in any output: city and country names only. Never `lat`/`lon`.
- Private reels and unlisted packs: `200`, `noindex,follow`, generic page (`Private reel · ECHO` / `Reel Pack · ECHO`, logo `og:image`, no `og:video`, no JSON-LD, no title, caption, username, tags, place or poster).
- `robots.txt`: allow all crawlers (owner decision 2026-12-13); disallow only the signed-in routes listed in the spec.
- Sitemap files at most `SITEMAP_PAGE_SIZE = 10_000` URLs; `Cache-Control: public, max-age=3600`.
- Resolver cache TTL `SEO_CACHE_TTL = 60.0` seconds; sitemap cache `SITEMAP_CACHE_TTL = 3600.0`; both cleared by the commit listener (Task 5).
- Copy is plain English for a global young audience; no jargon. House style for React pages (see `web/src/pages/RulesPage.jsx`).
- Commit messages: conventional style, no co-author or "Generated with" trailer.

## Review Focus

1. **Odd text in titles and captions** (emoji, Vietnamese/Thai/Arabic, 5,000-character captions, only hashtags, empty title and caption): description is ≤160 chars and never cut mid-word or mid-character; title falls back to the template. Test in Task 1 (`test_description_truncates_on_word_boundary_with_unicode`) and Task 2 (`test_reel_with_empty_title_and_caption_uses_template`).
2. **URL shapes crawlers send** (`/profile/Alice` vs `alice`, percent-encoded tags like `/explore/tag/%E6%9D%B1%E4%BA%AC`, trailing slash, `?utm_source=…`): same page, canonical in normalized form without query. Tests in Task 3 (`test_profile_lookup_is_case_insensitive_and_canonical_lowercase`), Task 4 (`test_percent_encoded_tag_resolves`) and Task 5 (`test_trailing_slash_and_query_keep_canonical`).
3. **Posts with no poster yet** (media copies not ready, `media_files` empty, image posts with slides): `og:image` falls back to `/logo-echo-glass.png` absolute, JSON-LD still valid (`thumbnailUrl` = that logo). Test in Task 2 (`test_reel_without_poster_falls_back_to_logo`).
4. **Packs that contain private, deleted or suspended-owner reels**: the pack page and its JSON-LD list only public items and never name the others. Test in Task 3 (`test_public_pack_lists_only_public_items`).
5. **`HEAD` requests** (many crawlers and link checkers send `HEAD` first): same status as `GET`, no body. Test in Task 5 (`test_head_matches_get_status`).

---

## File Structure

| File | Responsibility |
|---|---|
| `server/seo/__init__.py` | Re-exports `resolve`, `render_into`, `clear_cache` |
| `server/seo/meta.py` | `PageMeta` dataclass, `site_root()`, `absolute()`, `describe()` text helpers |
| `server/seo/render.py` | `render_head(meta) -> str`, `render_body(meta) -> str`, `render_into(html, meta) -> str`, JSON-LD escaping |
| `server/seo/pages.py` | `resolve(path, query, root, db) -> PageMeta` and one resolver per route kind |
| `server/seo/cache.py` | 60 s resolver cache, 1 h sitemap cache, SQLAlchemy commit listener that clears both |
| `server/seo/sitemap.py` | `router` with `/sitemap.xml` and `/sitemaps/{kind}-{n}.xml` |
| `server/app.py` | `mount_spa`: call the resolver for HTML, set status, accept `HEAD`; include the sitemap router before the catch-all |
| `web/index.html` | `<!--seo:head-->…<!--/seo:head-->` around the generic meta, `<!--seo:body-->` inside `#root` |
| `web/public/robots.txt`, `web/public/llms.txt` | Static files |
| `web/src/pages/AboutPage.jsx` (+ test), `web/src/App.jsx`, `web/src/components/layout/Footer.jsx`, `web/src/hooks/useDocumentTitle.js` | About page, route, footer link, title |
| `web/src/pages/TermsPage.jsx`, `web/src/pages/PrivacyPage.jsx` | One sentence each on search engines and AI |
| `server/seo/about_text.py` | The About copy as data, shared by the server body and checked against the React page |
| `scripts/verify_seo.py` | Live check against any host |
| `tests/seo_fixtures.py` | Seeded SQLite world shared by the SEO tests |
| `tests/test_seo_render.py`, `tests/test_seo_pages.py`, `tests/test_seo_spa.py`, `tests/test_seo_sitemap.py`, `tests/test_verify_seo.py` | Tests |

---

### Task 1: PageMeta, text helpers and rendering

**Files:**
- Create: `server/seo/__init__.py`, `server/seo/meta.py`, `server/seo/render.py`
- Test: `tests/test_seo_render.py`

**Interfaces:**
- Produces:
  - `@dataclass(frozen=True) class PageMeta: status: int = 200; title: str = "ECHO"; description: str = DEFAULT_DESCRIPTION; canonical: str = ""; robots: str = "index,follow"; og_type: str = "website"; image: str = ""; image_width: int | None = None; image_height: int | None = None; video: str = ""; json_ld: tuple[dict, ...] = (); body: tuple[tuple[str, str | None], ...] = ()` where each body entry is `(text, href_or_None)` and the first entry is the `<h1>`.
  - `DEFAULT_DESCRIPTION = "ECHO: watch, extend and create spatial video. Turn clips into immersive 3D reels you can view on screen or in VR."` (copied from `web/index.html`).
  - `site_root(request) -> str`, `absolute(root: str, url: str) -> str` (keeps `http(s)://` URLs, prefixes `root` to `/…` paths), `describe(text: str, limit: int = 160) -> str`.
  - `render_head(meta: PageMeta) -> str`, `render_body(meta: PageMeta) -> str`, `render_into(html: str, meta: PageMeta) -> str`.
  - `LOGO_PATH = "/logo-echo-glass.png"`.

- [ ] **Step 1: Write the failing tests**

```python
def test_render_head_has_all_tags():
    meta = PageMeta(title="Rain in Tokyo by @alice · ECHO", description="Night rain.", canonical="https://x.test/reels/p1",
                    image="https://m.test/p.jpg", image_width=1080, image_height=1080, video="https://m.test/v.mp4",
                    og_type="video.other", json_ld=({"@context": "https://schema.org", "@type": "VideoObject", "name": "Rain"},))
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
    assert out.count("<script") == 1          # only the JSON-LD tag
    assert "</script><script>" not in out
    assert "\\u003c/script\\u003e" in out     # JSON-LD escapes < and >
    assert "\u2028" not in out

def test_description_truncates_on_word_boundary_with_unicode():
    text = "Mưa đêm ở Sài Gòn 🌧️ " * 30
    out = describe(text)
    assert len(out) <= 160 and out.endswith("…") and not out[:-1].endswith(" ")
    assert describe("  a\n\n b  ") == "a b"

def test_render_into_replaces_markers_and_leaves_unmarked_html_alone():
    shell = "<head><!--seo:head--><title>ECHO</title><!--/seo:head--></head><div id=\"root\"><!--seo:body--></div>"
    out = render_into(shell, PageMeta(title="T", body=(("Hello", None), ("About", "/about"))))
    assert "<title>T</title>" in out and "<title>ECHO</title>" not in out
    assert '<div id="root"><main' in out and '<h1>Hello</h1>' in out and '<a href="/about">About</a>' in out
    assert render_into("<html>no markers</html>", PageMeta(title="T")) == "<html>no markers</html>"

def test_noindex_page_has_no_json_ld_or_video():
    head = render_head(PageMeta(robots="noindex,follow"))
    assert 'content="noindex,follow"' in head and "ld+json" not in head and "og:video" not in head
```

- [ ] **Step 2: Run, expect failure**

Run: `PYTHON_DOTENV_DISABLED=1 .venv/bin/python -m pytest tests/test_seo_render.py -q`
Expected: FAIL, `ModuleNotFoundError: No module named 'server.seo'`.

- [ ] **Step 3: Implement `meta.py` and `render.py`**

All attribute and text values through `html.escape(value, quote=True)`. JSON-LD: `json.dumps(obj, ensure_ascii=False, separators=(",", ":"))` then replace `<`, `>`, `&`, U+2028, U+2029 with `\u003c`, `\u003e`, `\u0026`, `\u2028`, `\u2029`. `twitter:card` is `summary_large_image` when `image` is set, else `summary`. Omit `og:video` and JSON-LD when `robots` starts with `noindex`. Body is `<main class="sx-seo">` with `<h1>` for the first entry and `<p>` (text) or `<p><a href>` (link) for the rest. `render_into` replaces the text between `<!--seo:head-->` and `<!--/seo:head-->` (keeping the markers out of the output is fine) and the literal `<!--seo:body-->`; if a marker is missing, that part is left unchanged.

- [ ] **Step 4: Run, expect pass**

Run: `PYTHON_DOTENV_DISABLED=1 .venv/bin/python -m pytest tests/test_seo_render.py -q`
Expected: 5 passed.

- [ ] **Step 5: Commit**

```bash
git add server/seo tests/test_seo_render.py
git commit -m "feat(seo): page meta model and escaped head and body rendering"
```

---

### Task 2: Shared fixture and reel pages

**Files:**
- Create: `tests/seo_fixtures.py`, `server/seo/pages.py`
- Test: `tests/test_seo_pages.py`

**Interfaces:**
- Consumes: `PageMeta`, `absolute`, `describe`, `LOGO_PATH` (Task 1); `shared_preview_urls(post)` from `server/social/services.py:997` for `poster_url` and `preview_url`.
- Produces:
  - `resolve(path: str, query: dict[str, str], root: str, db: Session) -> PageMeta` (dispatches on path; this task wires `/reels/<id>` and `/reels?post=<id>`; unknown paths return `PageMeta(status=404, title="Page not found · ECHO", robots="noindex,follow")` until Task 4 adds the rest).
  - `tests/seo_fixtures.py`: fixture `seo_world` returning `SimpleNamespace(session_factory, users, posts, packs, tags)` seeded with: users `alice` (active, display "Alice Ng", bio), `bob` (status `suspended`), `echo_archive` (`account_type="system"`); posts `video` (alice, public, published, title "Rain in Tokyo", caption with `#tokyo #vr180`, location `{"city": "Tokyo", "country": "Japan", "lat": 35.68, "lon": 139.76}`, `duration_ms=5100`, 3840×3840, `projection="180"`), `image` (alice, image post), `private` (alice, `visibility="private"`, title "Secret sunset"), `deleted` (`deleted_at` set), `draft` (status `draft`), `bobs` (bob's public post), `noposter` (alice, empty title and caption, no media files); tags `tokyo`, `vr180`, `banned` (`blocked_at` set, on `video`); packs `public_pack` (alice, items `video`, `private`, `bobs`), `unlisted_pack`, `draft_pack`. Rows are created directly with the models from `server/social/models.py`; the fixture creates the schema with `Base.metadata.create_all` on a `tmp_path` SQLite file as in `tests/test_private_posts.py`.

- [ ] **Step 1: Write the failing tests** (`tests/test_seo_pages.py`)

```python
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
    assert m.json_ld == () and m.video == "" and m.image == f"{ROOT}/logo-echo-glass.png"
    assert "Secret sunset" not in repr(m) and "alice" not in repr(m).lower()

def test_image_post_uses_image_object(seo_world):
    m = page(seo_world, f"/reels/{seo_world.posts.image.id}")
    assert "ImageObject" in {d["@type"] for d in m.json_ld} and m.video == ""

def test_reel_without_poster_falls_back_to_logo(seo_world):
    m = page(seo_world, f"/reels/{seo_world.posts.noposter.id}")
    assert m.image == f"{ROOT}/logo-echo-glass.png"
    assert next(d for d in m.json_ld if d["@type"] in ("VideoObject", "ImageObject"))["thumbnailUrl"] == m.image

def test_reel_with_empty_title_and_caption_uses_template(seo_world):
    # the fixture's noposter post has empty title and caption
    m = page(seo_world, f"/reels/{seo_world.posts.noposter.id}")
    assert m.title.startswith("A reel by @alice") and m.description
```

- [ ] **Step 2: Run, expect failure**

Run: `PYTHON_DOTENV_DISABLED=1 .venv/bin/python -m pytest tests/test_seo_pages.py -q`
Expected: FAIL on import of `server.seo.pages`.

- [ ] **Step 3: Implement the reel resolver in `pages.py`**

Rules from the spec "Index rules" and "Content rules". Title: `"{title or caption start (≤60 chars, word boundary)} by @{username} · ECHO"`; when both empty, `"A reel by @{username} · ECHO"`. Description template when caption is empty: `"{format} by @{username}" + " · #tag …" + " · {City}, {Country}"`, where format is `"VR180 video"` for `projection == "180"`, `"360° video"` for `"360"`, `"3D video"`/`"3D photo"` when `stereo_layout != "mono"`, else `"Video"`/`"Photo"`. Tags exclude blocked ones. Poster: `shared_preview_urls(post)["poster_url"]`, made absolute; logo when `None`. `contentUrl` and `og:video`: `preview_url` when it differs from the poster, video posts only. `duration` as ISO 8601 seconds with one decimal (`PT5.1S`). `og_type` `video.other` for video, `article` for images. `BreadcrumbList`: ECHO → @username → reel title.

- [ ] **Step 4: Run, expect pass**

Run: `PYTHON_DOTENV_DISABLED=1 .venv/bin/python -m pytest tests/test_seo_pages.py -q`
Expected: all passed.

- [ ] **Step 5: Commit**

```bash
git add server/seo/pages.py tests/seo_fixtures.py tests/test_seo_pages.py
git commit -m "feat(seo): reel pages with private and hidden rules"
```

---

### Task 3: Profile and pack pages

**Files:**
- Modify: `server/seo/pages.py`
- Test: `tests/test_seo_pages.py`

**Interfaces:**
- Consumes: `resolve`, `seo_world` (Task 2).
- Produces: `resolve` handles `/profile/<username>` and `/packs/<pack id>`.

- [ ] **Step 1: Write the failing tests**

```python
def test_profile_page(seo_world):
    m = page(seo_world, "/profile/alice")
    assert m.status == 200 and m.title == "Alice Ng (@alice) · ECHO"
    pp = next(d for d in m.json_ld if d["@type"] == "ProfilePage")
    assert pp["mainEntity"]["@type"] == "Person" and pp["mainEntity"]["alternateName"] == "@alice"
    links = [h for _, h in m.body if h]
    assert f"/reels/{seo_world.posts.video.id}" in links
    assert f"/reels/{seo_world.posts.private.id}" not in links

def test_profile_lookup_is_case_insensitive_and_canonical_lowercase(seo_world):
    m = page(seo_world, "/profile/Alice")
    assert m.status == 200 and m.canonical == f"{ROOT}/profile/alice"

@pytest.mark.parametrize("path", ["/profile/bob", "/profile/nobody"])
def test_missing_or_suspended_profile_is_404(seo_world, path):
    assert page(seo_world, path).status == 404

def test_system_account_profile_is_indexed(seo_world):
    assert page(seo_world, "/profile/echo_archive").robots == "index,follow"

def test_public_pack_lists_only_public_items(seo_world):
    m = page(seo_world, f"/packs/{seo_world.packs.public_pack.id}")
    assert m.status == 200 and m.title.endswith("· Reel Pack by @alice · ECHO")
    items = next(d for d in m.json_ld if d["@type"] == "ItemList")["itemListElement"]
    assert [i["url"] for i in items] == [f"{ROOT}/reels/{seo_world.posts.video.id}"]
    assert "Secret sunset" not in repr(m)

def test_unlisted_pack_is_generic(seo_world):
    m = page(seo_world, f"/packs/{seo_world.packs.unlisted_pack.id}")
    assert m.status == 200 and m.robots == "noindex,follow" and m.title == "Reel Pack · ECHO" and m.json_ld == ()

def test_draft_pack_is_404(seo_world):
    assert page(seo_world, f"/packs/{seo_world.packs.draft_pack.id}").status == 404
```

- [ ] **Step 2: Run, expect failure** — `pytest tests/test_seo_pages.py -q`, the new tests fail.

- [ ] **Step 3: Implement** profile lookup on `User.username_norm == username.casefold()`, status `active` only; body lists up to 20 latest public published posts (title or caption start, link). Pack: `404` when missing, `deleted_at` set, `status == "draft"`, or owner not `active`; generic page when `visibility == "unlisted"`; items in pack order, keeping only posts that are public, published, not deleted, owner active. Pack description from `ReelPack.description`, else a template naming the owner and item count.

- [ ] **Step 4: Run, expect pass** — all of `tests/test_seo_pages.py` passes.

- [ ] **Step 5: Commit** — `git commit -m "feat(seo): profile and reel pack pages"`

---

### Task 4: Tag, place, fixed and unknown routes

**Files:**
- Modify: `server/seo/pages.py`
- Create: `server/seo/about_text.py`
- Test: `tests/test_seo_pages.py`

**Interfaces:**
- Consumes: `resolve`, `seo_world`; place catalog from `server/routers/reels.py`: `_scan_cached(db)`, `_location_catalog(raw, db)`, and `unavailable_media_paths_for_viewer(None, db=db)` from `server/social/safety.py` (import inside the function to avoid import cycles).
- Produces:
  - `resolve` handles every route in the spec's route table.
  - `ABOUT_SECTIONS: tuple[tuple[str, str], ...]` (heading, paragraph) and `ABOUT_FAQ: tuple[tuple[str, str], ...]` (question, answer) in `server/seo/about_text.py`; Task 7 renders the same strings in React.
  - `NOINDEX_PATHS: frozenset[str]` and `PRIVATE_PREFIXES: tuple[str, ...]` in `pages.py`, reused by Task 6's `robots.txt` test.

- [ ] **Step 1: Write the failing tests**

```python
def test_tag_page(seo_world):
    m = page(seo_world, "/explore/tag/tokyo")
    assert m.status == 200 and m.title == "#tokyo spatial video and VR reels · ECHO"
    assert any(h == f"/reels/{seo_world.posts.video.id}" for _, h in m.body)

def test_percent_encoded_tag_resolves(seo_world):
    assert page(seo_world, "/explore/tag/%E6%9D%B1%E4%BA%AC").status == 404   # decodes, no such tag
    assert page(seo_world, "/explore/tag/%74okyo").status == 200

@pytest.mark.parametrize("tag", ["banned", "nosuchtag"])
def test_blocked_or_unknown_tag_is_404(seo_world, tag):
    assert page(seo_world, f"/explore/tag/{tag}").status == 404

def test_place_page_and_unknown_place(seo_world, monkeypatch):
    # point the place catalog at the fixture's posts (helper in seo_fixtures)
    seo_world.use_scan(monkeypatch)
    m = page(seo_world, "/explore/location/tokyo--japan")
    assert m.status == 200 and m.title == "Tokyo, Japan reels · ECHO" and "35.68" not in repr(m)
    assert page(seo_world, "/explore/location/atlantis--sea").status == 404

def test_about_and_home(seo_world):
    about = page(seo_world, "/about")
    assert about.title == "About ECHO" and {"Organization", "FAQPage"} <= {d["@type"] for d in about.json_ld}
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
```

`seo_world.use_scan(monkeypatch)` is a fixture helper that monkeypatches `server.routers.reels._scan_cached` to return items for the fixture's posts with `rel_path` equal to each post's `media_path` and its location, so the place catalog sees them.

- [ ] **Step 2: Run, expect failure.**

- [ ] **Step 3: Implement.** Tag: `Tag.slug == _tag_slug(decoded)` (reuse `server/routers/reels.py` `_tag_slug`), `blocked_at IS NULL`, at least one public published post of an active owner, else 404; body lists up to 20 latest such posts. Place: decode, normalize with `location_key` from `server/social/geo.py`, look up in `_location_catalog` built from the scan minus `unavailable_media_paths_for_viewer(None, db=db)`; 404 when absent or `reel_count == 0`; body lists that place's posts (match on `_item_location_key`). Fixed titles: `/explore` "Explore spatial video and VR reels · ECHO", `/reels` "Reels · ECHO", `/pricing` "Pricing · ECHO", `/terms` "Terms of Service · ECHO", `/privacy` "Privacy Policy · ECHO", `/rules` "Community rules · ECHO", `/support` "Support · ECHO", `/` "ECHO: spatial video and VR reels". About copy in `about_text.py` covers the spec's About sections; `FAQPage` built from `ABOUT_FAQ`. Path depth is exact, as in `web/src/hooks/useDocumentTitle.js`.

- [ ] **Step 4: Run, expect pass.**

- [ ] **Step 5: Commit** — `git commit -m "feat(seo): tag, place, about and fixed route pages"`

---

### Task 5: Wire into the SPA, cache and invalidation

**Files:**
- Create: `server/seo/cache.py`
- Modify: `server/app.py:369-402` (`mount_spa`), `web/index.html`
- Test: `tests/test_seo_spa.py`

**Interfaces:**
- Consumes: `resolve`, `render_into`, `site_root` (Tasks 1–4).
- Produces:
  - `cached_page(key: str, build: Callable[[], PageMeta]) -> PageMeta` (TTL `SEO_CACHE_TTL`), `cached_sitemap(key: str, build: Callable[[], bytes]) -> bytes` (TTL `SITEMAP_CACHE_TTL`), `clear_cache() -> None`.
  - SQLAlchemy `after_commit` listener: clears both caches when the committed session touched `Post`, `PostSlide`, `User`, `Tag`, `PostTag`, `ReelPack`, `ReelPackItem`, `ReelPackTag` with a change outside `QUIET_COLUMNS = {"view_count", "legacy_view_count", "like_count", "comment_count", "save_count", "follower_count", "following_count", "post_count", "last_seen_at", "dwell_ms"}`. Pattern: `server/social/services.py:234-257` (`before_flush` marks `session.info`, `after_commit` clears).

- [ ] **Step 1: Write the failing tests** using `mount_spa(app, static_dir)` on a `tmp_path` static dir whose `index.html` is a copy of `web/index.html`, and monkeypatching `server.social.database.SessionLocal` to `seo_world.session_factory`.

```python
def test_reel_page_in_html_with_nonce(spa_client, seo_world):
    r = spa_client.get(f"/reels/{seo_world.posts.video.id}")
    assert r.status_code == 200 and "<title>Rain in Tokyo by @alice · ECHO</title>" in r.text
    nonce = re.search(r'<meta property="csp-nonce" content="([^"]+)"', r.text).group(1)
    assert all(f'nonce="{nonce}"' in tag for tag in re.findall(r"<script[^>]*>", r.text))
    assert '<div id="root"><main class="sx-seo">' in r.text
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
        db.get(Post, seo_world.posts.video.id).deleted_at = utcnow(); db.commit()
    assert spa_client.get(path).status_code == 404

def test_view_count_write_keeps_cache(spa_client, seo_world, count_queries):
    path = f"/reels/{seo_world.posts.video.id}"
    spa_client.get(path)
    with seo_world.session_factory() as db:
        db.get(Post, seo_world.posts.video.id).view_count += 1; db.commit()
    with count_queries() as n:
        spa_client.get(path)
    assert n.value == 0

def test_index_html_has_markers():
    html = (REPO / "web" / "index.html").read_text()
    assert html.count("<!--seo:head-->") == 1 and html.count("<!--/seo:head-->") == 1 and "<!--seo:body-->" in html
```

The `spa_client` fixture deletes `SX_PUBLIC_URL` from the environment (`monkeypatch.delenv(..., raising=False)`) so the root is `http://testserver`. `count_queries` is a fixture in `tests/test_seo_spa.py` that counts `before_cursor_execute` events on the fixture engine. An autouse fixture calls `clear_cache()` before each test.

- [ ] **Step 2: Run, expect failure** — `pytest tests/test_seo_spa.py -q`.

- [ ] **Step 3: Implement.**
  - `web/index.html`: wrap the current `<meta name="description">` through `<meta name="twitter:image">` block plus a `<title>ECHO</title>` in `<!--seo:head-->…<!--/seo:head-->`; make the root `<div id="root"><!--seo:body--></div>`.
  - `mount_spa`: register the catch-all with `@app.api_route("/{full_path:path}", methods=["GET", "HEAD"], include_in_schema=False)`. For the `index.html` fallback (not for real static files): strip one trailing `/`, `meta = cached_page(path, lambda: resolve(path, dict(request.query_params), site_root(request), db))` with a `database.SessionLocal()` session opened only when the cache misses; `html = render_into(html_cache[file], meta)`, then `nonce_request_html`; return `HTMLResponse(..., status_code=meta.status, headers={"Cache-Control": "no-cache"})`. Look up `database.SessionLocal` at call time (tests monkeypatch it). Any exception in resolve: log it, serve the plain shell with 200 (a broken resolver must never take the site down) — add `test_resolver_error_serves_plain_shell` with a monkeypatched `resolve` that raises.

- [ ] **Step 4: Run, expect pass.** Then run the existing suites that touch the SPA: `pytest tests/test_well_known_files.py tests/test_security_headers.py tests/test_route_access.py -q`; all pass.

- [ ] **Step 5: Commit** — `git commit -m "feat(seo): fill the SPA shell per route with status, cache and takedown invalidation"`

---

### Task 6: Sitemaps, robots.txt and llms.txt

**Files:**
- Create: `server/seo/sitemap.py`, `web/public/llms.txt`
- Modify: `web/public/robots.txt`, `server/app.py` (include `server.seo.sitemap.router` before `mount_spa`), `tests/test_well_known_files.py`
- Test: `tests/test_seo_sitemap.py`

**Interfaces:**
- Consumes: `cached_sitemap`, `site_root`, the index rules (reuse the same query helpers in `pages.py`; extract `public_posts_query(db)`, `public_packs_query(db)`, `active_users_query(db)` there if not already present).
- Produces: `router` (`APIRouter`) with `GET /sitemap.xml` and `GET /sitemaps/{kind}-{n}.xml`, kinds `static`, `reels`, `profiles`, `packs`, `tags`, `places`; module constant `SITEMAP_PAGE_SIZE = 10_000`.

- [ ] **Step 1: Write the failing tests**

```python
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
    assert "/profile/alice" in profiles and "/profile/bob" not in profiles
    assert seo_world.packs.public_pack.id in packs and seo_world.packs.unlisted_pack.id not in packs
    assert "/explore/tag/tokyo" in tags and "banned" not in tags

def test_paging(sitemap_client, monkeypatch):
    monkeypatch.setattr(sitemap, "SITEMAP_PAGE_SIZE", 2)
    assert sitemap_client.get("/sitemaps/reels-2.xml").status_code == 200
    assert sitemap_client.get("/sitemaps/reels-99.xml").status_code == 404
    assert sitemap_client.get("/sitemaps/nonsense-1.xml").status_code == 404

def test_robots_allows_all_with_sitemap():
    text = (PUBLIC / "robots.txt").read_text()
    assert "User-agent: *\nAllow: /\n" in text and "Sitemap: https://echomultiverse.com/sitemap.xml" in text
    for path in ("/api/", "/messages", "/settings/", "/wallet", "/moderation", "/upload", "/packs/new"):
        assert f"Disallow: {path}" in text

def test_llms_txt_links_key_pages():
    text = (PUBLIC / "llms.txt").read_text()
    assert text.startswith("# ECHO") and "/about" in text and "/sitemap.xml" in text
```

- [ ] **Step 2: Run, expect failure.**

- [ ] **Step 3: Implement.** Namespaces `http://www.sitemaps.org/schemas/sitemap/0.9`, `http://www.google.com/schemas/sitemap-video/1.1`, `http://www.google.com/schemas/sitemap-image/1.1`. Order by id; `lastmod` as spec says (W3C date). Build with `xml.etree.ElementTree`, serialize with XML declaration. The index lists every non-empty child page. `robots.txt` exactly as the spec's block. `llms.txt` per the spec's llms.txt section; extend `tests/test_well_known_files.py` so `/llms.txt` is served as `text/plain`.

- [ ] **Step 4: Run, expect pass** — `pytest tests/test_seo_sitemap.py tests/test_well_known_files.py -q`.

- [ ] **Step 5: Commit** — `git commit -m "feat(seo): sitemaps, allow-all robots.txt and llms.txt"`

---

### Task 7: About page, footer link, legal lines

**Files:**
- Create: `web/src/pages/AboutPage.jsx`, `web/src/pages/AboutPage.test.jsx`, `web/src/pages/aboutText.js`
- Modify: `web/src/App.jsx` (lazy route `/about`), `web/src/components/layout/Footer.jsx:13` (ABOUT link first), `web/src/hooks/useDocumentTitle.js` (`'/about': 'About'`), `web/src/pages/TermsPage.jsx` (§5 "Your content"), `web/src/pages/PrivacyPage.jsx` (§4 "Who receives your data")
- Test: `web/src/pages/AboutPage.test.jsx`, `tests/test_seo_pages.py`

**Interfaces:**
- Consumes: `ABOUT_SECTIONS`, `ABOUT_FAQ` (Task 4).
- Produces: `aboutText.js` exporting `ABOUT_SECTIONS` and `ABOUT_FAQ` with the same strings.

- [ ] **Step 1: Write the failing tests**

```jsx
it('renders every section and FAQ and links to pricing', () => {
  render(<MemoryRouter><AboutPage /></MemoryRouter>);
  for (const [heading] of ABOUT_SECTIONS) expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
  for (const [q] of ABOUT_FAQ) expect(screen.getByText(q)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /pricing/i })).toHaveAttribute('href', '/pricing');
});
```

```python
def test_about_copy_matches_react():
    js = (REPO / "web/src/pages/aboutText.js").read_text()
    for heading, text in ABOUT_SECTIONS + ABOUT_FAQ:
        assert json.dumps(heading, ensure_ascii=False)[1:-1] in js and json.dumps(text, ensure_ascii=False)[1:-1] in js
```

- [ ] **Step 2: Run, expect failure** — `cd web && npx vitest run src/pages/AboutPage.test.jsx`; `pytest tests/test_seo_pages.py -k about_copy -q`.

- [ ] **Step 3: Implement.** `AboutPage` in the `sx-legal` / `sx-ps-head` style of `RulesPage.jsx`. Terms §5 sentence: "Public posts, profiles and Reel Packs can be found by search engines and AI services, which may show or quote them with a link back to ECHO. Private posts are not listed." Privacy §4 gets the same fact in one sentence. Footer order: ABOUT · TERMS · PRIVACY · RULES · PRICING · SUPPORT.

- [ ] **Step 4: Run, expect pass** — the two commands above, then `cd web && npm test` (the Terms, Privacy and Footer tests still pass; update their snapshots or text assertions only where the new sentence or link changes them).

- [ ] **Step 5: Commit** — `git commit -m "feat(web): About ECHO page, footer link and search-engine lines in Terms and Privacy"`

---

### Task 8: Verify script

**Files:**
- Create: `scripts/verify_seo.py`
- Test: `tests/test_verify_seo.py`

**Interfaces:**
- Consumes: nothing from the app at runtime (HTTP only, stdlib `urllib`, `html.parser`, `xml.etree`, `json`).
- Produces: CLI `python -I scripts/verify_seo.py --base URL [--all] [--sample N=30] [--access-headers] [--private-post ID] [--unlisted-pack ID] [--deleted-post ID] [--unknown-user NAME]`; exit 0 on success, 1 on any failure; and `check_page(url: str, html: str, status: int) -> list[str]` (problems, empty when fine) for the unit test.

- [ ] **Step 1: Write the failing tests** — run `check_page` on HTML rendered by the Task 5 `spa_client` for the public reel (expect `[]`), for HTML with the title removed (expect a "missing <title>" problem), with broken JSON-LD (expect "JSON-LD does not parse"), and with `noindex` on an indexable page (expect "noindex on indexable page").

- [ ] **Step 2: Run, expect failure.**

- [ ] **Step 3: Implement** the checks listed in the spec's "Verify script" section. User agents: `Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)`, `Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)`, `python-urllib`. Compare the three bodies after removing `nonce="…"` and the `csp-nonce` meta. `--access-headers` reads `SIT_ACCESS_CLIENT_ID` / `SIT_ACCESS_CLIENT_SECRET` and sends `CF-Access-Client-Id` / `CF-Access-Client-Secret`. Pause 0.2 s between requests (stays far under the edge and app limits). Print one line per URL and a summary table.

- [ ] **Step 4: Run, expect pass.**

- [ ] **Step 5: Commit** — `git commit -m "test(seo): verify script for local, SIT and production"`

---

### Task 9: Full suite, local live check and docs

**Files:**
- Modify: `docs/todolist.md` (the "Make the site readable for search engines and LLM crawlers" item), `docs/to-beta.md` (group 6 "Later" and the deploy-runbook rollout steps), `docs/deploy-runbook.md` (Cloudflare section: AI Crawl Control, managed robots.txt, media content signals, Search Console, Bing)

- [ ] **Step 1: Full suite** — `PYTHON_DOTENV_DISABLED=1 make test`. Expected: all backend and web tests pass (record counts).
- [ ] **Step 2: Build** — `make build`; check `grep -c "seo:head" server/static/index.html` prints `1` (Vite keeps the markers).
- [ ] **Step 3: Local server** — start the app on a seeded SQLite database (the fixture data, or a local copy with a private post, a deleted post, a suspended user and an unlisted pack) with `PYTHON_DOTENV_DISABLED=1 SX_PUBLIC_URL=http://127.0.0.1:8000`.
- [ ] **Step 4: Verify script** — `python -I scripts/verify_seo.py --base http://127.0.0.1:8000 --all --private-post <id> --unlisted-pack <id> --deleted-post <id> --unknown-user nobody`. Expected: exit 0.
- [ ] **Step 5: Lighthouse** — `npx lighthouse http://127.0.0.1:8000/<path> --only-categories=seo --quiet --chrome-flags=--headless --output=json` for `/about`, one reel, `/profile/<name>`, one tag page. Expected: score 1.0, or each failing audit explained in the record.
- [ ] **Step 6: Browser** — open `/about` and a reel in the browser pane; screenshot `/about`; confirm the React page replaces the server text with no flash of raw text longer than the existing skeleton.
- [ ] **Step 7: Docs** — mark the todolist item done with the test counts and what is still open (SIT, production, operator steps). Record the rollout steps in `docs/deploy-runbook.md`.
- [ ] **Step 8: Commit** — `git commit -m "docs(seo): record local verification and rollout steps"`

### After merge (needs the owner's go-ahead; not part of this plan's execution)

1. Deploy to SIT; run the verify script with `--access-headers` against `https://sit.echomultiverse.com` with SIT examples.
2. Promote to production (after the backfill check in `docs/to-beta.md` group 1); run the verify script against `https://echomultiverse.com`.
3. Operator: Cloudflare AI Crawl Control allow, managed `robots.txt` off on both hostnames (or media content signals all `yes`); Google Search Console domain property and sitemap; Bing Webmaster Tools import.
4. Rich Results Test (one video reel, one profile, `/about`), URL Inspection, link previews in Zalo, Messenger and Discord.
5. After 2 to 4 weeks: Search Console coverage and the AI answer check; record in `docs/to-beta.md`.
