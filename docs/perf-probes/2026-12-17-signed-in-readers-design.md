# Design: signed-in reads on the reader processes (2026-12-17)

**Status:** proposal. Nothing has changed in code, the Caddyfile or production.

**Problem.** Signed in, about 4–5 new people a second can start watching. Signed out, about 27 can (`docs/perf-probes/2026-12-17-signed-in/README.md`). Every signed-in request runs on the one writer process, on one CPU core, while the 3 reader processes sit idle. The Caddyfile sends any request with an `echo_session` cookie to the writer, so that people see their own likes, comments and posts at once (`server/read_routes.py`).

**Proposal in one line.** Send signed-in GETs of the existing read routes to the readers. Keep a person on the writer for 15 seconds after they change something that the readers cache.

## What is already true

Checked in code and with a temporary test on a reader process (`SX_ROLE=reader`, the `reader` fixture of `tests/test_read_service.py`):

- **A reader serves a signed-in viewer correctly today.** With Bob's session cookie, `/api/reels`, `/api/reels/player-inline` and `/api/auth/me` answer 200, and Bob's like shows on his post. The requests then ran in the order Bob, anonymous, Cat, Bob. Neither the anonymous request nor Cat's saw Bob's like, and Bob saw it again on the second request.
- **Signed-in responses are never edge-cached.** On a reader, a request with the cookie gets `private, no-store` (`server/edge_cache.py`), and `player-inline` gets `no-store`. The Cloudflare Cache Rule only caches requests without the cookie.
- **Viewer state is read fresh on every request.** `_reel_records_for_viewer` (`server/social/services.py`) queries likes, saves, follows, comment likes and blocks for the viewer on each request, in any process. A person's own like, save or follow therefore shows at once on a reader.
- **Session checks, bans, blocks and takedowns are per-request database reads.** A revoked session, a suspended account, a new block or a removed post applies at once on a reader. `test_a_takedown_made_by_the_writer_applies_on_a_reader_at_once` already covers takedowns.
- **The feed is safe across processes.** Feed pages are materialized in the database and replayed by cursor, so moving between processes cannot repeat or skip a page.
- **The readers already write to the database.** They write recommendation pages and shared rate-limit rows, and `auth/me` refreshes `last_used_at` every 5 minutes. A signed-in request adds nothing new in kind.
- **No reader-only branch assumes an anonymous caller.** `is_reader()` appears in two places in `server/app.py`: one skips the writer's startup tasks, the other adds the route guard.

## What is cached per process, and for how long

Each process keeps the viewer-independent reel data for up to 10 seconds: the post records with their counts, comments, captions and creators, and the media scan (`_REEL_RECORDS_TTL`, `_SCAN_TTL`). The payload and catalog caches live as long as that store. The writer drops its own store the moment one of its commits changes that data. A reader never hears about it, so a reader can be up to 10 seconds behind.

For a signed-in person on a reader, that means:
- **Their own like, save or follow:** shows at once, because it is viewer state. Only the count lags. The player already updates the count in the browser on click and then takes the count the server returns (`ui/assets/reels.html`, the like handler). The lag shows only after a reload within 10 seconds.
- **Their own comment, new post, edit, deletion or profile change:** could be missing for up to 10 seconds. This is what the pin below covers.
- **Other people's new comments and counts:** up to 10 seconds old. Today a signed-in person sees them at once, because the writer is fresh. **This is the one visible change, and it is the owner's call.** Signed-out visitors already see this, and the Cloudflare edge adds up to 30 seconds more for them.

## The pin: stay on the writer for 15 seconds after a write

**Mechanism.**
- **Writer:** after a signed-in request that changes cached reel data, the writer sets a cookie, `echo_fresh=1; Max-Age=15; Path=/; HttpOnly; Secure; SameSite=Lax`. Fifteen seconds is longer than the 10-second cache, so when the pin ends every reader has dropped the old data.
- **Proxy:** Caddy sends any request that carries `echo_fresh` to the writer, as it does for every signed-in request today.
- **Tampering:** a client can drop or forge the cookie, but that only changes its own freshness. The cookie needs no signature.

**Which writes set it.** Set the pin on every non-GET from a signed-in person, except a short list of hot writes that do not change what a reader shows them. Pin by default, exempt by list: a new write route is then fresh by default, and nothing has to remember to opt in.

| Exempt (no pin) | Why |
|---|---|
| `POST /api/events` | engagement events, several per reel; not shown |
| `POST /api/posts/{id}/view` | view count, a quiet column that never drops the cache |
| `PUT/DELETE /api/posts/{id}/like`, `/save` | viewer state is read fresh; the count is updated in the browser |
| `PUT/DELETE /api/users/{name}/follow` | viewer state is read fresh |
| `PUT/DELETE /api/comments/{id}/like` | viewer state is read fresh |
| `POST /api/rewards/reels/claim` | not part of the reel data |
| `POST /api/recommendations/feedback` | read from the database when ranking |
| `POST /api/csp-report`, `/api/messages/*` | not part of the reel data |

These are what the player sends while someone scrolls (`ui/assets/reels.html`). Without the exemptions, a person who scrolls would never leave the writer, and the change would gain nothing. A comment, a post, an upload, a pack edit or a profile edit sets the pin.

**What the pin does not cover.**
- A write on one device and a read on another within 10 seconds, for example a comment posted from a phone and the Quest reloaded at once.
- An admin request with `refresh=true` resets only one process's cache. Caddy keeps those requests on the writer.

## Proxy change

The `@read` matcher in `deploy/Caddyfile` changes from "no session cookie" to "no pin cookie and no refresh":

