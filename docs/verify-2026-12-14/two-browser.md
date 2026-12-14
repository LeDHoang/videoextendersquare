# Two-account pass on production, 2026-12-14/15

Run against `https://echomultiverse.com` from 2026-12-14 22:52 to 2026-12-15 00:35 ICT (UTC+7). Production was on `04f0daf` according to the release notes. I did not re-read it, because SSH to the VPS was refused for this session and `/api/health` does not report a commit.

Scope:
- `docs/manual-beta-checks.md` §2 "Two-browser pass" (8 boxes).
- §1 "CORS and cache at the edge" (6 boxes). I ran these too, because the Cache Rule session covered the anonymous API Cache Rule, not the media checks.
- The logged-out share link.
- The parts of the Functional smoke list (`docs/to-beta.md`) that these flows touch.

§3 (Quest, 7 boxes) belongs to the Quest session (`docs/verify-2026-12-14/quest.md` on its branch).

## Setup and how it deviated from the checklist

- **Accounts.** A = `test22` (role `user`, id `c1d0a55f-58e6-44a0-a550-43099e600245`). B = `echodev` (role `admin`, id `b99155a4-6c6a-5307-9b69-3ce71cc545c8`). The plan was B = `test23`, but the operator could not sign in to test23, so B became the operator's admin account. This has two effects. B can moderate, so it also checked the report queue. Checks that a staff account might pass differently are marked as such.
- **One browser, not two.** Claude in Chrome was not connected, so both accounts ran one after the other in the desktop app's built-in browser: A, then signed out, then B, then A, then B. The operator typed every password; the agent typed none. As a result, the "both sides update live" part of the DM check was not observed at the same time on both sides. It was checked one side at a time, with reloads.
- **No processing job.** The test reel was published **as-is** (Output: Original, Quality: No upscale). Extend and Cloud AI call fal and cost money, and credits are switched off on production, so the "runs a job" step was skipped.
- **Delete confirm stubbed.** The built-in browser cannot show native `confirm()` dialogs and answers Cancel. After the operator approved the deletion, the agent made `window.confirm` return true for that one click, from page JS. The click itself went through the profile's Delete button, but the real confirm dialog was not exercised.
- **Test media.** A 4 s, 720×720 H.264 clip (`echo-two-browser-test-20261214.mp4`, 862 KB) recorded from a canvas in the page and placed in the Upload file input. A 256×256 PNG avatar was made the same way.

## Results: `docs/manual-beta-checks.md` §2

