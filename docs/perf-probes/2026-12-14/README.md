# Load on release 04f0daf, 2026-12-14

This re-measures production load after the `04f0daf` promotion, with the same probes as `2026-11-22/`. It compares this run with two earlier ones:

- the 11-22 run on `852ca88`;
- r4, the 11-24 run on `20bfb10`, which is the last run before this one.

All times are ICT (UTC+7). The run started just after midnight on 2026-12-15, ICT.

**Status:** done. Every probe ran, and all 8 geo locations ran. `scripts/verify_load.cjs` was not run, on purpose (see "Method").

## Verdict

- **The `/reels` open p95 stays at 1.5 s or less up to about 10 players opening at the same moment.** It passes the target at 10 players (1306 ms). It misses it at 12 (1879 ms), 14 (2083 ms) and 15 (2311 ms). The 1 s limit is about 5 players, as on 11-22.
- **These are origin figures, measured on the VPS loopback.** A real visitor also pays the network trip: 5 to 10 s for the probe's serial open from outside (see "Geo run").
- **The 1.5 s target is missed for 50 concurrent users.** At 50 connections through the proxy, the per-request p95 is 2029 ms on `session_spa` and 2629 ms on `player_inline`. So the original "50 users at 1.5 s" item is still not met.
- **`app-read` and the recent changes did not raise the ceiling.**
  - `app-read` (2 workers, `cpus: 2`) was already serving these routes on 11-22 and 11-24, so this run is no before/after for it.
  - Against r4, every route is 4 to 12% slower, on both the writer and the proxy.
  - Cold opens peak at about 600 per minute, against 730. Part of that is a heavier open: 20 requests, against 18 before, because two player scripts were added. Counted per request, the drop is 5 to 8%: 4.8% peak to peak (627 × 20 against 731 × 18 requests per minute), and 7.7% at 10 players.
  - Against 11-22, the feed and player routes are still faster: the pipeline-context fix holds. The 1.5 s point stays at about 10 players in all three runs.
- **No errors.** Every probe request returned 200: 0 non-200 out of 152,311. No container restarted.
- **The geo run is much better than on 11-22.** The changes are listed below. Not all of the gain is the app: the 11-22 VPN legs were noisy.
  - The first reels page is now served by the edge (the Cache Rule, and the `refresh=false` fix).
  - Tokyo now enters at NRT. On 11-22 it entered at SJC.
  - The VPN legs were healthier this time.

**Proposed beta concurrency target**, at the origin p95 of 1.5 s or less:

- **New arrivals:** plan for at most about **300 cold `/reels` opens per minute**. This figure is derived, not measured: it is half the closed-loop ceiling of about 600, and equal to about **5 new visitors per second**. A burst of about **10 visitors opening in the same second** still meets the 1.5 s open p95.
- **Online viewers:** **800**, which is the current `SX_CAPACITY_ONLINE` (unset on the VPS, so the code default of 800 applies). The 11-12 rule (writer feed ceiling × 50, with the same headroom) gives 20.6 × 50 ≈ 1030, so about 885 with headroom. 800 sits under that, so it needs no change. Viewers who are watching cost much less than new arrivals: they open once, then watch for tens of seconds.
- **Sizing:** beta traffic over the last 14 days was a few hundred engagement events per busy hour (see "Method"). The target is far above it.

## Causes

There are two limits, with different causes, so they are listed apart. Nothing on production was changed.

