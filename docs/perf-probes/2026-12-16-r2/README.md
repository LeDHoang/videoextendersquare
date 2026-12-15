# Production probe, round 2, 2026-12-16

This is round 2 of the 2026-12-16 probe. It measures production after three easy gains (`docs/perf-probes/2026-12-16/README.md`, "What this means for the next step").

**What changed since round 1:**
- **Three readers on three CPUs** (`2a4ccb3d`). This was `app-read` with 2 workers and a 2-CPU cap.
- **A cheaper `player-inline`** (`dceaa80f`):
  - the player script is split around its data slots once per template version, not passed through a regex on every request;
  - in production, the icon folder is rescanned every 5 s at most.
- **The Cache Rule covers the anonymous boot calls** (applied about 02:30 ICT, `docs/deploy-runbook.md`). The edge now serves `/api/auth/me`, `/api/billing/catalog` and `/api/health` for visitors with no session cookie.

**What did not ship.** orjson, a Rust JSON encoder for the `player-inline` body, was reverted before the release (`cceabdb7`). On 2026-12-16, pip-audit reports four advisories against every orjson release up to 3.13.0, the latest, with no fixed version yet.

**Release and timing.**
- Production runs `34f455e1`, deployed at about 02:47 ICT. The Caddyfile did not change, so the proxy needed no restart.
- `app-read` ran 3 uvicorn workers with a 3-CPU cap, checked before the run.
- The probe ran from 02:50 to 03:02 ICT, through the proxy on the VPS loopback. It started at a load1 of 0.47.
- Every request in every step returned 200.

## The short answer

- **A first anonymous open now reaches the origin as 2 requests: the shell and `player-inline`.** The origin serves about 1,550–1,650 of these opens a minute at saturation, against about 1,050–1,090 for round 1's 5-request origin open. That is 1.5 times round 1, and about 2.6 times the 600 a minute of 12-14.
- **The 1.5 s open p95 now holds up to about 30 players at once.** At 25 players the p95 is 1,191 ms, against 1,630 ms in round 1. At 10 players it is 497 ms, against 677 ms.
- **`player-inline` alone peaks at 27–28 rps, against 19.6–20.6 in round 1: 1.37 times.**
- **Round 1's 5-request open, replayed, went from about 1,050 to about 1,300–1,440 a minute.** It isolates the reader and code changes, because loopback skips the edge.
- **The box is now nearly full during opens.** load1 averaged 4.2–4.4 on 4 vCPUs. `app-read` used 165–183% of one core on average, with a p95 of 240–255%. The writer used 24–35%.

## Opens per minute and open p95 (ms)

| Players | Round 1 `player_open_origin` (5 requests) | Round 2 `player_open_origin` (5 requests) | Round 2 `player_open_now` (2 requests) |
|---|---|---|---|
| 1 | 546 / 129 | 551 / 135 | 645 / 103 |
| 2 | 608 / 228 | 1,042 / 136 | 1,199 / 127 |
| 5 | 1,040 / 473 | 1,424 / 298 | 1,715 / 246 |
| 8 | 1,068 / 634 | 1,319 / 607 | 1,546 / 463 |
| 10 | 1,090 / 677 | 1,407 / 564 | 1,646 / **497** |
| 12 | 1,035 / 826 | 1,432 / 706 | 1,620 / 646 |
| 14 | 1,068 / 912 | 1,361 / 847 | 1,541 / 696 |
| 15 | 1,056 / 989 | 1,444 / 823 | 1,594 / 699 |
| 25 | 1,029 / 1,630 | 1,424 / 1,244 | 1,537 / **1,191** |
| 50 | 1,078 / 3,103 | 1,305 / 3,199 | 1,547 / 2,144 |

## `player_inline` alone, rps and p95 (ms)

| Connections | Round 1 | Round 2 |
|---|---|---|
| 1 | 10.6 / 117 | 11.2 / 106 |
| 2 | 20.6 / 115 | 21.8 / 110 |
| 10 | 20.1 / 610 | 27.7 / 604 |
| 15 | 20.3 / 865 | 28.3 / 693 |
| 25 | 19.6 / 1,520 | 27.0 / 1,167 |
| 50 | 19.8 / 2,923 | 27.6 / 2,299 |

The single-connection numbers barely moved: 11.2 rps against 10.6. The code change saves about 3 ms of about 90 ms. Most of the gain comes from the third reader, which shows from 10 connections up.

## CPU, in % of one core, mean / p95 (`raw/cpu.log`)

| Phase | `app` (writer) | `app-read` (3-CPU cap) | `postgres` | load1 |
|---|---|---|---|---|
| `player_inline` | 19 / 96 | 165 / 255 | 12 / 19 | 2.5 |
| `player_open_origin` | 35 / 98 | 165 / 240 | 11 / 16 | 4.2 |
| `player_open_now` | 24 / 55 | 183 / 250 | 14 / 18 | 4.4 |

The load1 figures include the probe's own client, which runs on the same box. On 4 vCPUs, the next gain on this box has to come from cheaper requests, not more processes.

## Writes

Over the 12 minutes, `recommendation_impressions` grew by about 165,000 rows, against about 100,500 in round 1 (`raw/snapshot.log`). More opens per minute write more impression rows. The scale plan's rank 5 and rank 9 cover these writes, as does the redesign's R3 (one write per page).

## What this means for the next step

The cheap levers on this box are used up:
- the edge serves everything an anonymous open needs except the shell and `player-inline`;
- `app-read` has the CPUs the box can spare.

What remains is the cost of `player-inline` itself, about 90 ms per request on production (`docs/perf-probes/2026-12-15-redesign.md`):
1. **R1, a shared first page for anonymous visitors.** It would take most first opens off the origin. It needs the owner's decision on what counts as an impression.
2. **R3, one write per page**, and R2, batched ingest.
3. **orjson** (about 3 ms per request), once a fixed release clears pip-audit.

## Files

- `player_probe.py`: the round 1 probe plus the `player_open_now` target.
- `run-probe.sh`: the gate, the snapshots and the three phases.
- `raw/`: `player-proxy.log`, `cpu.log`, `gate.log`, `snapshot.log`.
