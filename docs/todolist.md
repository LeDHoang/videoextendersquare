# To-do List

Last verified: 2026-12-15 (production verification of 2026-12-14 merged; its bugs and UI changes listed under "Verification on production"; earlier 2026-12-14: open items re-checked with `docs/to-beta.md`: production on `04f0daf` with `main` CI green; paid features on production but switched off; search crawler item closed, follow-ups and the Horizon Store listing added; earlier 2026-12-13: open items re-ranked with `docs/to-beta.md`: `73f8099` deployed by CI 2026-12-06, backfill not recorded; `main` CI red on a glibc CVE fixed on `dev` only; paid-launch branches merged into `dev`; Extend+ on Modal, priced by length). Earlier, 2026-12-09 (open items re-ranked with `docs/to-beta.md`: paid-launch gates for Stripe, credits and Extend+ added, including the 2026-12-07 Stripe test-mode walkthrough from `feat/stripe-ready-pricing`; deploy state after `024716f` not recorded). Earlier, 2026-11-29 (stale-entry pass: the 2026-11-23 feedback items ticked with their commits, all deployed 2026-11-29 in `024716f`; high-priority list trimmed; 180°/360° projection noted under Phase 1). Earlier, 2026-11-07 (domain `echomultiverse.com` live through the Tunnel; `media.echomultiverse.com` on R2; edge rules curl-checked — see `docs/to-beta.md`). Earlier, 2026-11-01 (open items re-ranked; VPS checks: restart read-back from R2, ffmpeg overlap latency, Sentry review, restore drill onto the Mac from the real R2 backup — see "Latest recorded automated verification" in `docs/to-beta.md`). Earlier the same day (registration anti-abuse items: kill switches, device signup limit, trust tiers, daily credit cap and starter credits, per-account alerts: 759 backend pytest, 480 vitest, live API 31/31 — see "Latest recorded automated verification" in `docs/to-beta.md`). Earlier, 2026-10-22 (staff console on `/moderation`: 605 backend pytest, 461 vitest, staging UI pass 48/48; before that, ops metrics, load runs, moderation drill and follow-ups: 590 backend pytest, 446 vitest — see "Latest recorded automated verification" in `docs/to-beta.md`). Earlier, 2026-10-16 (DB pool deadlock fix: 289 backend pytest, 341 vitest — see "Latest recorded automated verification" in `docs/to-beta.md`). Earlier record, 2026-09-14 on the collection-pipeline working tree (billing-fix batch in `532205e`, Reel Packs in `a093a26`) — collection pipeline pass: 11/11 focused pytest, 77/77 full application pytest, 44/44 Node tests, 13/13 Vitest tests, `vite build` clean, pack/WebXR script syntax clean. Scope: save-to-collection (2D player + XR collect card), mixed-creator public-reel membership with per-viewer blocked-member tombstones, publish 3–30 from PackPage and XR cards, curated-by display rule, generic-DM draft share guard. The earlier billing live-smoke record remains in the deep-test notes below.

VR Reels strategy review: [Funding in Vietnam 2 investigation](funding-in-vietnam-2-vr-reels-investigation.md). Reel Packs implementation record: [Reel Packs implementation investigation](reel-packs-implementation-investigation.md).

## Done

