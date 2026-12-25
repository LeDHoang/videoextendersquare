# Moderation runbook — invite-only beta

How reports and support requests are handled while the beta is invite-only. The
legal points marked **(confirm with lawyer)** are working assumptions, not advice.

## Who moderates

- Roles live in the database (`users.role`). `SX_MODERATOR_USERS` and `SX_ADMIN_USERS`
  only bootstrap them: sign-up and sign-in raise an account to its env role but never
  lower it. Promote or demote in `/moderation` → USERS → CHANGE ROLE. An account cannot
  go below its env role, so remove it from the env list first.
- Admins are moderators too. Only admins can reinstate accounts, suspend moderators,
  change roles, adjust credits, delete accounts, restore content, purge media, unblock
  tags, set the alert sensitivity and read the audit log.
- For the beta, the operator is the only admin. Add one invited moderator once the
  beta has more than about 50 active users.
- Check the queue at `/moderation` **at least twice a day** (morning and evening),
  and as soon as a support notification email arrives (`SX_SUPPORT_EMAIL`). A `child_safety`,
  `intimate_image` or `illegal` report sends an email with `[ECHO urgent]` in the subject at once.
- An `intimate_image` support request shows REMOVE BY: 48 hours after it arrived, the limit in
  United States law. These requests come first in the support queue, and also from people without an account.

## Response targets

| Severity | Examples | First action | Target |
|---|---|---|---|
| S1 | Child sexual abuse material, credible threat of violence, doxxing, non-consensual intimate images | Remove the content, suspend the account, purge the CDN (§Takedowns) | Within 1 hour of seeing it; check notifications often enough that this is under 24 hours |
| S2 | Harassment, hate, copyright notice, privacy request | Review and act | Within 24 hours |
| S3 | Spam, mild rule breaks, appeals, bugs, account questions | Review and reply | Within 72 hours |

For S1, preserve what you need for a report to the authorities **before** deleting
(the report row and its encrypted evidence stay after removal). Reporting duties
for illegal content differ by country **(confirm with lawyer)**.

## The queue

`/moderation` (also STAFF in the account menu) has these tabs:

- **Overview**: trends, spikes and, for admins, live operations numbers.
- **Reports**: user reports on posts, packs, comments, messages and users.
- **Support**: requests from `/support`. Categories are `appeal`, `copyright`,
  `privacy`, `account`, `bug`, `report_content`, `intimate_image` and `other`.
- **Users**, **Content**, **Tags** and, for admins, **Audit**: see §Staff console.

Before working on a report, press **CLAIM**. Another moderator then gets 409
`REPORT_CLAIMED` on that report until you act, press RELEASE, or 30 minutes pass.
An admin can act over a claim; the override is logged as `forced_claim_of`.

The queue lists `child_safety`, `intimate_image` and `illegal` reports first, then the oldest, 100 at a
time (LOAD MORE for the next page). Filter it by reason and by target type. A report card
shows how many reports the same target has.

Report actions (`PATCH /api/moderation/reports/{id}`):

| Action | Use when | What it does |
|---|---|---|
| `dismiss` | The report is wrong or the content follows the rules | Closes the report; nothing changes |
| `resolve` | Handled outside the app (a reply, a warning) | Closes the report; nothing changes |
| `remove_content` | The post, pack, comment or message breaks the rules | Post: marked deleted and hidden; its media stays in the bucket until an admin purges it (§Takedowns). Pack: marked deleted. Comment or message: hidden (`deleted_at`); a removed message disappears live from the conversation. Not available on user reports. |
| `suspend_user` | Serious or repeated breaks | Suspends the account and signs it out everywhere. Admins cannot be suspended, moderators only by an admin, and nobody can suspend themselves. An unverified account cannot be suspended (409 `ACCOUNT_NOT_ACTIVE`). |
| `reinstate_user` | An appeal succeeds | **Admin only.** Sets a suspended account back to active. Works on the report that led to the suspension, even after it was reviewed; it closes that report if it is still open. Deleted accounts cannot be reinstated (409 `ACCOUNT_DELETED`). |

`remove_content` and `suspend_user` (and REMOVE or SUSPEND in the staff console) also
resolve every other open report on the same target, each with a `report.auto_resolve`
row in its history. A suspension from a post, pack, comment or message report also
closes the open reports on the owner's account. `dismiss` and `resolve` close only the report you act on: another
report on the same target may give a graver reason.

