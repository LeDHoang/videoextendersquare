# ECHO on the Meta Horizon Store

How ECHO (`https://echomultiverse.com`) is listed on the Meta Horizon Store as a web
app: the site, packaged as a signed Android APK (a Trusted Web Activity, TWA) that
opens it in its own Quest window. Decision 2026-12-14: list it to reach Quest users
who browse the Store. Written 2026-12-14.

What the repo already does:

- `web/public/manifest.webmanifest`: the web app manifest (name, start URL `/reels`,
  colours, icons). `web/index.html` links it.
- `web/public/icons/`: `icon-192.png`, `icon-512.png` and `icon-512-maskable.png`,
  scaled from `web/public/logo-echo-glass.png` (the 1024 px raster of
  `logo-echo-glass.svg` on `#08090a`). The maskable icon has the mark at 75 %, so
  its corners stay inside the 40 % safe circle.
- `/.well-known/assetlinks.json` (`server/asset_links.py`): served only when
  `SX_ANDROID_PACKAGE_ID` and `SX_ANDROID_CERT_SHA256` are set, else 404.
- Checked on a local build: the Lighthouse 11 PWA category scores 1 (installable,
  maskable icon, theme colour, splash screen). The site has no service worker, and
  the installability audit passed without one.

Everything below needs the owner's Meta account, keystore or production server, so
the owner does it by hand.

## Why a 2D window, not immersive

ECHO is a 2D reels app. Each reel has its own "Enter VR" button that starts a WebXR
session for that reel only. So the Quest app runs as a **2D windowed panel**
(`horizonOSAppMode: "2D"`), the same as ECHO in the Quest Browser today, minus the
URL bar.

The immersive mode is for apps that are one WebXR scene. It opens with no 2D page,
so the app has to call `requestSession` on launch. ECHO would hang on a loading
screen in that mode: it has no scene to enter until the viewer picks a reel. The
app must therefore not add any auto-enter-VR code.

## Order

Steps depend on each other. Do them in this order:

1. Merge the branch to `main` and deploy production. `bubblewrap` reads the live
   manifest and icons from production.
2. Meta developer account, organisation, and the app entry. This gives the App ID.
3. Install the tools.
4. Create the keystore and the TWA project with `bubblewrap init`.
5. Put the keystore's SHA-256 in the production `.env` and restart. Check
   `assetlinks.json`.
6. `bubblewrap build`, then sideload the APK and test on a Quest.
7. Upload to the ALPHA channel with `ovr-platform-util`.
8. Store listing: art, copy, rating, privacy policy.
9. Submit for review.

The host is always production. SIT (`sit.echomultiverse.com`) is behind Cloudflare
Access, so neither `bubblewrap` nor the headset can read its manifest or asset links.

## 1. Production has the manifest

