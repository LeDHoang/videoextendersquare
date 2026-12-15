# Serving 1000 times more people: the scale plan, 2026-12-15

This plan answers one question: what does it take for ECHO to serve about 1000 times the people it can serve today? It ranks the levers, records the code wins built on branch `claude/strange-wescoff-752a4e`, and prices the infrastructure steps that code cannot replace.

All times are ICT (UTC+7). Nothing on production, SIT, Cloudflare or any paid service was changed or load-tested for this plan.

## The short answer

- **Code alone does not give 1000x.** The wins built here roughly double the cold-open rate on the same box: from about 600 to about 1,100–1,300 opens a minute. That figure is inferred, not measured on production (see "Capacity after the code wins").
- **The rest has to come from two changes.**
  1. Most of an anonymous open has to be answered by the Cloudflare edge, not by Oregon.
  2. The per-viewer writes have to leave the single writer process.
  Both are code projects (about 1 to 2 weeks each), not purchases.
- **After that, money buys the remainder.** It pays for more app machines, a Postgres of its own with read replicas, a small Redis, and an event-ingest path. For the open and API side, that is roughly $2,000–8,300 a month at 1000x, and more if signed-in viewers cost more than the fresh test account. Most of it is the CPU for signed-in opens, which cost about 3 times an anonymous open.
- **Video delivery is the largest cost at 1000x, and it is not priced here.** 800,000 people watching video at once is terabits per second of delivery. Cloudflare's self-serve plans do not price that; an Enterprise contract does. This needs a sales quote before anyone plans on 1000x viewers.

"1000x" here means two targets:

- **Opens:** about 600,000 cold `/reels` opens a minute (10,000 a second), against the measured ceiling of about 600 a minute. This also covers bursts of 10,000 simultaneous opens, against about 10 today.
- **Viewers:** about 800,000 online viewers, against the current `SX_CAPACITY_ONLINE` of 800.

## 1. Where one cold `/reels` open spends its time

The open is the probe's `player_open`, 20 requests (`docs/perf-probes/2026-12-14/player_probe.py`). Each request was replayed through the full ASGI stack, on Postgres, with the production catalog size (279 posts). The table shows CPU per request, as the lowest of 8 runs.

The laptop ran at a load average of 13 to 400 during the work: 13 sibling sessions were active on it. So wall times are not used here, only CPU time, query counts and bytes.

**Local to production.** Every CPU figure here is the lowest of the runs ("CPU min"). To scale one to production, multiply by 3.5. That ratio comes from `player-inline`: its CPU min is 26.8 ms locally, and on production it saturates `app-read`'s 2 CPUs at 21.5 rps, which is 93 ms of CPU per request (`2026-12-14/README.md`).

| Request (count) | Process today | CPU ms, local | SQL | Bytes | Edge today |
|---|---|---|---|---|---|
| `/reels` shell (1) | writer | 2.0 | 0 | 13 KB on prod | no (per-request CSP nonce) |
| boot calls: `config`, `health`, `messages/capabilities`, `billing/catalog`, `auth/me` (5) | writer | 11.1 (3.7 + 1.8 + 1.6 + 2.1 + 1.9) | 2 | 19 KB | only `config` |
| `/api/reels/player-inline` (1) | `app-read` | 26.8 | 11 | 474 KB | no (per-visitor ranked page) |
| `/api/reels` first page (1) | `app-read` | 7.6 | 2 | 81 KB | yes, 30 s |
| player scripts (12) | writer | 31.0 | 0 | 2.6 MB | **no: the `/api/*` bypass rule catches them** |
| **Total** (20) | | **78.6** | 15 | | |

Source: `2026-12-15/raw/ab-base-r2.txt`.

- **The writes per open:** one `player-inline` writes 15 rows: 12 `recommendation_impressions`, 1 session, 1 request and 1 `rate_limit_events` row. That is about 23 KB of WAL (`raw/inline.txt`). The 12-14 production run matches it: about 39,000 opens wrote about 444,000 impression rows and about 1 GB of WAL, roughly 26 KB per open.
- **What reaches the origin on production today:** 18 of the 20 requests, all except `/api/reels` and `/api/config`. That is 67 ms of CPU locally, about 235 ms on production. Of that, 60% is on the one writer process. This matches the 12-14 finding that the writer is the open limit.
- **Inside `player-inline`:** the recommendation step (`_recommendation_feed_data` → `get_reel_page` → `_materialize_reel_page`) is about 85% of the handler's CPU (cProfile, 20 calls). The template and JSON work is the other 15%.