1. **Cold `/reels` opens (the ~10-player limit) are held by the writer, `app`, which runs `uvicorn --workers 1`.**
   - Of the 20 requests in an open, 18 go to `app`: the shell, 5 boot calls and the 12 player scripts. Only `player-inline` and `/api/reels` go to `app-read`.
   - During the `player_open` minutes (00:40–00:44 ICT, `raw/cpu.log`), `app` averaged 96% CPU, with a p95 of 178% and a max of 193%. `app-read` averaged 80%, with a p95 of 142%: below its 200% cap.
   - At about 600 opens per minute, `app-read` serves only about 10 `player-inline` requests per second, half of its 21 to 22 rps ceiling. In the open mix, `player-inline` has a p95 of 357 ms at 10 players, against 643 ms when it runs alone.
   - **Most of that writer work is the 12 player scripts, which the edge never caches.**
     - At 10 players, the per-path p50s add up to about 910 ms (the open p50 is 954 ms). The 12 `/api/reels/player-script/*.js` requests take about 590 ms of that, 62%.
     - The largest are `quest_controller_img.js`, `three.min.js` and `webxr_vr.js`: 113, 100 and 82 ms p50 at 10 players. `player-inline` takes 167 ms, and the other API calls about 150 ms together.
   - **The scripts reach the origin on every first visit.**
     - They carry `cache-control: public, max-age=31536000, immutable`, but Cloudflare answers `cf-cache-status: DYNAMIC` on two requests in a row (checked about 02:00 ICT, with no VPN).
     - The zone's "Bypass cache for `/api/*`" rule (`docs/deploy-runbook.md`, Cloudflare section) exempts only `/api/reels/map-tiles/`. So every first-time visitor fetches all 12 scripts from Oregon, through the single writer process.
     - A repeat visitor has them in the browser cache. The probe has no browser cache, so it overstates the cost for repeat visitors, but not for first-time ones.
   - Fix, the owner's call: exempt `/api/reels/player-script/` from the `/api/*` bypass, as is done for map tiles. Another option is to serve the scripts under `/assets/`. Either takes them off the writer. The effect is not measured.
2. **Many concurrent sessions (the missed 50-user p95) are held by `app-read`, at its 2-CPU cap.**
   - `session_spa` and `player_inline` fetch no scripts, so cause 1 does not explain them.
   - During the `player_inline` steps, `app-read` averaged 149%, with a p95 of 189%. Over the proxy loopback phase it averaged 120%, with a p95 of 198% (see "CPU").
   - `player_inline` goes flat at about 21 to 22 rps from 2 players up, so more connections only queue.
   - Postgres averaged 10 to 16%, with a max of 57%, so the database is not the limit. This matches 11-22 and 11-24.
   - The VPS has 4 vCPUs. The caps of `app` (3), `app-read` (2), `media-worker` (2) and Postgres (1.5) already add up to more than that. More read workers on this box would compete with them.
3. **A small, uniform slowdown since r4: 4 to 12% on every route, on both paths.**
   - It hits routes with no pipeline code too: `/api/reels` −4 to −6%, tags −4 to −9%, search −9 to −11%. So it is not one route's code.
   - Candidates: the catalog grew to 279 posts (207 on 11-22), and 170 commits went in since `20bfb10`.
   - This is one run, and part of the change is inside the ±9% run-to-run band seen in November. The cause is not established.

## Player concurrency (`player_probe.py`, through the proxy)

**`player_open`, a cold `/reels` open:** 20 requests (the shell, 5 boot API calls, `player-inline`, the first reels page and 12 player scripts), with no browser cache. Every request returned 200.

| Players | Opens/min | Open p50 (ms) | Open p95 (ms) | Open p99 (ms) | Per-request p95 (ms) | 11-22 open p95 | r4 open p95 |
|---|---|---|---|---|---|---|---|
| 1 | 311 | 186 | 223 | 315 | 79 | 217 | 205 |
| 2 | 484 | 240 | 318 | 448 | 85 | 283 | 243 |
| 5 | 618 | 472 | 609 | 976 | 92 | 624 | 517 |
| 8 | 627 | 717 | 1115 | 1668 | 112 | not run | not run |
| 10 | 603 | 954 | **1306** | 1646 | 142 | 1266 | 1150 |
| 12 | 600 | 1138 | 1879 | 2060 | 180 | not run | not run |
| 14 | 610 | 1328 | 2083 | 2307 | 205 | not run | not run |
| 15 | 597 | 1435 | 2311 | 2606 | 221 | 1972 | 1802 |
| 25 | 610 | 2241 | 3652 | 3877 | 344 | 3470 | 3281 |
| 50 | 601 | 4823 | 7506 | 7670 | 699 | 6944 | 6692 |

