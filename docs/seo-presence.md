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

Changed 2026-12-23. The 2026-12-14 wording ("ECHO", "reels app for spatial video") left out the
words people search for (VR180, 360°, share, post), and Google showed the bare domain as the site
name instead of "ECHO".

- Name: **ECHO Multiverse** (short name: **ECHO**). URL: `https://echomultiverse.com`.
  Use the full name in every title, profile name and listing; "ECHO" alone is fine after that.
- Home page title: **ECHO Multiverse: VR social media for VR180 and 360° video**.
- One line (under 60 characters): **Share your VR180 and 360° video.**
- Short (under 160 characters, fits a bio or meta description):
  **Post and share VR180, 360° and 3D video for free on ECHO Multiverse, the VR social media site. Watch on a phone or laptop, or in VR on a Meta Quest.**
- Long (for directories and launch posts):
  ECHO Multiverse (echomultiverse.com) is a social media site for VR180, 360° and 3D video.
  Creators post immersive clips for free and share one link per reel. People watch in the
  browser on a phone or laptop and drag the view, or step inside on a Meta Quest from the
  Quest Browser, with no app to install. Follow creators, comment, explore reels by place on
  an Earth map and by tag, and collect reels into Reel Packs. Extend and Extend+ are AI tools
  that widen a clip or turn a flat video into a 180° VR video.

Keep these in step with `web/public/llms.txt`, the About page (`server/seo/about_text.py`,
`web/src/pages/aboutText.js`) and the home and landing pages (`server/seo/landing_text.py`,
`web/src/pages/landingText.js`). The landing copy and `llms.txt` state the production upload
limits (95 MB video, 50 MB photo): change them together with `SX_MAX_*_UPLOAD_MB`.

The watch pages and the guides keep their text in `web/src/content/` (`watch.json`, `guides.json`),
read by both the app and the server. A new guide is one more entry in `guides.json`: the page, the
list on `/guides` and the sitemap follow from it. An entry's optional `faq` (question and answer pairs)
shows as a Questions section and as `FAQPage` data. `"kind": "answer"` marks a page whose heading is a
question and whose intro is the short answer: that pair leads its `FAQPage` data. The file-size and sending guides also state the 95 MB limit.
The places to look around in on a watch page (`scenes` in `watch.json`) are still frames of public reels: each one needs
`watch-<id>-frame.webp` (the whole frame), `-view.webp` (the first view, 12:5, same yaw, pitch and fov) and `-thumb.webp`
in `web/public/assets/landing/`, and a line in the `LICENSE.md` there.

### Which page answers which search

| Search | Page | Chance |
|--------|------|--------|
| echo multiverse, echomultiverse | `/` | Good: nothing on the site or in its data used the full name as its main name before |
| share vr180 video, share 360 video, upload vr180, where to post vr180 | `/share-vr180-360-video` | Fair: YouTube and Vimeo help pages lead, few pages answer the question directly |
| vr social media, vr video social network | `/vr-social-media`, `/` | Hard: store listings, VRChat and long articles lead. Needs links from other sites (sections 3, 4 and 6) |
| vr180 videos, watch vr180 videos online | `/vr180-videos` | Fair: a list of real videos that play in the browser, but only about a dozen so far. More VR180 posts help most |
| 360 videos, watch 360 videos online | `/360-videos` | Hard: YouTube leads. Also the way in to the 135 public 360° reels for search engines |
| make 360 video smaller, 360 video looks flat or stretched, send vr video without headset | `/guides/...` | Best chance without links from other sites: narrow questions, answered with our own tests |
| echo | none | Not realistic: a common word and many larger brands |

Do not add more pages for near-identical phrases: Google treats those as doorway pages. Add a
page only when it answers a different question with facts from ECHO.

### What Google says about AI answers

Checked in Google's own documentation on 2026-12-23: AI answers in Search use the normal index and
ranking. There is no special file or schema to add, and Google Search does not use `llms.txt`. It
stays for other assistants, and costs nothing. What helps is the same as for search: original
information, clear headings, and other sites that mention ECHO by its full name.

## 2. Social profiles, then `sameAs`

Live (2026-12-26): X, https://x.com/EchoMultiHQ, and Instagram,
https://www.instagram.com/echomultiversehq/ (both in `BRAND_PROFILES`, `server/seo/pages.py`, and in
`web/public/llms.txt`). The site footer links both, and the founder's Reddit account,
https://www.reddit.com/user/JackHoangEcho/, which is not in `sameAs` because it is a person's profile.
Use the same handle, `EchoMultiHQ`, wherever it is free, and create:

- YouTube (VR180 uploads are indexed by Google Video; link each video back to its reel)
- TikTok (the audience the product is named after)
- Threads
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
2. **Product Hunt** launch (sign-up has been open since 2026-11-15). Use the long
   description and a 30-60 s screen recording (phone to headset).
3. **AlternativeTo**: list ECHO as an alternative to the VR video apps people
   already search for. Free, crawled often.
4. **Wikidata** item (instance of: website / mobile app; official website; logo).
   Many LLM knowledge sources pull from Wikidata. Add it only once ECHO has at
   least one independent source to cite (press or a review), or it may be deleted.
5. **Crunchbase** company profile (the company "ECHO Inc." as in the footer).
6. **"Where to share VR video" articles.** Assistants quote these lists, so one mention can do
   more than a page of ours. Found 2026-12-23: the 2026 comparison of 360° sharing sites on
   mirame360.com (contact details in its footer; it promotes its own service), and "8 great
   places" on hoppin.world (last updated 2020, so a low chance). Offer ECHO with the short
   text from section 1 and one good VR180 reel.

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
| 2026-12-23 | Google, by the owner | ECHO shows for "echo multiverse VR", not for "echo" or "echo multiverse". Site name shown: `echomultiverse.com` |
| 2026-12-23 | Web search (not Google) | `echomultiverse.com`: no ECHO page. "VR social media" and "share VR180" queries: other apps, YouTube and Vimeo |
| 2026-12-23 | DNS | `www.echomultiverse.com` does not resolve |
| 2026-12-24 | Search Console, after the release of `23aa4c22` | Indexing requested for `/`, `/share-vr180-360-video`, `/vr-social-media`, `/about`, `/reels`; sitemap resubmitted. Indexed: `/` (crawled 12-22, old title), `/about` (12-14), `/reels` (12-22, new since 12-16). The two landing pages: "URL is unknown to Google" |
| 2026-12-24 | Search Console Pages, Video pages, Performance (28 days) | 213 indexed, 231 not (215 "Discovered - currently not indexed"). Videos 3 indexed, 21 not. 1 click, 41 impressions, position 10.8; top query "test22" |
| 2026-12-24 | Google, first 3 pages, signed in, US English | "echo multiverse VR": 1st. Not found: "echo multiverse" (our Instagram is on page 2), "VR social media", "share VR180 video", "share 360 video online", "where to post VR180 video". Reddit is cited in the AI Overview for three of the four topic queries |
| 2026-12-24 | ChatGPT, Perplexity, Gemini | All three describe ECHO when asked by name (ChatGPT adds "Unverified / New website"). For "where can I share VR180 and 360° video", only Perplexity names ECHO (4th of 5); its source for ECHO is one Reddit post in r/virtualreality |
| 2026-12-24 | Pages rendered as Google does (API calls blocked by `robots.txt` fail) | Every profile showed "PROFILE UNAVAILABLE Client Closed Request.", every page the "CAN'T REACH ECHO" banner. Fixed in `robots.txt` on `feat/landing-motion`, not released |
| 2026-12-26 | Production `b790184c` (`robots.txt` fix and thin pages out of search) | `verify_seo.py`: 111 pages, 0 problems. Pages rendered as Google does show their content, no banner. Sitemap: tags 80, places 25, profiles 14 |
| 2026-12-26 | Google, signed out, from Vietnam, `hl=en`, first page | Indexed: `/` (new title) and both landing pages. "echo multiverse vr": 5th. Not on the first page: "echo multiverse", "vr social media", "share vr180 360 video". With `gl=us`, `site:echomultiverse.com` showed no ECHO page, cause unknown |
| 2026-12-28 | Google, signed out, from Vietnam, `hl=en` (run 2026-12-29, 17:58 ICT) | `echomultiverse.com`: ECHO is 1st with an AI Overview describing ECHO, and the first ten results are all ECHO pages (home, `/about`, `/360-videos`, tag pages). Site name shown: `echomultiverse.com` on most results; "ECHO Multiverse" on one (`/reels`). `ECHO echomultiverse` is rewritten to "ECHO echo multiverse" and shows Ben 10 pages only. No CAPTCHA |
| 2026-12-28 | Web search (not Google), stands in for Claude | `echomultiverse.com` and `ECHO echomultiverse`: no ECHO page; other "Echo" and multiverse projects only, so Claude with web search could not say what the site is |
| 2026-12-28 | Perplexity, signed out | Needs sign-in ("Sign up and repeat your request") |
| 2026-12-28 | ChatGPT search, signed out | Found ECHO: "a relatively new website" for immersive 3D video (watch, extend, create). Flags it as unverified: domain registered 2026-11-07, owner unknown; advises caution with payments and uploads |
| 2026-12-28 | Gemini, signed out | Found ECHO: a social media site for VR180, 360° and 3D reels; free uploads, browser links, Enter VR on Quest, Reel Packs, Earth map, AI tools paid with ECHO Credits. Accurate |
| 2026-12-28 | Bing `site:echomultiverse.com` | 0 ECHO pages: Bing drops the operator and shows unrelated GitHub results. Plain `echomultiverse.com`: no site page; our Instagram is 2nd and Twitch `EchoMultiverse` (not ours) 3rd |
| 2026-12-26 | Google AI Mode | "what is echomultiverse.com": correct, from our home page. "where can I post and share my VR180 and 360 video": YouTube, DeoVR, Meta Quest TV, Facebook and Vimeo, not ECHO |
| 2026-12-26 | DNS and redirect, Cloudflare | `www` record added (A `192.0.2.1`, proxied) with a Redirect Rule: `http*://www.echomultiverse.com/*` goes to `https://echomultiverse.com/${2}`, 301, query string kept. Checked over http and https, with a path and with `utm` tags |
| 2026-12-26 | Other sites in Google | Reddit: posts in r/virtualreality and r/MetaQuestVR, all ours. X and Instagram: nothing with `site:`. No independent site found |
| 2026-12-26 | Search Console, URL Inspection | Indexed: `/`, both landing pages, `/about`, `/reels` (all crawled 12-24), `/profile/echo_archive` (12-17), `/profile/neonrider` (12-18). Live tests of `/` and both profiles show real content. Indexing requested for those three; sitemap resubmitted (last read 12-24, still with 273 tags) |
| 2026-12-26 | Search Console, Performance (28 days, data to 12-24) | 2 clicks, 53 impressions, position 11.4. United States: 0 clicks, 18 impressions, position 10.4. Top query "test22" (12 impressions). No impressions for queries containing "echo multiverse", "vr social", "vr180" or "360 video" |
| 2026-12-26 | Search Console, Pages and Video pages | Pages unchanged: 213 indexed, 231 not (data from 12-21). Video pages (data from 12-24): 11 indexed (10 reels and `/reels`), 135 not, of which 128 "Video isn't on a watch page": 127 reels and `/explore` |
| 2026-12-26 | Likely reason Google rejects the reels | Google's renderer does not play our video. In the three reels inspected, the file it found is the one the player falls back to after an error. Rendered with video refused, a reel showed "CAN'T PLAY THIS REEL. ... It may have been removed" over the whole player. Changed on `feat/social-links`, not released: the video shows the reel's poster under a small notice. After the release, inspect a rejected reel again and click "Validate fix" |

## 6. Next steps (from the 2026-12-23 review)

After the new home and landing pages are on production:

1. Search Console, URL Inspection: request indexing for `/`, `/share-vr180-360-video` and
   `/vr-social-media`. Resubmit the sitemap. Do the same in Bing Webmaster Tools.
2. Search Console settings: check that the site is included in Google's generative-AI features.
3. Done 2026-12-26: Cloudflare has a DNS record for `www` and a 301 redirect to
   `https://echomultiverse.com`.
4. Rename the X profile to "ECHO Multiverse" and use the short text as its bio. Then create the
   other profiles in section 2, YouTube first: VR180 creators already search there.
5. Do the listings in section 3 and the community posts in section 4, one a week.
6. Post more real VR180. On 2026-12-23 only 1 of the newest 100 public reels was VR180, and 99
   were 360°. A visitor who searched for VR180 should find it on the first screen.
7. In 2 to 4 weeks, read the Performance report by query. Check that "echo multiverse" has
   impressions and that Google shows the new site name. Google can take weeks to change it.
8. Thin tag pages: 260 tag pages are in the sitemap, many with one or two reels. If the Pages
   report shows them as "Crawled - currently not indexed", set `noindex` on tags with fewer than
   3 reels and drop them from the sitemap.