### A signed-in open

A returning signed-in viewer makes 12 requests to the origin. The scripts are not counted: after W1 they come from the edge or the browser cache. The extra calls are the wallet, the fal key and two message bootstraps (`raw/signed-in.txt`).

- **CPU:** 85.5 ms locally, about 300 ms on production. That is about 3 times an anonymous open after this branch.
- **SQL:** 58 queries. `player-inline` alone is 34.6 ms and 25 queries.
- **A floor, not a typical figure:** the account was fresh, with no likes, follows or watch history. A real viewer's open may cost more.
- **Where it runs:** every request carries the session cookie, so the proxy sends all 12 to the writer. None can be edge-cached.

### What a watching viewer costs (steady state)

These requests scale with the people online, not with opens. All of them go to the single writer process.

| Request | Rate per viewer | CPU ms, local | Writes |
|---|---|---|---|
| `GET /api/health` (`HealthContext.jsx`, every open tab, signed in or not) | 7.5 a minute (every 8 s) | 1.8 | none |
| `POST /api/events` impression, skip or complete (`reels.html`) | about 2 per reel watched | 4.7–4.8 | 1 row, about 2 KB WAL |
| `POST /api/posts/{id}/view` (on a completed reel) | up to 1 per reel | 5.1 | 1 row and a counter update |

Source: `raw/events.txt` and the client code.

- **Two inferences from these figures.** Neither was measured on production.
  - At one reel every 20 s, a viewer sends about 7.5 writes a minute. At about 17 ms each on production (4.9 × 3.5), the writer's one core absorbs about 57 writes a second. That is only about 450 watching viewers, under the 800 in `SX_CAPACITY_ONLINE`.
  - The health poll was about half of a watching viewer's requests.
- **Next check:** measure the writer's event ceiling with `loopback.py`, in the owner's next load window.

## 2. What was built (this branch)

Every change has tests, written first. The full suites pass (see "Verification").

| # | Change | Files | What it removes |
|---|---|---|---|
| W1 | **The player scripts move out of `/api/`.** They are now linked as `/player-assets/<file>?v=<hash>`. Cloudflare caches `.js` outside the `/api/*` bypass rule by default, as it already does for `/assets/index-*.js` (the 12-14 edge probe shows `MISS`, so the file was stored). The old `/api/reels/player-script/` route stays: the QR scan loads `jsqr.min.js` from it, and pages built before the deploy still use it. | `server/routers/reels.py`, `server/app.py`, `web/vite.config.js` | 12 of the 20 requests in an open, and 31 of the writer's 40 ms. Only the first visitor at each Cloudflare colo, for each script version, reaches Oregon. **No owner action is needed.** |
| W2 | **The health poll drops from every 8 s to once a minute, and pauses while the tab is hidden.** It polls again when a hidden tab is shown, if a minute has passed. The server rebuilds the snapshot only every 60 s anyway. | `web/src/hooks/HealthContext.jsx` | About 87% of health polls from visible tabs, and all of them from hidden tabs: from 7.5 to at most 1 a minute per tab. |
| W3a | **`/api/messages/capabilities` is fetched only when signed in.** Only signed-in users can message. | `web/src/hooks/MessagingContext.jsx` | 1 request from every anonymous open. |
| W3b | **Two anonymous boot calls go to `app-read`, not the writer:** `/api/auth/me` and `/api/billing/catalog`, on the cookie-less reader routes. `/api/health` stays on the writer, because the readers do not run the ffmpeg probes. | `server/read_routes.py`, `deploy/Caddyfile` | 2 of the writer's requests in an anonymous open. |
| W3c | **Three boot calls answer anonymous visitors with `public, max-age=0, s-maxage=30`:** `auth/me` (`{"user": null}`), `billing/catalog` and `health`. Any `echo_session` cookie, valid or not, still gets `private, no-store`. This takes effect only once the owner adds the three paths to the Cache Rule (see section 5). | `server/edge_cache.py` | With the rule: the 3 boot calls and the health poll leave the origin for anonymous visitors. |