| Check | Result | Evidence |
|---|---|---|
| **Signup** (Terms checkbox required; non-invited email refused while `SX_REGISTRATION_ENABLED=0`) | **Not run** | Existing accounts were used. Registration has been public since 2026-11-15, so the invited-email part no longer applies as written. The Terms check was read in code only, not on production: `web/src/pages/AuthPage.jsx:56` blocks the form without `accept_terms`, and the server answers `TERMS_NOT_ACCEPTED`. |
| **Session** (reload keeps both signed in; cookies `Secure`) | **Pass** (A); B reloaded fine too | A reloaded `/reels` at 22:52 ICT and `/api/auth/me` still returned test22. `cookieStore` shows `echo_csrf` with `secure: true`. A signed-out curl shows `set-cookie: echo_anon=…; HttpOnly; …; SameSite=lax; Secure`. The session cookie uses the same `COOKIE_SECURE` flag (`server/social/auth.py:161-176`). As HttpOnly it is hidden from page JS and was not read directly. |
| **Publish** (video and poster on `media.<domain>`; B sees it in the feed, and it plays and seeks) | **Pass**, job step skipped | Post `a86ed12a-56a5-4183-9d03-2a8f86ac2cad` published 22:53:58 ICT (POST `/api/uploads/publish` 200). URLs: `https://media.echomultiverse.com/uploads/echo-two-browser-test-20261214-20261214-155357-eafadf{.mp4,-poster.jpg,-explore.mp4}`, all 200 with `access-control-allow-origin: https://echomultiverse.com`. B found it in `/api/feed`; `?tab=discover` and `?tab=latest` returned the same 71,439-byte body, so count that as one check. It was not in the first page of `/api/reels/feed`, which is ranked. As B the player loaded `…-mono.mp4` from the media host: `readyState 4`, 720×720, seek to 3.2 s and back to 0.5 s both fired `seeked`, and playback resumed. Screenshots `01`, `02`. |
| **Avatar** (A sets one; it renders for B) | **Pass** | Set at 22:54 ICT ("Avatar updated."). Served from the app origin, `/avatars/c1d0a55f-…/284f82c30cc145b99ed32d49601b037a.webp`, not from the media host. B's view of test22's profile loaded it 7 times at `naturalWidth` 512. Screenshots `03`, `06`. |
| **DM** (B sends, A replies; both update; reload keeps decrypted history) | **Pass**, but not live on both sides at once (one browser) | B → A at 00:13 ICT (POST `/api/messages/direct` 200, conversation `466eb4ed-b370-44e1-a207-13c2a60c1da7`). It arrived in A's **Requests** box with 1 unread. A accepted (POST `/accept` 200) and replied at 00:15 ICT (POST `/messages` 200). After a reload, A saw both messages as plain text. After B signed in again and reloaded, B saw both messages, with a **READ** receipt on its own. Screenshots `08`, `10`, `11`, `12`. |
| **Report** (B reports A's reel; it appears in the queue) | **Pass** (B is staff) | Reason OTHER, with a note, at 00:13 ICT (POST `/api/reports` 200). The queue showed it OPEN: report `6212df70-6c4e-4c77-a6eb-95c180e2b5be`, target `a86ed12a…`, "REPORTED BY @echodev". Screenshot `09`. Dismissed during cleanup at 00:30 ICT. |
| **Delete** (A deletes the reel; it leaves B's feed; `curl -sI` media returns 404) | **Partial: fail on the 404** | A deleted it at 00:15:39 ICT (DELETE `/api/posts/a86ed12a…` 200). The signed-out API returned 404 `POST_NOT_FOUND`. For B it was gone from discover, following, `/api/reels/feed` and test22's profile (00:29 ICT). **All 4 media URLs still returned 200** at 00:15:46 ICT, with `cf-cache-status: DYNAMIC`, so this is the bucket and not an edge copy. Cause: owner delete is a soft delete (`delete_post`, `server/routers/social.py:1305`), which only sets `status`/`deleted_at` and never touches media. This is the known open item "Soft-deleted posts' media is never purged" (`docs/to-beta.md:51`). After echodev's PURGE MEDIA (operator's OK, 00:30:34 ICT, 200), all 4 URLs returned **404** (`DYNAMIC`) at 00:30:40 ICT. |
| **Origin check** (no `403 ORIGIN_DENIED` on any mutating request) | **Pass** | Two status codes were not captured: the avatar upload (the page confirmed it, "Avatar updated.") and the first logout through the account menu (the session ended). Every other mutating request in the logs returned 200: upload, publish, follow/unfollow (PUT/DELETE), like (PUT), comment, DM direct/accept/read/send, report, post DELETE, moderation dismiss (PATCH `/api/moderation/reports/6212df70…`), purge, and the two later logouts. None returned 403. The only non-2xx was `POST /api/rewards/reels/claim` → 503 on every reel view, which is the expected answer while rewards are off. |

## Results: `docs/manual-beta-checks.md` §1 (edge CORS and cache)

Run with curl from the laptop at 00:33 to 00:35 ICT on 2026-12-15 (17:33 to 17:35 UTC), through the local HTTPS proxy. Each request sends an `Origin: https://echomultiverse.com` header and a `Range: bytes=0-1` header, or neither ("plain").

**Checklist problem: `curl -sI` (HEAD) always reports `cf-cache-status: DYNAMIC` on `media.echomultiverse.com`, even for objects that are cached.** HEAD to one object returned `DYNAMIC` three times in a row, while GET to the same object returned `MISS`, then `HIT`. So the HEAD commands in §1 can never show a `HIT`; the checks below use GET (`curl -s -D - -o /dev/null`). HEAD to `/api/readyz` also returns `404`, because that route answers GET only. Change the §1 commands to GET.

No new reel was fresh, so the order checks use a never-requested cache key: a unique query string on a published `-explore.mp4`.

| Check | Result | Evidence (GET) |
|---|---|---|
| A: plain request returns `200` with ACAO, no Origin sent | **Pass** | `…bodycamtestupload-20261109-062834-d3a9f8-explore.mp4?twob=a<rand>`: `200`, `access-control-allow-origin: https://echomultiverse.com`, `MISS` |
| B: CORS range returns `206`, ACAO and `content-range` | **Pass** | Same URL: `206`, ACAO, `content-range: bytes 0-1/636871` |
| B shows `HIT` (run again after a `MISS`) | **Pass** | First B after A: `MISS`. Second B: `HIT`, `age: 0`, ACAO present. Also `testspatialnew-pipeline-…931a66.mp4` with a range: `MISS`, then `HIT`, `HIT`. |
| Reversed order (B, then A) on a fresh key: both carry ACAO, the second is a `HIT` | **Pass** | `…gta-6-countdown-nightclub-…eb124f-explore.mp4?twob=b<rand>`: B `206` `MISS` with ACAO; A `200` `MISS` with ACAO; A again `200` `HIT` with ACAO |
| `/api/readyz` is `DYNAMIC` or `BYPASS`, never `HIT` | **Pass** | GET `200`, `DYNAMIC` |
| A map tile reaches `HIT` on the second request | **Pass** | `/api/reels/map-tiles/3/6/3.png`: `MISS`, `HIT`, `HIT`; `cache-control: public, max-age=604800, immutable`. The path needs `.png`; without it the route returns 404. |

Note on the Delete row above: its `DYNAMIC` media responses were HEAD requests, so they show what the bucket held, not whether the edge had a copy.

## Results: `docs/to-beta.md` Functional section

- **Logged-out reel link** ("open a copied or QR reel link while logged out; `/reels?post=<id>` opens only the intended active public reel"): **Pass**, with one design note.
  - The share dialog's canonical link is `https://echomultiverse.com/reels/<id>` (`/api/posts/<id>/share`). Signed out, it opened and played the test reel (22:55 ICT, screenshot `05`). The `/reels?post=<id>` form returned exactly that one reel.
  - A random UUID and a non-UUID both returned 404 `POST_NOT_FOUND`. After the owner's delete, the post id returned 404 too.
  - Design note: test22's **private** post `6eb12ce4-9b79-4d02-97f7-aef5de718caa` also opens signed out by direct id (`/api/reels?post=…` 200). The 2026-11-17 private-posts check records this as intended (private = unlisted, reachable by link). The checkbox wording "only the intended active **public** reel" does not match it. Decide which one is right.
  - The QR image was not scanned.
- **Two-account messaging** (request routing, accept/decline, all message types, unread/read receipts, reconnect, deletion, blocking, reporting, ten-recipient reel sharing): **Partial**.
  - Checked: routing to Requests, Accept, text messages, the unread count and the READ receipt.
  - Not checked: Decline, emote/GIF/reel-share message types (GIFs are "not configured on this server"), reconnect, message deletion, blocking, DM reporting, and ten-recipient sharing.
- **Private post not visible to the other account:** **Pass** for a profile listing. Signed in as B (an admin), test22's profile list held 6 public posts and left out the private `6eb12ce4`. Feed and search were not rechecked as B.
- **Smoke list** (one line in Functional): **Partial**.
  - Covered here: login/logout, profile editing (avatar), post publishing and deletion, following, liking, commenting, reporting and moderation (dismiss, purge).
  - Not covered: registration, email verification, post editing, Saved, blocking, password reset, personalization reset, account deletion, Reel Packs, credits wallet, BYOK.

## Bugs and oddities found

1. **FOLLOW pill shows on the viewer's own reel (minor).** Steps:
   1. Sign in as test22.
   2. Open `https://echomultiverse.com/reels/<own post id>`. Seen on the `?post=` form and the `/reels/<id>` form.
   3. Result: the creator row shows "@test22 · test22 [FOLLOW]". In the DOM, `#followPill` and `#sideFollow` have `hidden=false`.
   4. Expected: no follow button, because `ui/assets/reels.html:5735-5745` hides it when `viewer_state.can_edit` is true or the creator is `currentUser`. `/api/reels?post=<id>` does return `viewer_state.can_edit: true` and `creator.is_me: true` for that item, so something in the player's item or current-user state is off.
   5. Seen at 22:54 and 22:56 ICT, screenshot `04`. Clicking it was not tried.
2. **Delete leaves media public.** See the Delete row above. This is the known open item (`docs/to-beta.md:51`), not a new bug. Until it is fixed, the checklist's "returns `404`" step fails, and anyone who saved the URL can still fetch the files.
3. **A new post shows on the profile list about 20 s after publish (minor, maybe by design).** `/api/users/test22/posts` left out `a86ed12a` right after the publish returned, while `/api/posts/<id>` returned it at once. By about 22:54:20 ICT the list held it, and `post_count` had gone from 6 to 7. `delete_post` has a separate branch for a pending post, "an unpublished post was never in the count", so posts may stay pending until the derived-media job ends. That is a design state, not a lag. The cause was not checked. The 404 `POST_NOT_FOUND` on the first click after publish, noted in the 2026-11-17 share-link entry, may be the same thing.
4. **The report card and Content tab offer RESTORE CONTENT for an owner-deleted post (cosmetic, not clicked).** After the owner deleted the post, its report card showed "REMOVED · HIDDEN FROM USERS" with a RESTORE CONTENT button (screenshot `13`). The Content tab listed it as "REMOVED" with RESTORE. `docs/moderation-runbook.md` says author-deleted content cannot be restored (`NOT_REMOVED_BY_STAFF`), so the button probably fails.
5. **The 4 s reel moves on before a click lands (test friction, not a bug).** Short reels end and the feed advances, so the share dialog once opened for the next reel. Checked on an 8 s reel set to loop (`e75f9336-7959-4ed0-863d-b29a7196ae73`, 00:35 ICT): the dialog's canonical link was `https://echomultiverse.com/reels/e75f9336-…`, the reel on screen. For like and comment, the test clip was also set to `loop` from page JS so the buttons stayed on it.
6. **Sign-in to `test23` failed for the operator.** The cause was not looked at.

## Cleanup

| Item | State |
|---|---|
| Test post `a86ed12a…` | Deleted by test22 at 00:15:39 ICT. Media purged by echodev at 00:30:34 ICT (audit log, reason "Cleanup of beta two-browser test post a86ed12a (owner-deleted test media)"). All 4 URLs 404. The job copy (`jobs/…`, 30-day lifecycle) and the log-bucket source copy are left, as the runbook describes. |
| Like and comment by echodev | Left on the deleted post; hidden with it. |
| Follow echodev → test22 | Removed at 00:30:53 ICT (DELETE 200); test22 back to 0 followers. |
| Report `6212df70…` | Dismissed with a note at 00:30 ICT. |
| DM conversation `466eb4ed…` (echodev ↔ test22) | Left in place: 2 messages. |
| test22 avatar | Left set; test22 had no avatar before. The account is to be deleted later. |
| Browser | Signed in as echodev at the end. |

Not touched: the "echo 4k 95mb test" post by test22, removed 2026-12-14 16:51 UTC, which belongs to the SSE/4K sibling session.

## Screenshots (`docs/verify-2026-12-14/two-browser/`)

| File | What |
|---|---|
| `01-a-upload-dialog.jpg` | A: uploaded clip in the post dialog (22:53 ICT) |
| `02-a-post-form.jpg` | A: Original / No upscale, public, test caption |
| `03-a-avatar-updated.jpg` | A: "Avatar updated." (22:54 ICT) |
| `04-a-own-reel-follow-pill-bug.jpg` | A: FOLLOW pill on own reel (bug 1) |
| `05-signed-out-share-link.jpg` | Signed out: `/reels/a86ed12a…` plays (22:55 ICT) |
| `06-b-profile-avatar-following.jpg` | B: test22 profile with avatar, FOLLOWING, 1 like (00:12 ICT) |
| `07-b-comment-posted.jpg` | B: comment on the reel |
| `08-b-dm-sent.jpg` | B: DM sent, "Waiting for @test22 to accept" (00:13 ICT) |
| `09-b-moderation-queue-report.jpg` | B: report OPEN in the queue |
| `10-a-dm-request-received.jpg` | A: request with ACCEPT/DECLINE (00:14 ICT) |
| `11-a-dm-reply-sent.jpg` | A: reply sent (00:15 ICT) |
| `12-b-dm-after-reload-read-receipt.jpg` | B: after reload, reply shown and own message marked READ (00:29 ICT) |
| `13-b-report-card-after-owner-delete.jpg` | B: report card after owner delete, with RESTORE CONTENT (bug 4) |
