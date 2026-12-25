# Account security: age check, Terms notice, email change, signed-in devices

Added 2026-12-25 with migration `20261225_0039`. Code: `server/routers/account_security.py` (email
change, devices), `server/routers/social.py` (sign-up, Terms notice, password change),
`server/routers/account_safety.py` (password reset). Tests: `tests/test_account_security.py`.

## Age check at sign-up

- `POST /api/auth/register` needs `confirm_age: true` (a JSON boolean). Without it: 400
  `AGE_NOT_CONFIRMED`. The time is stored in `users.age_confirmed_at`.
- The phone app asks for the month and year of birth instead and sends those. An age of 13 or more
  counts as the confirmation; a lower one is refused (403 `UNDER_AGE`). Only the age group is stored
  (`users.age_band`, migration `20261225_0041`), never the birth date.
- Registration is the only way to make an account that can sign in. `ensure_demo_user` and
  `scripts/probe_accounts.py` make demo and probe accounts, not people's accounts.
- Accounts made before this check have NULL there. They confirm it in the Terms notice.

## Terms notice

- `GET /api/auth/me` carries `terms_notice`: `null`, or
  `{version, accept_terms, confirm_age}` with what is still missing. `accept_terms` is true when
  `users.terms_version` is NULL or older than `TERMS_VERSION`; `confirm_age` when
  `age_confirmed_at` is NULL.
- The app shows it as a banner at the top of the page (`TermsNotice.jsx`). It cannot be dismissed,
  and it blocks nothing: no route checks it, so reading, the data download and account deletion
  keep working. Full-screen viewers do not show it.
  The phone app shows it as a line over its tab bar, which opens the question on a page of its
  own. Its links to the Terms and the Privacy Policy open the website, because an app that was not
  updated still holds the old text.
- `POST /api/users/me/terms` stores the answer. It names the version that was shown; if the Terms
  changed meanwhile the answer is 409 `TERMS_CHANGED`.
- To publish new Terms: change the text and its date, then `TERMS_VERSION` (an ISO date). Every
  signed-in person then sees the notice.

## Password changed email

Sent after a password change and after a password reset. It goes out after the change is stored, and
a mail failure is only logged.

A password change is limited to 5 tries an hour per account, and wrong passwords count. Someone who
reaches the limit can still use a password reset link.

## Change email

1. Settings asks for the new address and the current password.
2. A link goes to the new address: valid 1 hour, once. The current address is told about the request.
3. The link opens `/confirm-email`, where the person presses a button. Opening the page changes
   nothing, because some mail scanners open every link. No sign-in is needed there.
4. The address changes, and the old address is told.

| Case | What happens |
|---|---|
| The address already has an account | Same answer and same waiting state as a free one. Its owner gets an email (3 a day at most), no link is sent. |
| The address belongs to a sign-up nobody confirmed | It does not hold the address. That sign-up is deleted when the change is confirmed. |
| Second request | Replaces the first; the first link stops working. |
| Cancel, new password, password reset, account deletion | The waiting change is deleted and its link stops working. |
| Other signed-in devices | Stay signed in: the password did not change. |
| Unused password reset links | Stop working when the address changes: they went to the old inbox. |
| Old address after the change | No undo link. Its email points to Support. |

Limits: 5 requests an hour per account (wrong passwords count), 5 an hour per new address, 12
confirmations in 15 minutes per IP address. Only the hash of a link is stored
(`email_change_requests`). A lapsed row is deleted when anyone next asks for a change.

## Signed-in devices

- `GET /api/users/me/sessions` lists live sessions (100 at most): row id, device name, sign-in time,
  last use, and which one is this device. Tokens, their hashes and IP hashes are never returned.
- `DELETE /api/users/me/sessions/{id}` signs out one, `DELETE /api/users/me/sessions` all others.
  The current one is refused (400 `CURRENT_SESSION`): that is Sign out.
- The device name is read from the user agent ("Chrome on Mac", "ECHO app on iPhone"), so it is a
  hint, not proof. Last use is stored at most every 5 minutes.