### Per open at the origin, before and after

These figures are local CPU at the origin for one first-time anonymous open, assuming the colo's edge already holds the cacheable responses. The production estimate is local × 3.5.

| Deployment | Requests to the origin | Writer CPU | `app-read` CPU | Total CPU (production estimate) |
|---|---|---|---|---|
| Today (`708c68f9`) | 18 | 40.4 ms | 26.8 ms | 67.2 ms (235 ms) |
| This branch | 5 | 3.8 ms (−91%) | 30.8 ms | 34.6 ms (121 ms), −49% |
| This branch + Cache Rule edit | 2 | 2.0 ms | 26.8 ms | 28.8 ms (101 ms), −57% |

Each request costs the same CPU on both trees. The interleaved runs give 78.6 ms against 75.4 ms for the whole open (`raw/ab-*-r2.txt`). The gain comes from where each request is served, not from a cheaper request. Bytes from Oregon per anonymous open fall from about 3.2 MB to about 0.5 MB: the 474 KB `player-inline` is what is left.

### Capacity after the code wins (inferred)

**Today.** The writer holds the open rate at about 600 a minute (12-14 README, cause 1).

**This branch.**
- The writer does about 10 times less work per open, so `app-read` becomes the limit.
- Each open costs `app-read` 1.15 times one `player-inline` request (30.8 / 26.8 ms).
- `player-inline` alone saturates `app-read` at 21.5 rps. That gives about 18.7 opens a second, about **1,100 opens a minute (1.9x)**.

**With the Cache Rule edit.** About **1,300 a minute (2.1x)**.

**The 1.5 s burst limit.** At 10 simultaneous players the open p95 was 1.3 s. That time was mostly 18 serial requests queued on one writer. A burst of about 20 at 1.5 s is plausible, but it is not measured.

**Signed-in opens are not helped much.** They still run on the writer (section 1), at about 300 ms each on production.

**Not done.** No local concurrency run was done. The laptop's load average never fell below about 13, against 8 cores. Confirm these numbers with `2026-12-14/run-probe.sh` in the owner's next load window.

## 3. Ranked levers

The levers are ranked by capacity gained for the effort and risk, for the 1000x target.

| Rank | Lever | Gain | Effort | Owner's call | Status |
|---|---|---|---|---|---|
| 1 | Player scripts off `/api/` (W1) | writer −78% per open | done | no | **built** |
| 2 | Health poll 8 s → 60 s, paused while hidden (W2) | 7.5× fewer steady-state writer requests per viewer | done | no | **built** |
| 3 | Anonymous boot calls: skipped (W3a) or on readers (W3b) | writer −3 requests per open | done | no | **built** |
| 4 | Cache Rule: add the 3 boot paths (W3c) | origin requests per anonymous open 5 → 2; health polls of anonymous viewers leave the origin | 10 min in the dashboard | **yes** | headers built; rule not applied |
| 5 | **Anonymous first page from the edge** (design below) | an anonymous open costs the origin ≈ 2 ms instead of ≈ 29 ms locally (about 15x), and writes 0 rows instead of 15 | 1–2 weeks | yes: delivery of a visitor's first 12 reels | design only |
| 6 | **Event ingest off the writer** (design below) | per-viewer writes stop sharing the writer's one core | 1–2 weeks | yes, if it uses Workers or Queues | design only |
| 7 | Split `player-inline` into a cached template and a small feed response | −15% CPU and −440 KB per open | 3–5 days | no | not built: the SPA, `ReelsPlayer.jsx` and the player init script all change, and 13 sibling sessions are editing `ui/assets` |
| 8 | Signed-in reads on readers (shared cache invalidation through Redis pub/sub) | signed-in opens (≈ 300 ms each) leave the writer; needed before the app tier can grow past one writer | 1 week | no | design only |
| 9 | Slimmer writes per page: impressions as one row (JSONB) instead of 12 rows plus a session and a request; rate limits in Redis | WAL per signed-in open ≈ 23 KB → ≈ 3 KB | 1 week | no | design only |
| 10 | Rebalance the one box: `app-read` at 3 processes | +50% opens | config | **yes** | not changed. Only worth it after W1, when the writer is idle during opens |
| 11 | Edge-cache the HTML shell (CSP hashes in place of the per-request nonce) | the last origin request of an anonymous open | 2–3 days | **yes, a security decision** | proposal only |
| 12 | Postgres tuning (`shared_buffers` is the 128 MB default on a 7.7 GB box) | no open gain today: Postgres sat at 10–16% CPU on 12-14 | config | yes | not changed |