**Who is told.** Each action sends an in-app notice (Support page, NOTICES) and, where
SMTP is set, an email. The texts are in `server/social/notice_texts.py`; your note is
never in them.

- Removal: the author learns what was removed, which rule it broke and how to appeal.
  The rule is the one you pick under RULE BROKEN (on the report card or in the staff
  console). The reporter's reason is never used: reporters often pick a graver reason
  than the content deserves. No pick: the text names the community rules in general.
- Suspension: the account learns it is suspended, which rule, and that the appeal form
  works signed out. Reinstatement and restore send a short notice too.
- Account deletion by an admin: the old address gets one neutral "account closed" email
  (no in-app notice: the account is gone). It does not say why, because admins also
  delete accounts on privacy requests.
- Reporters: every reporter on the target gets the same "we reviewed your report" text,
  whatever the outcome (dismissed, resolved, removed, suspended). It never says what
  happened to the other person, so it cannot leak their account standing.

Each notice records whether its email went out (`email_status`: `sent`, `failed`, or
`off` when SMTP is unset). A failed send is logged as an error.

Every action is logged with the moderator, the action and the note, in the report's
history and in the audit log. Write a note on every action that is not `dismiss`: it
is the record an appeal is judged against.

Removing a post only hides it: its bucket objects stay, and their URLs keep working.
The edge can also serve a cached copy for up to a day. For S1 and copyright cases,
also follow **Takedowns** below.

## Staff console

Direct actions, without a report. Every one asks for a reason (3 to 500 characters),
which goes to the audit log, and each staff account is limited to 120 actions an hour.

| Tab | Who | What |
|---|---|---|
| Users | Moderator | Search by username, email or id. A user page shows status, role, sessions, reports against and by them, posts, support requests and staff history. SUSPEND and SIGN OUT EVERYWHERE (not on staff accounts). |
| Users | Admin | Also REINSTATE, CHANGE ROLE, ADJUST CREDITS and DELETE ACCOUNT, plus the wallet, ledger and purchases with a Stripe link. |
| Content | Moderator | Search posts, Reel Packs and comments by text, id or owner. REMOVE works as `remove_content`. Messages stay reachable only through reports. |
| Content | Admin | RESTORE a removed post, pack or comment, here or from its report. A post comes back published: its kept local media is uploaded to the bucket again (409 `MEDIA_MISSING` if the originals are gone, 503 `MEDIA_STORE_UNAVAILABLE` if the upload fails; nothing changes in either case). A pack returns as a draft. Content its author deleted (DELETED BY AUTHOR), or a comment the creator of the post deleted (DELETED BY POST CREATOR), cannot be restored (`NOT_REMOVED_BY_STAFF`). PURGE MEDIA on a removed post deletes its files and their upload log copies for good (§Takedowns); a purged post cannot be restored (`MEDIA_PURGED`). |
| Tags | Moderator | Search tags. BLOCK hides a tag from posts, packs, search and its own page, and new posts cannot use it; the posts stay up. A tag nobody has used yet can be blocked from the search box. |
| Tags | Admin | UNBLOCK brings the tag back on every post and pack that carried it. |
| Overview | Moderator | Open queues as tiles (click to open them), reports by status and reason, and each metric against the period before, as bars. Admins also see the operations block. |
| Overview | Admin | ALERT SENSITIVITY: one slider for community safety and one for account abuse, five steps from VERY RELAXED (alert limits x2) to VERY STRICT (x0.5). It moves only alert limits (the watchdog, the Overview colours and Flagged accounts); what users may do does not change. The card shows the resulting limits, and moderators see it read-only. |
| Audit | Admin | Every staff action, newest first. Filter by staff username, action or target id. |

Report cards show what was reported the way users see it: the post's media, or the
comment with its post, and VIEW LIVE / OPEN POST links that open the live page in a new
tab. The reporter's note sits beside it. A removed post shows no media and no live link.

Credits:
- ADJUST CREDITS writes an `admin` entry to the ledger. A negative amount removes
  credits and can leave a negative balance.
- Each dialog sends one `request_id`, so a retried submit never applies twice.
- Refund real money in the Stripe dashboard. The webhook then takes the credits back.

DELETE ACCOUNT:
- It runs the same erasure as a user's own account deletion.
- You must type the username to confirm.
- It cannot be undone, and it is refused for admins and for yourself.