- The 11-22 and r4 opens were 18 requests. The 12-14 opens are 20.
- Steps 8, 12 and 14 are new, to find the 1.5 s point.
- The run stopped at 50 players, the owner's cap. On 11-22, 75 to 150 players only added wait.
- Opens peak at 8 players (627 per minute) and stay flat from 5 players on.

The p50 and p95 for each path at each step are in `raw/player-proxy.log` (`per_path`), and are printed by `compare.py`.

**`player_inline` alone** (rps / p95 in ms):

| Players | 11-22 | r4 | 12-14 |
|---|---|---|---|
| 1 | 9.7 / 125 | 12.8 / 88 | 11.8 / 95 |
| 2 | 18.7 / 132 | 24.5 / 93 | 21.4 / 120 |
| 5 | 20.1 / 387 | 24.5 / 300 | 21.3 / 351 |
| 10 | 19.2 / 790 | 24.0 / 545 | 21.1 / 643 |
| 25 | 19.8 / 1396 | 23.9 / 1334 | 22.3 / 1310 |
| 50 | 19.6 / 2766 | 23.8 / 2530 | 20.9 / 2983 |
| 75 | 18.7 / 4501 | 23.9 / 3459 | 21.9 / 3893 |

## Loopback set (`loopback.py`)

Each cell gives three columns: the ceiling (the highest rate over the steps), the p95 at 10 connections, and the highest step with p95 ≤ 1 s. Session rows are sessions per minute.

**Through the proxy** (what visitors get):

| Route | rps 11-22 / r4 / 12-14 | p95 @10 (ms) 11-22 / r4 / 12-14 | step @1 s 11-22 / r4 / 12-14 |
|---|---|---|---|
| `/api/reels/feed` | 27.8 / 40.5 / 36.7 | 578 / 329 / 407 | 15 / 25 / 25 |
| `/api/recommendations/creators` | 44.3 / 38.0 / 34.1 | 352 / 345 / 397 | 25 / 15 / 15 |
| `/api/reels` | 142.8 / 124.6 / 117.3 | 88 / 101 / 112 | 50 / 50 / 50 |
| `/api/reels/player` | 21.2 / 27.3 / 24.2 | 607 / 474 / 529 | 15 / 15 / 15 |
| `/api/reels/player-inline` | 20.0 / 25.2 / 23.0 | 593 / 471 / 536 | 15 / 15 / 15 |
| `/api/reels/tags` | 137.0 / 102.4 / 98.5 | 112 / 136 / 144 | 50 / 50 / 50 |
| `/api/reels/locations/activity` | 27.1 / 19.3 / 17.7 | 434 / 673 / 801 | 15 / 15 / 10 |
| `/api/search/suggestions?q=a` | 33.4 / 27.6 / 24.7 | 339 / 461 / 472 | 25 / 15 / 15 |
| session | 596 / 773 / 688 | 559 / 370 / 389 | 15 / 25 / 15 |
| session_spa | 566 / 729 / 662 | 700 / 369 / 450 | 15 / 25 / 15 |

**Writer alone** (`app` on `:8000`):

| Route | rps 11-22 / r4 / 12-14 | p95 @10 (ms) 11-22 / r4 / 12-14 | step @1 s 11-22 / r4 / 12-14 |
|---|---|---|---|
| `/api/reels/feed` | 15.1 / 22.5 / 20.6 | 715 / 505 / 596 | 10 / 15 / 15 |
| `/api/recommendations/creators` | 22.5 / 20.6 / 19.2 | 557 / 648 / 716 | 15 / 15 / 10 |
| `/api/reels` | 81.5 / 74.6 / 71.3 | 149 / 154 / 163 | 50 / 25 / 25 |
| `/api/reels/player` | 11.8 / 15.7 / 14.0 | 910 / 725 / 797 | 10 / 10 / 10 |
| `/api/reels/player-inline` | 10.6 / 13.5 / 11.9 | 1024 / 853 / 965 | 5 / 10 / 10 |
| `/api/reels/tags` | 76.3 / 59.4 / 54.1 | 157 / 197 / 219 | 50 / 25 / 25 |
| `/api/reels/locations/activity` | 26.8 / 19.9 / 18.6 | 464 / 612 / 706 | 15 / 15 / 10 |
| `/api/search/suggestions?q=a` | 31.7 / 28.0 / 25.4 | 382 / 439 / 470 | 25 / 15 / 15 |
| session | 330 / 416 / 378 | 773 / 632 / 724 | 10 / 15 / 10 |
| session_spa | 309 / 376 / 358 | 845 / 689 / 789 | 10 / 10 / 10 |

