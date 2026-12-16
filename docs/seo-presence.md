# ECHO presence outside the site

What makes search engines and AI assistants find, trust and name ECHO, beyond the
crawler pages the app serves (`server/seo`). Written 2026-12-14. The on-site steps
for production (Cloudflare, Search Console, Bing, IndexNow) are in
`docs/deploy-runbook.md` under "Search engines and AI crawlers"; do those first.

Why this matters: "ECHO" is a crowded name. On 2026-12-14 a web search for
`echomultiverse.com` found no ECHO page at all, only other "Echo" brands. Engines
and LLMs settle which "ECHO" is meant from links and profiles that agree with each
other: the same name, the same one-line description and the same URL everywhere.

## 1. Name and description (use these exact words everywhere)

- Name: **ECHO** (alternate name: **ECHO Multiverse**). URL: `https://echomultiverse.com`
- Home page title (decided 2026-12-14): **ECHO: immersive VR social media and spatial video reels**.
  The site name Google shows above the URL stays the brand, "ECHO" (alternate "ECHO Multiverse"):
  Google ignores taglines as site names and falls back to the domain.
- One line (under 60 characters): **Spatial video and VR reels.**
- Short (under 160 characters, fits a bio or meta description):
  **ECHO is a reels app for spatial video. Watch on your phone or laptop, or step inside in VR on a Meta Quest. No app to install.**
- Long (for directories and launch posts):
  ECHO (echomultiverse.com) is a reels app for spatial video. Short videos and photos
  play as normal reels on a phone or laptop; 3D and VR180 reels fill your view on a
  Meta Quest, straight from the Quest Browser with no app to install. Anyone can post
  for free, follow creators, explore reels by place on an Earth map and by tag, and
  collect reels into shareable Reel Packs. Extend and Extend+ are AI tools that widen
  a clip or turn a flat video into a 180° VR video.

Keep these in step with `web/public/llms.txt` and the About page
(`server/seo/about_text.py`, `web/src/pages/aboutText.js`).

## 2. Social profiles, then `sameAs`

Live (2026-12-14): X, https://x.com/EchoMultiHQ (in `BRAND_PROFILES`, `server/seo/pages.py`,
and in `web/public/llms.txt`). Use the same handle, `EchoMultiHQ`, wherever it is free, and create:

- YouTube (VR180 uploads are indexed by Google Video; link each video back to its reel)
- Instagram and TikTok (the audience the product is named after)
- Threads
- Reddit account for the team, used openly as "ECHO team" (see section 4)
- LinkedIn company page (Google uses it for the company knowledge panel)

Use the section 1 text as the bio and `https://echomultiverse.com` as the only link.
Profile picture: `web/public/logo-echo-glass.png`. Banner or link preview:
`web/public/og-card.png` (1200x630).

Then add each profile URL to `BRAND_PROFILES` in `server/seo/pages.py` (the
`Organization` item's `sameAs`) and to `test_organization_links_its_social_profiles`
in `tests/test_seo_pages.py`, and list it in `web/public/llms.txt`. Only list profiles that exist and are live: a `sameAs`
to a dead or empty profile weakens the match.

## 3. Listings that engines and LLMs read

In this order; each is a link from a site the engines already trust.

1. **Meta Horizon Store (as a web app).** The Quest audience browses the store, not
   the web. ECHO can be listed as a PWA without a native app (see the
   `hz-store-pwa` skill). Biggest single channel for VR viewers; also a strong
   backlink. **Decided 2026-12-14: list ECHO as a web app.** Needs the web app
   manifest and icons (the site has none yet), a Meta developer account and app,
   the Android package built with Bubblewrap, a signing key and Digital Asset
   Links file, store art, and store review. The privacy policy URL exists.
2. **Product Hunt** launch, once beta sign-up is open to the public. Use the long
   description and a 30-60 s screen recording (phone to headset).
3. **AlternativeTo**: list ECHO as an alternative to the VR video apps people
   already search for. Free, crawled often.
4. **Wikidata** item (instance of: website / mobile app; official website; logo).
   Many LLM knowledge sources pull from Wikidata. Add it only once ECHO has at
   least one independent source to cite (press or a review), or it may be deleted.
5. **Crunchbase** company profile (the company "ECHO Inc." as in the footer).

## 4. Communities (where the audience already is)

Post as the team, say so, link one reel rather than the home page, and answer
questions. Each subreddit has self-promotion rules: read them first.

- r/OculusQuest, r/virtualreality, r/QuestPro: "watch VR180 reels in the Quest
  Browser, no install".
- r/VR180Film, r/3Dphotography: creators who already shoot VR180 or spatial
  video and need somewhere to post it.
- r/VisionPro: iPhone and Vision Pro spatial video owners.
- Hacker News "Show HN": the technical side (Extend+, browser WebXR playback).

Target the stated audience: tech, VR and experience enthusiasts, and young people
in lower-middle-income and higher countries. Quest ownership is high in the US,
UK, EU, Japan and Korea; phone-first viewers matter most in Vietnam, Indonesia,
the Philippines, India, Brazil and Mexico, where the flat-screen reel view and
free posting are the hook. Write posts in the local language where possible.

## 5. Checks after each step

- Link previews: paste a reel URL and the home URL into the Facebook Sharing
  Debugger, the LinkedIn Post Inspector and an X post draft. Expect the reel
  poster, or the share card for pages without one.
- Google Search Console: Pages report (indexed count grows from 0) and the
  Video pages report.
- Bing Webmaster Tools: IndexNow submissions and indexed pages.
- Ask the assistants: "What is echomultiverse.com?" in ChatGPT search,
  Perplexity, Gemini and Claude. Record the answers with the date below, so the
  next check shows the change.

| Date | Check | Result |
|------|-------|--------|
| 2026-12-14 | Web search `echomultiverse.com` | No ECHO page; other "Echo" brands only |
| 2026-12-16 | Rich Results Test | Reel: Videos and Breadcrumbs valid; profile: Profile page valid; `/about`: no rich result types (FAQ and Organization only) |
| 2026-12-16 | Link-preview crawlers (Facebook, Discord, Zalo) | 200, full `og:`/`twitter:` tags, images load |
| 2026-12-16 | IndexNow | Accepted (200/202) for 5 URLs on 2026-12-14, per Sentry logs |
| 2026-12-16 | Search Console sitemaps | Index read 2026-12-15, Success: 423 pages, 102 videos (reels 261, tags 98, places 27, profiles 27, static 9, packs 1) |
| 2026-12-16 | Search Console URL Inspection | Indexed: `/` (1 video), `/explore`, `/about`. Not indexed: `/reels`, "Crawled - currently not indexed" (crawled 2026-12-14); its server text is close to `/explore`'s |
| 2026-12-16 | Search Console Pages, Video pages, Performance | Pages and Video pages still processing (data from 2026-12-13). Performance 12-13 to 12-14: 5 impressions, 0 clicks, position 5.2, all on `/` (plus 1 on the old `/view`, now 404) |
