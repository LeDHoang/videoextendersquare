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
5. Extend and Extend+ are in the app and spend credits the account already has. The app sells nothing and never says where credits are sold.

Version 1 leaves out buying credits, reel rewards, the Fal key, staff screens, WebXR, the Earth globe and camera capture.
Phones only.

## Where things are

- `mobile/`: Expo SDK 58, React Native 0.88, TypeScript, Expo Router. `ios/` and `android/` are generated and never committed.
- `mobile/src/session` (cookie and CSRF session, age, push), `src/api` (client, types, `patchCached`), `src/ui` and `src/theme`
  (design system), `src/features/<name>` (screens), `src/app` (routes only).
- `mobile/scripts/sim-backend.sh`: a seeded demo server. `mobile/e2e/run.cjs`: web export plus Playwright flows.
  Never use `expo export --dev` for the web build: pages overwrite each other.
- `docs/mobile-release.md`: store accounts, privacy forms, push setup, release steps.

## State

Everything of version 1 is built and reviewed. What each check covers and how to run it is in `mobile/README.md`; the known limits are
there too.

- Server safety work is in: word filter, removal of the recording place, photos up to 110 megapixels, alerts for the gravest reports,
  the report reason for intimate images, and the public pages `/delete-account` and `/child-safety`.
- `.github/workflows/mobile.yml` runs the app's checks, the browser flows and both apps on a simulator. Both workflows name this branch
  in their `push` list: take it out when the branch is merged.

Never tried, because it needs a real phone: the gyroscope in Look around, push, the camera roll of a person, sound with the silent switch,
playback on slow phones, links from other apps.

## Only the owner can do

- Apple and Google developer accounts, signing, the Expo project id, the Firebase key; then `SX_PUSH_ENABLED=1`.
- Fill the legal blanks, and name Expo as push provider in the privacy policy.
- Set `SX_IOS_APP_ID`, `SX_MOBILE_ANDROID_PACKAGE_ID` and `SX_MOBILE_ANDROID_CERT_SHA256` so that links open the app.
- Choose the purge period for deleted media, and how long the log bucket keeps originals.
- Publish as a company or as a person, and who handles reports besides the owner.
