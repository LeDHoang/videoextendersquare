# ECHO phone app

The iPhone and Android app: Expo SDK 58, React Native, TypeScript, Expo Router. It talks to the same server as the web site.
Store accounts, privacy forms, push and the release steps are in [docs/mobile-release.md](../docs/mobile-release.md).

Version 1 leaves out buying credits, reel rewards, the Fal key, staff screens, WebXR, the Earth globe and camera capture.
Phones only. Extend and Extend+ spend credits the account already has; the app sells none (Money, in docs/mobile-release.md).

## Layout

| Path | Holds |
|---|---|
| `src/app/` | Routes only; each file shows one screen of a feature |
| `src/features/<name>/` | Screens and their logic, with tests beside them |
| `src/session/` | Cookie and CSRF session, age, push, the update and age gate |
| `src/api/` | Client, types, `patchCached` (one change to a post shows everywhere) |
| `src/ui/`, `src/theme/`, `src/icons/` | Design system |
| `src/features/look/page/` | The look-around view, a web page inside the app. `node src/features/look/page/build.js` after a change |
| `scripts/` | Demo server; builders for icons, images and legal pages |
| `e2e/flows/`, `e2e/maestro/` | Flows in a browser (Playwright) and on a phone (Maestro) |

`ios/` and `android/` are generated from `app.config.ts` and never committed. The legal pages come from `web/`: run
`node mobile/scripts/build-legal.cjs` when one changes there.

## Run it

```bash
cd mobile && npm ci
```

```bash
mobile/scripts/sim-backend.sh start --seed --port 8787
```

starts a local server with demo accounts and posts; their names and password are in `mobile/sim-output/backend/demo.json`. Then:

```bash
cd mobile && EXPO_PUBLIC_API_ORIGIN=http://localhost:8787 npx expo run:ios
```

`EXPO_PUBLIC_API_ORIGIN` is written into the app when it is bundled. Without it the app talks to the live site. Do not set it for
`npm test`. For Android use `run:android`, after `adb reverse tcp:8787 tcp:8787`.

The iOS build needs Xcode 26.4 or later: with 26.3 `expo-modules-jsi` and `expo-age-range` do not compile. Without that Xcode, take
the `ios-simulator-app` artifact of a "Mobile" run on GitHub, which talks to `localhost:8787`:

```bash
xcrun simctl install booted ECHO.app
```

## Check it

| Command, in `mobile/` | Checks |
|---|---|
| `npm run typecheck`, `npm run lint`, `npm test` | Types, style, unit tests |
| `node e2e/run.cjs` | Every flow in Chromium, at iPhone, Pixel and 360x640 size. `node e2e/run.cjs reels --project iphone-light` runs one |
| `e2e/maestro/run.sh` | The flows on the simulator or emulator that is running, with a release build installed |

`.github/workflows/mobile.yml` runs all of it, and builds both apps, on each push that touches the app or the server. Screenshots and
logs are artifacts of the run.

The browser cannot show what belongs to the phone: video decoders, photo picker, share sheet, push. The sensors need a real phone:
simulators give no motion, and the browser flow makes the readings up. Three things that only the phones showed. On Android,
`videoChangeFrameRateStrategy` of `expo-video` 58.0.14 stops every player there. A video that has not run yet is a black
field there, even with its first picture ready, so the poster lies over it until then. On iPhones the navigator decides the
colour of the status bar: a dark screen names it in `src/app/_layout.tsx`, and `<StatusBar>` inside the screen does nothing. Name `light` or `dark`, never `auto`: Android
reads that as `light`, which nobody can read on a light screen.

## Known limits

- Photos may have 110 megapixels as JPEG or HEIC, and 50 as PNG or WebP. The app checks the first number only, so a larger PNG is
  refused after it was sent.
- Look around follows the phone's gyroscope until the viewer turns that off, in the view or in Settings. On a phone without the
  sensor, dragging does the same.
- An avatar cut from a photo above 25 megapixels is refused on Android. Making it smaller first needs `expo-image-manipulator`.
- When the answer to a finished photo upload is lost, the phone sends that photo again. Videos carry on.
- The update button on iOS opens the App Store, not ECHO's page, until the app has its number there (`STORE` in `AppGate.tsx`).
- Push tokens of removed apps stay until sign-out: Expo's later receipts are not fetched. Push was never sent to a real phone.
- Android's app switcher can show messages; hiding them needs `FLAG_SECURE`.
- Phones behind one mobile network share the server's limits per IP address.
- Accounts made on the web have no age band: the sign-up form there does not ask for age.