### Rank 5: the anonymous first page from the edge

**Why it is needed.** Every anonymous open today runs the ranker and writes 15 rows. At 10,000 opens a second that is 150,000 rows a second and about 230 MB a second of WAL. No Postgres, and no number of replicas, absorbs that: replicas copy writes, they do not share them.

**What the ranker does today.** Ten first-time anonymous visitors, with no cookies, asked `/api/reels/feed` for the first 12 reels. All ten got the same 12 reels in the same order (`raw/cold-pages.txt`; local catalog, one moment). `/api/reels/feed` uses the same `_recommendation_feed_data` as `player-inline`. So today each cold visitor gets the same page, built and recorded separately.

**The design:**
- Serve that page as a cacheable `GET /api/reels/first-page?…`, the same for everyone for 30 s per colo, with no session row.
  - Its cursor names a shared "cold-start" session.
  - The client asks the origin for a personal session only when it pages past the first 12 reels: `/api/reels/feed` with the reels it has already shown. Most anonymous opens never reach that.
- Impressions of the shared page are not written at open time. The client reports what was actually seen, through the event path (rank 6). That is more accurate than "delivered".
- **What the owner decides:** the page can be up to 30 s old, and impressions of it are counted from the event path, not at delivery. The order itself does not change: it is already shared.
- **The result:** an anonymous open reaches Oregon only for the shell (2 ms) and writes nothing. With rank 11 it reaches Oregon not at all.

### Rank 6: event ingest off the writer

**Why it is needed.** At 800,000 viewers, at 7.5 events a minute each, events arrive at 100,000 a second. At today's cost of about 17 ms of production CPU per event, that is about 1,700 cores. So the events must change shape, not just move.

**The design:**
1. **Batch in the client.** Send one request per 60 s, and on `pagehide` with `sendBeacon`, with all events since the last send. This is the player's code in `ui/assets/reels.html`, so it waits until the sibling VR sessions are merged.
2. **A separate ingest path.** Either:
   - a small ingest process of its own (any language), which validates, rate-limits in Redis, and bulk-loads with `COPY` every second; or
   - a Cloudflare Worker that writes to a Queue, with one consumer doing the `COPY`.
3. **Aggregate, then sample.** The ranker reads daily per-post counters (`post_recommendation_daily_stats`). Keep exact counters (increment in Redis, flush every minute). Keep raw anonymous events at a sampled rate, for example 10%. Signed-in events stay raw, because they feed personal ranking.

**The size at 1000x, after batching:** 800,000 / 60 ≈ 13,000 requests a second, carrying 100,000 events. Two ways to carry it:
- Workers: about 35 billion requests a month, about $10,000 a month at $0.30 per million.
- A self-run ingest process: on Go or Rust, 13,000 small POSTs a second fits on a few cores, about $30–60 a month of VPS. This is an estimate, not measured here.

The second way is much cheaper. Its cost is one more service to run.

## 4. The scale-out plan: what money buys

Each step lists the capacity it buys, from the figures above, and its monthly cost. The steps assume ranks 1–6 are done. Without rank 5, every anonymous open still costs about 101 ms of production CPU, so 10,000 opens a second would need about 1,000 cores. That is not a sensible spend.

Prices were looked up on 2026-12-15, mostly through third-party price trackers, because OVHcloud's own US pages did not load cleanly. Treat them as list prices to confirm before ordering.

