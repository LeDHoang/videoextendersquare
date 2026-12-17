# Browser and accessibility pass, 2026-12-17

The open "Browsers and accessibility" check from `docs/to-beta.md` → "Open items by priority" group 2: signed-in Safari, real iOS and Android, screen readers, 375 px width and reduced motion.

- **When:** 2026-12-17, 00:40 to 02:55 ICT; the phone pass in area 6 ran 03:00 to 04:15 ICT, and its second round (area 6b) ended 09:40 ICT.
- **Where:** production `https://echomultiverse.com` (read-only checks, signed in as `test22`) and SIT `https://sit.echomultiverse.com` (writes, signed in as `test222`). Production and `origin/dev` were both at `42d8a6e7` when the pass started.
- **How:** one subagent per area, merged here. The browser areas (3 to 5) drove a separate Chrome 158 window through the Chrome DevTools Protocol. That window used a fresh temporary profile; the owner signed in to it. The iOS areas (1 and 2) drove Safari in the Xcode iOS Simulator (iOS 26.3): iPhone 17 on SIT signed in as `test222`, iPhone SE on production signed out. Signed-out pages were checked in a throwaway browser context, so the test22 session was never touched.
- **Fixes:** the small fixes are on branch `claude/a11y-pass-2026-12-17` (commits `445c3e90`, `350a9d54`, `b8a9f7f9`), each with a test. The area 6 phone fixes are in a later commit on the same branch, and the area 6b ones in the commit after it. They are not merged into `dev` and not deployed. Every finding below describes production as it was.
- **Screenshots:** `browsers-a11y/` next to this file. The prefix is the area number (`a1-…` to `a5-…`); area 6 uses `m-…` and area 6b `m2-…`. Area 6b has after shots only: the before shots are the two the owner sent with the request.

## Summary

| Area | Result | Bugs | Fixed on the branch |
|---|---|---|---|
| 1. Signed-in Safari | FAIL: core flows and hold-to-look pass; comments drawer and FOLLOW fail | 9 | 1 |
| 2. Real iOS and Android | PARTIAL: iPhone SE only; no Android, no real phones | 7 | 1 (area 4 bug 4), plus 1 attempt not proven |
| 3. Screen readers | FAIL: basics pass, player dialogs and tiles fail | 12 confirmed, 5 guesses | 7 |
| 4. 375 px width | FAIL: no page scrolls sideways, but dialogs and tap targets fail | 8 | 5 (one of them is area 3 bug 2) |
| 5. Reduced motion | PASS on every page; small gaps | 4 confirmed in code or live, 3 latent | 2 |
| 6. Phone pass on the branch (iOS Simulator) | 7 phone fixes, signed out only | 7 | 7 |
| 6b. Second phone round, signed in (iOS Simulator) | 21 layout and size fixes | 21 | 21 |
| 6c. Signed-in Safari on the merged `dev` build, and screen-reader names | FAIL then fixed: Share did nothing on phones; names and layout gaps | 9 | 8 |

## 1. Signed-in Safari

**Checked:** Safari on an iPhone 17 simulator (iOS 26.3, 402×874), on SIT, signed in as `test222`:

- `/reels`: autoplay, unmute, swiping between reels, like, comment, share
- `/explore` and its search
- `/upload`, up to the file picker
- `/messages`
- `/profile/test222` and `/settings/profile`
- input zoom, content under the Safari bar, `100vh` jumps
- hold to look around

The simulator was driven with taps, swipes and touch paths, with a screenshot after each step. All writes were undone except one possible like (see "Writes on SIT" below).

**Result:**

- **Pass:** autoplay muted, unmute, swiping both ways, like and unlike, post and delete a comment, native share sheet, `/explore` with tile previews, `/upload` up to its picker (Photo Library, Take Photo or Video, Choose Files), `/messages` list, profile and settings.
- No input zooms on focus: `global.css` raises inputs to 16 px at ≤640 px.
- **Fail:** the comments drawer (bugs 1.2 to 1.4) and the FOLLOW pill on your own posts (bug 1.1).

