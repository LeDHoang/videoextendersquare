# Cache Rule for anonymous list responses: production check, 2026-12-14

Spec: `docs/deploy-runbook.md`, Cloudflare section, "Cache Rule for anonymous list responses"; `docs/perf-probes/2026-11-11/bottlenecks.md`, fix 5. Production runs `04f0daf`. All times are ICT (UTC+7). Raw output is in `raw/cache-rule-*`.

## Summary

- **The rule was already live** when this check started, at 22:52:35 on 2026-12-14. Nobody recorded when it was applied, and the dashboard shows no last-modified time. It was **not** applied in this session. The rule as read from the dashboard matches the runbook exactly.
- Every safety check passes:
  - anonymous requests to the four routes are cached for 30 s;
  - requests with the session cookie are never served from the edge;
  - no other `/api/*` route is cached;
  - errors are not stored.
- Gain from colo SIN (Vietnam), warm connection, median TTFB: **about 620 to 700 ms from the origin, about 60 to 100 ms from the edge.**
- Takedown: the owner deleted a post at about 23:29. The edge stopped serving it 7 s after the origin did (check 9).

## The rule as applied

The owner read this from the dashboard (Caching > Cache Rules) through the Claude extension in Brave, between 23:02 and 23:19, changing nothing. There are 3 rules, all on, in this order:

1. **api bypass**: Bypass cache.
   ```
   (http.host in {"echomultiverse.com" "sit.echomultiverse.com"} and starts_with(http.request.uri.path, "/api/") and not starts_with(http.request.uri.path, "/api/reels/map-tiles/")) and not (http.request.uri.path in {"/api/reels" "/api/reels/tags" "/api/reels/locations" "/api/config"} and not http.cookie contains "echo_session=")
   ```
2. **media cache**: `(http.host in {"media.echomultiverse.com" "sit-media.echomultiverse.com"})`. Eligible for cache; Edge TTL "Ignore cache-control header and use this TTL", 1 day. Not changed by this item.
3. **Anonymous list responses**:
   ```
   (http.host eq "echomultiverse.com" and http.request.method in {"GET" "HEAD"} and http.request.uri.path in {"/api/reels" "/api/reels/tags" "/api/reels/locations" "/api/config"} and not http.cookie contains "echo_session=")
   ```
   - Cache eligibility: Eligible for cache.
   - Edge TTL: "Use cache-control header if present, bypass cache if not".
   - Browser TTL: Respect origin TTL.
   - Cache key: default. Every other setting: not set.

The zone Browser Cache TTL (Caching > Configuration) is 4 hours. Rule 3's "Respect origin TTL" overrides it for the four routes: curl sees `max-age=0` unchanged (check 1).

Comparison with the runbook:

| Point | Runbook | Applied |
|---|---|---|
| Exact paths with `in {...}`, not a prefix | yes | yes, in rules 1 and 3 |
| Cookie guard `not http.cookie contains "echo_session="` | in rules 1 and 3 | in rules 1 and 3 |
| Methods | GET, HEAD | GET, HEAD |
| Edge TTL | from cache-control, bypass if absent | same |
| Browser TTL | respect origin | same |
| Cache key | default, query string included | default |

Rule 1 also covers `sit.echomultiverse.com`; rule 3 does not. SIT is behind Cloudflare Access: anonymous requests to the four routes get `302` with `private, no-store` (`raw/cache-rule-sit-ttl.txt`), so nothing on SIT is cached.

## Server side (`04f0daf`)

`server/edge_cache.py` (`EdgeCacheMiddleware`), for `GET` and `HEAD` of exactly the four paths:
- `public, max-age=0, s-maxage=30` only when all of these hold: no `echo_session` cookie, no `refresh` (or `refresh=false`), status 200, and no `Set-Cookie` on the response;
- `private, no-store` otherwise;
- `Vary: Cookie` on both.

What an anonymous response of each route contains:
- **`/api/reels`**: `viewer_id` is `None`, so `_hidden_paths`, `_grid_ranks`, `_pack_slots` and `_build_payload` get no viewer. The handler reads no headers.
- **Tags and locations**: depend only on `q` and `limit`.
- **`/api/config`**: the only viewer-dependent field is `features.extend_plus`, which is the same for every anonymous visitor.
- **`echo_anon`**: this anonymous-actor cookie is read and set only by `/api/reels/feed`, the upload-staging helper and the social routes. It is not used by these four routes or by their dependencies (`HEAVY_READ`, `get_optional_auth`). If one ever set it, the middleware would send `private, no-store`, because it checks the response for `Set-Cookie`.

Auth is the `echo_session` cookie only; there is no bearer-token auth.

None of the middlewares outside this one (security headers, request ID, reader-only) sets a cookie or changes `Cache-Control`.

The runbook rule is correct for this code; no change was needed.

## Checks

Run from a Mac in Vietnam (colo SIN) with curl, 22:52 to 23:24 ICT. Raw output:
- `raw/cache-rule-checks.txt`: 22:54, checks 2, 4, 5 and 7, plus the mixed cookies;
- `raw/cache-rule-checks-2.txt`: 23:23, a re-run of checks 1, 3 and 5 and the `/feed` line, with cookie values masked;
- `raw/cache-rule-sit-ttl.txt`: check 6 and SIT.