| Step | What | Buys | Monthly cost |
|---|---|---|---|
| 0 | This branch + the Cache Rule edit (rank 4) | about 1,300 opens a minute (2.1x); health polls 7.5× lower | $0 |
| 1 | Rank 5 (anonymous first page from the edge) + rank 11 (cached shell) | anonymous opens no longer limited by the origin; Cloudflare carries them. Signed-in opens stay on the writer | $0. Cloudflare Pro is optional, $25 a month billed monthly or $20 billed yearly, for the WAF and better analytics |
| 2 | Rank 6 (event ingest) on its own small VPS, plus Redis on the same box | per-viewer writes leave the writer; the writer's core is back for signed-in work | VPS-1 to VPS-2: about $5–10 |
| 3 | **Postgres on its own machine.** For example OVHcloud Advance-1 (6 cores, 32 GB) self-run, or DigitalOcean managed 4 vCPU / 16 GB (Advanced edition) | 1.5 CPUs and 2 GB on the app box become 4 vCPUs for the app; Postgres gets real `shared_buffers` and dedicated disks | Advance-1 about $204 (plus a one-time setup fee of the same amount); managed about $283 |
| 4 | **A Postgres read replica,** and PgBouncer in front of both | the readers' queries leave the primary, and each app process stops holding up to 15 connections | Advance-1 about $204 more; managed about $283 more |
| 5 | **More `app-read` machines** (rank 8 first, so signed-in reads can go there too). See "Spreading requests over machines" below | about 10 `player-inline` a second per vCPU (93 ms each); a signed-in open ≈ 300 ms | per 1,000 signed-in opens a minute: about 5 vCPU. VPS-3 (6 vCPU) is about $14.50 |
| 6 | Media workers on machines of their own | encodes scale with uploads, not viewers; the queue already exists (`media_worker.py`) | VPS-3 about $14.50 each, or GPU when needed |

### Spreading requests over machines

Running `cloudflared` with the same tunnel on several machines does **not** spread the load. Cloudflare's docs describe such replicas as failover: traffic is not steered across them ([tunnel availability](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/)). Two designs work:

- **Recommended: one front machine.** It runs `cloudflared` and Caddy. Caddy's `@read` upstream lists every `app-read` machine over a private network. Every other request still goes to the one writer, as it does today. Caddy is cheap at this rate, but the front machine is a single point of failure: add a `cloudflared` replica on a second front machine for failover.
- **Alternative: one tunnel per machine behind Cloudflare Load Balancing.** It gives health checks across machines. It is a paid add-on whose price was not checked. The writer's routes would still need their own hostname or path routing.

### The bill at 1000x, open and API side

Assume 10% of the 600,000 opens a minute are signed in: 1,000 a second.

| Item | Size | Monthly cost |
|---|---|---|
| Signed-in opens | 1,000/s × 300 ms ≈ 300 vCPU, with 50% headroom ≈ 450 vCPU: about 75 VPS-3 at $14.50 ≈ $1,100, or 29 Advance-2 (16 threads) at $255 ≈ $7,400 for dedicated cores | **$1,100–7,400, a floor** (fresh-account cost) |
| Postgres | primary + 2 replicas on Advance-2 (8 cores, 64 GB). Signed-in opens alone are about 58,000 queries a second, so this is a floor | **≈ $765 or more** |
| Ingest + Redis | 2–3 small VPS | **≈ $30–60** |
| Front machine(s) | 1–2 VPS-3 | **≈ $15–30** |
| Cloudflare | Pro on the main zone | **$25** |
| **Total** | | **≈ $2,000–8,300 a month** |

- **Shared vCPUs are a risk.** Cheap VPS vCPUs are shared, so steal time can eat the low end. The 12-14 run did not sample steal time. Measure it on one VPS-3 before buying 75.
- **Rank 9 and a lighter signed-in open would lower the largest line.** The signed-in `player-inline` is 25 queries; nobody has profiled it yet.
- **The writer stays one process.** It holds jobs, uploads and SSE in memory (`2026-11-11/bottlenecks.md`, section 2). With ranks 6 and 8 done, it serves only writes by signed-in users and job traffic, which scale with creators, not viewers.