**At 50 connections through the proxy, the counterpart of the 50-user target:**

| Route | Measure | 11-22 | r4 | 12-14 |
|---|---|---|---|---|
| `session_spa` | per-request p95 (ms) | 3216 | 1766 | 2029 |
| `session_spa` | whole-session p95 (ms) | 7501 | 5055 | 5985 |
| `player_inline` | p95 (ms) | 2857 | 2639 | 2629 |

On the writer alone, `session_spa` at 50 has a per-request p95 of 3804 ms.

## CPU

`docker stats` and `/proc/loadavg` were sampled every 8 s (`raw/cpu.log`). Each cell is mean / p95 / max, and the CPU columns are in % of one core.

| Phase | Time (ICT) | `app-read` (cap 200%) | `app` (cap 300%) | `postgres` | `proxy` | load1 |
|---|---|---|---|---|---|---|
| Player | 00:37–00:44 | 112 / 188 / 189 | 65 / 173 / 193 | 10 / 15 / 40 | 9 / 19 / 20 | 2.9 / 5.3 / 5.5 |
| Proxy loopback | 00:44–01:11 | 120 / 198 / 202 | 41 / 128 / 220 | 16 / 29 / 57 | 4 / 12 / 16 | 2.8 / 4.1 / 4.9 |
| Writer loopback | 01:11–01:38 | 0 / 0 / 1 | 104 / 196 / 213 | 11 / 21 / 32 | 0 | 1.9 / 2.9 / 3.4 |

`media-worker` and `cloudflared` stayed at 0 to 2%.

## Geo run (`geo_probe.py`, from the laptop through Cloudflare)

- Vietnam ran with no VPN. The other 7 locations ran through Surfshark exits, switched in the Surfshark app.
- Each location used the same method as 11-22:
  - 20 warm samples per route;
  - one 4 MB Range read of a reel mp4 from `media.`;
  - a cold open by 1 and by 5 players, 15 s each.
- The geo run ran at 01:41–01:59 ICT, after the load run had finished.
- Each cell is 11-22 → 12-14. Latencies are TTFB p50 in ms.