**Hold to look around** (the owner's request: hold a reel that offers LOOK AROUND, then move the same finger). Hold 600 ms, then drag 120 pt left:

| Case | Result |
|---|---|
| Video post with LOOK AROUND (`wk2-b2b`) | **Pass.** Enters look-around, the same finger turns the view (~107 pt), no feed swipe, no iOS callout, stays on after release (`a1-look-video-after-hold-drag.jpg`). |
| Image post with LOOK AROUND (`canon eos r5 dual fisheye`) | **Pass.** Enters and turns. The image timer pauses while looking (`a1-look-image-after-hold-drag.jpg`). |
| Post without LOOK AROUND (`wk2-real-classic`) | **Pass.** A 1.5 s hold does nothing and shows no callout (`a1-look-flat-hold-no-callout.jpg`). |
| Quick swipe on a LOOK AROUND post | **Pass.** Goes to the next reel (`a1-look-quick-swipe-next-reel.jpg`). |
| Hold right after the page opens | **No entry**, twice (02:30 and 02:51 ICT): a hold within about 2 s of `open_url` did nothing. The same hold worked once the reel was playing. Likely the button is not shown yet while the page loads, but that is not proven. It may also explain part of bug 2.2. |
| Video keeps playing in look-around | **Pass on re-check (muted and unmuted).** The first run (Mac load average ~200) saw the clip stop at 0:00 after entering (`a1-look-video-stalled-loaded-mac.jpg`). At 02:30 and 02:51 ICT (load 25-50), WebKit's media log showed the hold swap the source and resume at the same point (1.02 s, then 3.22 s). The clip played to 5.04 s and looped; in the unmuted run, sound stayed on with no fallback to muted. Both re-checks opened `wk2-b2b`, but the feed moved on to the 5 s cockpit 360 reel before the hold, so they ran on that reel (`a1-look-video-recheck-0-02.jpg`, `a1-look-video-recheck-0-03.jpg`). A test page doing the same swap on iOS also resumed and played. The stall is likely the overloaded simulator decoding the sharper file in software. Not reproduced, so not fixed. Re-check on a real iPhone (phone checklist step 15). |

**Bugs** (iPhone 17 unless noted; `reels.html` lines at `42d8a6e7`):

| # | Sev. | Where | What | Status |
|---|---|---|---|---|
| 1.1 | Med | FOLLOW pill, `ui/assets/reels.html:733` | FOLLOW shows on your own posts (`a1-follow-on-own-post.jpg`). The script sets `hidden` correctly (`reels.html:5752`), but `.follow-pill { display: inline-flex }` beats the `hidden` attribute. | **Fixed** (`.follow-pill[hidden] { display: none; }`). Checked live on production as `test22` on an own post: `#followPill` and `#sideFollow` were `hidden` but computed `display: flex`. With the rule injected as the server scopes it (`#sxReelsRoot .follow-pill[hidden]`), both computed `display: none`. |
| 1.2 | High | Comments drawer | After closing the keyboard with Safari's ✓, the page stopped reacting to taps until reload. Seen once, on the overloaded Mac. | Open (needs a device re-check). |
| 1.3 | Med | Comments drawer, `reels.html:6620` | Opening comments focuses the input, so the keyboard covers most of the list and pushes the drawer header off screen. It also happens signed out, where the input cannot post (`a1-comments-autofocus-keyboard.jpg`). | Open (SMALL: skip the autofocus on touch). |
| 1.4 | Med | Comment count | The rail showed 2 comments, the drawer 0 (`a1-rail-shows-2-comments.jpg`, `a1-drawer-shows-0-comments.jpg`). The rail uses the stored `post.comment_count`. The list drops deleted comments, inactive authors and blocked users (`server/social/services.py`, `server/routers/social.py`). | Open (BIG: the count must use the same filters). |
| 1.5 | Low | Share dialog, `web/src/components/messaging/ReelShareDialog.jsx:88` | "Link copied." appears at the bottom of the scrolling dialog, off screen, so copying shows no feedback (`a1-share-copied-below-fold.jpg`). | Open (SMALL). |
| 1.6 | Low | Profile grid, `web/src/styles/global.css:6004` | The owner edit/delete buttons sit on the media-kind badge (`a1-profile-badge-overlap.jpg`). | Open (SMALL). |
| 1.7 | Low | Header search, `web/src/components/layout/HeaderBar.jsx:389` | Auto-capitalizes and auto-corrects ("cockpit" becomes "Cockpit", `a1-search-autocap.jpg`). Needs `autoCapitalize="none"` and `autoCorrect="off"`. | Open (SMALL). |
| 1.8 | Low | Comments | Deleting a comment has no confirm and no undo. | Open (SMALL; a product call). |
| 1.9 | Low | Keyboard up | Safari's floating address bar covers the bottom edge of a focused input. This is iOS 26 Safari behaviour and only cosmetic. | Open (watch only). |

**Not an app bug:** emoji and the ⌕ glyph show as "?" boxes, but Safari's own address bar shows the same boxes (`a1-emoji-boxes-simulator.jpg`). This simulator has no emoji font. Re-check on a real iPhone.

**Writes on SIT:**

- The test comment on `wk2-b2b` was deleted, and the `wk2-b2b` like was undone.
- `wk2-real-classic` is still liked by `test222`. A like tap landed on it after the feed auto-advanced. Its earlier state is unknown, so **unlike it if it had no like from `test222` before**.
- Nothing was saved in settings, and no message or upload was sent.

## 2. Real iOS and Android

**Checked:** Safari on an iPhone SE (3rd gen) simulator (iOS 26.3, 375×667), on production, signed out and read-only. It covered `/reels`, the comments drawer (open only), `/explore`, `/login`, `/signup`, hold to look around, and sideways scroll. The current iPhone is covered in area 1.

**Not checked:**

- **Android:** no emulator is installed on this Mac.
- **Real phones:** not in hand. Use the checklist below.

**Result:**

- **Pass:** no page scrolls sideways (`/login`, `/explore`, `/signup`). `/reels` fits, and its rail sits beside the video. `/login` and `/signup` fit with nothing cut off, and the email field does not zoom (`a2-se-signup-top.jpg`).
- **Fail:** hold to look around (bugs 2.1 and 2.2) and the comments drawer (bug 2.3).

**Bugs** (`reels.html` lines at `42d8a6e7`):

| # | Sev. | Where | What | Status |
|---|---|---|---|---|
| 2.1 | Med | Hold to look around, `ui/assets/reels.html:51`, `:156` | The one hold that entered look-around also opened iOS's "Copy / Find Selection / Look Up" menu (`a2-se-look-text-callout.jpg`). The page-wide `user-select: none` has no `-webkit-` prefix, which Safari needs, and nothing sets `-webkit-touch-callout: none`. So the hold selects text under the finger. | **Fix attempted, not proven.** `#videoWrap` and its contents get `-webkit-user-select: none; -webkit-touch-callout: none`. The screenshot shows no selection highlight, so which element raised the menu is not known. The caption is outside `#videoWrap`, so a caption selection would not be covered. Re-check on a phone (checklist step 15). |
| 2.2 | Med | Hold to look around on a 5 s clip | Only 1 of 5 holds entered. 3 ended on another reel (`a2-se-look-feed-moved.jpg`), and 1 stayed with LOOK AROUND off. The AUTO mode moves on when a clip ends, and the slow simulator gesture may have outlasted the clip. Not proven. | Open (re-check on a device with LOOP on; phone checklist step 15). |
| 2.3 | Med | Comments drawer, `reels.html:8116` | With the drawer open, the reel underneath moved on when its clip ended. The drawer then showed the next post's comments (`a2-se-drawer-reel-advanced.jpg`). The `ended` handler and the photo timer ignore `drawerBlocksPlayer()` (`reels.html:8328`). | Open (SMALL). |
| 2.4 | Low | Reel caption, `reels.html:891` | Words split mid-word ("immers / ive", `a2-se-caption-midword.jpg`). | **Fixed** (area 4 bug 4). |
| 2.5 | Low | `/explore` tile preview, `web/src/components/explore/ExploreTile.jsx:183` | Once, the first tile's preview showed two side-by-side halves, like an uncropped 3D frame (`a2-se-explore-split-frame.jpg`). | Open (needs a re-check). |
| 2.6 | Low | Reel caption | A long title is cut with no ellipsis ("Delights Cabaret Vice City A"). | Open (SMALL). |
| 2.7 | Low | `/login` | The animated ASCII art runs over the "MEMBER ACCESS" label and the logo. | Open (cosmetic). |

**Production outage seen during the pass:**

- `/signup` returned a Cloudflare "502 Bad gateway, Host Error" at 01:45:23 ICT (`a2-se-signup-502.jpg`).
- At 01:45:30, `/`, `/login` and `/api/health` were also 502.
- `/api/health` was back to 200 at 01:45:56. The outage lasted under 42 s (the last good load was at 01:45:14).
- SIT stayed up.
- The cause was not looked into. It is worth a look in the server logs for 18:45 UTC.

### Checklist for the owner's own phones

Run on one iPhone (Safari) and one Android phone (Chrome), on `https://echomultiverse.com` signed in as `test22`. Do the write steps (like, comment, share, message) on SIT (`https://sit.echomultiverse.com`, `test222`) instead. Note the phone model, OS version and browser version.

| # | Step | Look for |
|---|---|---|
| 1 | Open `/reels` signed out | First reel plays within ~3 s. It is muted, with a visible unmute control. No black frame. No sideways scroll. |
| 2 | Swipe up and down through 5 reels | Each reel snaps into place. The previous video stops, with no double audio. Captions and buttons stay above the browser bar and the home indicator. |
| 3 | Tap unmute, then lock and unlock the phone | Sound comes back, or the reel shows a tap-to-play state. The page is not stuck. |
| 4 | Rotate to landscape and back | The layout recovers. The reel is not cropped off-screen. |
| 5 | Sign in (`/login`) | The keyboard does not cover the SIGN IN button. The password manager offers to save. The page does not zoom in on focus (iOS zooms inputs with text under 16 px). |
| 6 | Like, comment, share on a reel (SIT) | The comment sheet opens above the keyboard. The share sheet uses the phone's native share, or the copy link works. A toast shows and goes away. |
| 7 | `/explore`, `/explore/tag/<tag>`, the globe/Earth | Tiles load. Previews do not all play at once. The globe drags with one finger and the page does not scroll at the same time. |
| 8 | `/upload` | The file picker offers Photos/Gallery and Files. A 4K video from the camera roll uploads with progress. The screen does not sleep mid-upload. |
| 9 | `/messages` and the message dock | The conversation list and thread fit the width. The input stays above the keyboard. New messages appear without a reload. |
| 10 | `/profile/test22`, `/settings/profile` | The avatar upload works from the camera roll. Long names wrap or show an ellipsis. Save works. |
| 11 | iPhone: Settings → Accessibility → Motion → Reduce Motion ON; Android: Settings → Accessibility → Remove animations ON. Reload `/`, `/signup` and `/explore` | Background animations, shimmers, carousels and the globe spin stop or slow down. |
| 12 | iPhone: VoiceOver ON (triple-click the side button if set up). Android: TalkBack ON | On `/reels`, swipe right through the controls. Every button reads a name (like, comment, share, mute), not just "button". Opening the share dialog moves focus into it, and closing it returns focus. |
| 13 | Text size: largest Dynamic Type (iPhone) or Font size max (Android) | Text is not cut off. Buttons do not overlap. |
| 14 | Add to Home Screen, open from the icon | The app opens without the browser bar. The status bar does not cover the top bar. |
| 15 | Hold a reel that shows LOOK AROUND (video and photo), then drag with the same finger. Turn on LOOP first | Look-around starts after about half a second, and the same finger turns the view. The video keeps playing: the clock keeps running and it loops. No Copy / Look Up menu. The feed does not move to another reel. A quick swipe still changes reel. Tap LOOK AROUND to leave: the video keeps playing in 2D. |

Report back each failing step with a screenshot or screen recording.

## 3. Screen readers

**Checked:**

- **axe-core 4.14.1** (WCAG 2.0/2.1 A and AA plus best practice) on 18 URLs at 1280×800: `/` (redirects to `/reels`), `/reels`, a reel page, `/explore`, two profiles, a pack, `/about`, `/login`, `/signup`, `/forgot-password`, `/support`, `/upload`, `/messages`, `/settings` (a 404; the real route is `/settings/profile`), `/settings/profile`, `/wallet` and `/moderation`. The reel and `/explore` were also run at 375×812 with mobile emulation.
  - The reels player is not an iframe. `ui/assets/reels.html` is injected into the page, so axe saw it.
- **By hand:**
  - Landmarks, the heading outline, names of buttons and links, form labels, image alt text, `lang`, `document.title`.
  - Tab walks of 40 stops on `/reels`, `/explore`, `/upload` and `/messages`, and 25 on `/login`, recording each stop's name, visibility and focus ring.
  - Dialogs on a reel (share, save to collection, report, comments), each opened with a real Enter key: role, `aria-modal`, name, where focus lands, 14 Tabs, Escape, where focus returns.
  - Toasts, using Chrome's accessibility tree.
- **Staff action dialog:** not checked. `test22` is not staff, and no staff controls appear for it anywhere (`/moderation` shows "ACCESS DENIED").
- **VoiceOver:** not checked. The iOS Simulator has no VoiceOver (see area 2).

**What passes everywhere:**

- `lang="en"` and a working "Skip to main content" link.
- One `<main>`, a banner, and `nav aria-label="Global Routes"`.
- No visible control without a name, no `<img>` without alt, no positive `tabindex`.
- A 2 px focus outline on every button and link. Inputs show focus by a border or glow change.
- All form fields have labels: login, signup, support, settings, wallet, upload and messages.
- **Toasts:** `web/src/components/ui/Toast.jsx:33` keeps a permanent `aria-live="polite"` container. "Link copied." was exposed to the accessibility tree as a status.
- **Share dialog** (`a3-share-dialog.jpg`, `a3-share-copied-toast.jpg`): native modal, named after the reel. Focus starts on Close, Tab wraps, Escape closes, and focus returns to the share button.
- **Report dialog** (`a3-report-dialog.jpg`): modal, named "REPORT POST". Tab stays inside, and Escape returns focus to the report button.
- `/messages`: the thread is `role="log" aria-live="polite"`, and the composer is labelled.

**Per page:**

| Page | Result | Why |
|---|---|---|
| `/reels`, reel page | FAIL | Bugs 1 to 5 |
| `/explore`, profiles, pack | FAIL | Nested buttons in tiles (bug 6) |
| `/login`, `/signup`, `/forgot-password`, `/upload`, `/messages`, `/settings/profile`, `/wallet` | PASS except the title | Title was a bare "ECHO" on a direct load (bug 8) |
| `/about`, `/support` | PASS | Label-in-name on the MESSAGE launcher only (bug 11) |
| `/moderation` (non-staff), 404 page | FAIL (minor) | No h1 (bug 9) |

**Bugs** (all line numbers in this report are at `42d8a6e7`, the code production ran):

| # | Sev. | Where | What | Status |
|---|---|---|---|---|
| 1 | High | Reel "Save reel" dialog, `ui/assets/reels.html:2421` | It says `aria-modal="true"` but does not trap Tab; Tab walks into the page behind. Close and Escape dropped focus to `<body>` (`a3-save-dialog-open.jpg`). | Focus return **fixed** (`closeCollectOverlay`). Tab trap open (BIG: make it a native `<dialog>` like the report dialog). |
| 2 | High | Player error overlay, `reels.html:1610`, `:2408` | Hidden only by `opacity:0`, so screen readers read "CAN'T PLAY THIS REEL" on every reel. Its invisible "SKIP TO NEXT" button was Tab stop 3. | **Fixed** (`visibility:hidden` when not shown). |
| 3 | Med | Player `showFlash`, `reels.html:3864` | "REPORT SUBMITTED", "COLLECTIONS UNAVAILABLE" and the like go to `#centerFlash`, which has no live region. | **Fixed** (words also go to a hidden `role="status"`). |
| 4 | Med | Player frame, `reels.html:2347` | On load, focus lands on `div#reelsFrame tabindex=0`, which has no role and no name. | **Fixed** (`role="region" aria-label="Reels player"`). Whether to autofocus at all is a design call, left as is. |
| 5 | Med | Comments sheet at phone width, `reels.html:2625` | Full screen but `aria-modal="false"`. Tab leaves SEND and reaches footer links hidden under it (`a3-mobile-comments-sheet.jpg`). | Open (BIG). |
| 6 | Med | Explore, profile and pack tiles, `web/src/components/explore/ExploreTile.jsx:189`, `web/src/components/packs/PackTile.jsx:125` | `<article role="button">` with buttons inside: axe nested-interactive on 49 nodes on `/explore` (`a3-explore.jpg`). | Open (BIG: stretched-link pattern). |
| 7 | Med | Header search, `web/src/components/layout/HeaderBar.jsx:262` | All 12 result options were Tab stops. | **Fixed** (`tabIndex=-1`; the combobox already sets `aria-activedescendant`). |
| 8 | Med | Page titles, `web/src/hooks/useDocumentTitle.js:58` | The server writes a bare `<title>ECHO</title>` with a canonical link for noindex pages (`server/seo/pages.py:474`). The app kept it, so 8 pages were titled "ECHO" (WCAG 2.4.2). | **Fixed** (a bare brand title gives way to the route title). |
| 9 | Low | `/moderation` non-staff and the 404 page, `web/src/components/ui/primitives.jsx:97` | No heading at all (`a3-moderation-non-staff.jpg`). | **Fixed** (`EmptyState titleAs="h1"`). |
| 10 | Low | Message dock, `web/src/components/messaging/MessageDock.jsx` | Opening it unmounts the launcher, and focus fell to `<body>` (`a3-message-dock.jpg`). | **Fixed** (focus goes to the dock title on open and back to the launcher on close). Escape-to-close not added. |
| 11 | Low | Label in Name: `MessageDock.jsx:39` ("MESSAGE" vs "Open compact messages"), `#likeBtn`/`#commentBtn` (`reels.html:2493`, `:2499`, the visible counts are not in the names), pack LIKE / SAVE PACK (`web/src/pages/PackPage.jsx:421-434`, the label changes and `aria-pressed` is set at the same time) | Spoken names do not start with the visible text (WCAG 2.5.3). | Open (SMALL each). |
| 12 | Low | Contrast | "ENTER VR" 3.95:1 (`#faf7f0` on `--sx-vr`, `web/src/styles/global.css:4730`) on every page; `.drawer-title-count` 3.16:1 (`reels.html:1207`, opacity 0.7); `#syncTimeToggle` 4.45:1. | Open (a brand-colour choice for ENTER VR). |

**Guesses, not confirmed:**

- The "BEFORE YOU ENTER VR" notice (`reels.html:2440`) uses the same non-trapping `section role=dialog aria-modal=true` pattern as bug 1. It was not opened, because there is no VR device.
- The share dialog's `<p role="status">` (`web/src/components/messaging/ReelShareDialog.jsx:222`) mounts already filled. Chrome announced it; NVDA and JAWS on Firefox may not.
- No route-change announcement: in-app navigation does not move focus to the new page's heading.
- The reel `<video>` has no accessible name. Captions are `aria-hidden` on purpose.

## 4. 375 px width

**Checked:**

- The same 18 pages at 375×812 and 320×640, both with mobile emulation (DPR 2, touch).
- The reel dialogs (share, save, report, comments, more rail), `/messages` with a thread, and the message dock open and minimised.
- **Per page and width:**
  - document-level horizontal scroll, and elements past the right edge
  - clipped text
  - controls covering each other (`elementFromPoint` at each control's centre)
  - every visible control under 24 px (WCAG 2.5.8) and under 44 px (Apple)
  - a Tab walk on `/reels`

**Result:** no page scrolls sideways at 375 or 320. The bugs are in the dialogs and tap sizes.

**Bugs:**

| # | Sev. | Where | What | Status |
|---|---|---|---|---|
| 1 | High | Share dialog, `web/src/styles/global.css:7495` | Opens scrolled sideways by 50 px at 375 and 105 px at 320, so the left edge of every row is cut off (`a4-share-dialog-320-cut.jpg`). The `nowrap` title holds its flex wrapper wide; autofocus on Close scrolls the dialog. | **Fixed** (`flex:1; min-width:0`, checked live by injecting the CSS on production: scroll width equals client width). |
| 2 | Low | Minimised message dock, `global.css:7667` | 340 px wide, so at 320 it starts at x = −20 (`a4-dock-min-320.jpg`). Rarely reachable on phones. | **Fixed** (`min(340px, 100vw)`). |
| 3 | Med | Comment rows, `reels.html:1283` | At 320 every commenter name is 0 px wide, and the time chip covers the like button by 11 px (`a4-comments-rows-320.jpg`). | **Fixed** (the row wraps its actions to a second line; checked live by CSS injection, `a4-comments-rows-320-fixed.jpg`). |
| 4 | Med | Reel title, `reels.html:891` | `word-break: break-all` splits words ("no / w in immersive", `a4-reel-title-break-375.jpg`). | **Fixed** (`overflow-wrap: anywhere`). |
| 5 | Med | `/reels` on phones | 11 of 25 Tab stops land on hidden controls: the closed comments drawer, the FOR YOU / FOLLOWING pills and the search under the full-screen player (`web/src/pages/ReelsPage.jsx:324-370`), the error overlay's button, and the skip link. | Error overlay part **fixed** (area 3 bug 2). The rest open (BIG: `inert` on the closed drawer and on the page under the immersive player). |
| 6 | Low | Report dialog, `reels.html:1868` | Sits in the top-left corner: the player's `* { margin:0 }` reset removes the dialog's `margin:auto` (`a4-report-dialog-corner-375.jpg`). | **Fixed** (`margin:auto`). |
| 7 | Med | Tap targets | Below 24 px (fails WCAG 2.5.8): the seek bar, 6 px tall (`reels.html:928`, the worst on signed-out `/reels`). Below 44 px: DM REPORT/DELETE 43×12 (`global.css:7135`); comment REPLY/REPORT/DELETE 40-48×20 (`reels.html:1359`); comment name 16 px tall; sync filter 32×32; sync toggle 124×28; reel creator name 15.6 px tall; message back arrow 34×31 (`global.css:6978`); BLOCK 67×31; Explore tile share buttons 24×24 (`global.css:6043`); creator and location chips 24 px tall; pack LIST/GALLERY 22 px tall (`global.css:8190`); footer links 16 px tall (`global.css:1674`). The header ENTER VR button is 38×38 with no enlarged hit area (`global.css:4730`), while the other header icons have a 48 px `::after`. | Open (SMALL each; better done as one sweep with a design check). |
| 8 | Low | Comment input at 320, `reels.html:2652` | The placeholder "Add a comment at 0:00..." is cut to "Add a comment at 0:". | Open (SMALL). |

**Fine:** the comments drawer, save dialog, more rail, message dock open, `/messages` list and thread, `/login`, `/signup` and `/forgot-password` all fit at both widths with reachable close buttons (`a4-explore-375.jpg`, `a4-messages-375.jpg`, `a4-upload-320.jpg`).

## 5. Reduced motion

**What the code promises:**

- `web/src/styles/global.css:745` has a catch-all for `prefers-reduced-motion: reduce`. It cuts every CSS animation and transition to 0.01 ms, and it covers the reels player too when the player runs inside the app.
- JS guards:
  - Explore, tag, location and profile tiles show their poster with no preview (`ExploreTile.jsx:77`).
  - Pack tiles neither play nor cycle clips (`PackTile.jsx:41`).
  - The animated logo stops (`AnimatedEchoLogo.jsx`), and so does the login sonar (`SonarMaze.jsx:41`).
  - The main reel and the image slideshow start paused with a PLAY button (`reels.html`, `motionHeld`).
  - The VR Earth globe does not auto-spin or fling (`ui/assets/webxr_vr.js:93`).

**Checked:** each page loaded twice in visible tabs, once under real CSS-level `prefers-reduced-motion: reduce` emulation and once without. Pages: `/reels`, a reel page, `/explore`, a tag page, a location page, a profile, a pack, `/about`, `/support`, `/upload`, `/messages` and a thread, `/settings/profile`, `/wallet`, and `/login` and `/signup` signed out. Measured on each:

- running animations (`document.getAnimations()`)
- `requestAnimationFrame` calls
- video play state and time
- canvas and logo changes over 4 s
- `scrollIntoView` calls

**Result: PASS on every page.** Under reduce, every page had 0 running animations and 0 animation-frame calls, and no preview played. The slideshow held on its first image for 24 s, the reel waited for PLAY, and the logo ignored hover (`a5-reels-motion.jpg` vs `a5-reels-reduce.jpg`, `a5-explore-reduce.jpg`, `a5-signup-reduce.jpg`). The Earth globe was not checked live: it is VR only, and the desktop preview is admin-only.

**Bugs:**

| # | Sev. | Where | What | Status |
|---|---|---|---|---|
| 1 | Low | `SonarMaze.jsx:41`, `AnimatedEchoLogo.jsx:115`, `webxr_vr.js:93` | The setting is read once. When reduce is switched on mid-session, CSS stops, but the sonar kept running at about 160 frames/s and the logo kept glancing until a reload (`a5-login-toggled-to-reduce.jpg`). | Open (SMALL: one `useReducedMotion` hook that listens for `change`). |
| 2 | Low-med | Comment jump, `reels.html:6439` | `scrollIntoView({behavior:'smooth'})` with no check. A synthetic test under reduce still animated, because the CSS catch-all does not override an explicit JS `smooth`. | **Fixed** (`auto` under reduce). |
| 3 | Med | Shared reel in messages, `web/src/components/messaging/MessagingPanel.jsx:60` | `<video muted loop autoPlay>` with no check. Not seen live: test22 has no shared reel in a conversation. | **Fixed** (no autoplay under reduce; the poster shows). |
| 4 | Low | Standalone `/api/reels/player` (`server/routers/reels.py:3219`) | Served without `global.css`, so four short transitions (0.12-0.18 s) run there under reduce. | Open (SMALL). |

**Latent or guessed:**

- The ambient glow recolours every 140 ms during playback (`reels.html:9008`). Under reduce this happens in hard steps. Not observed, because pressing PLAY on production records a view.
- Animated GIFs in messages cannot be stopped by CSS. GIFs are off on production.
- The admin dashboard uses a smooth scroll (`web/src/components/moderation/OverviewDashboard.jsx:433`).

## 6. Mobile UX pass in the iOS Simulator (03:00 to 04:15 ICT)

The branch ran locally (backend on port 8000 with a copy of the dev database, Vite on 5173) and was opened in Safari on the iPhone SE (3rd gen, 375 × 667) and iPhone 17 (402 × 874) simulators. The iPhone 17 Pro Max simulator needs the owner's OK in the Claude app's simulator panel, and nobody was there to give it, so it was shut down again. Its 440 px width was covered by Chrome instead: a headless layout check of 15 pages (`/`, `/reels`, `/explore`, a tag, `/login`, `/signup`, `/forgot-password`, a profile, a pack, `/about`, `/pricing`, `/support`, `/terms`, plus `/upload` and `/messages`, which send signed-out visitors to `/login`) at 320, 375, 402 and 440 px wide.

**Layout check:** no page scrolls sideways and no text is cut off at any of the four widths. What it did find were small tap targets, listed below.

| # | What a phone user met | Fix | Checked |
|---|---|---|---|
| M1 | Opening comments raised the keyboard at once. On the SE it hid the whole list, and signed out it did so for an input that cannot post (`m-se-comments-keyboard-before.jpg`). | On touch screens, and when signed out, focus goes to the drawer's Close button instead (`ui/assets/reels.html:6635`). On a desktop, signed in, the input still gets focus. Screen readers still land inside the drawer. | SE and iPhone 17: the list shows with no keyboard (`m-se-comments-no-keyboard-after.jpg`, `m-17-comments-no-keyboard-after.jpg`). |
| M2 | With comments open, the reel ended and moved on, so the drawer swapped to another post's comments mid-read (todo item from area 1). | `ended` replays the reel while the drawer covers the player (`ui/assets/reels.html:8168`). Image posts end on their own timer, which now holds too: the post loops from its first image (`:3820`). | iPhone 17: a temporary log of every `nextVideo` call showed none while comments were open for 27 s on an image post; posts moved on only while the drawer was closed. Video `ended` is test only: the simulator cannot play the local clips. |
| M3 | iOS has no sans font with ⌕ ✕ ⇄ ↵ ─ ═ ▦ ☺ ⚡ ➔, so Safari drew a [?] box. This hit the search bar (both ends), Explore SHUFFLE and the search ✕ clear buttons (`m-17-search-glyphs-before.jpg`, `m-17-shuffle-glyph-before.jpg`; table of every symbol the app uses: `m-17-ios-glyph-table.jpg`). | A local `@font-face` "SX Symbols" maps just those 10 code points to Menlo, which ships on iOS and macOS. It sits second in `--sx-font-sans` (`web/src/styles/tokens.css:9`, `:246`), so letters and Vietnamese keep Instrument Sans. The VR canvas copy of the tokens follows (`ui/assets/vr_ui_canvas.js:2624`; on Quest there is no Menlo, so nothing changes there). A fallback placed after `sans-serif` did nothing in WebKit, and Plex Mono alone did not cover them. The serif stack (`--sx-font-display`, `:245`) lacked them too: search results showed ▶ as [?] (`m-17-result-mark-before.jpg`), so it gets the same fallback, and ▶ (U+25B6) joins the range. | iPhone 17: the search bar, ✕ and SHUFFLE draw correctly (`m-17-search-glyphs-after.jpg`, `m-17-shuffle-glyph-after.jpg`), and so do the result ▶ (`m-17-result-mark-after.jpg`) and the menu's ✕. Desktop Chrome on the Mac looks unchanged. |
| M4 | Search inputs capitalised the first letter and autocorrected names and tags. | `autoCapitalize="none"`, `autoCorrect="off"`, `spellCheck={false}`, `enterKeyHint="search"` on the header search (both copies), Reels search and Explore search (`HeaderBar.jsx:398`, `:464`, `ReelsPage.jsx:364`, `ExplorePage.jsx:415`). | Test (attributes). The simulator types through a hardware keyboard, so autocapitalisation itself could not be seen. |
| M5 | "Link copied." showed at the foot of the share dialog, below the fold on a phone (area 1 bug 1.5). | The button itself reads COPIED ✓ after a copy (`ReelShareDialog.jsx:182`). The status line stays for screen readers. | Test. |
| M6 | The creator name on the player is one 13 px line (15.6 px tall). | Touch screens pad it to about 40 px with no layout shift (`padding: 12px 0; margin: -12px 0`, `ui/assets/reels.html:1783`). | iPhone 17: a tap 10 pt under the name opens the profile. |
| M7 | Footer links are 18 px tall inline text, close together. | At phone width each link is an inline-block with `10px 4px` padding, about 38 px tall (`web/src/styles/global.css:2010`). | Seen in the simulator: wider spacing, nothing wraps badly. |

**Left as is:**

- The seek bar is 6 px tall, but its tap area is the 26 px wrapper (`.reels-progress-wrap` takes the click). The bar's own number is what the WCAG checker counts.
- The player's own emoji-style symbols (⏩ ⏪ ⏱ ⏸ ⬇) and the ⠿ drag handle on the pack editor show as [?] in the simulator in every font. The simulator has no emoji font, so whether real iPhones draw them is still open. Checklist step 15 on a real phone covers it.
- The login header's ASCII art crowds MEMBER ACCESS at 402 px. That is decoration only.

## 6b. Second phone round, signed in (ended 09:40 ICT)

The owner asked for a review of button sizes on phones and of what covers too much of the screen, with two examples: the comments header keys had different heights, and the reel action rail was too big. Then every page got the same review. Same local setup as area 6, now signed in as the local seed user `testuser`, on the iPhone 17 simulator (402 × 874). The iPhone SE simulator needs the owner's OK again, so 320 and 375 px were checked in the Claude browser pane instead (320 × 568 for the player).

**Why 44 px for both comment header keys.** Close was already 44 px on touch screens and the time-sync filter was 32 px, so the row was 44 px tall either way. Raising the filter costs no space. 44 pt is Apple's minimum tap size, and the rail keys beside the drawer are 44 px too. People aim at the box they see, so the visible box should be the tap area, not a hidden `::after`. Desktop keeps 32/32. The close key also looked bigger because the drawer drew a focus ring on it when it opened from a tap; a tap now moves focus with `focusVisible: false`, so the ring shows only for keyboard users.

| # | What a phone user met | Fix | Checked |
|---|---|---|---|
| P1 | The reel action rail was 74 × 347 px: the fullscreen rule scaled it by 1.2 and drew a card behind it, 84 px in from the right edge. It covered the picture and pushed the creator line left. | At ≤ 480 px the rail keeps its 44 px keys with no scale and no card (`ui/assets/reels.html`, phone block before "Dynamic 2D Ambient Glow Backdrop"; the paper theme's own card is dropped in `web/src/styles/editorial.css`). Icons go from 14 to 18 px so the bare keys still read. Meta, ticker and captions stop at `max(66px, 58px + safe area)` from the right, 24 px wider than before. | iPhone 17: 46 × 262 px, no panel (`m2-17-rail-after.jpg`); 320 × 568: fits with no scrolling. |
| P2 | Comments header: filter 32 px, close 44 px. | Both 44 px on touch (`ui/assets/reels.html`, coarse block). | iPhone 17 (`m2-17-comments-header-after.jpg`). |
| P3 | A focus ring on Close after opening comments by tap made it look like a third size. | `focus({ focusVisible: false })` when the pointer is coarse. | iPhone 17. |
| P4 | Signed out, the comments footer showed SIGN IN twice (the account chip and the submit key). | The account chip hides when signed out (`.account-btn[hidden]`). | Test; iPhone 17 signed out. |
| P5 | Explore showed one tile per row on phones; a 402 px screen fit about one and a half tiles of content. | Two tiles per row under 720 px; the share key on each tile hides there (sharing stays on the player) (`web/src/styles/global.css`, `@media (max-width: 719px)`). | iPhone 17, Explore and a tag page (`m2-17-tag-grid-after.jpg`). |
| P6 | Half-width tiles had too many overlays: the creator chip ran into the kind badge, the edit and delete keys covered it on your own posts, and the owner sent two screenshots of the clutter and the badges sitting at uneven heights. | On half-width tiles (≤ 719 px) each overlay gets one place. Top row, from the left: the creator's avatar (no name; the name is in the player), then the kind badge, on the same line and height. Edit and delete stay top right. On your own posts the creator chip goes, since it only repeated your name. Stats keep likes and views; the comment count goes. On a tag or location page a badge that only repeats the page's tag goes (`data-context-only`, set in `ExploreTile.jsx`). | iPhone 17: Explore (`m2-17-explore-grid-after.jpg`), a tag page (`m2-17-tag-grid-after.jpg`), own profile (`m2-17-profile-after.jpg`). |
| P7 | The profile header stacked a 120 px avatar above the name, so the post grid started below the fold. | At ≤ 480 px the avatar is 64 px and sits beside the name; the tabs' side padding drops to 10 px so all five tabs (ALL POSTS to SAVED) fit. | iPhone 17 (`m2-17-profile-after.jpg`). |
| P8 | Wallet buttons were 28 px (small) and its tabs 36 px; Settings buttons 38 px; Upload tabs, tag-page tabs, tag chips and LOAD MORE 34 to 38 px. | Touch screens give these 44 px (`.sx-btn`, `.sx-seg button`, `.sx-select`, `.sx-ps-btn`, `.sx-cr-switch button`, `.sx-pf-select`, `.sx-message-new`, `.sx-pf-more-btn` in `global.css`; `.sx-xh-tab`, `.sx-xh-chip` in `editorial.css`; `.sx-media-tabs button` in `upload-media.css`, since later stylesheets set their size). | Layout check in the Claude browser pane at 320 and 375 px (touch emulated) on the final CSS: none of these under 40 px. Not checked on the simulator. |
| P9 | The profile bio, profile sort, support form and pack description fields were 12 to 15 px, so iOS zoomed the page when they took focus. Class rules outranked the 16 px phone rule. | The phone rule names those classes too. | Layout check at 320 and 375 px: every field 16 px or more. |
| P10 | The upload box said "drop a video or images, or click to browse" on a phone. | Touch screens read TAP TO CHOOSE A VIDEO OR IMAGES. | Test; iPhone 17. |
| P11 | Header search listed "1 FOLLOWERS". | 1 FOLLOWER. | Test. |
| P12 | Explore's header keys (CREATE PACK, SHUFFLE, FILTER) wrapped to two rows on phones. | At ≤ 600 px SHUFFLE is a 44 px key with a new house-style shuffle icon (`web/src/components/icons/svg/media-shuffle.svg`); its word stays as the accessible name. | SE: one row (`m2-se-explore-after.jpg`). |
| P13 | Phones hid Explore's stats, tags and tabs behind a FILTER toggle, and the page had a second search box under the header search (`m2-se-header-before.jpg`). | The FILTER toggle and the second search box are gone at every width. The header search is the one search: it sends `?search=`, and Explore shows RESULTS FOR "…" with a key that clears it. On phones the filters take one short strip: the stat cards hide (the ALL, REELS and PACKS tabs carry the same counts), three trending tags or places fit on one line under a small label (each at most 30% of the row, a long name ends in …), and ALL, REELS and PACKS are 34 px tabs. | SE (`m2-se-explore-after.jpg`); test. |
| P14 | The phone header carried eight controls; on the SE the VR key touched the search key (`m2-se-header-before.jpg`). | At ≤ 480 px the credits pill hides; the balance is already in the account menu, with a link to the wallet. | SE (`m2-se-explore-after.jpg`). |
| P15 | On iOS a tapped header key kept the dark hover fill. | The `.sx-xh-btn` hover fill applies only under `@media (hover: hover)`. | SE. |
| P16 | The trending row on Explore, Tag and Location pages hid every tag that did not fit, so phones showed one or two of the twelve. | The row scrolls sideways instead: a swipe on touch, and an up or down wheel turn (mouse, or the Quest thumbstick in the browser) moves it left or right until it reaches an end, then the page scrolls on. The fourth tag peeks in at the edge to show there are more. The tile gap stays: a smaller gap still fits only two tiles on a phone. | SE swipe; desktop wheel (200 px turn moved the row 200 px); test (`ExploreChrome.test.jsx`). |
| P17 | Tag and Location pages kept the old phone layout: SHUFFLE in words, five tall stat cards, full-size tabs. | They share Explore's phone layout: SHUFFLE is an icon key, the filters take one short strip, and ALL, REELS and PACKS are 34 px tabs. VIEWS and LIKES appear nowhere else, so on phones they stay as one short line; the other stats repeat the tab counts or the chip row and hide. The two-line kicker under the title ("TAG EXPLORE · EXACT MATCH FEED · …") is gone at every width, on the owner's call. | SE, tag and place (`m2-se-tag-after.jpg`); test (`TagExplorePage.test.jsx`, both pages). |
| P18 | The reel player put "@handle · Display Name" on one line beside FOLLOW; on phones it crowded the pill. | At ≤ 480 px the @handle and the display name are two lines (the name lighter); wider screens keep one line with the dot. | SE (`m2-se-reel-creator.jpg`); test. |
| P19 | The reel player showed the file size ("1.9 MB") under the title, which means nothing to a viewer. | Removed from the player overlay at every width (the desktop side panel's specs are unchanged). | SE; test. |
| P20 | Another user's profile on a phone put REPORT and BLOCK on a second row of keys, and the hero had a lot of air (`m2-se-profile-before.jpg`). | At ≤ 480 px REPORT and BLOCK sit behind a More key (house icon, `aria-expanded`), so FOLLOW, MESSAGE, share and More fit one row; the hero and stats padding is tighter, and the hero's bottom margin is gone so the tabs sit right under the rule. The first post starts 80 px higher at 375. Wide screens keep REPORT and BLOCK inline. | SE and iPhone 17 (`m2-se-profile-after.jpg`); desktop checked; test. |
| P21 | After P20, on a profile with highlighted packs the HIGHLIGHTED REEL PACKS heading touched the hero rule, the display name sat close to the top rule, the bio column shrank to its content (184 px at 375), and the 64 px avatar floated mid-block beside a long bio. | At ≤ 480 px: 16 px above the highlights heading, 24 px hero top padding, the name column takes the rest of the row, and the avatar is 76 px (the size of a highlighted pack tile) and sits at the top. Line breaks typed in a bio are kept, as before. | SE (`m2-se-profile-bio.jpg`); 375 measured: avatar and tile both 76 px, no sideways overflow; test. |

**Pages reviewed on the iPhone 17, signed in:** reels with the rail and comments drawer, Explore, a tag page, own profile, Upload, Messages, Wallet, Settings, the side menu, header search, Pricing. Upload, Messages, Wallet and Settings had nothing beyond P8 to P10. The layout check at 320 and 375 px covered Explore, a tag page, a profile, Upload, Messages, Wallet, Settings, Pricing, About, Support and the pack editor: no page scrolls sideways and nothing is cut off at the right edge.

**Left as is:**

- Inline text links (breadcrumbs, links inside paragraphs, the Wallet "No Fal key" link) are under 40 px. WCAG exempts inline links, and padding them would break the text lines.
- The profile FOLLOWERS and FOLLOWING counts are 36 px tall but sit in a row with no close neighbour above or below.
- Tile chips and own-post edit and delete keys are 24 px to look at; on touch screens their tap area is already 44 px through `::before`.
- The pencil on the Settings avatar is small. Not changed.

## 6c. Signed-in Safari on the merged `dev` build, and screen-reader names (15:00 to 16:00 ICT)

Asked by the parent session: Safari on the iPhone 17 and SE simulators against the local dev server running the merge of this branch into `dev` (`022f5fb6`, then `8d914347` with the later `origin/dev`), signed in, with screenshots; then VoiceOver in desktop Safari and Accessibility Inspector on the simulator pages.

- **Sign-in:** a session for the local seed user `testuser` was created in the local SQLite database and set as a cookie. No password was typed and no account was made. The sign-in form itself was not used.
- **Setup:** the branch was fast-forwarded to `8d914347`, so the servers ran this worktree. The Mac's load average was 400 to 700 from other sessions; API calls took 5 to 38 s, so every step below was slow, and slowness is not reported as a bug.
- **SE (375 × 667), checked:** Reels play, swipe, like and unlike, comment (posted, then deleted), share (copy link, QR, send in ECHO), the unplayable-reel card; Explore; Upload up to its box; Messages; the account menu; Wallet; Settings.
- **iPhone 17 (402 × 874), checked:** Reels, share (`s3-17-share-after.jpg`), and Explore from the player, which now opens at the top (`s3-17-explore-top.jpg`).

| # | What happened | Fix | Checked |
|---|---|---|---|
| S1 | **Share did nothing on phones.** Phones open the player in CSS fullscreen; `AppShell` counted that as immersive and unmounted `ReelShareDialog`, so the share event had no listener. Share worked only on wide screens. | The dialog stays mounted unless the headset is in VR, where the shell shows its own share sheet (`web/src/components/layout/AppShell.jsx`). | SE and iPhone 17 (`s3-se-share-after.jpg`, `s3-17-share-after.jpg`); test (`AppShell.test.jsx`). |
| S2 | A liked key (and any toggled key) mixed its red tint with `transparent`. Since 6b dropped the rail's panel, the picture showed through the key, under its red heart and count (`s3-se-liked-before.jpg`). | The tint mixes with the key's own fill (`ui/assets/reels.html`, `.action-btn.active` and `:hover`). | SE (`s3-se-liked-after.jpg`); test. |
| S3 | The two-line creator from 6b repeated the handle when the display name was the same word ("@echo_archive / echo_archive", "@kira_vr / Kira_VR"). | The second line is skipped when the display name matches the handle, ignoring case. | SE; test. |
| S4 | The unplayable-reel card's text ran under the phone rail ("in the", "nex" cut off, `s3-se-unplayable-before.jpg`), and it told every viewer to "Choose PLAYS EVERYWHERE in the format filter", which only admins have. | At ≤ 480 px the card keeps 72 px clear on each side. Viewers read "Your browser can't play this reel's format. Skip to the next reel."; admins keep the filter hint. | Test. No unplayable reel came up again on the SE after the fix. |
| S5 | **Every page opened at the last page's scroll.** The app never scrolled to the top on navigation, so Explore then Upload opened Upload mid-way, title off screen (`s3-se-upload-scroll-before.jpg`). | A new page scrolls to the top; Back and Forward keep the browser's own restore (`AppShell.jsx`). The player's own reveal scroll runs later in a timeout, so it still applies. | SE: Messages from a scrolled Upload opens at the top (`s3-se-messages-top-after.jpg`), Settings too (`s3-se-settings.jpg`); test. |
| S6 | Screen readers: the creator button on every Explore, tag, profile and pack tile was named "A" (its initial) on phones, or had no name at all when the creator has a photo. Phones hide the @handle, and the `title` only becomes the description. | `aria-label="Open @handle"` (`ExploreTile.jsx`, `PackTile.jsx`). | Chromium at 375 px; tests. |
| S8 | Settings opened with "SIGNED IN AS @testuser" and a VIEW PROFILE key above the form (`s3-se-settings.jpg`). The preview right below shows the handle, and the account menu links to the profile. | Both removed at every width, on the owner's call (`web/src/pages/ProfileSettingsPage.jsx`). The rule and 24 px padding under the title then framed nothing and left a wide gap, so a title-only head drops them (`.sx-ps-head--title-only`); the title now sits 32 px above the first panel. | SE (`s3-se-settings-after.jpg`); tests. |
| S9 | After a tap landed on the Settings avatar, iOS kept its hover state: the avatar stayed lifted with CHANGE over it (`s3-se-settings-sticky-change-before.jpg`). | The lift, the CHANGE overlay and the badge turn apply only under `@media (hover: hover)`; keyboard focus still shows CHANGE. | SE (`s3-se-settings-after.jpg`); test. |
| S7 | Deleting a comment is one tap, with no confirm and no undo (same as bug 1.8). | Not changed: a product call. | SE. |

**Passed on the SE:** like and unlike, comment post and delete (no zoom on focus), swipe to the next reel, the share dialog (focus on Close, QR, close), Explore tiles and the trending row, the account menu, Wallet, Settings, Messages. **Data, not a bug:** a raw filename showed as a reel title on one seed post.

**Screen readers.** Real VoiceOver could not be run here, and neither could Accessibility Inspector on the simulator:

- Turning VoiceOver on is a system setting, and computer use only reads Safari, it cannot click or type in it.
- Accessibility Inspector opened, but its target picker runs in a helper (`axAuditService`) that computer use cannot be granted, so it could not be pointed at the simulator. Inspector was closed again.

Instead, the same markup WebKit hands to VoiceOver was read in Chromium at 375 × 812 with touch emulation, signed in as `testuser`, on Reels, Explore, Upload, Messages, Profile and Settings:

| Check | Result |
|---|---|
| Headings | One `h1` per page. Settings has `h2` per section. |
| Landmarks | banner, main and contentinfo on every page; Reels adds `region "Reels player"` and `nav "Main navigation"`; Messages adds `complementary "Conversations"`; Profile adds named sections for the creator and the highlighted packs. |
| Button and link names | None empty, after S6. The Reels rail reads "Sound", "Like reel, 0 likes", "Comments, 0", "Share reel", "More actions", with `aria-pressed` on Sound and Like. |
| Form labels | Every field has a label, on all six pages. |
| Images | No `<img>` without `alt`. |
| Share dialog | Native modal, `:modal` true, named by the reel title. Focus starts on Close, Shift+Tab from it wraps to the last field, Escape closes, and focus returns to the Share key. |
| Toasts and status | A permanent `aria-live="polite"` region on every page; Reels adds `role="status"` and `role="alert"`. |
| Touch targets | Nothing under 24 × 24 except hidden file inputs whose visible box is the target. Under 44: the header keys (38 × 38; all but ENTER VR have a 48 px hit area, area 4 bug 7), the ALL / REELS / PACKS tabs (34 px tall, from 6b), and the tile creator chips (24 × 24, with a 44 px `::before` on touch, from 6b). |

Real VoiceOver (rotor headings and landmarks, the order it reads things, how the toasts sound) and Accessibility Inspector's traits stay on the owner's checklist, step 12.

## Not checked, and why

- **Real iPhone and Android phones:** none were connected. Every iOS result is from the Xcode iOS Simulator. The owner's checklist (area 2) covers the real phones.
- **Android:** no emulator is installed on this Mac.
- **VoiceOver and TalkBack:** the iOS 26.3 Simulator has no VoiceOver. Its Accessibility settings list only Hover Text, Display & Text Size, Motion and Spoken Content. The screen-reader checks (area 3) used axe and Chrome's accessibility tree instead. Checklist step 12 covers a real screen reader.
- **Real emoji on iOS:** this simulator has no emoji font (see area 6). The ⌕ glyph is fixed (area 6, M3).
- **iPhone 17 Pro Max simulator:** needs the owner's OK in the Claude app. Its width was checked in Chrome only.
- **Signed-in screens in area 6:** the first phone pass was signed out. Area 6b reviewed Upload, Messages, Wallet and Settings signed in on the iPhone 17 simulator. The comment composer above the keyboard and sending a message were still not tried.
- **iPhone SE simulator in area 6b:** the owner granted it for P12 to P15, which were checked there. P1 to P11 were checked on the SE only at 320 and 375 px in the Claude browser pane.
- **The comments-drawer freeze (bug 1.2), the hold-to-look stall (area 1) and the 1-in-5 hold rate on the SE (bug 2.2):** all were seen while the Mac's load average was 50 to 200. They need a real phone (checklist step 15).
- **Messages composer above the iOS keyboard:** `test222` has no conversation, and no message was sent just to test it.
- **Staff dialogs:** `test22` is not staff.
- **Playing reels on production signed in:** PLAY on production records a view, so motion during playback (the ambient glow) was judged from the code.
- **The fixes on a deployed build:** see Tests below.
- **Area 6b after the tile change:** the full suites ran before the last half-width tile change (P6). After it, the affected files were re-run: the CSS-reading node tests (89/89) and the Explore, ExploreTile, UploadZone and HeaderBar vitest files (73/73).
- **Whether `wk2-real-classic` on SIT was liked before:** see area 1, "Writes on SIT".
- **The cause of the 01:45 ICT production 502:** server logs were not read; the pass was read-only.

## Tests

- Area 6c, at 15:50 ICT: node `tests/*.test.js` 862/862 on Node 20, and vitest 947/947 (`--testTimeout=30000`, Mac load 150 to 700). Both started before the last Settings change; after it, `reels-a11y.test.js` (31/31) and `ProfileSettingsPage.test.jsx` (26/26) were re-run. New cases: `AppShell.test.jsx` (new: Share stays mounted in phone fullscreen, dropped in VR; scroll to top on navigation, not on Back), `ExploreTile.test.jsx` and `PackTile.test.jsx` (creator button name), `ProfileSettingsPage.test.jsx` (title-only head), `reels-a11y.test.js` (toggled key fill, repeated name, error card, Settings head, avatar hover).
- Area 6b, at 09:45 ICT: node `tests/*.test.js` 856/856 on Node 20, and vitest 929/929. A first node run took the shell's Node 18, where `t.mock.timers.enable({ apis })` does not exist; it failed 3 tests in the untouched `vr-paper-ink.test.js`. New cases: `web/tests/reels-a11y.test.js` (rail, header keys, tap focus, one SIGN IN, two-column Explore and its overlays, profile header, touch sizes, 16 px fields), `UploadZone.test.jsx`, `HeaderBar.test.jsx`, `ExploreTile.test.jsx`.
- Area 6, at 04:16 ICT: node `tests/*.test.js` 849/849. The full vitest run (03:45 ICT) gave 905/927: the 22 failures were timeouts in 7 untouched files (MessagingPanel, extendPlus, AuthPage, ModerationPage, PackPage, UploadPage, WalletPage) while the simulator and both dev servers ran. Each file passed alone (330/330), and so did the two changed files (HeaderBar, ReelShareDialog: 31/31).
- Area 6 tests: new cases in `web/tests/reels-a11y.test.js`, `web/tests/reels-image-slides.test.js` (the drawer holds an image post), `HeaderBar.test.jsx` and `ReelShareDialog.test.jsx`; `reels-auto-next.test.js` follows the new `ended` condition.
- Web suites on the branch, final run at 02:52 ICT: vitest 926/926 and node `tests/*.test.js` 843/843. Earlier full runs under heavy Mac load each failed one untouched test: `ExplorePage.test.jsx`, `UploadPage.test.jsx` (timeout) or `webxr-earth.test.js`. Each passed alone.
- New tests: `web/tests/reels-a11y.test.js`, `web/src/components/messaging/MessageDock.test.jsx`, `web/src/components/messaging/MessageContent.test.jsx`, `web/src/pages/NotFoundPage.test.jsx`, plus new cases in `useDocumentTitle.test.js`, `HeaderBar.test.jsx` and `ModerationPage.test.jsx`. The HeaderBar and MessageDock tests were checked to fail without their fix.
- **Not checked on a running build:** the fixes were not run in a browser on a deployed build. Area 4 fixes 1 and 3 were checked live by injecting the same CSS on production. The rest are checked by tests only. Check them on SIT after merging.