### Not in the bill: video delivery

- **What 800,000 viewers need.** At a few Mbit/s each, 800,000 concurrent viewers is terabits per second.
- **What is free.** R2 egress is free, and edge cache hits do not touch R2.
- **What is not covered.** No self-serve Cloudflare plan is meant to carry that volume.
- **What to do first.** Ask Cloudflare sales for an Enterprise quote before planning on 1000x viewers. Until then, the opens figure is the one that code and the steps above can actually reach.

## 5. The order to do it in

1. **Merge this branch, then deploy it, then restart the proxy.**
   - `deploy/deploy.sh` runs `docker compose up -d`. That replaces `app` and `app-read`, but it does not recreate `proxy` when only `deploy/Caddyfile` changed: the file is a bind mount and Caddy runs with `admin off`.
   - After the deploy has finished, run `docker compose restart proxy`. Until then W3b does nothing; everything else works.
   - Do not restart the proxy before the new `app-read` is up. An old reader answers the new paths with 404 `NOT_ON_READER`, and `lb_policy first` does not fall back to the writer on a 404. The runbook now says this ("Deploying a Caddyfile change").
   - Then check that a player script returns `cf-cache-status: HIT` on the second request:
     ```bash
     curl -s -o /dev/null -D - "https://echomultiverse.com$(curl -s 'https://echomultiverse.com/api/reels/player-inline' | grep -o '/player-assets/three.min.js?v=[0-9a-f]*')" | grep -i cf-cache-status
     ```
     Run it twice: expect `MISS` (or `EXPIRED`), then `HIT`.
2. **Owner: edit the Cache Rule (rank 4).** In `docs/deploy-runbook.md`, "Cache Rule for anonymous list responses", widen the path set in both expressions, rule 1's exclusion and the "Anonymous list responses" rule, to:
   ```
   {"/api/reels" "/api/reels/tags" "/api/reels/locations" "/api/config" "/api/auth/me" "/api/billing/catalog" "/api/health"}
   ```
   - Keep the `not http.cookie contains "echo_session="` guard exactly as it is. It is the only thing that keeps a signed-in `auth/me` out of the shared cache. The app also marks every cookie-carrying response `private, no-store` (`tests/test_edge_cache.py::test_any_session_cookie_counts_as_signed_in` covers all 7 paths).
   - Verify with the runbook's `curl` steps on `/api/auth/me`: `HIT` without the cookie, `DYNAMIC` and `private, no-store` with it.
   - The runbook carries this expression, marked "Pending, not applied".
3. **Re-run the 12-14 load probe** in a quiet window. This confirms section 2's 1.9–2.1x, and measures the writer's event ceiling (section 1).
   - `player_probe.py` now finds the scripts under both `/player-assets/` and the old path.
   - Its `player_open` still asks `/api/messages/capabilities`, which the new SPA no longer sends when anonymous. That costs one extra writer request per probe open, so the probe slightly understates the gain.
4. **Build rank 5 (anonymous first page), then rank 6 (event ingest).** Rank 6's client side waits for the VR sessions' `reels.html` work to merge.
5. **Rank 8, then rank 9.** They are needed before app machines can be added.
6. **Infrastructure steps 3 → 4 → 5,** as signed-in traffic grows. Step 5 is the only one that grows with users. Steps 3 and 4 are one-time moves.
7. **Get a video-delivery quote** before promising anything near 1000x viewers.

## 6. Verification

- **Python:** `PYTHON_DOTENV_DISABLED=1 .venv/bin/python -m pytest -q -n auto tests`. The result is in the commit message.
- **New Python tests:**
  - `tests/test_player_assets.py`: the scripts are linked outside `/api/`; each is public and immutable with or without a session; a stale or missing version revalidates; only listed files are served (traversal is a 404); the old URLs still work.
  - `tests/test_edge_cache.py`: the three boot paths run through every existing check (anonymous is public, any session cookie is private, the anonymous body does not vary by headers or other cookies); a signed-in `auth/me` is private; `health?refresh=true` is private.
  - `tests/test_read_service.py`: the reader serves `auth/me` and `billing/catalog`, and still refuses `/api/health`.
