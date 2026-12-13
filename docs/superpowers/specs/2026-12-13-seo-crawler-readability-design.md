# Search engine and AI crawler readability: design

Date: 2026-12-13. Status: design, waiting for the owner's approval. Builder check done 2026-12-13. Branch base: `dev`.

## Why

People should find ECHO through search and AI answers, everywhere: a creator by name, a tag or place, a reel by what its caption says, and ECHO itself ("what is ECHO", "turn a video into VR180", "watch 3D video on Quest"). Today every page is the same empty React shell with `<title>ECHO</title>`. Most crawlers and link-preview bots (GPTBot, ClaudeBot, PerplexityBot, CCBot, Zalo, Messenger, Discord) do not run JavaScript, so they see nothing.

Audience (owner's direction, details are my call): tech and VR enthusiasts, Quest owners and the Quest-curious, phone creators, about 16 to 30, worldwide, with weight on lower-middle and middle income countries (Vietnam and SEA, India, Latin America, Eastern Europe). Many are on cheap Android phones and slow networks, so each page must make sense as plain HTML before any script runs.

Success:
- Searching a creator's name, a tag, a place or words from a caption lands on that reel, profile, tag or place page, with a real title, description and thumbnail.
- An AI answer engine describes ECHO correctly and links to it.
- A shared link shows the reel's poster and title in Zalo, Messenger, X, Discord and Telegram (same work, free).

## Goals

1. Every public page answers with its own `<title>`, description, canonical URL, Open Graph and Twitter tags, JSON-LD, and a short plain-text body, in the first HTML response.
2. Correct status codes: a missing or deleted reel, pack, profile or unknown route is a real `404`, not `200` with the shell.
3. `noindex` on everything that must not be in an index (below).
4. `robots.txt` that allows every crawler (owner's decision), `sitemap.xml` built from the database, `llms.txt`.
5. A public **About ECHO** page that explains what ECHO is and does, written for the audience above.
6. A repeatable check, run locally, on SIT and on production (section "Testing").

## Non-goals (v1)

- Translations of the About page or meta text. Captions stay in whatever language the creator wrote.
- A per-creator opt-out of search engines (my call; revisit if creators ask).
- Server-side rendering of the React app, or any change to what people see once JavaScript runs.
- Indexing video files themselves; `contentUrl` points at the media domain, and the media domain's rules do not change.
- Search ads, analytics tags, or any new third-party script.

## Anti-goals (a failure even if the pages rank)

- Exposing anything the app hides: private posts in the sitemap or with indexable pages, a suspended creator's profile, unlisted packs, blocked tags, precise coordinates.
- Different HTML for bots and people (cloaking). Everyone gets the same document.
- Crawl traffic that slows the site for people, or that trips the `rec-feed` limit or hammers the media origin.
- Breaking the CSP nonce, the React mount, or any existing route.

## Decisions taken

- **Crawler policy (owner, 2026-12-13): allow all**, including AI training crawlers. `robots.txt` is `User-agent: *` with `Allow: /` and the disallows below. Cloudflare's managed AI-bot blocking and managed `robots.txt` must be off (operator; section "Rollout").
- **Approach (owner accepted my pick, 2026-12-13): server-filled HTML in the existing catch-all.** See "Approaches".
- **Terms and Privacy (my call):** add one line each saying public posts, profiles and packs are visible to search engines and AI services, and private posts are not listed. No re-acceptance is needed: `TERMS_VERSION` (`server/routers/social.py:107`) is only recorded at sign-up. Lawyer review of the legal text is still open in `docs/to-beta.md`.

## Approaches considered

1. **Server-filled HTML in `spa()` (chosen).** `server/app.py:391` already serves every page with a per-request CSP nonce. A new module maps the path to its data and fills the head and a text body into the same `index.html`. React's `createRoot` replaces the text body on load, as it replaces the empty `#root` today. Cost: about one indexed DB read per HTML request, and the server text and React page must describe the same thing.
2. **Build-time prerender.** Fits fixed pages only; reels change all day, so thousands of pages would need scheduled re-renders and go stale. Rejected.
3. **Full React server rendering** (React Router framework mode on a Node server). New production runtime, CSP nonce rework, weeks of work. Rejected.
4. **Prerender service with bot detection** (Prerender.io and similar). Monthly cost, outside dependency, close to cloaking. Rejected.

## Design

### Where the code goes

- New module `server/seo/` (my call on the name):
  - `pages.py`: `resolve(path, query, db) -> PageMeta | None`, one resolver per route kind.
  - `render.py`: turns `PageMeta` into head tags, JSON-LD and the text body, all escaped.
  - `sitemap.py`: sitemap index and sitemaps.
- `spa()` in `server/app.py` calls `resolve()` for HTML responses, injects the result into the cached `index.html` text before `nonce_request_html`, and sets the status code. Static files and `/api/`, `/media/` behaviour do not change.
- `web/index.html` gets two markers the server replaces: one inside `<head>` (replacing the current generic description, `og:` and `twitter:` tags, which move to the default `PageMeta`) and one inside `<div id="root">`. Without a match (dev server, tests that mount a bare file) the shell is served as today.
- New routes registered before the catch-all: `GET /sitemap.xml`, `GET /sitemaps/{kind}-{n}.xml`. `robots.txt` and `llms.txt` are static files in `web/public` (my call: `llms.txt` is hand-written and small; it links the sitemap for the rest).

### PageMeta

Fields: `status` (200 or 404), `title`, `description` (at most 160 characters, whitespace collapsed), `canonical` (absolute, from `SX_PUBLIC_URL`), `robots` (`index,follow` or `noindex,follow`), `og_type`, `image` (absolute poster URL, with width and height when known), `video` (for `og:video`, the web rendition URL), `json_ld` (list of dicts), `body_html` (escaped text body), `alternates` (none in v1).

### Routes

| Route | Data | Title pattern | JSON-LD | Index rule |
|---|---|---|---|---|
| `/` | none | `ECHO: spatial video and VR reels` | `WebSite`, `Organization` | index |
| `/about` (new) | none | `About ECHO` | `Organization`, `FAQPage` if the page has a FAQ | index |
| `/reels/<post id>`, `/reels?post=<id>` | post, owner, tags, city | `<title or caption start> by @<username> · ECHO` | `VideoObject` (video) or `ImageObject` (image), `BreadcrumbList` | see below |
| `/profile/<username>` | user, latest public posts (titles only, up to 20) | `<display name> (@<username>) · ECHO` | `ProfilePage` with `Person` | see below |
| `/packs/<pack id>` | pack, public items (titles only) | `<pack title> · Reel Pack by @<username> · ECHO` | `ItemList` | see below |
| `/explore/tag/<tag>` | tag, post count, latest titles | `#<tag> spatial video and VR reels · ECHO` | `CollectionPage` | 404 when the tag is unknown, blocked, or has no public reels |
| `/explore/location/<key>` | city, country, latest titles | `<City>, <Country> reels · ECHO` | `CollectionPage` | 404 when the key matches no place with public reels |
| `/explore`, `/reels`, `/pricing`, `/terms`, `/privacy`, `/rules`, `/support` | none | fixed per route | none | index |
| `/login`, `/signup`, `/forgot-password`, `/reset-password`, `/verify-email` | none | fixed | none | `noindex` |
| Signed-in routes (`/upload`, `/messages*`, `/settings/*`, `/wallet`, `/moderation`, `/packs/new`, `/packs/*/edit`, `/image`, `/video`, `/reels/immersive-preview`) | none | `ECHO` | none | `noindex`, disallowed in `robots.txt` |
| Anything else | none | `Page not found · ECHO` | none | status 404, `noindex` |

Index rules for content:
- Reel: `404` when missing, `deleted_at` set, status not `published`, or the owner is not `active`. When `visibility` is `private`: `200` with `noindex` and a **generic page** (owner, 2026-12-13): title `Private reel · ECHO`, the site description, the ECHO logo as `og:image`, no `og:video`, no JSON-LD, and a text body that only says this is a private reel on ECHO. No caption, title, creator, tags, place or poster, because link-preview bots (Zalo, Messenger, Discord) ignore `noindex` and would cache them. The link still opens the reel for people, as today. Otherwise index.
- Profile: `404` when no such user or status not `active`. Index otherwise, including `system` and `demo` accounts (`echo_archive` is public content).
- Pack: `404` when missing, deleted, draft, or the owner is not `active`. `noindex` when `unlisted`. Index when public. An unlisted pack gets the same generic page as a private reel (`Reel Pack · ECHO`, no pack details; my call, same reason).
- `/reels?post=<id>`: same as `/reels/<id>`, canonical is `/reels/<id>`.

Content rules:
- Location: city and country names only, never coordinates.
- Text body: an `<h1>` with the title, the caption (first 500 characters), creator link, tag links, city link, and a link to `/about`. For profiles: name, bio, and links to the latest public reels. For tag and place pages: links to the latest public reels. These links are how crawlers discover pages without the sitemap.
- Description for reels: caption start; if empty, a template naming the creator, tags, city, and the format ("VR180 video", "3D video", "spatial photo") from `projection` and `stereo_layout`.
- `VideoObject` needs `name`, `description`, `thumbnailUrl`, `uploadDate`; add `duration` (ISO 8601 from `duration_ms`), `contentUrl` (web rendition on the media domain), `width`, `height`, `author` (`Person` with the profile URL), `interactionStatistic` for likes and views.
- Poster URL: the `poster_url` value the feed builds (the dicts around `server/social/services.py:632-674` and `:998-1032`; it is a dict key, not a helper function), made absolute. Factor out a small function if the resolver needs it.
- Place data: no migration. `Post.location` is an unindexed JSON column, so place pages and `places-1.xml` reuse the cached media scan and `_location_catalog` (`server/routers/reels.py:567`), which the existing location pages already use. Tag pages use the `tags` / `post_tags` tables.
- Unknown or empty tags and places answer 404 (my call), so nobody can mint endless indexable empty pages. A tag or place reappears as soon as it has a public reel.

Escaping: all text goes through HTML escaping. JSON-LD is `json.dumps(..., ensure_ascii=False)` with `<`, `>`, `&` and U+2028/U+2029 replaced by `\u` escapes so a caption containing `</script>` or `__FEED_STATE_JSON__` cannot break out (see finding 1 in `docs/security-review-2026-11-16.md`). JSON-LD tags carry the request nonce like every other script tag.

### Status codes and the React app

The 404 response still carries the full shell, so people get the React "Page not found" page as today. Only the status changes. Check that the service worker or client router does not treat a 404 document as a failure (there is no service worker today).

### robots.txt

```
User-agent: *
Allow: /
Disallow: /api/
Disallow: /messages
Disallow: /settings/
Disallow: /wallet
Disallow: /moderation
Disallow: /upload
Disallow: /packs/new
Disallow: /reels/immersive-preview
Disallow: /image
Disallow: /video

Sitemap: https://echomultiverse.com/sitemap.xml
```

The `Sitemap` host must be the production public URL. Since the file is static, SIT serves the same file; SIT also sends `X-Robots-Tag: noindex, nofollow` and sits behind Cloudflare Access, so this is harmless (my call; a templated file is the builder's alternative if wanted). `tests/test_well_known_files.py` keeps passing (`Disallow: /api/` stays).

### Sitemap

- `/sitemap.xml` is a sitemap index pointing at `/sitemaps/static-1.xml`, `/sitemaps/reels-<n>.xml`, `/sitemaps/profiles-<n>.xml`, `/sitemaps/packs-<n>.xml`, `/sitemaps/tags-1.xml`, `/sitemaps/places-1.xml`.
- At most 10,000 URLs per file (well under the 50,000 limit), ordered by id for stable paging.
- Include only what the index rules mark indexable. `lastmod` is the item's `updated_at` (reels, packs), the latest public post for profiles, tags and places.
- Reel sitemaps carry `<video:video>` entries (thumbnail, title, description, content location) for video posts and `<image:image>` for image posts.
- Responses are cached in process for 1 hour and sent with `Cache-Control: public, max-age=3600`, so the Cloudflare edge can hold them.

### llms.txt

Markdown at `/llms.txt`: one paragraph on what ECHO is, who it is for, the main features (watch reels on screen or in VR, Extend and Extend+ to make 180° VR video, 3D reels, Reel Packs, Earth map), how to watch on a Quest, links to `/about`, `/pricing`, `/explore`, `/terms`, `/privacy`, and the sitemap. It says public posts may be quoted with a link to the post. Served as `text/plain; charset=utf-8` (my call; `text/markdown` is not handled well by every client).

### About page

New React route `/about` (`AboutPage.jsx`) in the house style, linked from the site footer and nav. The server-filled body for `/about` is the same text, so crawlers and people read the same words. Sections (copy is the builder's, in plain English for a global young audience, no jargon):
- What ECHO is: a reels app for spatial video; watch on a phone, a laptop or in VR on a Meta Quest.
- What you can do: watch and share reels, make a flat clip into a 180° VR video (Extend+), turn photos and videos into 3D, collect Reel Packs, explore by place on the Earth map.
- How to watch in VR: open echomultiverse.com in the Quest Browser.
- Pricing summary with a link to `/pricing`, and a short FAQ (which becomes `FAQPage` JSON-LD).

`/` keeps sending people to `/reels`; the `/` document's server text and meta describe ECHO and link to `/about`.

### Load and caching

- HTML stays `Cache-Control: no-cache` because of the per-request CSP nonce. To absorb crawl bursts, `resolve()` results are cached in process for 60 s per path (my call), so a crawler fetching the same page twice costs one DB read.
- Crawled pages stay on the writer process (`app`), where every HTML page goes today (`deploy/Caddyfile`); the read processes keep serving only `READ_PATHS` (my call for v1). Crawler pages cost about what a person's first page load costs now. If Cloudflare analytics shows crawl load hurting the writer, moving HTML to the readers is a follow-up (Caddy rules, `READ_PATHS`, `tests/test_read_service.py`).
- Takedowns: owner delete, staff removal, suspension and visibility changes clear the 60 s resolver cache for the affected paths on the writer, so a removed page 404s at once. The sitemap cache (1 h) is rebuilt on the same events or within the hour; a removed item in a stale sitemap still answers 404.
- One crawler page costs one indexed read on `posts`, `users` or `reel_packs` plus at most one small list query; no recommendation pipeline, no `rec-feed` limit involved.
- Posters are fetched from the media domain, which is already cached at the edge.
- Watch crawl volume in Cloudflare analytics for two weeks after launch (Rollout).

### Rollout (operator steps, after deploy)

1. Cloudflare: Security → Bots / AI Crawl Control: AI crawlers allowed; managed `robots.txt` off. Verified bots must not be challenged by Bot Fight Mode. Checked 2026-12-13: `media.echomultiverse.com/robots.txt` is Cloudflare's managed file with the content-signals preamble and no rules, so it blocks nothing, and a poster answers 200 `image/jpeg` to Googlebot, GPTBot and `facebookexternalhit`. To match the allow-all decision, set the content signals to `search=yes, ai-input=yes, ai-train=yes` or turn the managed file off.
2. Google Search Console: add the domain property (DNS TXT record in Cloudflare), submit `https://echomultiverse.com/sitemap.xml`.
3. Bing Webmaster Tools: import from Search Console (Bing also feeds ChatGPT search and others).
4. Record the date in `docs/to-beta.md`.

## Testing

Three layers. The verify script is the main proof; it runs unchanged against local, SIT and production.

### 1. Automated tests (part of `make test`)

`tests/test_seo_pages.py`, using the same `TestClient` pattern as `tests/test_well_known_files.py` with a seeded database:
- Each route kind in the table: status, `<title>`, description, canonical, `og:image`, JSON-LD parses as JSON and has the required fields, text body contains the caption, creator and tags.
- Index rules: private post is 200 with `noindex`, and its HTML contains none of the post's title, caption, username, tags, city or poster URL (unlisted pack likewise); deleted, draft, unknown post is 404; suspended owner's reel and profile are 404; unlisted pack is `noindex`; blocked tag is 404; unknown route is 404 and still contains `<div id="root">`.
- `/reels?post=<id>` canonical is `/reels/<id>`.
- Escaping: a caption and display name containing `</script><script>alert(1)</script>`, `__FEED_STATE_JSON__`, quotes and U+2028 produce valid HTML and valid JSON-LD, and no extra `<script>` element.
- CSP: every `<script>` in the response carries the request nonce; the CSP header is unchanged.
- Location: no `lat`/`lon` values appear anywhere in the HTML.
- Sitemap: index and child files are well-formed XML (parsed with `xml.etree`), include public items, exclude private, unlisted, deleted, draft, suspended and blocked-tag items; paging at the limit (tested with a small limit).
- `robots.txt` has `Allow: /`, the disallows and the `Sitemap` line; `llms.txt` is served as text.
- The 60 s cache returns the same result without a second query (query count assertion), and a post deleted within the window still 404s after the window.

Frontend: a Vitest test for `AboutPage` (renders, links to `/pricing`), and the existing route tests keep passing.

### 2. Verify script, `scripts/verify_seo.py`

Run with `python -I scripts/verify_seo.py --base https://<host> [--access-headers]`. It reads only public pages and does not need an account. It:
1. Fetches `/robots.txt` and checks the rules and the `Sitemap` line.
2. Fetches the sitemap index and every child sitemap; checks XML and counts.
3. Takes every static URL and a sample of the rest (default 30 per kind, `--all` for everything) and fetches each three ways: as Googlebot, as GPTBot, and as a plain client with no JavaScript. Checks: the same HTML for all three apart from the nonce; status 200; unique title; description present; canonical equals the URL; `og:image` URL answers 200 with an image type; JSON-LD parses and has the required fields; text body is not empty; no `noindex`.
4. Checks known negatives given on the command line (`--private-post <id>`, `--unlisted-pack <id>`, `--deleted-post <id>`, `--unknown-user <name>`): status and `noindex` as the rules say; the private and unlisted pages carry the generic preview with no `og:video`, no JSON-LD and no media-domain URL; and none of them appears in any sitemap.
5. Prints a table and exits non-zero on any failure.

`--access-headers` reads `SIT_ACCESS_CLIENT_ID` and `SIT_ACCESS_CLIENT_SECRET` from the environment to pass Cloudflare Access on SIT.

### 3. Live checks

- **Local:** `make build`, then the app on a seeded SQLite database (including a private post, a deleted post, a suspended user and an unlisted pack); run the verify script with `--all`. Run Lighthouse's SEO category (`npx lighthouse <url> --only-categories=seo`) on the About page, a reel, a profile and a tag page; target 100, any audit below that explained. Open the About page in the browser pane and take a screenshot.
- **SIT:** after the deploy to SIT, run the verify script with `--access-headers` against `https://sit.echomultiverse.com`, with SIT's own private and deleted examples.
- **Production:** after the deploy, run the verify script against `https://echomultiverse.com`. Then the operator steps in "Rollout", and:
  - Google Rich Results Test on one video reel, one profile and the About page (video and breadcrumb items detected, no errors).
  - Search Console URL Inspection on one reel: "URL is available to Google", rendered HTML shows the caption.
  - Link preview: paste a reel link into Zalo, Messenger and Discord and check poster and title (or the Facebook Sharing Debugger and opengraph.xyz).
  - After two to four weeks: Search Console coverage (indexed count against the sitemap), and ask ChatGPT, Perplexity and Claude "what is ECHO echomultiverse" and check the answer and the link. Record results in `docs/to-beta.md`.

## Left to the builder

- Exact copy of the About page, `llms.txt`, titles and descriptions (within the patterns above).
- Marker format in `index.html`, the module layout inside `server/seo/`, and how the seeded test database is built.
- Whether the profile and tag pages list 10 or 20 latest reels in the text body.
- Footer and nav placement of the About link, in the existing house style.