## Word filter

Public text with a blocked word is refused before it is saved: username, display name, bio,
website, post title, caption, tags, place, comments, and a pack's title, description, tags and
place. The person sees "This caption has words ECHO does not allow", without the word. Plain
swearing passes. Private messages are not checked. Text saved earlier stays until its owner
changes it, so remove or report old content by hand.

- **Add a term:** put it in `SX_BLOCKED_WORDS` in the server's env file (comma-separated) and
  restart the app, or add it to `server/blocked_words.py` with the next release. The rules are
  at the top of that file: a term matches whole words, `term*` also inside longer names.
- **An innocent text is refused:** add the innocent word or phrase to `ALLOWED` in the same file.
- **What it does not catch:** a word split by one space ("wo rd"), letters replaced by `*`, words
  in pictures, video or sound, and anything not on the list. Reports cover those.

## Message evidence

- A message report stores an encrypted copy of the reported message only (not
  the messages around it), so moderators can read it even if the sender later
  deletes the message or the account. Ask the reporter for screenshots when the
  context matters.
- Messages of a deleted account are hidden from the other participants but kept,
  so reports on them can still be reviewed and acted on.
- Open evidence only for the report you are handling. Do not copy it out of the
  app except for an S1 report to the authorities.
- The evidence is encrypted with `SX_MESSAGE_ENCRYPTION_KEY`. If that key is lost,
  it cannot be read (`docs/deploy-runbook.md` §Secret escrow).

## Support requests

Each request has a status: `open`, `in_progress` or `closed`. Set `in_progress`
when you start and `closed` with a note when you finish. The queue shows 100 at a
time (LOAD MORE for the next page).

**Reply** with the REPLY TO THE REQUESTER box on the request. The reply is emailed to
the address on the request, or to the account's address when a signed-in requester left
the field blank (shown as `(ACCOUNT)`). A signed-in requester also sees it on their
Support page. Replying moves an open request to `in_progress`. Each reply shows whether
its email went out; on `EMAIL FAILED` or `SMTP OFF`, reply from the operator mailbox.
The moderator note stays internal.

- **`report_content`**: when the requester was signed in and the link pointed at a
  post, pack or profile, a report was filed automatically and shows in the Reports
  tab. For a signed-out request, use **File report** on the support request to turn
  the link into a report, then handle it in the Reports tab.
- **`appeal`**: find the report that led to the suspension (Reports tab, filter
  reviewed). An admin who agrees applies `reinstate_user` to that report, then closes
  the appeal. A refused appeal is closed with a short reason. One appeal per
  suspension; a second appeal about the same suspension can be closed with a link
  to the first.
- **`privacy`**: requests to see or delete personal data. Deleting the account in
  Settings covers most cases; point the user there. For anything else, reply within
  30 days **(confirm with lawyer** for the deadline in your jurisdiction**)**.
- **`copyright`**: see below.
- **`bug`**, **`account`**, **`other`**: reply and close.

Support emails carry only the category, ID and subject. The body is only in the app.

## Copyright

A valid notice (the contents are listed in the Terms, section 9) must include:

- the complainant's contact details;
- the copyrighted work;
- the link to the content on ECHO;
- a good-faith statement that the use is not authorised;
- a statement that the notice is accurate and that the sender owns the rights or
  may act for the owner;
- a physical or electronic signature.

Process:

1. Check that the notice is complete. If it is not, reply asking for what is
   missing and leave the content up.
2. Remove the content (`remove_content` on a report, or file one from the support
   request), then purge the CDN (§Takedowns).
3. Tell the uploader what was removed and that they may send a counter-notice to
   the copyright address.
4. A counter-notice is forwarded to the complainant. Restoring content after a
   counter-notice needs a waiting period and a re-upload by the user, because the
   purge deletes the post's media in the bucket **(confirm with lawyer)**.
5. Repeat infringers: suspend an account after its **third** valid notice.
   Record each notice in the report note so the count is visible.

Whether a designated DMCA agent must be registered, and which address the Terms
list for notices, needs a lawyer before the public launch **(confirm with lawyer)**.

## Takedowns

For S1 and copyright removals, follow `docs/deploy-runbook.md` §5: remove in the
app, press PURGE MEDIA on the removed post (Content tab, admin only), purge in
Cloudflare every URL the purge lists, then check that `curl -sI` returns `404` with no
`cf-cache-status: HIT`.