- **Web:** `cd web && npm test -- --run`. New tests:
  - `HealthContext.test.jsx`: the 60 s poll, the pause while hidden, and the catch-up.
  - `MessagingContext.test.jsx`: capabilities are fetched only when signed in.
- **The built SPA:** the A/B runs mounted `server/static`, and `/player-assets/*` still answered with the scripts (`public, max-age=31536000, immutable`, real sizes), not the SPA's `index.html`.
- **Live smoke (local, not production):** the branch's backend on a migrated copy of the dev database, with the Vite dev server, in a browser. An anonymous `/reels` load fetched all 12 scripts from `/player-assets/` with 200, played a reel, posted its events and view, and made no `messages/capabilities` call. No console errors on that load.

## 7. Measured, inferred, not checked

**Measured (local, Postgres 14, 279 posts, laptop under heavy load)**
- CPU, SQL and bytes for each of the 20 requests of an open, interleaved between `708c68f9` and the branch (`raw/ab-*-r2.txt`). Round 1 overlapped the web test run and is kept but not used.
- A signed-in open by a fresh account with no history: 12 requests, CPU, SQL and bytes (`raw/signed-in.txt`).
- Rows and WAL per `player-inline` (`raw/inline.txt`); CPU and rows per event (`raw/events.txt`); the share of the recommendation step in `player-inline` (cProfile).
- Ten cold anonymous visitors get the same first page in the same order (`raw/cold-pages.txt`).
- The live smoke in section 6.

**Inferred**
- Every production figure: local CPU min × 3.5, calibrated on `player-inline`.
- The 1.9–2.1x open rate, the writer's event ceiling of about 450 viewers, the burst estimate, and the machine counts in section 4.
- That Cloudflare will store `/player-assets/*.js`. The evidence is the same default behaviour seen for `/assets/*.js` on 12-14. Confirm with the `curl` in section 5.

**Not checked**
- Any production or SIT load: not allowed. SIT shares the production VPS.
- A local concurrency run: the laptop's load average stayed at 13 or more on 8 cores.
- Signed-in open cost on production, Postgres load at 1000x, steal time on cheap VPS plans, the Cloudflare Load Balancing price, and the video-delivery cost at scale.

## Files

- `2026-12-15/open_profile.py`: replays one open and prints CPU, SQL, bytes and writes per request. It can also replay as a signed-in viewer, or compare cold first pages. Its usage is at the top of the file.
- `2026-12-15/ab.sh`: the interleaved base/branch runs.
- `2026-12-15/raw/`: the outputs quoted above.

## Price sources (looked up 2026-12-15)

- OVHcloud VPS, US: [stackrates.ai](https://stackrates.ai/hosting/ovhcloud/), [valebyte.com](https://valebyte.com/en/providers/ovh/). VPS-2 about $10, VPS-3 about $14.50, VPS-4 about $27.50. The specs differ between the trackers; check the configurator.
- OVHcloud bare metal, US: [us.ovhcloud.com regions](https://us.ovhcloud.com/bare-metal/regions-availability/), [us.ovhcloud.com Advance](https://us.ovhcloud.com/bare-metal/advance/). Advance-1 2026 about $204, Advance-2 2026 about $255, each with a setup fee of the same amount.
- DigitalOcean managed Postgres: [dev.to comparison, Nov 2026](https://dev.to/alanslui/what-1-gb-and-16-gb-of-managed-postgres-really-cost-notes-from-11-providers-5a12), [infratally](https://infratally.com/articles/digitalocean-managed-postgresql-pricing-2026-billing-model/). 4 vCPU / 16 GB at about $283 (Advanced edition); a read replica is billed like the primary.
- Cloudflare plans: [cloudflare.com/plans](https://developers.cloudflare.com/plans/). Pro is $25 a month billed monthly, $20 billed yearly.
- Cloudflare Workers: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/). $5 a month minimum, then $0.30 per million requests and $0.02 per million CPU-ms. Queues are listed at $0.40 per million operations on one page and $0.05 on another; confirm on the live page.
- Cloudflare Tunnel replicas: [tunnel availability](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/), [deploy replicas](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/deploy-replicas/).
