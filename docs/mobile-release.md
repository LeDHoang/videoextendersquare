# Phone app: how to release it

The iOS and Android app lives in `mobile/`. This document is for the owner. It says what to decide, what to do by hand and in which
order, what to answer in the store forms (with the code that proves each answer), and what to paste into the listings.

State on 2026-12-24: the app is being built. Nothing has been sent to a store. Section 11 says where a review can fail. Section 12 lists what
nobody has verified yet.
Rules and prices change: open the linked page before you act on a number.

## 1. Decisions

### Decided by the owner (2026-12-24)

- **Launch countries.** The United States is in. Brazil and Australia are out: people under 16 need a parent there or may not join, and a typed age is
  not enough. Section 6, step 8, says where to set this.
- **Age.** Because of the United States, the app asks the stores for the person's age group (Texas now, California from 2027-01-01) and asks for the
  age at sign-up. Under 13 cannot join.
- **Filter.** A word filter on text, nothing on pictures. Section 11 says what a store may answer.
- **Legal pages.** The open values stay open for now.

### Must be closed before you submit

| # | Open point | Why it blocks | Where |
|---|---|---|---|
| 1 | Ten open values on the legal pages: company, address, three email addresses, law, courts, two periods, date | Apple refuses placeholder text (2.1), a missing contact (1.5) and a privacy policy without periods (5.1.1). Google needs the contact too | One file: `web/src/components/legal/LegalKit.jsx`. Values still in `[BRACKETS]` show up marked on the site. Then have a lawyer read both pages |
| 2 | How long the files of a deleted post or account stay | Apple wants the content deleted, not hidden. Today only the entry is hidden, and the file stays public. The code gets a switch that is off until you set a number of days | Server environment. Proposal: 30 days, and the same number on the Privacy page (`mediaPurge`) |
| 3 | How long the staff copy of every upload stays | It holds files people think are gone. `docs/storage-design.md` names a deletion rule on that bucket, nobody has checked it (`docs/to-beta.md:27`) | Cloudflare dashboard. Proposal: 30 days |
| 4 | Rules on sexual and violent content | The community rules do not ban adult nudity, pornography or graphic violence. Both stores refuse an app that allows them | `web/src/pages/RulesPage.jsx` and Terms section 7, in one change |
| 5 | "ECHO is in beta" in the Terms | Apple does not take beta apps (2.2) | `web/src/pages/TermsPage.jsx:42` |
| 6 | Company or person as the publisher | Both stores show the name to everyone. In the EU a trader's address, phone and email are public. A personal Google account must first run a test with 12 people for 14 days | Section 2. Proposal: company |

### Can wait, but not long

- **Who answers reports.** Intimate images shared without consent must be gone within 48 hours of a valid request (United States law). One person cannot promise
  that every week of the year. Name a second one.
- **Crash reports from phones.** Without them you hear about crashes from reviews. With them two form answers change (section 8). Proposal: yes, with
  personal data off.
- **Trademark.** Other companies own marks with "Echo". Ask for a check in the launch countries. Proposal for the name: `ECHO Multiverse` in the stores,
  `ECHO` under the icon.

## 2. Accounts

Use a shared company mailbox and two-factor sign-in for all of them. Start with the first row: it takes the longest.