PURGE MEDIA deletes the post's published files, its job results and its staff-only source
copies in the log bucket. **While an S1 report to the authorities needs the source, tick
KEEP THE SOURCE COPY in the dialog**; purge again without it when the case is closed.

Deleting an account (by the person or an admin) deletes all their stored files: published
media, upload logs, direct uploads, job results and avatar. An owner deleting one post only
hides it; its files go when the retention job is on (`SX_DELETED_MEDIA_PURGE_DAYS`), when
the account is deleted, or when you purge the post.

**Evidence is kept.** The files of a post that staff removed, and of a post or owner with an
open report, stay after an account deletion and are never deleted by the retention job.
So close reports when they are done, and press PURGE MEDIA on a removed post once its files
are no longer needed (an appeal, a legal case).

The Overview tab, FILE DELETIONS (admin), lists files that could not be deleted and files
kept as evidence. Failed ones are tried again by themselves. If one keeps failing for a day,
check the bucket token and R2 status; the row names the post, upload or file.

## Drill log

### 2026-10-22 — local staging (`docs/local-staging.md`)

Scope: Postgres, SeaweedFS media origin and Mailpit on the local staging stack. `bob` was
the offender, and `alice` (admin) was both reporter and moderator. The API steps were
scripted (36 checks, all passed, about 1.5 s end to end); the queue was then reviewed
in the browser on `/moderation`. There was no Cloudflare, so CDN purge was not exercised.

| Step | Result |
|---|---|
| Report a post, comment, pack, DM and user | All five in the open queue. A second report on the same user joined the earlier open report (dedupe) |
| Block | `PUT /api/users/bob/block`; bob's next DM got 403 `MESSAGING_BLOCKED` |
| DM evidence | Decrypted in the queue, and still decrypts after the message was removed |
| `remove_content` post | Post API 404; media object 404 on the media origin |
| `remove_content` comment / pack / DM | Comment marked deleted; pack API 404; DM gone from the conversation |
| `suspend_user` | Existing session signed out (`/api/auth/me` returns no user); sign-in refused |
| Signed-out appeal on `/support` | 202; Mailpit got the `[ECHO support] appeal` notification; the request showed in the Support tab, moved to `in_progress` |
| `reinstate_user` on the reviewed user report | Account active; bob signed in again; appeal closed with a note |
| Audit | Five resolved reports, each with its note and review time; `reports.moderator_id` is alice for all five |
| Alerting | The reports from the drill runs fired `ALERT reports_spike` (16 in the last hour) from the in-app watchdog |

Gaps found:

- **Fixed:** a reported pack whose text was one long unbroken string widened `/moderation`
  to about 3,700 px. The report card now wraps it (`.sx-moderation-report` in `global.css`).
- **Fixed:** a suspended account that signs in with the right password saw "Email/username
  or password is incorrect." It was not told it is suspended or that it can appeal on
  `/support`. `POST /api/auth/login` now returns 403 `ACCOUNT_SUSPENDED` after the password
  checks out (a wrong password still gets 401 `INVALID_CREDENTIALS`, so the status is not
  revealed without the password), and the sign-in page links to `/support?category=appeal`.
- **Fixed:** the queue and API did not show which moderator acted (`reports.moderator_id`,
  SQL only). Each report from `/api/moderation/reports` now carries `handled_by` (username),
  and the queue shows `HANDLED BY: @name` on reviewed reports.
- **Fixed later (staff console):** reports had no claim or assignment step, so two moderators
  could open the same report at once; the second action got 409 `REPORT_ALREADY_REVIEWED`.
  Reports now have CLAIM and RELEASE (§The queue).
- **Fixed 2026-12-18:** `reinstate_user` on an already-reviewed report kept the original
  `moderator_id`, so `handled_by` showed who suspended, not which admin reinstated. It now
  records the reinstating admin; the suspension stays in the report's history
  (`tests/test_moderation_outcomes.py`).

### 2026-11-01 — local throwaway backend (kill switch)

Scope: the kill switches from `docs/incident-response.md` §First 15 minutes, on a throwaway
backend (SQLite at `20261101_0020`, credits on, a dummy fal key, so no fal call was made).
`liveadmin` (admin) flipped the switches; a new account held a running free job. The API
steps were scripted (31 checks, all passed); the Kill switches card on `/moderation` was
then checked in the browser.