| Location | Colo | trace | healthz | healthz − trace | feed | player_inline | reels (first-request cache) | media MB/s | open, 1 player, p50 | open, 5 players, p50 / p95 (ok / opens) |
|---|---|---|---|---|---|---|---|---|---|---|
| Vietnam, no VPN | SIN | 59 → 55 | 303 → 241 | 244 → 186 | 375 → 295 | 402 → 308 | 314 → 62 (EXPIRED) | 1.52 → 8.04 | 9927 → 5860 | 11896 / 14778 (10/10) → 5016 / 7197 (15/17) |
| Singapore | SIN | 66 → 57 | 310 → 248 | 244 → 191 | 530 → 286 | 568 → 332 | 302 → 74 (EXPIRED) | 1.02 → 5.96 | 18951 → 5675 | 10452 / 16419 (10/10) → 5134 / 6987 (15/15) |
| Tokyo | SJC → **NRT** | 234 → 101 | 273 → 203 | 39 → 102 | 430 → 272 | 513 → 314 | 419 → 116 (EXPIRED) | 0.04 → 3.67 | 44384 → 5142 | 15451 / 17110 (7/7) → 4521 / 5898 (15/20) |
| Sydney | SYD | 173 → 152 | 360 → 307 | 187 → 155 | 842 → 361 | 641 → 395 | 507 → 177 (MISS) | 0.04 → 2.02 | 23350 → 6295 | 16512 / 23184 (5/5) → 6948 / 7866 (15/15) |
| Seattle | SEA | 260 → 242 | 273 → 263 | 13 → 21 | 837 → 314 | 769 → 381 | 963 → 269 (MISS) | 0.53 → 1.39 | 37084 → 5605 | 31766 / 33089 (5/5) → 5669 / 7523 (15/15) |
| Los Angeles | LAX | not run → 231 | not run → 295 | not run → 64 | not run → 345 | not run → 392 | not run → 279 (MISS) | not run → 1.42 | not run → 6095 | not run → 6098 / 7902 (15/15) |
| New York | EWR | 351 → 235 | 354 → 313 | 3 → 78 | 702 → 372 | 551 → 419 | 404 → 313 (MISS) | 0.45 → 1.42 | 47486 → 8750 | 25924 / 34760 (5/5) → 7400 / 9838 (12/12) |
| London | LHR | 228 → 214 | 394 → 354 | 166 → 140 | 526 → 415 | 720 → 449 | 417 → 231 (MISS) | 0.60 → 1.56 | 17848 → 9424 | 21176 / 25155 (5/5) → 8786 / 9251 (10/10) |
| Frankfurt | FRA | 247 → 233 | 393 → 401 | 146 → 168 | 532 → 441 | 775 → 487 | 419 → 272 (MISS) | 0.64 → 1.38 | 18894 → 10405 | 18245 / 29936 (5/5) → 9910 / 10749 (10/10) |

- **The first reels page now comes from the edge.**
  - On 11-22 every location got `BYPASS`, and `/api/reels` cost 300 to 960 ms.
  - Now its p50 is close to the trace RTT in each location: 62 ms from Vietnam, 116 ms from Tokyo.
  - The cache column shows only the first request. In Asia it was a revalidated `EXPIRED`. Further away it was a `MISS`, and the warm samples that followed show edge timing.
- **The Cache Rule was live for the whole run.** The Cache Rule session first saw it at 22:52:35 ICT on 2026-12-14, and the time it was applied is unknown. It covers `/api/reels`, `/api/reels/tags`, `/api/reels/locations` and `/api/config`, for 30 s. It does not touch the loopback probes, which never pass through Cloudflare.
- **The dynamic routes are 100 to 450 ms faster than on 11-22.** These are the feed, `player_inline` and healthz. Most of the gain is the VPN legs: they were healthier this time, so trace p95 stayed under about 750 ms (on 11-22 it reached 9.3 s). From Vietnam with no VPN, the feed went from 375 to 295 ms and `player_inline` from 402 to 308 ms.
- **The probe's open takes 5 to 10 s from every location.** It sends the 20 requests one after another on one connection, with no cache. A browser runs them in parallel on several connections, and caches the scripts. Compare these times between locations only.
- **Some opens failed on per-IP limits, as expected.**
  - At 5 players, 2 of 17 opens from Vietnam and 5 of 20 from Tokyo failed.
  - The app-read log shows 7 × `GET /api/reels/player-inline 429` at 01:42 and 01:46 ICT. These are the per-IP `rec-feed` limit of 60 per minute (`server/routers/reels.py`): 5 players from one IP open more than once a second.
  - This is the limit working as designed, not a fault.

## Edge probe (`edge_probe.py`, from Vietnam, 01:40 ICT)

43 of 44 checks pass. The one failure is the check that a deep link like `/some/spa/deep/link` returns 200. It now returns **404 with the SPA shell** (`/assets/index-*.js` is still in the body). This is the per-route status from the SEO change `2bae5ad5`, so the check is out of date, not the site. SIT is now behind Cloudflare Access (302 to `cloudflareaccess.com`), which was the 11-22 failure.

## Health and side effects