| Account | Cost | Time | Notes |
|---|---|---|---|
| D-U-N-S number (company only) | free | up to 30 days | Apple and Google both ask for it. Do not pay a reseller |
| [Apple Developer Program](https://developer.apple.com/programs/enroll/) | 99 USD a year | days, longer for a company | Company: legal entity, a website and an email address on your own domain |
| [Google Play Console](https://support.google.com/googleplay/android-developer/answer/6112435) | 25 USD once | days, for identity checks | Company: D-U-N-S number. Person: plus the 12-tester rule |
| Expo (builds and signing) | free: 15 iOS and 15 Android builds a month, then about 1 to 4 USD each ([prices](https://expo.dev/pricing)) | minutes | No Mac is needed |
| Firebase project | free | minutes | Google sends pushes to Android through it. Use only Cloud Messaging. Turn Analytics off |

## 3. Ids and records

Both ids are permanent after the first upload: iOS `com.echomultiverse.app`, Android `com.echomultiverse.app`.
The Quest app keeps its own id, `com.echomultiverse.echo` (`docs/horizon-store.md`).

1. Apple, Certificates, Identifiers & Profiles: register the App ID with Associated Domains and Push Notifications. Add Declared Age
   Range if the app uses the age signal.
2. App Store Connect: create the app record with the name from section 7. Accept the open agreements. Declare your
   [EU trader status](https://developer.apple.com/help/app-store-connect/manage-compliance-information/manage-european-union-digital-services-act-trader-requirements/),
   also if you do not sell in the EU.
3. Play Console: create the app. Category Social.
4. Expo: in `mobile/`, run `npx eas-cli login`, then `npx eas-cli init`. It prints a project id. Add it to `mobile/app.config.ts` as
   `extra: { eas: { projectId: '...' } }`. The id is not a secret.

## 4. Signing, without keys in the repo

The repo is public. No key, certificate or password belongs in it. `mobile/.gitignore` blocks the usual file types.

1. Run `npx eas-cli credentials` and let Expo create and keep the iOS certificate, the profile, the push key and the Android upload key.
2. Download the Android upload key once and keep it in the password manager.
3. Play Console: leave Play App Signing on. Google then holds the real signing key, and a lost upload key can be replaced.
4. Firebase: download `google-services.json` and store it as a file variable on Expo, not in the repo:
   `npx eas-cli env:set --environment production --name GOOGLE_SERVICES_JSON --type file --value ./google-services.json --visibility secret`.
   `mobile/app.config.ts` reads the variable.
5. Firebase, Project settings, Service accounts: create a key for push and add it through `npx eas-cli credentials` (Android, push
   notifications). Then set `SX_PUSH_ENABLED=1` on the server. Until then the app does not ask for notifications.
6. For uploads from the command line, create an App Store Connect API key and a Google service account, and add both through
   `npx eas-cli credentials`.

## 5. Make web links open the app

The phone opens the app for a link only when the site names the app. Two files do that. The server builds both from environment variables.
Set them on production only.

| Variable | Value | Where to find it |
|---|---|---|
| `SX_IOS_APP_ID` | team id, a dot, `com.echomultiverse.app` | Apple, Membership details |
| `SX_MOBILE_ANDROID_PACKAGE_ID` | `com.echomultiverse.app` | |
| `SX_MOBILE_ANDROID_CERT_SHA256` | SHA-256 of the **app signing key**, not the upload key | Play Console, Test and release, App integrity |

`SX_ANDROID_PACKAGE_ID` and `SX_ANDROID_CERT_SHA256` belong to the Quest app: leave them alone.

Check, after the deploy:

```sh
curl -si https://echomultiverse.com/.well-known/apple-app-site-association   # 200, application/json, no redirect
curl -si https://echomultiverse.com/.well-known/assetlinks.json              # both Android packages
adb shell pm get-app-links com.echomultiverse.app                            # "verified"
```

Without the variables both addresses answer 404. Apple reads the file through its own cache, so a fix can take a day to
reach phones. Links that open the app: `/reels`, one reel, `/packs/`, `/profile/`, `/explore`, `/messages`, `/notices` and the sign-in pages. The
home page, the two search landing pages, prices, legal pages and staff pages stay in the browser.

## 6. Build, test, submit

1. Everything on `main` and deployed: the app talks to production. The server must be there before the app: an older one can post the same AI
   version twice when the phone loses the connection while posting.
2. `cd mobile && npx eas-cli build --profile production --platform all`. Expo counts the build numbers. You change only `version` in
   `mobile/app.config.ts`.
3. First Android file: upload it by hand in Play Console, internal testing. Google does not accept the first one from a tool.
   After that, and for iOS always: `npx eas-cli submit --profile production --platform ios --latest` (or `android`).
4. TestFlight: up to 100 internal testers, no review. Up to 10,000 external testers after a review of the first build.
5. Google, personal account only: a closed test with 12 people who stay in for 14 days without a gap, then ask for production access
   (usually up to 7 days).
6. Test on real phones, because nobody has done it: sign-up with the bot check, the email link opening the app, one push, upload of a large
   video on a phone network, look around on an old Android phone, report, block, delete an account.
7. Read the reports on the build. Play Console, App bundle explorer: 16 KB pages, and only the permissions listed in section 8.
   App Store Connect emails about missing purpose strings.
8. Countries. App Store Connect, Pricing and Availability, and Play Console, Production, Countries: choose your countries **without Brazil and
   Australia**. Do not choose "all countries, also new ones". Set the Google test tracks the same way.
9. Fill in the forms (sections 7 to 9), add the review notes, submit.
10. The first version goes to everyone at once. Use the phased release (Apple) and the staged rollout (Google) for every update.

Times to plan with: Apple review one to three days. Google's first review up to a week or more. Add a week for one rejection.

### Review notes

Paste this into both consoles. Put the passwords only in the console fields.

> ECHO is a social app for VR180, 360° and 3D video. Reels, Explore and profiles work without an account.
>
> Test account: see the sign-in fields. A second account is included for testing account deletion.
>
> Where to find things: report and block are in the "..." menu of every reel, comment, profile and message. Blocked accounts and
> "Delete account" are in Me > Settings. Terms, Community Rules, Privacy and Help open without an account.
>
> Moderation: names, captions, comments and tags are checked against a word filter before they are saved. Everything can be reported, and anyone can be blocked.
> Our team acts on reports within 24 hours, and removes the content and the account when the rules are broken.
>
> Age: people under 13 cannot create an account. The app uses the App Store's age range where the law asks for it.
>
> The app sells nothing and unlocks nothing that was bought elsewhere.
>
> "Look around" draws one 180° or 360° video with a 3D view that is part of the app. It uses the motion sensor only after the user turns it on.
> Nothing from the sensor leaves the phone.

Before you submit, make every sentence true. Prepare on production: two accounts with a confirmed email address, three public reels of your own
(180°, 360°, flat), one comment and one conversation between the two accounts. Sign-in must work without a bot check and from any address.

## 7. Store listing

The words come from the site (`web/src/pages/landingText.js`), so the listing and the site say the same. Leave out "beta", prices, other
platforms and other companies' names: Apple's rules 2.2, 2.3.7 and 2.3.10.

| Field | Limit | Text |
|---|---|---|
| App Store name, Google app name | 30 | ECHO Multiverse |
| App Store subtitle | 30 | VR180, 360° and 3D reels |
| Google short description | 80 | Share and watch VR180, 360° and 3D reels. Look around by moving your phone. |
| App Store promotional text | 170 | Step into short VR180, 360° and 3D clips. Drag or move your phone to look around, post your own, and share one link that works everywhere. |
| App Store keywords | 100 | vr180,360 video,3d video,vr video,spatial,sbs,immersive,panorama,short video,creators,headset |
| Category | | Apple: Social Networking, second Photo & Video. Google: Social |
| Support, privacy, deletion addresses | | `/support`, `/privacy`, `/delete-account` on the site |

Description, both stores:

```text
ECHO Multiverse is a social app for VR180, 360° and 3D video. Post your immersive clips and share the link. People watch on a phone or laptop, or step inside your video in a headset's browser.

WATCH
Swipe through a feed of VR180, 360°, 3D and flat reels. On a 180° or 360° reel, press Look around, then drag the view or move your phone.

POST
Pick a video or photo. ECHO reads the 180°, 360° and 3D information in it and sets the right view, and you can change the view before you post. Choose public or private.

ONE LINK THAT WORKS EVERYWHERE
Every public reel has its own page. People open the link in a browser, with no account.

FIND PEOPLE WHO LIKE VR VIDEO
Follow creators, like and comment, and send reels in messages. Put your favourites in a Reel Pack, or browse Explore by tag and place.

STAY SAFE
Report any reel, comment, message or profile, and block anyone. You can delete your account in Settings.

ECHO is for people aged 13 and older.
```

Screenshots: from the real app on a real phone or simulator, not from the web simulation. Use your own videos and made-up accounts. iPhone:
1320 x 2868 pixels for the 6.9-inch size. No iPad set: the app is for phones. Google also wants a 512 x 512 icon and a 1024 x 500 banner.
Google asks you to declare pictures made with AI.

The site says "no app to install" in several places. Still true, but reword it when the app is out.

## 8. Privacy forms

### What the app sends and what the server keeps

Every row is tied to the account when the person is signed in. Nothing is used for ads or tracking, and nothing is sold.
So: "Tracking" is No in Apple's form, and the app must not show the tracking prompt.

| Data | Proof | Apple label | Google Data safety |
|---|---|---|---|
| Email address | `server/social/models.py:39` | Email Address | Email address, required |
| Display name | `server/social/models.py:39` | Name | Name, optional |
| Username, account id | `server/social/models.py:42` | User ID | User IDs, required |
| Photos and videos, with their sound | `server/social/models.py:121`, staff copy `server/upload_log.py:237` | Photos or Videos | Photos, Videos, optional |
| Direct messages | `server/social/models.py:1022` | Emails or Text Messages | Other in-app messages, optional |
| Captions, comments, profile text, packs, typed place, reports | `server/social/models.py:430`, `:793` | Other User Content | Other user-generated content |
| Support requests | `server/social/models.py:844` | Customer Support | Other user-generated content |
| Views, watch time, likes, follows | `server/social/models.py:477`, `:506` | Product Interaction | App interactions |
| Search words, for about a day | `server/routers/reels.py:2045` | Search History | In-app search history |
| Credits held and spent on AI versions | `server/social/models.py` (`CreditAccount`, `CreditLedgerEntry`) | Purchase History | Purchase history |
| Two random ids that stay for one year (viewer, device); push token, kept until sign-out | `server/social/auth.py:349`, `:375`, `server/social/models.py:78`, `server/social/push.py` | Device ID | Device or other IDs |
| Coded IP address, app or browser name per session | `server/social/models.py:75`, `:76` | Other Data | Device or other IDs |
| Age group, and when the person confirmed being 13 or older | `server/social/models.py:69`, `:71` | Other Data | Other info |
| Request path, time, account id in error reports | `server/app.py:94`, `:106` | Other Diagnostic Data | Diagnostics |

Purposes. Views, watch time, likes, follows: App Functionality and Personalization (`server/social/recommendations/`). Device id and coded IP address:
App Functionality, in Google's words "Fraud prevention, security". Everything else: App Functionality.

Google's other questions: encrypted in transit, Yes. People can ask for deletion, Yes, with the `/delete-account` address. Shared with others, No:
hosting, email and error reporting work for us, and posts are public because the person publishes them. Extend sends the chosen photo or video to fal.ai,
which works for us too, after the person agrees in the app. Read fal.ai's terms once more before answering: if it may use the files for itself, the answer is Yes.

### Answers that depend on open work

- **Precise location.** No, once this server version is live. An upload is cleaned (`server/strip_location.py`) before the published file, its small
  copies, renders and the staff copy are made. Three limits: files uploaded before that version still hold their position; a file sent straight to
  storage lies uncleaned in the private bucket until the server fetches it, one day at most; a kind of file the cleaner does not know is kept as it
  is (its first lines list them). The app never asks for the phone's location.
- **Crash data, performance data.** No in version 1. Yes as soon as a crash reporter is in the app.
- **Purchases.** Nothing can be bought in the app, but it shows and spends credits that may have been bought on the site. Hence the line above.
- **Contacts, health, browsing history, audio recordings.** No. The motion sensor is read on the phone and nothing is sent.

### Permissions in the build

| Platform | What | Why |
|---|---|---|
| iOS | Notifications | asked in context, never at launch |
| iOS | Photos, camera, microphone, motion: purpose strings only | The app does not ask for the first three. Libraries in the app mention them, and Apple refuses a build without the texts |
| Android | Internet, network state, vibrate, notifications, start after reboot | The last one comes with the notification library |
| Android, removed | Camera, microphone, storage, physical activity, draw over other apps | Libraries add them. The app uses the system picker |

### What the privacy policy must say in addition

Owner's text, not changed here (`web/src/pages/PrivacyPage.jsx`).

1. The phone app: what it keeps on the device (session, theme, drafts), the motion sensor, the photo picker.
2. Push: the token, and that Apple, Google and Expo deliver the message.
3. The staff copy of every upload, also of uploads that were never posted, and how long it stays (`server/upload_log.py:237`).
4. Device id: the text says "this browser". It is also this app.
5. The age question and the age group from the store.
6. The bot check at sign-up (Cloudflare Turnstile, `server/social/turnstile.py`).
7. Section 7 says deleted files are removed within a period. Nothing removes them today (`server/routers/social.py:1323`, `server/routers/account_safety.py:1118`).
8. Section 4 says only our server talks to OpenStreetMap. The place search on the web calls it from the browser (`web/src/components/ui/LocationField.jsx:35`).
9. Section 2 says files keep their location data. The server now removes it from new uploads: change it when that version is live. Files uploaded before keep it.

## 9. Other questions in the consoles

| Question | Answer |
|---|---|
| Apple age rating, capabilities | User-generated content Yes. Messaging and chat Yes. Social media Yes. Advertising No. Unrestricted web access No, as long as links to other sites open in the system browser |
| Apple age rating, controls | Age assurance Yes and "Social media disabled for users under 13" Yes. Try both on a phone first: a wrong answer here is a reason for rejection. Parental controls No |
| Apple age rating, content | Sexual content, nudity, graphic violence, gambling, drugs: None, only after the rules ban them (section 1). Mild language: Infrequent. Expected result 13+ (South Korea 15+, Vietnam 16+) |
| Apple, "Shared Location" and "Dating" | No and No. A place on a post is typed by hand, it is not the phone's position |
| Apple, encryption | Only the system's own HTTPS: exempt. Already set in `mobile/app.config.ts` |
| Apple, content rights | The app shows content of its users, who confirm in the Terms that they have the rights |
| Google, content rating | Social app. People interact and share content: Yes. Share their physical location: No. Digital purchases: No |
| Google, target age | 13 to 15, 16 to 17, 18 and over. Never under 13 |
| Google, ads, news, health, finance, government | No |
| Google, child safety standards | Address of the public page `/child-safety` and a named contact |
| Google, app access | The same test accounts as in the review notes |

## 10. After the first version

- **Where a release comes from.** Work merges into `dev` as always. A phone release is built from a commit that is on `main` and deployed. Tag it
  `mobile-v1.0.0`. Never build a store version from `dev`: it may need server changes that production does not have.
- **Old versions stay on phones for years.** The server may add fields and routes. It must not remove or rename one that an installed version uses.
  The planned `mobile_min_version` in `GET /api/config` lets the server ask very old versions to update. Use it only when there is no other way.
- **No updates outside the stores in version 1.** Apple allows small fixes that way, not new features. It also adds a second way to break the app. Look at
  it again when store reviews slow you down.
- **Dates to watch.** 2027-02-01: Google blocks updates without 16 KB page support. April 2027: Apple wants the iOS 27 SDK and screenshots for iPhone
  Duo. Every August: Google raises the target API level.
- **Yearly.** Pay Apple's fee. If it lapses, the app leaves the store.

## 11. Where a review can fail

**The filter, most likely.** Apple's rule 1.2 asks for "a method for filtering objectionable material from being posted to the app". A word filter
reads text. This app is mostly video, and nothing checks the pictures. Apple also says that apps must "proactively prevent and remove" intimate images shared
without consent ([news item](https://developer.apple.com/news/?id=vvzx6cul)). Google asks for moderation that fits the kind of content.

- What Apple would write: "Guideline 1.2, Safety, User-Generated Content", with a list of missing precautions: a filter, a way to report, a way to block, action within
  24 hours, terms that do not tolerate abusive content. It is a rejection, not a ban. You fix it and send the app again.
- What Google may do: reject the update, or take the app down after one bad video. A removal counts against the developer account.
- What lowers the risk now: reports answered within 24 hours, report and block on every item, rules that ban sexual content, no such content in the feed on the
  day of the review.
- What to add if it happens, cheapest first: hide a post after three reports, staff approval for the first posts of a new account, an automatic picture check on the still
  images the server already makes.

**Deletion.** If a reviewer deletes the test account and its video still opens, Apple rejects it under 5.1.1(v). Set the period first (section 1).

**"A repackaged website" (4.2).** The screens are native. Only "Look around" uses a web view, and it draws one video. Say so in the review notes.

**Money.** Extend and Extend+ show what a job costs in credits and how many the account has, and spend those (owner's decision, 27 December 2026). The app
must not sell credits, show a price in money, or say or hint that credits are sold elsewhere, in any country. Check the texts of notices and help pages too.
The Terms in the app are the site's Terms without the credit packs, their prices and Stripe (`LEFT_OUT` in `mobile/scripts/build-legal.cjs`). They keep the
rules on refunds and purchases, because those are rights of the person, and the Privacy Policy still names Stripe, because it must list who gets data.
The risk that stays: Apple may still ask for in-app purchase, because credits bought on the site unlock something in the app (3.1.1, 3.1.3(b)). The way
out without a new build is to turn credits off on the server (`SX_CREDITS_ENABLED`): the app then hides both, but so does the site.

**A third party's AI (5.1.2(i)).** Extend sends the photo or video to fal.ai. The app says so beside the button and asks once per account and phone before the
first one, with a link to the Privacy Policy. Extend+ runs our own model on a rented server, so it does not ask. Give the review account enough credits for
one of each, and say in the review notes where they are: Upload, pick a video, "How it is made".

**Outside the stores: intimate images.** The United States law on them applies to the site today, with or without an app. The form is `/support?category=intimate_image`: it works
without an account, and staff see REMOVE BY, 48 hours after the request ([FTC guide](https://www.ftc.gov/business-guidance/resources/complying-take-it-down-act)).

## 12. Not verified

- No build has run on a phone or in a store check. Permissions were read from the generated project and the installed packages, not from a finished build.
- Google's Play Console help pages and all Expo pages could not be opened from the build machine. Those facts come from search results: the 25 USD fee, the 12-tester
  rule, the D-U-N-S time, the free builds, the first upload by hand, account deletion, child safety and content rules.
- From memory, not checked: review times, the limits for keywords, short description and promotional text, the Google picture sizes, that a first release cannot be
  phased, the exact paths inside the consoles.
- The age laws are read from the stores' pages and search results. Have a lawyer check Texas, California and every country you add.
- Whether a word filter is enough for Apple and Google. Only a review can tell. The wording of Apple's message in section 11 is from memory.
- The declared-age entitlement: whether Expo's signing step switches it on by itself. If a build fails on it, switch on Declared Age Range for the App ID by hand.

Sources read: [App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/) (October 16, 2026),
[account deletion](https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion),
[age ratings](https://developer.apple.com/help/app-store-connect/reference/app-information/age-ratings-values-and-definitions),
[age assurance](https://developer.apple.com/support/age-assurance/),
[privacy label definitions](https://developer.apple.com/app-store/app-privacy-details/),
[upcoming requirements](https://developer.apple.com/support/upcoming-requirements/),
[TestFlight](https://developer.apple.com/testflight/),
[target API level](https://developer.android.com/google/play/requirements/target-sdk),
[16 KB pages](https://developer.android.com/guide/practices/page-sizes),
[Play age signals](https://developer.android.com/google/play/age-signals/overview).
Seen in search only: [user content](https://support.google.com/googleplay/android-developer/answer/9876937),
[account deletion](https://support.google.com/googleplay/android-developer/answer/13327111),
[child safety](https://support.google.com/googleplay/android-developer/answer/14747720),
[12 testers](https://support.google.com/googleplay/android-developer/answer/14151465),
[D-U-N-S](https://support.google.com/googleplay/android-developer/answer/13628312),
[Expo plans](https://docs.expo.dev/billing/plans/), [first Android upload](https://docs.expo.dev/submit/android/),
[intimate images, 48 hours](https://www.ftc.gov/business-guidance/resources/complying-take-it-down-act).