| Step | Result |
|---|---|
| Queue a free job, then turn `free` off with "cancel running jobs" | 200 with `cancelled: 1`; the job ended `cancelled` |
| New free job, publish, Explore preview | 503 `FREE_USAGE_PAUSED` for all three |
| Paid job while `free` is off | Not blocked by the switch (it reached the new-account daily cap, 429 `DAILY_SPEND_CAP`) |
| `/api/config` | `processing: {free: false, paid: true}` |
| Non-admin flips a switch | 403 |
| Turn `all` off | Upload 503 `PROCESSING_PAUSED` |
| Restart the app | Both switches still off |
| Audit | One `system.kill_switch` row per flip, with the reason |
| Restore both | Upload 200 again |
| Browser | PAUSE asks for a reason and offers to cancel jobs; the card showed PAUSED / RESUME, and RESUME restored it |

Gaps found:

- **Known:** cancelling a running job is cooperative, like a user cancel. The job stops, and
  its queue slot frees, at the worker's next checkpoint, not at once.

### 2026-11-17 — production (`echomultiverse.com`)

Scope: the deployed app on the VPS, real R2 and Cloudflare. `test24` was the offender,
with two image posts and a comment; `echodev` (admin) was both reporter and moderator.
The API steps ran from the browser as echodev; the operator signed in as test24, tried the
suspended sign-in, sent the appeal and ran the Cloudflare purge. Media was checked with
`curl -sI`, with a `?nocache=` query for the origin.

| Step | Result |
|---|---|
| Owner delete of post 1 | Post API 404; its R2 objects still 200 (by design) |
| Report post 2, its comment and test24 | All three in the queue |
| Block | `PUT /api/users/test24/block` 200; post 2 then 404 for echodev only |
| Claim and `remove_content` post 2 and the comment | Both resolved; post API 404; media still 200 at the origin (by design) |
| RESTORE post 2 | Back to `published`; signed-out API 200 |
| PURGE MEDIA on post 1 | `deleted: 16` (every derived name is tried, only 3 existed); origin 404, edge still 200 `HIT` |
| Cloudflare Custom Purge of the listed URLs | Edge 404 `MISS` |
| `jobs/` copy | None: the post's `source` is `upload` (direct image upload, no job) |
| `suspend_user` on the user report | Account suspended, 0 sessions; sign-in refused with "This account is suspended. You can appeal on the Support page." |
| Signed-out appeal on `/support` | 202 after Turnstile; listed in the Support tab; closed with a note |
| Reinstate (admin Users tab) | Account active |
| Admin delete of test24 | Account erased (`deleted_95b0f973765a`, no email); post 2 and the profile 404; post 2 media still 200 until purged |
| PURGE MEDIA on post 2 | `deleted: 16` |
| Audit | Every claim, removal, restore, purge, suspension, reinstatement and support update is in `staff_actions`, by echodev |

Gaps found:

- **Open:** no staff email for the appeal. The app logged `SX_SUPPORT_EMAIL is unset`
  (`docs/to-beta.md` group 1).
- **Open (owner request):** the requester gets no automatic receipt (`docs/to-beta.md`
  group 1). Built on `dev` the same day, not deployed.

Checked later the same day:

| Step | Result |
|---|---|
| `reinstate_user` from a report | echodev reported test22, claimed it and chose `suspend_user` (profile API 404), then `reinstate_user` on the same report (profile API 200). The report is `resolved`, its resolution lists both notes, and the audit has `user.suspend` and `user.reinstate` with the report id. The suspension signed test22 out everywhere. |
| Log-bucket source copy | Both test24 posts still have a trace (`GET /api/admin/upload-logs/<post_id>` 200) and a full-size `files/<trace_id>/source.png` (staff link 206), after PURGE MEDIA and account deletion. The trace keeps the user id and the filename. Left in place; `docs/to-beta.md` group 1. |
| Alert watchdog | Runs every 60 s; quiet today because nothing crossed a limit (0 open reports, 0 open support requests). It did fire on production before: 8 `ALERT db_pool` events reached Sentry (last 2026-11-12). **Gap:** all alert keys share one Sentry issue and the email rule fires only on a new issue, so no alert has emailed anyone since 2026-11-01 (`docs/to-beta.md` group 1). No alert was forced. |