- **Containers:** none restarted. `app` and `app-read` had started at 22:45 ICT on 12-14, after the `SX_SUPPORT_EMAIL` change. The release stayed `04f0daf` (`raw/snapshot.log`).
- **Watchdog alerts:** they fired as expected under this load, and went to Sentry:
  - p95 at 01:03 ICT (2833 ms), during the proxy phase;
  - `db_pool` "15 of 15 connections checked out" at 01:16;
  - p95 at 01:18 (2417 ms) and at 01:33 (2534 ms), during the writer phase.
- **5xx:** none from the probe. The app log's one 503 is `POST /api/rewards/reels/claim` at 00:35 ICT (`REWARDS_DISABLED`), before the run.
- **Rows written:** every probe request is a new anonymous visitor.
  - `recommendation_impressions` grew from 998 to 445,040 live rows, and `recommendation_sessions` from 60 to 39,451.
  - `rate_limit_events` grew from 26 to 39,383.
  - The writer's `sweep_expired_sessions()` removes the recommendation rows 24 h after they expire. The table file stays at 1511 MB.
  - WAL grew by about 1 GB (`pg_stat_wal`: from 31 to 32 GB).

## Method

- **Release:** `04f0daf` on `main`, read from `/opt/echo`. The compose project is `echo` on the 4-vCPU, 7.7 GB OVH VPS. `app-read` runs 2 workers under `cpus: 2`; `app` is capped at 3 CPUs, `media-worker` at 2 and Postgres at 1.5.
- **Timing:** the owner approved a window and caps. The run was first set for 04:45 ICT, then started early on the owner's go, once the sibling sessions (two-browser, Quest, SSE/4K, Cache Rule) were idle.
- **Quiet hour:** engagement events over the last 14 days were heaviest at 14:00–17:00 and 01:00–04:00 ICT, and near zero at 17:00–22:00 and 06:00–13:00 ICT.
- **Overlap with a busy hour:** the run's last 38 minutes (01:00–01:38 ICT) fell inside the 01:00–04:00 bump. `engagement_events` stood at 50,216 rows in both the before and after snapshots, so no real viewer logged an engagement event during the run.
- **Start gate:** `run-probe.sh` waits for load1 < 0.5, then snapshots the database and containers before and after. Load1 was 0.24 at the start.
- **Run order, on the VPS** (`run-probe.sh`), from 00:37:23 to 01:38:01 ICT:
  1. `player_probe.py` through the proxy (00:37–00:44).
  2. `loopback.py` through the proxy (00:44–01:11).
  3. `loopback.py` against the writer alone (01:11–01:38).
- **Changes from 11-22:**
  - `player_open` stops at 50 players, the owner's cap. It adds steps 8, 12 and 14, and logs p50/p95 for each path.
  - `loopback.py` is unchanged.
  - The loopback probes skip Cloudflare and send their own `CF-Connecting-IP` with no cookie, so the proxy sends the read paths to `app-read`.
- **Laptop, after the VPS run:** `edge_probe.py` (01:40), then `geo_probe.py` (01:41–01:59). The geo scripts are unchanged from 11-22.
- **`scripts/verify_load.cjs` not run, the owner's choice.** It signs in as staging accounts and posts views and impression events on real posts, so it does not fit production. Its 50-user p95 of about 1.9 s came from local staging on 2026-10-22. The loopback `session_spa` at 50 connections above stands in for it.
- **Not covered:** signed-in flows and writes (uploads, likes, comments, DMs), the Quest, and a coordinated abuse run.

## Files

- `run-probe.sh`, `player_probe.py`, `loopback.py`, `edge_probe.py`, `geo_probe.py`: the scripts as run.
- `compare.py`: prints the comparison tables from `raw/` and `../2026-11-22/`.
- `raw/player-proxy.log`, `raw/loopback-proxy.log`, `raw/loopback-writer.log`: one JSON line per step.
- `raw/cpu.log`, `raw/gate.log`, `raw/snapshot.log`: VPS samples, the start gate, and the before and after snapshots.
- `raw/edge.log`, `raw/geo-*.json`, `raw/geo-*.log`: the laptop probes. Each `.json` is one line per location.