- [x] Fix upload avatar (root cause: Vite dev proxy forwarded `/api` + `/media` but not `/avatars`, so uploads succeeded while avatar images 404'd on :5173; fixed by adding `'/avatars': 'http://localhost:8000'` to `web/vite.config.js`.)
- [x] Encrypted direct messaging — requests (pending/active), text/emote/GIF/reel kinds, idempotent sends via `(sender, client_id)`, read receipts, deletion, blocking, durable SSE events (`server/routers/messages.py`, `server/social/message_crypto.py` AES-GCM, migration `20260911_0003`). Note: app-level encryption with a server-held key, **not** true end-to-end (the UI discloses this).
- [x] Reel sharing — canonical links (`GET /api/posts/:id/share`), clipboard + native share, QR PNG download (`qrcode`), multi-recipient (≤10) idempotent delivery, entry points on Reels page, Explore tiles, profile, and player (`ReelShareDialog.jsx`).
- [x] Reel Packs — first-class ordered 5–12 reel collections with public/unlisted visibility, stable URLs and revisions, authoring/reordering, covers/collages, discovery/search/tag/location/profile/library surfaces, live saves, finite 2D and WebXR playback, distinct sharing/messages/tombstones, analytics attribution, moderation, feature flags, and additive migration `20260913_0009`.
- [x] Messages UI — responsive page (`/messages`), compact dock, unread badges, profile entry point (`MessagingContext.jsx`, `MessagingPanel.jsx`, `MessageDock.jsx`, `MessagesPage.jsx`).
- [x] Messages nav icon — `/messages` now uses `IndustrialMessageIcon` (was reusing the explore icon).
- [x] ECHO Credits billing + reel rewards (`18ecbd0`: deterministic Fal pricing, credit accounts/ledger/reservations, Stripe Checkout/webhooks, encrypted BYOK keys, reward claims, migration `20260913_0006`, React + reels + WebXR integration).
- [x] Billing High-fix batch (committed in `532205e`): CAS stage settlement (no double capture/release), guarded release, per-stage finalize commits with `pending_reconciliation` deferral, write-once Fal request IDs, stale-reservation reaper (`SX_BILLING_RESERVED_TTL_MIN`), pro-rated partial refunds (migration `20260913_0007`), terminal Stripe reversal states, BYOK auto-switch with visible notice.
- [x] Billing Medium/Low-fix batch (committed in `532205e`): guarded quote restore on reserve failure, idempotent grant/debit/reserve ledger inserts, webhook dedup race handling, reward grant-first, staged-upload ownership binding + quote file fingerprint (migration `20260913_0008`), fail-closed billing secrets (Option B: billing 503s, rest runs), `/api/config` key-leak removal, required `SX_PUBLIC_BASE_URL`, tightened CORS, generic webhook errors, invalid-cursor 404, quote refresh race/abort, retry-quote submit flow, wallet freshness + origin-checked messages, param serialization guards, billing error map, reward claim retry with backoff, checkout-return polling, temporary Credits nav icon.
- [x] Earth VR interaction (`227c919` + follow-ups, committed): globe +30% (`EARTH_RADIUS` 0.52 → 0.676, rescaled dock/label/preview offsets), vertical pitch rotation (clamped ±1.2 rad, −20% pitch gain), hold-to-drag (280ms hold or flick engages; taps never rotate), single-axis lock per drag, Quest `selectend`-without-pose tap fallback, tremor-immune tap detection (distance-from-press, ~3.4°).
- [x] Deep verification tooling gaps found and fixed during verification: broken `useCreditQuotes.js` duplicated tail (failed `vite build`, invisible to all test suites — fixed), `transactions()` 500 on invalid cursor (now 400), unused `import os` in `config.py`.
- [x] Confirmed the intended `sse-starlette>=2.0` test dependency is declared in `requirements.txt` and reran the complete application backend suite including `tests/test_cloud_routes.py` (2026-09-14: 75/75 passed; the earlier "could not collect" exclusion no longer applies).
- [x] Committed the billing-fix batch (migrations `0007`/`0008`, `billingErrors.js`, credits icon, and related UI/tests) in `532205e`; working tree clean on `6bb9821`.
- [x] Reel Packs collection pipeline: save reels (any creator's public reels) to personal draft collections from the 2D player COLLECT menu and XR SAVE TO card, mixed-creator membership with per-viewer blocked-member tombstones, publish 3–30 from the PackPage and XR intro/complete cards, curated-by collection-level labeling, editor switched to a public-reel search browser, and the generic-DM draft share guard.
- [x] Invite-only registration allowlist (2026-09-20): `SX_REGISTRATION_ALLOWLIST` comma-separated invite emails honored while `SX_REGISTRATION_ENABLED=0` (fail-closed AND of import-time flag and runtime env); same `403 REGISTRATION_DISABLED` for non-listed, no oracle; `tests/test_registration_allowlist.py` (6 passed). Invite-only path in `docs/to-beta.md` now usable for beta.
- [x] Security/money hardening batch, all `<1d` items (2026-09-20): admin-gated `POST /api/reels/proxy` + `/spatialize` (+ status) with CSRF + per-admin limits and `strength` 0–2 clamp; publish ownership in `_resolve_source` (403 cross-user stage/job; owner-less free jobs keep legacy behavior) + hourly/daily publish caps; Civitai hostname allowlist + `SX_FAL_MAX_QUOTE_USD` per-job cap; HMAC-signed `echo_anon` (rotate-and-continue); Stripe webhook body cap + per-IP limit; quote/pack/progress rate limits + ffprobe probe cache; SSE per-user cap (3) + 30-min lifetime with slot release; login dummy-hash timing alignment; staged-image 50 MP ceiling (413); `SX_FAL_KEY_ENCRYPTION_KEY` ≥16 assert in `_key()`; `FalCredential` hard-delete on account closure. `tests/test_security_money.py` (24) + `tests/test_security_edge.py` (36); full backend 158 passed, frontend 13 passed, `vite build` clean. Corresponding `docs/to-beta.md` blockers checked off (see its 2026-09-20 notes).
- [x] Prod-env fixes (2026-09-20): `load_dotenv(override=False)` so environment beats stray `.env`; `/reels/immersive-preview` behind `RequireAuth`; rewards IP floor `max(10,…)` → min 1 via `reel_reward_ip_cap()`; `RUNNING.md` env table documents all new knobs (`SX_REGISTRATION_ALLOWLIST`, `SX_FAL_MAX_QUOTE_USD`, `SX_QUOTE_RPM`, `SX_PACK_CREATE_HOURLY`, `SX_PUBLISH_*`, `SX_STRIPE_WEBHOOK_*`, `SX_SSE_*`).
- [x] Account deletion asks "are you sure" in a dialog, and erases recommendation and analytics data (2026-11-01, `c9849b2`): sessions, requests, impressions, dismissals, affinities, co-watch, view dedup and Reel Pack views are deleted; engagement events lose the user id, anonymous id and recommendation links. Covered by `tests/test_profile_beta.py` and `ProfileSettingsPage.test.jsx`.
- [x] Restart test during queued, running and completed jobs, on a local throwaway backend (2026-11-01): queued job cancelled and refunded, in-flight and completed job ids 404, staged uploads dropped, new jobs accepted, as `docs/deploy-runbook.md` and `docs/incident-response.md` say. The R2 read-back of completed jobs needs the VPS (`docs/to-beta.md`); done there the same day (below).
- [x] Deployed `20261101_0019` and `20261101_0020` (kill switches, device column) to the VPS with `9b307e5` (2026-11-01): schema `20261101_0020`, both switches on, anti-abuse env values added.
- [x] Sentry no longer ships stack-frame locals (2026-11-01, `45f2d1d`): a production test error showed the raw ASGI scope, with cookies, auth and CSRF tokens, client IP and query string, inside frame variables. Request headers were already filtered and the release was set. Deployed with `b6af68d`; the re-sent test error carries none of those values.
- [x] Nightly VPS backup to the private R2 bucket `privatemedia` (2026-11-01): cron at 03:15 UTC, rclone v1.75.2 from rclone.org (Debian's 1.60.1 fails on R2 with 501), first dump and avatars tarball read back, Sentry `echo-backup` check-in ok.
- [x] VPS follow-ups (2026-11-01, details in `docs/to-beta.md`):
  - Restart read-back: a completed job kept to R2 survives `docker compose restart app` and downloads with the same sha256.
  - ffmpeg overlap: two concurrent 4K encodes raise feed p95 from 104 to 152 ms; no thread cap needed.
  - Sentry review: no production errors besides the scrub test. 9 dev issues resolved; `-D` and `-4` (Mac dev server) still open.
  - Restore drill onto the Mac from `privatemedia`: about 5 minutes to readyz, media and avatars serve.
- [x] Review the Explore page reels loading priority. Done 2026-10-21: preload margin 300 px, at most four concurrent video loads with visible tiles first, no video under reduced motion, first preview batch of eight.
- [x] Review VR immersive-mode reel playback and loading. Done 2026-10-21 as a code review in `docs/vr-playback-review.md`; the device matrix and Phase 0 fixes stay open.
- [x] Reduce and spread out controls on the player action rail. Done 2026-10-21: five primary buttons; mode, fullscreen and VR moved into More.
- [x] `web/src/hooks/MessagingContext.jsx` send-reconcile duplicate bubble and empty optimistic GIF (found during verification): checks `alreadyPresent` against the optimistic-key list, not the target conversation list, so on key migration (new compose `user:<name>` → conversation id) a message already delivered to the conversation list is appended again (duplicate bubble until the next conversation reload). Optimistic GIF sends render empty until server echo (the optimistic `content` only covers text/emote, lines 282-291). Re-verified 2026-10-20. Fixed 2026-10-21 (reconcile checks the target conversation, the `user:` key is dropped, optimistic GIFs carry their preview).

- [x] Domain `echomultiverse.com` live (2026-11-07): Cloudflare Tunnel public hostname to the app, R2 custom domain `media.echomultiverse.com` with `jobs/` lifecycle and CORS, 30-day lifecycle on `privatemedia` (confirmed in the dashboard), Transform Rule (ACAO + `Vary: Origin`), Cache Rules, SSL Full + Always HTTPS. VPS `.env` URL vars set and app restarted. Checked with curl: HTTP→HTTPS 301, `/api/readyz` ok, media 206 with CORS and MISS→HIT, `/api/*` always DYNAMIC. Quest and the purge rehearsal remain open in `docs/to-beta.md`. HSTS was done 2026-11-07 and SMTP 2026-11-14; the allowlist is not used since registration opened 2026-11-15.
- [x] Upload pipeline on prod (2026-11-09): on `echomultiverse.com/upload`, `test22` uploaded one video, extended it on Fal AI (paid with the account's own Fal key; credits are off on prod), upscaled it locally and published it. It is post `96ed4274-cd80-48f8-bf25-1cc83d271189` (`source: extended`, 3840×3840, 5.1 s). Details are in `docs/to-beta.md`.
- [x] Public hardening batch (2026-11-14, branch `fix/p0-public-hardening`): no API docs or OpenAPI schema in production, `?refresh=` on the reels routes honoured for admins only, the player routes share the feed's 60-a-minute `rec-feed` limit, the model-info cache is capped and validates its inputs, the map-tile proxy has a global fetch budget, a capped disk cache and a swept rate table, and comments by suspended users are hidden. Per-visitor rate-limit buckets confirmed from two networks. Details in `docs/to-beta.md`.
- [x] Private posts (2026-11-17, branch `private-posts`, schema `20261116_0027`). A post is `public` or `private` (`posts.visibility`, public by default). A creator ticks PRIVATE POST on the upload form, or switches it in EDIT POST on their profile; their private tiles say PRIVATE. A private post leaves Explore, search, tag and location pages, the feed, recommendations and other people's view of the profile. Its link (`/reels?post=<id>`) opens for anyone, signed out included, and likes, comments and reports work on it. In a Reel Pack a private post is hidden from other viewers, except the owner's own private posts in their unlisted pack; a pack's cover id and a pack report's reply leave private posts out. A profile's post count still includes private posts (spec A6). Design: `docs/archive/superpowers/specs/2026-11-16-private-posts-design.md`. Plan: `docs/archive/superpowers/plans/2026-11-16-private-posts.md`. Tests: `tests/test_private_posts.py`, `tests/test_migration_post_visibility.py`, `tests/test_reel_packs.py`, `tests/test_image_posts.py`, `tests/test_admin_console.py`, `web/src/components/upload/PostForm.test.jsx`, `web/src/components/explore/ExploreTile.test.jsx`, `web/src/pages/ProfilePage.test.jsx`.
  - Checked: backend 1208 passed, 19 skipped; Vitest 646 passed; `node --test` 602 of 603. The one failure is the stylelint baseline test (4 `color-no-hex` findings in `upload-media.css`), which predates this branch (from `28f829e`) and is fixed by `7fcffa4` on `security-fixes` (deployed 2026-11-17 in `46c0a1d`). `alembic upgrade head`, one `downgrade` and `upgrade` again ran clean on a copy of the SQLite database.
  - Live check (local uvicorn on SQLite, two accounts): an image published through the upload dialog with PRIVATE POST ticked, PLAY IN REELS played it, and it stayed out of signed-out Explore. The profile showed PRIVATE on the private tiles, and EDIT POST showed the toggle and its help line. Signed out, the link played a private post; the second account liked and commented on it. Signed-out and second-account Explore, search, tag, `?author=` and profile lists showed only public posts. A public post switched private left signed-out Explore at once. An unlisted pack of three private posts played all three by its link. A reel DM to a private post was sent and carries the post id.
  - Deployed 2026-11-17 in `46c0a1d`: the migration ran on the production Postgres, which is at `20261116_0027`, and private posts were checked there (`docs/to-beta.md`, "Open items by priority").
  - Not checked: publishing a video (the live check used an image); the 30 s edge cache after a post turns private (no CDN locally); opening the reel DM from the messages screen.
  - Known limit: the pack editor's library lists public reels only, so a creator adds a post to a pack while it is public and then switches it private (the API `POST /api/packs/{id}/items` accepts the owner's private post and is tested).

## Still open

Ranked by priority (2026-12-13). Registration has been open to everyone since 2026-11-15, so the items that used to gate it are now live exposure. The deploy and backfill check and the red `main` CI came first; both are done (2026-12-14). The paid launch (Stripe, credits and Extend+) is the active work, so its gates follow. The full ranking, with the deployment, policy and privacy items, is in `docs/to-beta.md` → "Open items by priority".

**High priority:**

- Deploy state: production runs `04f0daf` (schema `20261207_0034`), deployed by CI 2026-12-14 after `main` was fast-forwarded to `dev` (earlier the same day: `149a534`, `9e716bb`). The production backfill had finished (103 `ready`, 0 `pending`, 0 `failed`); `main` CI is green again (`docs/to-beta.md`).
- [x] An external uptime monitor on `/api/readyz`: Sentry "ECHO production readyz", set up 2026-12-14 (`docs/to-beta.md` group 1).
- Exposed now on the public site, tracked in `docs/to-beta.md` → "Open items by priority" group 1: age gate and legal placeholders. The support address is set (`SX_SUPPORT_EMAIL=support@echomultiverse.com`, a Zoho alias, 2026-12-14). The takedown path was run on production 2026-11-17, and the staff role lists are deferred by the owner (2026-11-18).
- The log bucket keeps an erased user's upload and trace (`docs/to-beta.md` group 1).
- Paid launch, tracked in `docs/to-beta.md` group 3: the Extend+ licence for the ComfyUI node packs and the IC-LoRA (hard blocker, not recorded as obtained), a Modal workspace spend limit and the fal spend limit, the Extend+ SIT checks, production GPU bucket and presigned-URL redaction, the free-credit and new-account-cap decisions, the Stripe items below, the refund policy and the rewards go/no-go. The branches are on production since 2026-12-14 (`04f0daf`), switched off by their flags; Extend+ runs on Modal and is priced by clip length.

**Verification on production:**

**Production verification 2026-12-14** (reports in `docs/verify-2026-12-14/`; found on production `04f0daf`):

- [ ] Quest check (owner, later): the dock switch reels → Earth → reels changes height (800×260 ↔ 800×156) with no flicker, black frame or stale texture.
- [x] VR Earth: full-globe grab-drag must turn on one axis per drag (Quest bug 1; `7570ac5` did not fix it on the Quest). **Done 2026-12-15 (`5d3b1655`; zoomed map locked to one axis in `9c3716a3`), checked on a Quest 3S 2026-12-16.** Still open: switching axis mid-drag without letting go of the trigger; the pause re-lock in `5a11614b` did not help on the Quest.
- [x] VR Earth: thumbstick turns on one axis at a time, like the grab-drag (Quest bug 4). **Done 2026-12-15 (`21a4eefd`, `b51fa7a5`), checked on a Quest 3S 2026-12-16.**
- [x] VR Earth: GLOBE RESET, OPEN FEED, ZOOM OUT and NORTH UP do not respond to the trigger (Quest bug 3). **Done 2026-12-15 (`4499fefc`), checked on a Quest 3S 2026-12-16.** NORTH UP is replaced by RESET ROTATION, moved from the Earth label (`9c3716a3`).
- [x] VR: B must hide the dock and guide while a reel is paused too (Quest bug 2, `ui/assets/webxr_vr.js:12942`). **Done 2026-12-15 (`67b9f8fa`), checked on a Quest 3S 2026-12-16.**
- [x] VR Explore panel: smooth scrolling instead of chunks (Quest bug 5). **Done 2026-12-15 (`601557ef`), checked on a Quest 3S 2026-12-16.**
- [x] VR Explore and search: show Reel Packs, as the 2D Explore page does (Quest bug 7). **Done 2026-12-15 (`eaab7a84`), checked on a Quest 3S 2026-12-16.**
- [x] VR: a pack opened in VR plays in pack mode, with the pack dock, queue and intro/completion cards (Quest bug 8). **Done 2026-12-15 (`6871311f`, `d35c4e5b`), checked on a Quest 3S 2026-12-16.** PACK COMPLETE and PACK UNAVAILABLE now drawn at the PACK QUEUE card size (`9c3716a3`).
- [x] VR: frame rate falls from 90 to about 82 fps with the comments panel open (Quest bug 9). **Done 2026-12-15 (`30ac907e`), checked on a Quest 3S 2026-12-16.**
- [x] VR: find why the session dropped to 2D on its own after trigger presses on a paused reel (Quest bug 6). **Done 2026-12-15 (`ab4ee78b`): the camera permission prompt drops VR; the app now warns first. Checked on a Quest 3S 2026-12-16.**
- [x] VR comments panel: all text about 10% bigger (Quest C1). **Done 2026-12-15 (`45d73ab5`), and 10% bigger again in `9c3716a3`; checked on a Quest 3S 2026-12-16.**
- [x] VR controller guide: the smallest text about 10% bigger (Quest C2). **Done 2026-12-15 (`874a1e61`), checked on a Quest 3S 2026-12-16.**
- [x] VR dock: try about 10% smaller (Quest C3). **Done 2026-12-15 (`74e579d3`), checked on a Quest 3S 2026-12-16.**
- [x] VR shell nav bar: same border radius as the dock (Quest C4). **Done 2026-12-15 (`524837ab`), checked on a Quest 3S 2026-12-16.**
- [ ] Reels: the FOLLOW pill shows on the viewer's own reel, though `/api/reels?post=<id>` returns `viewer_state.can_edit: true` and `creator.is_me: true` (two-browser bug 1, `ui/assets/reels.html:5735-5745`). **Cause found 2026-12-17:** the script hides it, but `.follow-pill { display: inline-flex }` beats `hidden`. Fix `b8a9f7f9` on `claude/a11y-pass-2026-12-17`, checked by injecting it on production; not merged.
- [ ] Profile: a new post shows in `/api/users/<handle>/posts` about 20 s after publish (two-browser bug 3; check whether a cache is meant to delay it).
- [x] Moderation: the report card and Content tab offer RESTORE CONTENT for a post its owner deleted (two-browser bug 4). **Fixed 2026-12-17:** the API gives `removed_by` (`staff`, `author`, `account`) and `restorable`; RESTORE shows only for a staff removal that was not purged, and the card says DELETED BY AUTHOR or ACCOUNT DELETED otherwise.
- [ ] Earth: the client requests the `labels` tile layer although it is off on production, one 404 console error per tile (Quest observation; low priority).

**Browser and accessibility pass 2026-12-17** (report `docs/verify-2026-12-17/browsers-a11y.md`; found on production `42d8a6e7`, line numbers at that commit):

- [x] Small fixes on the branch `claude/a11y-pass-2026-12-17` (`445c3e90`, `350a9d54`, `b8a9f7f9`), each with a test; **not merged into `dev`, not deployed**:
  - player error overlay hidden from screen readers
  - player frame named
  - `showFlash` words announced
  - Save dialog returns focus
  - search options out of the Tab order
  - route titles instead of a bare "ECHO"
  - 404 and non-staff `/moderation` headings
  - message dock focus
  - share dialog at 320 px
  - comment rows at 320 px
  - reel titles break between words
  - report dialog centred
  - minimised dock at 320 px
  - comment jump and shared-reel autoplay respect reduced motion
  - FOLLOW hidden on own posts
  - an attempt to stop iOS's Copy / Look Up menu on hold-to-look (cause not proven; re-check on a phone)

  Check them on SIT after merging.
- [ ] Owner's phone checklist (report, area 2): one real iPhone and one Android phone, 15 steps, including VoiceOver/TalkBack and hold-to-look (step 15).
- [ ] SIT: unlike `wk2-real-classic` as `test222` if it had no like from that account before the pass (a mis-tap may have liked it).
- [ ] Production returned Cloudflare 502 for under 42 s at 01:45 ICT (18:45 UTC 2026-12-16): read the server logs for the cause.
- [ ] Reels Save dialog: says `aria-modal="true"` but does not trap Tab (`ui/assets/reels.html:2421`). Make it a native `<dialog>` like the report dialog. BIG.
- [ ] Reels comments sheet at phone width: full screen but not modal; Tab reaches the footer under it (`ui/assets/reels.html:2625`). BIG.
- [ ] `/reels` on phones: 11 of 25 Tab stops are hidden controls (the closed drawer; the pills and search under the player, `web/src/pages/ReelsPage.jsx:324-370`). Use `inert`. BIG.
- [ ] Explore, profile and pack tiles: `<article role="button">` with buttons inside, axe nested-interactive on 49 nodes (`web/src/components/explore/ExploreTile.jsx:189`, `web/src/components/packs/PackTile.jsx:125`). BIG.
- [ ] Comment count: the rail showed 2 while the drawer listed 0. The rail count must use the drawer's filters: deleted comments, inactive authors, blocked users (`server/social/services.py`, `server/routers/social.py`). BIG.
- [x] Comments drawer: opening it focuses the input, so on phones the keyboard covers the list, signed out too (`ui/assets/reels.html:6620`). SMALL. **Fixed on the branch** (report area 6, M1): touch screens and signed-out visitors get focus on Close instead. Checked on the SE and iPhone 17 simulators.
- [x] Comments drawer: the reel underneath moves on when its clip ends, and the drawer swaps to the next post's comments (`ui/assets/reels.html:8116`; `drawerBlocksPlayer()` at `:8328`). SMALL. **Fixed on the branch** (area 6, M2): a video replays and an image post loops while the drawer is open. Image hold seen in the iPhone 17 simulator; the video path is test only.
- [ ] Comments drawer on iPhone: the page stopped reacting after the keyboard was closed with Safari's ✓. Seen once in the simulator; re-check on a phone.
- [ ] Hold-to-look on the iPhone SE simulator: 1 of 5 holds entered, and 3 ended on another reel. The first iPhone 17 run also stalled the video, which did not reproduce at lower Mac load. Re-check on a phone (checklist step 15).
- [ ] Tap targets under 24 px (WCAG 2.5.8): the seek bar is 6 px tall (`ui/assets/reels.html:928`).
- [ ] Tap targets under 44 px: the rest of the list is in the report, area 4 bug 7 (`global.css:7135`, `:6978`, `:6043`, `:8190`, `:1674`, `:4730`; `reels.html:1359`). One sweep with a design check.
- [ ] Label in Name: the dock launcher (`web/src/components/messaging/MessageDock.jsx:39`), like and comment counts (`ui/assets/reels.html:2493`, `:2499`), pack LIKE / SAVE PACK (`web/src/pages/PackPage.jsx:421-434`). SMALL.
- [ ] Contrast: ENTER VR is 3.95:1 (`web/src/styles/global.css:4730`, brand colour); `.drawer-title-count` 3.16:1 (`ui/assets/reels.html:1207`); `#syncTimeToggle` 4.45:1.
- [ ] Reduced motion switched on mid-session is ignored until reload (`SonarMaze.jsx:41`, `AnimatedEchoLogo.jsx:115`, `ui/assets/webxr_vr.js:93`). SMALL.
- [ ] Standalone `/api/reels/player` lacks the reduced-motion catch-all (`server/routers/reels.py:3219`). SMALL.
- [x] Share dialog: "Link copied." shows off screen at the bottom of the scrolling dialog (`web/src/components/messaging/ReelShareDialog.jsx:88`). SMALL. **Fixed on the branch** (area 6, M5): the button reads COPIED ✓.
- [x] Profile grid: the owner edit/delete buttons cover the media-kind badge (`web/src/styles/global.css:6004`). SMALL. **Fixed on the branch** (area 6b, P6): the badge drops one row.
- [x] Header search: add `autoCapitalize="none"` and `autoCorrect="off"` (`web/src/components/layout/HeaderBar.jsx:389`). SMALL. **Fixed on the branch** (area 6, M4), on the Reels and Explore search too.
- [ ] Comment input at 320 px: the placeholder is cut to "Add a comment at 0:" (`ui/assets/reels.html:2652`). SMALL.
- [ ] Reel caption: a long title is cut with no ellipsis. SMALL.
- [ ] Explore tile preview showed an uncropped side-by-side frame once on the iPhone SE (`web/src/components/explore/ExploreTile.jsx:183`). Re-check.
- [x] Mobile UX pass in the iOS Simulator (report area 6), on the branch, each with a test, **not merged into `dev`**: iOS showed a [?] box for ⌕ ✕ ⇄ ↵ ─ ═ ▦ ▶ ☺ ⚡ ➔ in sans and serif text (search bar, SHUFFLE, ✕ buttons, the ▶ on search results), now drawn from Menlo through a local `@font-face` (`web/src/styles/tokens.css:8`); creator name on the player padded to a thumb-sized target (`ui/assets/reels.html:1783`); footer links padded on phones (`web/src/styles/global.css:2010`).
- [x] Phone review signed in (Upload, Messages, Wallet, Settings): done in area 6b on the iPhone 17 simulator. The comment composer above the keyboard is still not tried.
- [x] Second phone round, signed in (report area 6b), on the branch, each with a test, **not merged into `dev`**: the reel action rail drops its 1.2× scale and card on phones (74 × 347 to 46 × 262 px); comments header keys both 44 px on touch, with no focus ring after a tap; one SIGN IN in the signed-out comments footer; Explore two tiles per row under 720 px; half-width tiles show one overlay row (avatar, kind badge; edit and delete on your own) and drop the name, the comment count and a badge that only repeats the page's tag; compact profile header with all five tabs visible; 44 px touch size for Wallet, Settings, Upload and tag-page buttons and tabs; 16 px phone fields so iOS stops zooming; touch wording on the upload box; "1 FOLLOWER". Then, from the owner's review on the SE: Explore drops its FILTER toggle and second search box (the header search shows RESULTS FOR "…" with a clear key), the filters take one short strip on phones, SHUFFLE is an icon key, the phone header drops the credits pill, tapped header keys lose the sticky hover fill, the trending row scrolls sideways (wheel too) instead of hiding tags, Tag and Location pages share the Explore phone layout; the reel creator is two lines on phones and the player drops the file size; a phone profile puts REPORT and BLOCK behind a More key.
- [ ] iOS: the player's emoji-style symbols (⏩ ⏪ ⏱ ⏸ ⬇, `ui/assets/reels.html:2443`, `:6357`, `:7319`, `:7338`) and the pack editor's ⠿ drag handle (`web/src/pages/PackEditorPage.jsx:291`) show a [?] box in the simulator, which has no emoji font. Check on a real iPhone (checklist step 15); swap for SVG if they fail there.
- [ ] Comments: deleting has no confirm or undo (product call).
- [x] Signed-in Safari on the merged `dev` build (report area 6c), on the branch, each with a test, **not merged into `dev`**: Share did nothing on phones (the phone CSS fullscreen counted as immersive and unmounted `ReelShareDialog`); every page opened at the last page's scroll; tile creator buttons were named "A" or nothing on phones; a liked rail key showed the picture through it; the second creator line repeated the handle; the unplayable card ran under the rail and sent viewers to an admin-only format filter. Settings drops its "signed in as" line, VIEW PROFILE key and the empty rule under its title (owner's call); the Settings avatar no longer keeps a sticky CHANGE overlay after a tap on iOS.
- [ ] VoiceOver and Accessibility Inspector on the simulator could not be driven from here (computer use cannot click in Safari or reach Inspector's target picker). The DOM and ARIA checks pass at 375 px (area 6c). Real VoiceOver stays on checklist step 12.
- [ ] `/login`: the ASCII art runs over the "MEMBER ACCESS" label on a 375 px phone (cosmetic).

- [x] Send one DM on prod and decrypt it from the next nightly backup, to prove the escrowed `SX_MESSAGE_ENCRYPTION_KEY`. **Done 2026-11-14:** test22 sent a DM to test23 through the live site (message `6fae386c-99ed-40f7-bdcb-8bebdd5b4827`). A manual `deploy/backup.sh` run wrote `privatemedia/2026-11-14/echo-20261114T101505Z.dump`. That dump was restored into a local `postgres:16`, and the row decrypted with the escrowed `SX_MESSAGE_ENCRYPTION_KEY` to the text that was sent. The test23 account and its conversation were then deleted from prod. The 67 older DMs on prod (2026-09-12 to 2026-10-05) cannot be decrypted with that key, on prod or from the backup; they predate the VPS key and no local key opens them. Kept for now (decision 2026-11-01).
- [ ] Manual two-browser + Quest validation (see `docs/to-beta.md` checklist; milestone 8 in `docs/archive/messaging-reels-sharing-progress.md`). Includes on-device check of Earth tap-vs-hold feel (`EARTH_DRAG_HOLD_MS`, tap/drag chords) and drag-up direction sign. **Earth Zoom Map comfort pass (2026-09-22):** grip+stickY zoom never moves the camera (globe slides, surface pinned 1.15 m); eases ≤500 ms, `reducedMotion` instant; tap-to-zoom vs tap-to-select disambiguation at the city band; no motion discomfort across globe→street round trips; breadcrumb (`WORLD › CITY · %`) legible at every band.
- [ ] Complete the Reel Packs release matrix in `docs/reel-packs-implementation-investigation.md`: two-browser concurrency, mobile/keyboard/screen-reader checks, native share/QR/messaging, and physical Quest controller/hand/seated/XR-resume validation.
- [ ] Quest check of the VR UI panel changes (2026-10-24; verified only in the desktop 3D preview, the flat panel workbench and the test suites). On a Quest 3 or 3S:
  - **2× panels:** the dock, comments, guide and Earth label text is crisp at normal viewing distance, with no shimmer when moving the head. Frame pacing does not drop with the larger textures.
  - **Earth view redesign:** the Earth label card, scale bar and Earth dock match the ECHO look of the reels dock (square corners, vermilion accents). Check readability at every zoom band, and that GLOBE RESET, OPEN FEED, ZOOM OUT and NORTH UP all still work.
  - **Fitted dock:** the dock has no empty strip on the right or bottom. It sits centred under the screen with the same gap as before. Buttons are the same physical size as before.
  - **Dock resize:** the dock changes height when switching between a video (800×370) and an image or static card (800×304), and when entering or leaving Earth (800×304). The resize shows no flicker, black frame or stale texture.
  - **Dock aim:** laser hover and trigger presses land on the right button in every dock (reels, pack, image, static card, Earth). This includes buttons near the edges: exit, LOCK and AUDIO, NORTH UP and the seek bar ends. Check both locked and unlocked modes, and in unlocked mode after grip-dragging the screen.
  - **Controller guide redesign:** the guide (now 440×1124) shows a header, the cropped controller photo at full panel width with readable callouts and no visible box edge, and a control table with all six controls. The table text is readable from the normal seat without leaning in. The taller panel does not clip or overlap the screen edge in locked or unlocked mode, and B still shows and hides it with the dock.

**Audit 2026-12-17: code and product bugs** (read-only audits on `dev` at `513c34c7`; ops and verification items are in `docs/to-beta.md`, "Open items by priority" group 7):

- [ ] Staff actions notify nobody: a staff removal looks like the owner's own delete, a suspended user is only signed out, and the reporter never hears the outcome (`server/social/staff.py:87-154`, `server/routers/account_safety.py:943-1000`; no notification model or email template). The Terms promise "we tell the person who posted it" (`web/src/pages/TermsPage.jsx:143`).
- [ ] Unpaged `GET /api/reels` (no `limit`, deprecated, `server/routers/reels.py:2295`) is public and allowed in `robots.txt`; one anonymous request builds the whole catalogue with every comment. No client uses it: remove it or default `limit` to a page.
- [ ] Any `/api/auth/me` failure (502 during a deploy, 429, network blip) signs the user out on the client and `RequireAuth` sends them to `/login` (`web/src/hooks/AuthContext.jsx:15`).
- [ ] Reels and Explore show "NO REELS FOUND" / "NO CONTENT MATCHES" / "REEL NOT AVAILABLE" when the API fails, 429 included, with no error or retry (`web/src/pages/ReelsPage.jsx:141-149`, `ExplorePage.jsx:154`).
- [ ] Moderation and support queues show only the oldest 100 items, with no paging (`account_safety.py:594-596`, `support.py:213`, `ModerationPage.jsx:128`).
- [ ] For You grid pages can repeat or skip reels across reader processes: `_grid_cache` is per process and the cursor is a rank in that process's order (`server/social/recommendations/service.py:905-930`, `reels.py:2348-2387`).
- [ ] Other open reports on the same target stay open after a staff action; each needs its own RESOLVE (`account_safety.py:969-976`, `admin.py:628-643`).
- [ ] Support has no reply path, and a signed-in requester who leaves the email blank shows only as @username to staff, while the page promises a reply (`support.py:117`, `SupportPage.jsx:111`). The support card prints the raw ISO date (`ModerationPage.jsx:283`).
- [ ] Users cannot change their email; no "password changed" email; no list of active sessions (`social.py:906-924`, `:809-826`).
- [ ] `TERMS_VERSION` is stored at sign-up but never read; no notice or re-accept when the Terms change (`social.py:107`, `TermsPage.jsx:281`).
- [ ] An upload or Extend+ tile spins for ever when its job id 404s after a restart (`useSSE.js`, `JobWatcher.jsx:33-46`).
- [ ] Creators cannot delete comments on their own posts or turn comments off (`social.py:1533`); comments, tag feeds and place feeds have no paging (`social.py:1438-1466`, `reels.py:2498-2547`).
- [ ] With rewards off the reels player still sends a claim that answers 503 (Sentry `VIDEOEXTENDERSQUARE-SERVER-3`, 73 events), counted by the 5xx watchdog; read `reel_rewards_enabled` from the catalog (`ui/assets/reels.html:5304`, `server/routers/rewards.py:54`).
- [ ] Email does nothing, with no log line, when `SX_SMTP_HOST` or `SX_SMTP_FROM` is unset, and production config checks do not cover SMTP (`server/social/email.py:147-151`).
- [ ] `reinstate_user` records the suspending moderator, not the admin who reinstated (`docs/moderation-runbook.md:220-222`).
- [ ] Extend+ auto-pause can be cleared only through `PUT /api/admin/extend-plus`; no UI and no way to read the pause state (`dispatcher.py:84-95`, `admin.py:488-516`).
- [ ] Errors shown as empty lists: followers and following dialog, blocked accounts, and the player's "REPORT FAILED" hides the server's reason (`ProfilePage.jsx:80`, `ProfileSettingsPage.jsx:112`, `reels.html:6021`). The Following feed has no empty state of its own (`ReelsPage.jsx:455-466`).
- [ ] Share profile: cancelling the native share sheet opens `window.prompt`, then says "Link copied." though nothing was copied (`ProfilePage.jsx:254-263`).
- [ ] JPS stereo layout byte order is a guess, never checked against a camera file (`server/stage_convert.py:618-626`).
- [ ] Leftover code: the `/vr-video-path-ab` diagnostic route and page, about 15 `webxr_vr.js` URL switches from the black-square investigation, unused `_generate_seed_comments`, and the client-less `GET /api/feed`, `/api/recommendations/creators` and legacy `/api/reels/comments|like|unlike|view`.

**Feedback to triage (2026-11-23):**

Ordered by estimated time, shortest first. The estimates exclude on-Quest checks. **Status 2026-11-29:** ten are done on `main` and deployed 2026-11-29 in `024716f`; the VR items were checked on a Quest 3S on 2026-12-14 (`docs/verify-2026-12-14/quest.md`): all pass except the Earth full-globe drag. Still open: the dock scale-down decision and the condensed comment panels.

- [x] (~5 min) SEND IN ECHO: search can't find the echo archive account. Cause found: `ReelShareDialog.jsx` keeps only `account_type === 'real'` users, and `echo_archive` is a `system` account (`server/social/services.py`). Decide whether it should be a recipient. **Done 2026-11-23 (`7509f13`):** system and demo accounts are searchable and reachable in SEND IN ECHO. Deployed 2026-11-29 in `024716f`.
- [x] (~15 min) SEND IN ECHO: check that the dialog resets when SHARE is clicked on a different reel. Code read: on a new target, recipients, status and delivery reset, but the search query, its results and the note carry over. **Done 2026-11-23 (`dff9648`):** the search, its results and the note reset too. Deployed 2026-11-29 in `024716f`.
- [x] (~30 min) VR: move the controller guide panel 15% further right, for more symmetry with the comment panel. Verify in the immersive preview. **Done 2026-11-23 (`e08c210`).** Deployed 2026-11-29 in `024716f`. Not checked on a Quest yet.
- [x] (~30–45 min) Explore page: load more reels on its own when the user scrolls near the bottom (infinite scroll), instead of needing a click on the load-more button. **Done 2026-11-23 (`29c1b80`):** the next page of reels and packs loads on scroll. Deployed 2026-11-29 in `024716f`.
- [x] (~30–60 min) VR: the pop-up comment in a reel is too big. Reduce the font size and remove the top and bottom padding. **Done 2026-11-23 (`c24d348`).** Deployed 2026-11-29 in `024716f`. Not checked on a Quest yet.
- [x] (~45–60 min) VR: scale up the main VR panel by 15%. **Done 2026-11-23 as the reel control dock (`15e482b`):** its default width goes from 0.82 to 0.943 of the screen width. If "main VR panel" meant the video screen, that is still open. Deployed 2026-11-29 in `024716f`. Not checked on a Quest yet.
- [x] (~1 h) VR: buy time for loading. Play the loop twice before auto-next. **Done 2026-11-23 (`5adee2d`).** Deployed 2026-11-29 in `024716f`. Not checked on a Quest yet.
- [ ] (~1 h, after a decision) VR: reconsider the automatic scale-down of the reel control panel's dock.
- [x] (~1–2 h) Earth mode, full Earth view: drag-to-rotate should rotate in only one direction at a time (vertical or horizontal). A single-axis lock per drag already shipped (`227c919`), so this is likely a bug where the lock doesn't apply in this view. **Done 2026-11-23 (`7570ac5`):** the full-globe grab path turned yaw and pitch together; it now picks one axis per drag. Deployed 2026-11-29 in `024716f`. Not checked on a Quest yet.
- [x] (~1–2 h) VR Explore: clicking EXPLORE from Earth view doesn't switch to reel mode. Today you have to go to reel mode, then EXPLORE, then click. **Done 2026-11-23 (`f388254`):** an Explore tile picked in Earth leaves Earth and plays the reel. Deployed 2026-11-29 in `024716f`. Not checked on a Quest yet.
- [ ] (~half day) VR: maybe condense the comment panels and put them to the left of the reel control panel?
- [x] (~half day or more) VR dome mode: curve more, following the curvature of the eye? Needs comfort testing on the Quest. **Done 2026-11-23 (`079eeef`):** the dome curves on an eye-centred sphere. Deployed 2026-11-29 in `024716f`. The comfort test on a Quest is still open.

**Before paid features:**

- [ ] Stripe CLI live webhook walkthrough (duplicate, delayed-success, partial/full refund, dispute, both orders) before enabling `SX_STRIPE_ENABLED` in production.
  - 2026-12-07, test mode, branch `feat/stripe-ready-pricing`: passed purchase in VND via Adaptive Pricing (+500, session `usd`/500), duplicate resend (no second grant), partial refund 250¢ (−250, `partially_reversed`), full refund (−250, `reversed`), dispute in USD (dispute event before completed event; +1,050 then −1,050, `reversed`), cancel message. All webhooks 200. Still open: delayed-success (ACH) and refund-before-completed live.
- [ ] True thread-level/Postgres concurrency test for settlement races (atomicity currently rests on single-statement guarded `UPDATE`s + idempotent keys, exercised sequentially).

**Later:**

- [x] Make the site readable for search engines and LLM crawlers. **Closed 2026-12-14: on production in `04f0daf`.** Last fixes: `robots.txt` lets crawlers read the public read API (`/api/reels`, `/api/packs`, `/api/recommendations/creators`, `/api/config`) so Explore and Reels render with content for Google (they were soft 404s), and every `/api/` response carries `X-Robots-Tag: noindex`; the app keeps the server-written page title on first load (Google saw "Reels · ECHO"); home title "ECHO: immersive VR social media and spatial video reels", site name stays "ECHO" (alternate "ECHO Multiverse"). Production check 2026-12-14: `verify_seo.py` from the VPS, 124 pages, 0 problems; in a browser `/` (redirects to `/reels`) keeps the home title and a reel shows its own title. Operator steps done 2026-12-14: Cloudflare purge, sitemap submitted to Search Console and Bing, indexing requested for `/` and `/about`. Follow-ups are in the next item. **Built 2026-12-13, merged into `dev` and deployed to SIT 2026-12-14 (`f51852f`); on production 2026-12-14 (`c0150bd`, hotfixes `149a534`).** Production crawl check (`verify_seo.py --all`, 425 pages): unescaped media URLs and `.webp` avatar types fixed in `149a534`; Cloudflare edge copies of `robots.txt` and avatars (`max-age=14400`) still showed the old versions right after the deploy. Search-engine and Cloudflare steps: `docs/deploy-runbook.md`, "Search engines and AI crawlers". Design: `docs/superpowers/specs/2026-12-13-seo-crawler-readability-design.md`; plan: `docs/superpowers/plans/2026-12-13-seo-crawler-readability.md`.
  - Done: the SPA catch-all fills `index.html` per route (`server/seo`): title, description, canonical, `og:`/`twitter:` tags, JSON-LD (`VideoObject`/`ImageObject`, `ProfilePage`, `ItemList`, `CollectionPage`, `WebSite`, `Organization`, `FAQPage`, `BreadcrumbList`) and a plain text body inside `#root`. Unknown, deleted, draft and suspended-owner pages answer 404; private reels and unlisted packs get a generic `noindex` preview; places show city and country only. `/sitemap.xml` with video and image entries, allow-all `robots.txt` (owner's call, AI training included), `llms.txt`, an About ECHO page with a footer link, and one line each in Terms §5 and Privacy §4. 60 s page cache and 1 h sitemap cache, both cleared on any takedown commit.
  - Verified locally: backend 2290 passed (27 skipped), web 907 passed; `scripts/verify_seo.py --all` on a seeded local server: 23 pages, 0 problems (including private, unlisted, deleted and unknown negatives); Lighthouse SEO 1.0 on `/about`, a reel, a profile and a tag page.
  - Also on `dev`: the brand alternate name "ECHO Multiverse" in the `WebSite` and `Organization` data and in `llms.txt`; route words in any case (`/About`); reel `lastmod` from `created_at`; an About row in the sidebar; IndexNow (`server/seo/indexnow.py`, off until `SX_INDEXNOW_KEY` is set).
  - SIT 2026-12-14: CI green, `verify_seo.py --access-headers --all` checked 42 pages with 0 problems (sitemaps: 9 static, 23 reels, 4 profiles, 5 tags; SIT has no public packs or places), `/indexnow.txt` 404 (no key on SIT, as intended).
  - Open: run the verify script on SIT again with a private and a deleted post id (not done: no known ids); promote to production and run it against `https://echomultiverse.com`; the operator steps in `docs/deploy-runbook.md` (Cloudflare "Search engines and AI crawlers"); Rich Results Test on a video reel, a profile and `/about`; link previews in Zalo, Messenger and Discord; after 2 to 4 weeks, Search Console coverage and the AI answer check, recorded in `docs/to-beta.md`.
  - Not done (by design): a per-creator opt-out of search engines; crawler HTML is served by the writer process only (move to the read service if Cloudflare analytics shows crawl load).
- [ ] Search follow-ups after the 2026-12-14 release:
  - [x] 2026-12-14 (22:23 ICT): `robots.txt` purged in Cloudflare and served with the API allow lines. Search Console live test: `/explore` and `/reels` no longer soft 404s ("Page can be indexed", "Video detected", screenshots show reels); indexing requested for `/`, `/explore` and `/reels`. `/explore` is "Discovered - currently not indexed" from the sitemap.
  - [x] `SX_INDEXNOW_KEY` set in the production `.env` 2026-12-14 (22:21 ICT) and `app` recreated; `https://echomultiverse.com/indexnow.txt` serves the key. Seen 2026-12-16 in Sentry logs: five "IndexNow accepted 1 URLs" on 2026-12-14 between 22:54 and 00:15 ICT (first 202, then 200). Still to see: the submissions listed in Bing Webmaster Tools (needs the owner's sign-in).
  - [x] Rich Results Test 2026-12-16 (23:03 ICT): reel `/reels/010dd769-98a2-44a3-959d-69a75b4debf2` 2 valid items (Videos, Breadcrumbs); profile `/profile/kira_vr` 1 valid item (Profile page); `/about` no items, as expected: its data is `FAQPage` and `Organization`, and Google shows FAQ rich results only for government and health sites.
  - Link previews: the reel and home page answer the Facebook (Messenger), Discord and Zalo crawlers with 200 and full `og:` and `twitter:` tags; the reel poster (720×1280) and `og-card.png` (1200×630) load for those crawlers. Checked 2026-12-16 by fetching as each crawler, not yet by pasting into the apps (needs the owner's accounts).
  - After 2 to 4 weeks: Search Console coverage, the site name Google shows (expect "ECHO", not the domain), and the AI answer check in `docs/seo-presence.md`.
    - 2026-12-16 Search Console first read (details in `docs/seo-presence.md` §5): sitemaps read, 423 pages and 102 videos found; `/`, `/explore` and `/about` indexed; `/reels` "Crawled - currently not indexed", probably a near-duplicate of `/explore` (same latest-reels list). Fixed 2026-12-17: `/reels` got its own title, intro and per-reel captions (`186524e5`, on production), and indexing was requested again the same day (priority crawl queue; the sitemap now shows in its inspection). Recheck on 2026-12-28.
- [ ] List ECHO on the Meta Horizon Store as a 2D web app (decided 2026-12-14). Site side on production in `04f0daf`: web app manifest (`/manifest.webmanifest`, start `/reels`), icons 192, 512 and maskable 512, and `/.well-known/assetlinks.json` (404 until `SX_ANDROID_PACKAGE_ID` and `SX_ANDROID_CERT_SHA256` are set). Owner steps in `docs/horizon-store.md`: Meta developer account and app, Bubblewrap build, signing key, the two env values on production, upload, store art, review. Not yet opened on a Quest.
- [x] Explore page: Reel Packs no longer always appear first (2026-11-16). Explore lists reels by the `for_you` grid ranking, and `/api/reels?packs=true` gives each pack a slot among them: the mean rank of its best three member reels, at least 8 tiles after the pack before it. A search lists reels and packs with the query in the title first. Covered by `tests/test_recommendations.py` and `ExplorePage.test.jsx`.
- [ ] MAKE 3D on the server: decide how 3D video runs in production. Measured 2026-10-23 in a CPX32-shaped container (`--cpus=3 --memory=6g`, torch CPU): an image takes 6 s and 1.0 GB, but a 10 s 1080² video takes 14.3 min and 4.1 GB, and a 30 s video takes 64 min. Video therefore needs a GPU worker (serverless per job, or the L40S at the hybrid trigger); production keeps `SX_STEREO_CONVERT_ENABLED=0` until then. Details are in `docs/to-beta.md` under "AI inference". Open items before enabling it:
  - A single long shot still holds all its depth frames inside the depth model (about 1 MB per frame); depth and render already go one shot at a time.
  - Pin the checkpoint's SHA-256.
  - Handle or refuse HDR sources.
  - Decide whether image-only MAKE 3D ships on the VPS first.
- [x] Replace temporary Credits nav coin glyph with final art (`web/src/components/icons/svg/credits.svg`, canonical 3×3 grid runic coin art).

## VR Reels recommended execution order

Follow the phases in order unless measured results change a dependency.

### Phase 0 — Playback and release foundation

- [ ] Complete the controlled physical-Quest playback matrix in `docs/vr-reels-playback-investigation.md`.
- [ ] Remove normal-path decoded-frame skipping and select a validated Quest/browser rendition automatically.
- [ ] Measure and control contention from hidden preload, glow sampling, comments, and other texture uploads.
- [ ] Verify bounded cache, cancellation, memory stability, buffering, frame pacing, and thermal behavior on device.
- [ ] Complete the applicable security, ownership, quota, queue, recommendation-concurrency, privacy, moderation, storage, and monitoring blockers in `docs/to-beta.md`. *(Partial, 2026-10-21: P1 invite-beta items done — security headers with report-only CSP, request IDs and JSON logs, graceful shutdown, `/support` inbox with appeals, deleted-account DMs hidden, CI scans, moderation and incident runbooks. Remaining items are tracked there. 2026-10-22: in-app ops metrics with watchdog alerts, moderation drill, load/abuse/queue runs and a browser matrix on Chrome, Firefox and emulated phones; results and gaps are in `docs/to-beta.md`. Follow-ups the same day: healthz answers off the threadpool and compose reaps zombies with `init`; suspended sign-ins get an appeal hint and reports show who handled them; `/api/feed` batches viewer state (39 to 7 queries per page). The 50-user p95 is still about 1.9 s against 1.5 s. Later the same day: staff console on `/moderation` with user and content search, direct actions, report claim, audit log, admin credit adjustments and roles stored in the database. 2026-10-29: production VPS up on OVHcloud VPS-2 in Hillsboro, Oregon. App and Postgres are healthy on loopback at schema `20261022_0017`, and the secrets are escrowed. The Tunnel and media domain went live 2026-11-07; SMTP and the invite allowlist are still open; backups and the restore drill are next. 2026-11-01: registration anti-abuse items done — kill switches with no deploy, device signup limit and shared quotas, trust tiers, daily credit cap and starter credits, per-account alerts; deployed the same day with `9b307e5`. Also 2026-11-01: nightly backup to the private R2 bucket, and a restore drill onto a second machine from it.)*
- [ ] Repeat Meta documentation verification on a supported host and record Quest Browser/Horizon OS versions.

### Phase 1 — Immersive-media contract

- [ ] Store explicit projection, stereo-layout, presentation-mode, orientation, and comfort metadata. *(Partial, 2026-10-16: `posts.stereo_layout` (`mono` / `sbs` / `tb`) shipped with 3D Reels. See `docs/stereo-3d-reels.md`. Projection, presentation mode, orientation and comfort are still open. 2026-11-24: a post projection for 180° and 360° video is stored and served to the player (`b821d19`, schema `20261124_0028`), deployed 2026-11-29 in `024716f`. Presentation mode, orientation and comfort are still open.)*
- [ ] Store codec, dimensions, bitrate, frame rate, device target, and fallback for every rendition.
- [ ] Add caption, translation, audio-description, generated-asset, and provenance metadata.
- [x] Replace filename/folder SBS detection with metadata, retaining legacy inference only during migration. *(3D Reels: migration `20261015_0013` backfills `testpipeline-3d/` 2:1 rows. The player regex is gone.)*
- [ ] Guarantee a safe mono-flat fallback for missing, invalid, or unsupported immersive assets. *(Partial: in VR, a stereo file that fails to load falls back to its 2D left-eye rendition. Stereo posts without a rendition are CSS-cropped in 2D.)*

### Phase 2 — Reel Packs

- [x] Add additive Pack models, item/tag/save/progress relationships, message/event references, constraints, and migration `20260913_0009`.
- [x] Add ownership-safe draft/create/edit/publish/unpublish/delete APIs with atomic expected-revision conflicts.
- [x] Add public/unlisted permissions, repair hiding, unavailable-item tombstones, and generic inaccessible responses.
- [x] Add distinct Pack tiles and `ALL | REELS | PACKS` discovery with Pack pagination.
- [x] Add Pack results to tag and location discovery, plus public profile and saved-library Pack views.
- [x] Add finite authored 2D playback with intro, resume, queue selection, previous/next, unavailable skipping, and explicit completion.
- [x] Keep like, comments, Save/Share Reel, follow/profile, report, seek, mute, projection, and immersive controls available for the active reel while keeping Pack Save/Share separate.
- [x] Generalize sharing and add live Pack attachments, optional notes, recipient-specific idempotency, distinct conversation previews, and unavailable tombstones.
- [x] Extend WebXR with video/image/static-card sources, Pack position/queue UI, stable intro/completion cards, and safe DOM-action transitions.
- [x] Add Pack analytics attribution and independent creation/discovery/immersive feature flags.
- [ ] Complete browser, mobile, screen-reader, grayscale, keyboard-only, and multi-session conflict validation.
- [ ] Complete physical Quest controller, hand, one-handed, seated, tracking-loss, XR exit/resume, frame pacing, memory, and thermal validation.
- [ ] Re-run official Meta documentation verification on a supported host before immersive rollout.
- [ ] Open city/event Packs directly from Earth while retaining city-level location privacy and preview safety filtering.

### Phase 3 — Comfort and accessibility

- [ ] Make stable world/body lock the default; retain direct head lock as an option.
- [ ] Add recenter plus `COMFORT`, `CINEMA`, and `IMMERSIVE` viewing presets.
- [ ] Validate screen FOV, text, targets, controls, and horizon stability on physical hardware.
- [ ] Ensure every core action works seated and with one controller or hand.
- [ ] Add timed captions with adjustable size, position, contrast, and background.
- [ ] Add optional transcription, translation, reduced motion, and non-audio alternatives for important cues.

### Phase 4 — World Shell proof of concept

- [ ] Let the creator select or approve a representative keyframe.
- [ ] Generate one static panorama/cubemap or shallow depth-layered shell during upload.
- [ ] Keep the original reel unchanged as the central authoritative source.
- [ ] Render one static shell rather than a second background video.
- [ ] Add explicit `ENTER WORLD` and `EXIT WORLD` controls.
- [ ] Label generated surroundings and store source/model/version provenance.
- [ ] Add reduced-motion fallback and measure performance against the no-shell baseline.

### Phase 5 — Controlled commercial pilots

- [ ] Pilot property, hospitality, studio, and creator-space tours with rights holders.
- [ ] Pilot travel, restaurant, and city packs connected to Earth.
- [ ] Measure generation cost, failure rate, comfort, completion, saves, shares, and qualified leads.
- [ ] Require sponsorship, rights, likeness, venue, and AI-generation disclosures.
- [ ] Consider licensed music next; defer sports until fast-motion playback and broadcast rights are proven.
- [ ] Defer creator payouts based on views until fraud and event-attribution controls are production-ready.

### Phase 6 — Later social and research work

- [ ] Prototype invitation-based synchronized viewing using existing messaging.
- [ ] Add optional voice navigation only with visible listening state and controller/hand fallback.
- [ ] Prototype conservative 2.5D image reels.
- [ ] Research Gaussian splats, volumetric capture, and live generated worlds separately from the product roadmap.
- [ ] Treat physical projection rooms and custom glasses as future partnerships/research, not current product work.

Guardrails: no stolen media, deceptive fake memories, unlabeled AI, casino-style
engagement design, biometric/gaze-data resale, military conditioning, harmful
trauma optimization, precise private-location exposure, or bots masquerading as
people.

## Known gaps found during verification (not yet fixed)

- Report on an already-deleted message returns 404 `REPORT_TARGET_NOT_FOUND` (evidence path only verified for live messages).
- Staged uploads are process-memory: multi-worker deployments need sticky sessions (or a single worker) or quote/submit pairs may miss; a restart drops staged files (documented in `RUNNING.md`).
- `/api/video/process` defaults `upscale_model` to `fal-ai/seedvr/upscale/video`, while `video_parameters` (the quote) defaults to the ByteDance upscaler, so a client that omits `upscale_model` gets 409 `INVALID_QUOTE`. The SPA always sets it (`web/src/utils/cloudBilling.js`), so only API clients hit it.
- Reward threshold uses client-reported duration (accepted risk: server-elapsed gate + foreground telemetry + 5/day + IP caps bound farming; documented in `RUNNING.md`).

## Deep-test notes (all passing, for the record)

- Request lifecycle: stranger DM → `pending`, second send → 409 `REQUEST_PENDING`, accept → `active`; decline → further sends rejected.
- Followed recipient gets an `active` conversation immediately; block (`PUT /api/users/:u/block`) → sends fail with `MESSAGING_BLOCKED`.
- Idempotency: duplicate `client_id` returns `duplicate: true` with no extra row, for both DMs and `share-reel` batches.
- History pagination via `next_before` cursor; `mark read` reduces unread counts; sender delete tombstones for receiver, non-sender delete → 403/404.
- GIF: direct send of allowlisted-host URL works without a Tenor key; off-host URL → 422; `/gifs/search` without key → 503 `GIF_SEARCH_UNAVAILABLE`.
- SSE `/api/messages/events` streams queued `message.created` events with cursor ids (`id:`/`event:`/`data:` frames).
- Logged-out `GET /api/reels?post=<id>` returns exactly the one reel (200, `count: 1`); unknown id → 404 `POST_NOT_FOUND`. (Earlier concern about `ReelsPage` deep-link index was benign — the backend pre-filters to the single post, so index 0 is correct.)
- Client-id format enforced: `^[A-Za-z0-9._:-]{8,64}$`, else 422 `INVALID_CLIENT_ID`.
- Billing (2026-09-13, working tree on `227c919`): 66/66 pytest incl. 15 new fix tests (concurrent release/capture exactly-once, success-after-release → `pending_reconciliation`, write-once request id, quote restore on insufficient balance, fingerprint swap rejection, milestone-race loser without phantom credit, reaper stale/partial cases, pro-rata partial refunds + accumulation, unpaid-refund skip, late-completed-keeps-reversed, staged-ownership owner/other/pre-login cases, placeholder-secrets 503); 6/6 vitest; live-app smoke green (see header); `POST /api/billing/quote` with insufficient balance restores quote to `active` for retry after top-up.
- Pricing spot checks: `credits_for_cost(0.30)=41`, `upscale_only+fast → 0 stages/0 credits`, zero-duration → `PricingError`.
- Collections follow-up (2026-09-14, migration `20260913_0010`): collection tiles mirror reel tiles (creator chip, SHARE, autoplaying low-res thumbnails drawn from `cover_items`, like/view/comment counters); duplicate 2D COLLECT rail button removed (SAVE opens the collect overlay), collect dialog moved above all player chrome (`z-index: 90/91` + `.sx-collect-open`); Pack intro gate removed so collections play immediately; Explore/tag/location tiles deep-link straight to playback. 78/78 pytest, 45 node + 13 vitest, `vite build` clean.
- Collections verification round (2026-09-14): live end-to-end pass confirmed like idempotency, 10-minute per-viewer view dedup (auth + anonymous cookie), and unlike; pack counters excluded comment authors the viewer blocks (new test); fixed collect-dialog edge-nav leak (page-level chevrons stayed clickable behind the modal — now hidden via a body-level class); fixed PackTile error handling to advance to the next clip instead of disabling autoplay, stop the cycle timer once every clip has failed, and reset failed clips on pack refresh; hid the tile REEL PACK badge under the owner EDIT chip; trimmed XR queue rows to 10 when the publish row renders so they cannot overlap; hoisted a per-tombstone `serialize_pack` call out of the pack feed loop.