```
@read {
	method GET
	path /api/reels /api/reels/feed /api/reels/player /api/reels/player-inline /api/reels/tags /api/recommendations/creators /api/auth/me /api/billing/catalog
	not header_regexp Cookie (^|;\s*)echo_fresh=
	not query refresh=true
}
```

The writer stays the fallback upstream, as today. The route list does not change, so `READ_PATHS` and its test stay as they are.

## Capacity

These numbers come from the per-request medians of one signed-in open (`raw/signed.log`, `signed_open` at 1 person).

| Part of a signed-in open | Today | Phase 1 |
|---|---|---|
| On the readers: `player-inline` 106, `/api/reels` 48, `auth/me` 7, catalog 4 | (writer) | 165 ms |
| On the writer: bootstrap ×2 32, wallet 12, config 11, fal-key 9, `/reels` 5, health 3, capabilities 3 | 240 ms in all | 75 ms |

- **Phase 1 writer limit:** 75 ms an open is about 800 opens a minute on one core. That is about **13 new signed-in people a second, against 4–5 today: about 3 times.** Keeping the slowest 5% of opens under 1.5 s, plan for about 11–12 a second.
- **Readers, shared now.** Signed-in and signed-out opens then share the 3 reader cores, so the two groups no longer add up. The readers handle about 157 s of open work a minute: about 1,650 signed-out opens at about 95 ms each. A signed-in open costs them about 165 ms. One budget covers both: about 95 ms × signed-out opens + 165 ms × signed-in opens ≤ 157,000 ms a minute. For example, 500 signed-in opens a minute leave room for about 780 signed-out ones.
- **The first reel for one person alone** should stay about 0.25 s, because the work is the same, only spread out. Not measured yet.

**Phase 2: shrink what stays on the writer.** The 75 ms is mostly calls the open does not need at once:
- the two message bootstraps (32 ms), needed only when the inbox opens;
- the wallet and fal-key calls (21 ms), needed only when the wallet shows.

Deferring them in the SPA leaves about 22 ms an open on the writer. The limit then moves to the readers: about 950 signed-in opens a minute, about 16 a second, with no signed-out traffic. The wallet keeps writing, so it stays on the writer when it does run.

**Infrastructure cost:** none. It uses cores that are idle on the same box.

## Risks and how to check them

| Risk | Check before release |
|---|---|
| A viewer's state leaks to another viewer through a reader cache | A test on a reader: A, then anonymous, then B, then A; each sees only their own state (done above as a temporary test; add it for real) |
| The pin misses a write route that changes cached data | A test that every non-GET route either sets the pin or is on the exempt list, so a new route cannot be missed |
| The hot writes keep scrollers on the writer | A test that each exempt route sets no pin |
| For-you grid pages repeat or skip items across processes | `rank_grid` keeps its order in a per-process cache for 10 minutes, keyed by person, filters and seed. Two processes with different 30-second stats could rank differently between pages. This already happens to signed-out visitors across the 3 readers. Test that two processes give the same order for the same key, or store the order with the cursor. |
| Grid cache memory grows with signed-in people | Check that `_grid_cache` evicts per person, so 3 reader workers × active signed-in people stays bounded |
| Monitoring goes blind | /admin Overview and the alert watchdog count only the writer's requests (`server/metrics.py`). Signed-in reads would disappear from them, as signed-out reads already have. Decide whether readers should report too; this design does not fix it. |
| Database connections | 4 app processes, the media worker and the dispatcher at the default pool of 15 each make about 90, under Postgres's default 100. This change does not add processes. During the signed-in probe, Postgres showed 6–9 idle connections. |

## Rollout

1. **Code, test first:**
   - the pin in the writer, as a middleware with the exempt list;
   - the Caddyfile matcher;
   - the tests above, the isolation test, and an update to the `read_routes.py` notes.
2. **SIT:** deploy, sign in, then check:
   - a comment shows at once after posting;
   - `echo_fresh` appears and expires;
   - the readers' access logs show signed-in requests.
3. **Production:** deploy and restart the proxy, which is what makes a Caddyfile change take effect. Rollback is reverting the Caddyfile and restarting the proxy, which takes seconds.
4. **Measure:** with the owner's go-ahead, re-run the signed-in probe, then run signed-in and signed-out opens together.

## Decisions for the owner

1. **Accept up to 10 seconds of lag for signed-in people?** This covers other people's new comments and counts, and a person's own writes made from another device. Their own likes, saves and follows stay instant.
2. **Phase 2 after phase 1?** It means deferring the message bootstrap and the wallet calls until they are needed.
3. **Readers in monitoring?** Should /admin Overview and the alerts see the readers' requests, as a separate piece of work? **Answered 2026-12-18: yes.** The readers publish their request window to the database and the writer merges it (`docs/deploy-runbook.md`, section 6, Metrics).

## Results (2026-12-17)

Both phases are on production. Probe runs: `docs/perf-probes/2026-12-17-phase1/README.md` and `docs/perf-probes/2026-12-17-phase2/README.md`.

| | Signed-in opens a minute, at most | New signed-in people a second | One person alone, p95 ms |
|---|---|---|---|
| Before | about 270 | 4–5 | 327 |
| Phase 1 (`42d8a6e7`) | about 595 | about 10 | 300 |
| Phase 2 (`5244c38e`) | about 700–770 | about 12 | 248 |

- Phase 1 was estimated at about 800 a minute and got about 595: the writer was still the limit.
- Phase 2 was estimated at about 950 a minute and got about 750. The readers are now the limit, on `player-inline` and the 60-reel list.
- Phase 2 kept the wallet call at once: the header shows the balance on every page. It replaced the inbox pages with `/api/messages/unread-count` (which now returns the event cursor) and loads the fal key only where it shows.