After the branch is on `main` and deployed (`docs/deploy-runbook.md`, "Routine
deploy"):

```bash
curl -sI https://echomultiverse.com/manifest.webmanifest | grep -i content-type   # application/manifest+json
curl -s -o /dev/null -w "%{http_code}\n" https://echomultiverse.com/icons/icon-512-maskable.png   # 200
curl -s -o /dev/null -w "%{http_code}\n" https://echomultiverse.com/.well-known/assetlinks.json   # 404 until step 5
```

## 2. Meta developer account, organisation, app

1. Go to <https://developers.meta.com/horizon/>. Sign in with the Meta account that
   will own ECHO, and register as a developer.
2. Create an **organisation** (name: ECHO). Verify it if the dashboard asks: phone,
   or a payment method. An organisation, not a personal account, owns the app, so
   more people can be added later.
3. As an org admin, sign the **Developer Distribution Agreement** under the
   organisation's legal documents
   (`https://developer.oculus.com/manage/organizations/<ORG_ID>/legal-documents/`).
   Without it the first upload fails with "must first agree to our Developer
   Distribution Agreement".
4. **Create New App** → platform **Meta Horizon Store** (Quest). Name: `ECHO`.
5. Copy two values from the app's **API** tab:
   - **App ID** (numeric): goes into `twa-manifest.json` and the upload command.
   - **App Secret**: for `ovr-platform-util`. Keep it in a password manager, never
     in git or chat.

## 3. Tools (owner's Mac)

```bash
npm i -g @meta-quest/bubblewrap-cli
```

On its first run `bubblewrap` offers to download its own JDK 17 and Android SDK into
`~/.bubblewrap`. Accept both. After that the two tools below are available:

```bash
KT=$(find ~/.bubblewrap/jdk -path '*/bin/keytool' | head -1)
BT=$(ls -d ~/.bubblewrap/android_sdk/build-tools/* | sort -V | tail -1)
```

`ovr-platform-util`, the macOS binary from Meta:

```bash
curl -L -o ovr-platform-util "https://www.oculus.com/download_app/?id=1462426033810370&access_token=OC%7C1462426033810370%7C"
chmod +x ./ovr-platform-util && ./ovr-platform-util version
```

## 4. Keystore and TWA project

**The signing key is permanent.** Every future update of the Store app must be signed
with the same keystore, alias and package id. A lost keystore means a new Store
entry, losing its reviews and installs.

- Keep the TWA project and keystore **outside this repo**, e.g. `~/echo-quest/`.
  Never commit them; the repo must never contain `android.keystore`.
- Back up `android.keystore` and its passwords in two places: the password manager
  and an offline copy, the same way as the secret escrow in `docs/deploy-runbook.md`.
- **Package id: `com.echomultiverse.echo`** (proposed). It is permanent and the
  owner's call; whatever is chosen goes into `SX_ANDROID_PACKAGE_ID` unchanged.

```bash
mkdir -p ~/echo-quest && cd ~/echo-quest
bubblewrap init --manifest=https://echomultiverse.com/manifest.webmanifest --metaquest
```

Answers to the wizard. It pre-fills most of them from the manifest. The prompt
wording below is approximate; the `twa-manifest.json` fields listed after the table
are what count.

| Prompt | Answer |
|---|---|
| Domain | `echomultiverse.com` |
| URL path | `/reels` |
| Application name / Short name | `ECHO` / `ECHO` |
| Application ID (package) | `com.echomultiverse.echo` |
| Starting version code / name | `1` / `1.0.0` |
| Display mode | `standalone` |
| Orientation | `default` (any) |
| Theme / background colour | `#08090a` / `#08090a` |
| Icon URL | `https://echomultiverse.com/icons/icon-512.png` |
| Maskable icon URL | `https://echomultiverse.com/icons/icon-512-maskable.png` |
| Meta Horizon OS app mode | **2D** (not immersive: see above) |
| Meta Horizon App ID | the App ID from step 2 |
| Key store location | `~/echo-quest/android.keystore`, alias `android`, **create new** |

Then open `~/echo-quest/twa-manifest.json` and check these fields:

```json
"packageId": "com.echomultiverse.echo",
"host": "echomultiverse.com",
"startUrl": "/reels",
"isMetaQuest": true,
"horizonOSAppMode": "2D",
"applicationId": "<App ID from step 2>",
"minSdkVersion": 29,
"signingKey": { "path": "/Users/<you>/echo-quest/android.keystore", "alias": "android" }
```

`minSdkVersion` must be at least 29 for the Store. Raise it by hand if `init` wrote
a lower value. After any hand edit, run `bubblewrap update`.

The SHA-256 of the key (colon-hex):

```bash
"$KT" -list -v -keystore ~/echo-quest/android.keystore -alias android | grep -i "SHA256:"
```

## 5. Asset links on production

On the VPS, add both values to `/opt/echo/.env`. `deploy/env.example` documents them.
Use your own package id and the SHA-256 from step 4:

```bash
SX_ANDROID_PACKAGE_ID=com.echomultiverse.echo
SX_ANDROID_CERT_SHA256=AB:CD:...:EF
```

Then restart, which recreates the containers with the new `.env`:

```bash
cd /opt/echo && docker compose --profile tunnel up -d     # add --profile extend-plus when Extend+ is on
```

Never set these on SIT.

Check the file directly, then as Google's Digital Asset Links service sees it:

```bash
curl -s https://echomultiverse.com/.well-known/assetlinks.json
curl -s "https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://echomultiverse.com&relation=delegate_permission/common.handle_all_urls"
```

The first must show the package and the fingerprint. The second must list one
statement for `com.echomultiverse.echo`. If the second fails while the first works,
Cloudflare is challenging the fetch. Check Bot Fight Mode and the WAF rules for
`/.well-known/`.

If the TWA does not launch, asset links did not verify. See the troubleshooting
section below.

## 6. Build and test on a Quest

```bash
cd ~/echo-quest
export BUBBLEWRAP_KEYSTORE_PASSWORD='<store password>' BUBBLEWRAP_KEY_PASSWORD='<key password>'
bubblewrap build
```

This writes `app-release-signed.apk` and `app-release-bundle.aab`. Check the APK
before you upload it:

```bash
"$BT/aapt" dump badging app-release-signed.apk | grep -E "^package:|sdkVersion|targetSdkVersion"
"$BT/apksigner" verify --print-certs app-release-signed.apk | grep -i SHA-256   # same as step 4 (no colons, lower case)
"$BT/aapt" dump permissions app-release-signed.apk                                # nothing beyond what a TWA needs
```

`targetSdkVersion` must be 34 or higher for a 2D panel app, and `sdkVersion`
(the minimum) at least 29. If bubblewrap wrote a lower target, update
`@meta-quest/bubblewrap-cli` and run `bubblewrap update && bubblewrap build` again.

Sideload it with the Quest in developer mode, connected by USB:

```bash
adb install -r app-release-signed.apk
```

On the headset, check each of these:

- ECHO opens from the Library as a window, with no URL bar, on `/reels`.
- A reel plays. Sign-in works. The app shares cookies with the Quest Browser, so a
  session from the browser carries over.
- **Enter VR** on a 3D/VR180 reel starts the WebXR session. Leaving VR returns to
  the window. This flow has not been tested inside the TWA yet.
- Links to other sites (fal.ai, X): a link without `target="_blank"` opens inside
  the app window. Check that each one can get back to ECHO.

## 7. Upload to the ALPHA channel

```bash
./ovr-platform-util upload-quest-build \
  --app-id <App ID> --app-secret '<App Secret>' \
  --apk ~/echo-quest/app-release-signed.apk \
  --channel ALPHA --age-group TEENS_AND_ADULTS \
  --notes "ECHO 1.0.0: 2D web app (TWA) of echomultiverse.com" --disable-progress-bar
```

- Use the `TEENS_AND_ADULTS` age group. ECHO has user posts, comments and direct
  messages, and `MIXED_AGES` brings the under-13 rules. Confirm it against the
  minimum age in the Terms (`/terms`).
- The command prints a Build ID. Add testers to ALPHA in the dashboard and install
  through the Store on a Quest.
- Each new upload needs a higher version code. `bubblewrap update` raises it.
  Rebuild and re-upload only for native changes (name, icon, package, version, app
  mode). Web changes reach the installed app on the next launch, with no new build.

## 8. Store listing

Required art, per the Meta Horizon Store asset specs. The dashboard's upload form
has the final word; check it there.

| Asset | Size | Source |
|---|---|---|
| App icon | 1024 x 1024 PNG, square, no rounded corners | `web/public/logo-echo-glass.png`, as is |
| Hero art (landscape) | 2560 x 1440 | new: mark and wordmark on `#08090a`, text inside the inner 80 % |
| Screenshots (at least 3) | 2560 x 1440 | real captures from the headset: reels feed, a reel in VR, Earth map, a Reel Pack |
| Small landscape (optional) | 1280 x 720 | scaled-down hero art |
| Trailer (recommended) | 30-60 s, 1920 x 1080 or 2560 x 1440, MP4 | a headset capture |

Screenshots must come from the app itself, not mockups: reviewers compare them with
the app. Capture them on the Quest (`adb exec-out screencap -p > shot.png`, or the
headset's own capture), then crop or pad them to 16:9.

Copy comes from `docs/seo-presence.md` section 1, so the Store says what every other
listing says. One change: drop "No app to install" from the Store text, because in
the Store ECHO is an app you install.

- **Name** (30 chars max): `ECHO Multiverse`
- **Short description** (150 chars max):
  `Post and share VR180, 360° and 3D video. Watch on your phone or laptop, or step inside in VR on a Meta Quest.`
- **Long description** (4000 chars max): the long text from `docs/seo-presence.md`
  section 1, without "with no app to install".
- **Category**: Entertainment, or the closest video category the dashboard offers.
- **Comfort rating**: Comfortable. The viewer is seated, with no locomotion.
- **Privacy policy URL**: `https://echomultiverse.com/privacy`
- **Terms URL** (if asked): `https://echomultiverse.com/terms`
- **Support URL**: `https://echomultiverse.com/support`
- **Price**: free.
- **Content rating**: answer the IARC questionnaire. Answer yes to user-generated
  content and user-to-user messaging.

## 9. Submit for review

In the dashboard, open the app's **Submission** tab. Every section must show a green
check. Then **Submit for Review** for the STORE channel: promote the tested ALPHA
build, or upload it with `--channel STORE`.

Notes for the reviewer (paste into the review notes field):

> ECHO is a web app (Trusted Web Activity) for echomultiverse.com and runs as a 2D
> window. Browse reels without an account. Reels marked 3D or VR180 have an
> "Enter VR" button that opens the reel in an immersive WebXR view; leaving VR
> returns to the window. <Permissions: list what `aapt dump permissions` showed in
> step 6, or "none beyond a web app's".>
> Test account: <email> / <password> (to see posting, comments and messages).

Before submitting, create the test account on production and fill in both
`<...>` parts. Check on the headset how a viewer leaves VR (step 6) and describe
that exact action in the note. Review
takes about 1-2 weeks. Answer reviewer questions in the dashboard.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| App hangs on a loading screen | `horizonOSAppMode` is `immersive`. Set `"2D"`, `bubblewrap update && bubblewrap build`, re-upload. |
| App does not launch | Asset links did not verify. Compare `curl https://echomultiverse.com/.well-known/assetlinks.json` with `apksigner verify --print-certs`, and check that the package matches `packageId`. Run the Google check in step 5. |
| App shows a browser URL bar | Usually the app mode: check `horizonOSAppMode` is `"2D"` in `twa-manifest.json` and rebuild. If the mode is right, check asset links as in the row above. |
| `assetlinks.json` is 404 on production | One of `SX_ANDROID_PACKAGE_ID` / `SX_ANDROID_CERT_SHA256` is unset, or the fingerprint is not 32 hex bytes. Fix `.env` and restart. |
| Upload: "must first agree to our Developer Distribution Agreement" | An org admin signs it (step 2.3), then rerun the same command. |
| Upload: version code already used | `bubblewrap update` (raises the version), `bubblewrap build`, upload again. |
| Upload: signature mismatch | Signed with another key. Use the original `~/echo-quest/android.keystore`. |

## Not done here

- No Meta account, app entry, keystore, APK or upload exists yet. The steps above
  are the owner's.
- The installed TWA has not been tested on a headset. That includes Enter VR from
  the 2D window (step 6).
- Store hero art and screenshots do not exist yet.
