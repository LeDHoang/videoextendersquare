# Mobile app: handoff

State of the iOS/Android app on 25 December 2026, for whoever continues it. Branch: `claude/eloquent-mendel-ke5244`.
Delete this file when the app work is done.

## What was asked

- Review ECHO as a whole, then have a team of subagents design, build and simulate an iOS and Android app, on a new branch from `main`.
- Run subagents on Opus with effort high, not max.
- Commit to the branch before a usage limit can stop the work.
- No pull request was asked for.

Decisions by the owner:

1. The United States is a launch country, so the age rules are built.
2. Content check before publishing: a word filter only. No picture check, no staff review, no automatic hiding.
3. The legal blanks (company, address, contact emails, dates) stay blank for now.
4. Deleted media: the purge that `main` already has (`SX_DELETED_MEDIA_PURGE_DAYS`, off when unset) covers it.

Version 1 leaves out credits and payments, AI rendering, reel rewards, the Fal key, staff screens, WebXR, the Earth globe and
camera capture. Phones only.

## Where things are

- `mobile/`: Expo SDK 58, React Native 0.88, TypeScript, Expo Router. `ios/` and `android/` are generated and never committed.
- `mobile/src/session` (cookie and CSRF session, age, push), `src/api` (client, types, `patchCached`), `src/ui` and `src/theme`
  (design system), `src/features/<name>` (screens), `src/app` (routes only).
- `mobile/scripts/sim-backend.sh`: a seeded demo server. `mobile/e2e/run.cjs`: web export plus Playwright flows.
  Never use `expo export --dev` for the web build: pages overwrite each other.
- `docs/mobile-release.md`: store accounts, privacy forms, push setup, release steps.

## State

"Reviewed" means that the lead read the diff before merging. The rest was merged when the work was stopped: it was scanned for
secrets, outside addresses and new dependencies, but nobody has reviewed it, and its builders had not finished their last check.

| Part | State |
|---|---|
| Session, API client, design system, legal pages, app links, store config | Done, reviewed |
| Sign-in, sign-up with age, email links, password reset, bot check, update and age gate | Done, reviewed |
| Messages, requests, share sheet, notices, notification settings | Done, reviewed |
| Push (`SX_PUSH_ENABLED`, off) | Done, reviewed. Never sent to a real phone |
| Look-around view for 180° and 360° posts | Done, reviewed |
| Reels feed, pager, comments, single reel, pack playback | Built, **not reviewed** |
| Explore, search, tags, places, profiles, followers, pack page and editor | Built, **not reviewed** |
| Upload: picker, form, queue that survives cuts and restarts | Built, **not reviewed** |
| Settings, edit profile, password, blocked, your data, delete account, support | One work-in-progress commit, **not reviewed**, no tests of its own |
| Server: one post per staged upload, results kept 6 h, photos named by their bytes | Built, diff read, touched tests pass |
| Native builds on iOS Simulator and Android emulator | **Not started**: only clear-text HTTP for test builds is in `app.config.ts` |

## Checks

On the merged branch:

- Type check clean, lint without errors.
- App unit tests: 546 passed, 2 skipped, 1 failed under load (`usePagedList`: the test did not wait for the next page). That test now
  waits; its file passes, the full run was not repeated.
- Smoke test in Chromium at iPhone size: 3 of 3, all tabs and routes open, signed in and out. It checks that pages open, not that features work.
- Six server test files around the last server changes: 113 passed, 4 skipped.

Before the last six merges (commit `5b7ea38d`): the whole server suite passed (2621 passed, 66 skipped), and 100 migration, push, age and
pool tests passed on PostgreSQL 16.

Not run: the whole server suite and the web suite on the final merge, `tests/test_publish_once.py` on PostgreSQL. Nothing has run on a
simulator, an emulator or a real phone.

## What is left

1. Review the parts marked "not reviewed". Exercise them against the demo server at 390x844 and 360x640, light and dark, including
   deleting a throwaway account.
2. Server safety work, not started unless noted:
   - Photo limit: 50 MP phone photos (8160x6144) and long panoramas are refused after the whole file was sent. Raise it, and put it in `/api/config`.
   - Remove GPS from photos and videos before the first copy leaves staging (published file, derived copies, log bucket). Keep orientation,
     colour profile and all spatial data. Until then both stores' privacy forms must say "precise location".
   - Word filter on username, display name, bio, title, caption, tags, comments and packs: 422, `CONTENT_NOT_ALLOWED`, with `field`.
     Private messages are not filtered.
   - Alert staff at once for `child_safety`, `illegal` and `intimate_image` reports.
   - Report reason `intimate_image`, and a support category for it that works signed out, due in 48 hours.
   - Public web pages `/delete-account` and `/child-safety`. Rerun `mobile/scripts/build-legal.cjs` when a legal page changes.
3. `.github/workflows/mobile.yml`: checks on Linux, a Release build on the iOS Simulator, an Android emulator build, the seeded server,
   Maestro flows, screenshots and logs as artifacts. GitHub Actions run on this public repository.
4. End-to-end flows per feature in `mobile/e2e/flows/`; only the smoke flow exists.
5. Docs: `mobile/README.md`; the `mobile/` category in `AGENTS.md`; `docs/README.md`; the repo-map skill; `docs/mobile-release.md` after GPS and the word filter.
6. Run everything again: `make test`, PostgreSQL tests, app checks.

Smaller known points:

- The web sign-up form does not ask for age, so web accounts have no age band.
- Phones behind one mobile network share the limits per IP address.
- The update button on iOS opens the App Store, not ECHO's page, until the app has its App Store number (`STORE` in `AppGate.tsx`).
- Push tokens of removed apps stay until sign-out: Expo's later receipts are not fetched.
- Android's app switcher can show messages; hiding them needs `FLAG_SECURE`.
- On web, the focus outline shows inside text fields, and the Month field on sign-up overflows its box.
- One Jest worker had to be stopped by force in an earlier full run; the cause is not known.

## Only the owner can do

- Apple and Google developer accounts, signing, the Expo project id, the Firebase key; then `SX_PUSH_ENABLED=1`.
- Fill the legal blanks, and name Expo as push provider in the privacy policy.
- Set `SX_IOS_APP_ID`, `SX_MOBILE_ANDROID_PACKAGE_ID` and `SX_MOBILE_ANDROID_CERT_SHA256` so that links open the app.
- Choose the purge period for deleted media, and how long the log bucket keeps originals.
- Publish as a company or as a person, and who handles reports besides the owner.

## Facts about the working environment

- Hosts that were blocked in the cloud session: dl.google.com, docs.expo.dev, reactnative.dev, exp.host, api.expo.dev, formulae.brew.sh.
- The cloud machine (4 cores, 15 GB) restarted once while several app builds ran at the same time. The cause was not confirmed; builds took turns after that.
- The live session test in `mobile/src/session` is skipped unless it is pointed at a demo server.