The first observation at 22:52 was not saved.

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Anonymous repeat requests to the four routes come from the edge | pass | `/api/reels?…`, `/api/reels/tags`, `/api/reels/locations`, `/api/config`: `MISS` then `HIT`, `cache-control: public, max-age=0, s-maxage=30` passed through unchanged. Query strings are separate keys: `/api/reels/tags?q=gta` went `MISS` then `HIT` on its own. |
| 2 | `HEAD` behaves the same | pass | `EXPIRED` then `HIT` |
| 3 | With the session cookie, never served from the edge | pass | `Cookie: echo_session=x` → `DYNAMIC`, `private, no-store`. Also with the cookie among others: `echo_anon=a; echo_session=x` on `/api/reels/locations`, sent right after a warm `HIT` of that URL, and `other=1; echo_session=x; z=2` on `/api/config`: both `DYNAMIC`. A cookie without `echo_session` (`echo_anon=a`) still gets the anonymous `HIT`, as intended. |
| 4 | Similar and private routes are never cached (each sent twice) | pass | `DYNAMIC` both times: `/api/reels/tags/gta6`, `/api/reels/locations/miami--usa`, `/api/reels/locations/activity`, `/api/config/models` (404), `/api/reels/feed` (also `no-store` + `Set-Cookie: echo_anon`), `/api/feed`, `/api/auth/me`, `/api/messages/conversations` (401). |
| 5 | Errors and forced refresh are not stored | pass | `/api/reels?post=doesnotexist` 404, `/api/reels?feed=following` 401, `/api/reels/tags?refresh=true`, `/api/reels?refresh=true&limit=1`: all `private, no-store`, `BYPASS` on both requests |
| 6 | TTL is 30 s | pass | `/api/reels/locations` every 2 s for 70 s: highest `age` 28, `EXPIRED` (refetch) at 23:19:49, 23:20:21 and 23:20:53, 32 `HIT`s between them |
| 7 | No CORS header in a cached copy | pass | a request with `Origin: http://localhost:5173` got no `Access-Control-Allow-Origin`. Production allows no cross origin, so a cached copy cannot carry one. |
| 8 | Signed-in browser still shows own likes, saves and follows after reload; none after sign-out | not run here | left to the owner or the two-browser session. Check 3 and the server's `private, no-store` cover it at the HTTP level. |
| 9 | A removed post disappears within the TTL | pass | The owner deleted post `359923bf-d76b-4ee6-a144-11049f20626a` while `raw/cache-rule-takedown-poll.sh` polled `/api/reels?post=<id>&limit=1` anonymously about every 3 s. It polled the cached URL and the same URL with a junk parameter (origin). The origin first answered 404 at 23:29:10. The cached URL served the 200 copy (`HIT`, age 23 and 26) until 23:29:17, then 404 `BYPASS` from then on. The edge lagged 7 s; the limit is 30 s. The 404 carries `private, no-store`, so it is not cached. Raw: `raw/cache-rule-takedown.txt`. |

No check showed anything unsafe; the rule stays on.

## Timings

There is no true "before": the rule was already on. The origin path was measured instead on the same URL, with a unique junk query parameter per request (`MISS`, so the edge goes to Oregon). It was compared with the edge path (`HIT`). Curl went direct, not through the sandbox proxy.

Warm connection (one TLS connection per batch, like the 2026-11-11 probe), 20 runs each, 22:58 ICT, all colo SIN, all 200. Script: `raw/cache-rule-timing.sh`; raw: `raw/cache-rule-timings-warm.txt`. Milliseconds TTFB:

| Route | Origin p50 | Origin p90 | Edge p50 | Edge p90 | Saved at p50 |
|---|---|---|---|---|---|
| `/api/healthz` (round trip, never cached) | 272 | 290 | | | |
| `/api/reels?codec=hevc&search=&sort=for_you&refresh=false&limit=24&packs=true` | 691 | 1101 | 62 | 478 | 629 |
| `/api/reels/tags` | 706 | 1141 | 64 | 277 | 642 |
| `/api/reels/locations` | 629 | 834 | 76 | 277 | 553 |
| `/api/config` | 620 | 1109 | 100 | 596 | 520 |

A new connection per request (TLS included), 15 runs each, 22:56 ICT (`raw/cache-rule-timings-cold.txt`): origin p50 913 to 1017 ms, edge p50 250 to 471 ms.

Notes:
- The edge p90 is 277 to 596 ms because about 3 of 20 runs per route were slow. All of them were still `HIT`; the cause was not checked.
- The origin figures are higher than the 2026-11-11 probe from Taiwan (TPE): there, warm p50 was 411 ms for `/api/reels` and 373 ms for tags. The load session's probe was not running: it is scheduled for 04:45 to 05:50 ICT on 2026-12-15. The cause of the gap was not checked.
- The saving per request is the round trip to Oregon (about 270 ms from SIN) plus the server time, larger than the 200 ms the runbook estimated. It applies to anonymous visitors only, and only within 30 s of an earlier request to the same URL at the same colo.

## Rollback

Caching > Cache Rules: switch off **Anonymous list responses**. Rule 1 then sends the four paths to the default behaviour, which does not cache JSON. Purging is not needed: cached copies expire within 30 s.
