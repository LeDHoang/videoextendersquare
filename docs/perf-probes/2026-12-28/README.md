# Coordinated abuse and mixed load, 2026-12-28

Run at 01:00 to 01:10 ICT on a local copy of `63e0835d` (the commit on production): one writer, three reader processes and one media worker, started natively on a Mac with the locked Python packages, PostgreSQL 15 and an empty database. Production limit values, bot check off, no R2, no fal key. Many addresses were simulated with `CF-Connecting-IP`. "At once" means that every request was released at the same moment.

The Mac was busy with other programs (load average 9 to 19), so the times below are rough. They are not production numbers. Counts and status codes are exact.

## Limits

Every limit held exactly. Requests over a limit got 429 with a code, never a 5xx.

| Case | Sent | Accepted |
|---|---|---|
| Uploads, new account | 20 | 10 |
| Uploads, 10-day-old account | 40 | 30 |
| Uploads, one account over 40 addresses | 40 | 30 |
| Uploads, 6 accounts behind one address | 150 | 120 |
| Publish, new account | 6 | 2 |
| Publish, 10-day-old account | 9 | 5 |
| Publish, one account over 9 addresses | 9 | 5 |
| Publish, 7 accounts behind one address | 28 | 20 |
| Sign-ups from one address, new browser each time | 12 | 5 |
| Sign-ups from one address with a faked `X-Forwarded-For` | 9 | 5 |
| Sign-ups from one browser over 8 addresses, one sign-up used before | 8 | 2 |
| Wrong passwords, one account from one address | 16 | 10 |
| Wrong passwords, the same account from 80 more addresses | 80 | 40 (50 in all) |
| Wrong passwords, 26 accounts from one address | 26 | 20 |
| Feed, one account over three reader processes | 90 | 60 |
| Video jobs, one account | 8 | 2 |
| Video jobs, 8 accounts, server-wide queue | 22 | 6 |
| Comments, one account | 30 | 20 |
| Follows, one account | 130 | 120 |

- The server-wide queue limit (`SX_MAX_PENDING_JOBS`) answered 429 `QUEUE_FULL` with `Retry-After: 120`. Every accepted job ended after a cancel, and `/api/readyz` stayed 200.
- After 50 sign-in tries from many addresses within 15 minutes, the owner's own right password also gets 429. Sessions that are already open keep working. On production the bot check starts after 5 wrong passwords and runs before this limit, so an attacker must solve about 45 bot checks for each 15 minutes. No change planned.

## Mixed load

38 accounts for 50 s: 8 upload a video, process it, poll, download it and publish it; 10 upload and publish images; 20 open the player and page through the feed.

- 0 server errors and 0 dropped connections.
- 28 of 28 accepted jobs completed. Another account got 404 for every result it tried (34 tries).
- 84 publishes answered 200 and 84 posts were added, each owned by the account that sent it.
- 760 feed pages, no post twice within one paging run.
- Rough times, median / 95th percentile: player page 91 / 370 ms, feed page 62 / 205 ms, publish 303 / 824 ms, video upload 10.7 / 15.4 s.
- Video uploads wait for each other: the server reads one new video at a time, on purpose (`server/upload_work.py`, a 360° conversion holds gigabytes). Alone, a 0.4 MB clip took 1.2 s here; with 8 at once the last one waited 9.4 s.

## Found: shown counts lose updates

Likes, saves, comments and followers keep a count next to the rows. The code reads the count, adds one in Python and writes it back (`set_post_like`, `set_post_save`, `create_post_comment` and `follow_user` in `server/routers/social.py`). Two requests at the same moment read the same number, so one is lost. The rows themselves are right.

| 40 accounts, one action each | Rows | Shown count |
|---|---|---|
| Like, all at once | 40 | 3 |
| Like, 4 at a time | 40 | 10 |
| Save, all at once | 40 | 2 |
| Comment, all at once | 40 | 2 |
| Follow, all at once | 40 | 4 |

The same like sent twice at once (a double tap or a retry) gave a 500 for one of the two, in 20 of 20 tries: `UniqueViolation` on `uq_post_like_user_post`. The like is stored once. `set_post_save` has the same shape; a double save was not tried.

Production was checked read-only on 2026-12-28: no count was wrong on 386 published posts and 132 users.
