# Production probe, round 3, 2026-12-16

This is round 3 of the 2026-12-16 probe. It measures production after R3 slice 1 (`4dd5eb73`): each recommendation page is now written as one INSERT per table, with no follow-up UPDATE (`docs/perf-probes/2026-12-15-redesign.md`, "R3, measured and started").

**Release and timing.**
- Production runs `0cb262b3`, deployed at about 23:31 ICT. It also carries `db0b5d01`, which installs the patched shadow-utils: a new Debian advisory, CVE-2026-150246, failed the Trivy image scan on the first push to main. It also carries two docs-only commits from dev.
- `app-read` ran 3 uvicorn workers with a 3-CPU cap, checked before the run. Neither app logged an ERROR line after the deploy.
- The probe ran from 23:34 to 23:42 ICT, through the proxy on the VPS loopback. It started at a load1 of 0.38.
- Every request in every step returned 200.
- Only `player_inline` and `player_open_now` ran this time; round 2 also ran `player_open_origin`.

## The short answer

- **`player-inline` alone peaks at 29–31 rps, against 27–28 in round 2: about 7–10% more.** One connection gives 12.0 rps with a p95 of 95 ms, against 11.2 rps and 106 ms. The local estimate was 7–10%.
- **The 2-request open did not move: about 1,530–1,700 opens a minute, against 1,540–1,715.** The p95 at 25 players is 1,228 ms, against 1,191 ms. The difference is inside run-to-run noise.
- **The writer is quieter.** `app` averaged 8% of one core during `player_inline`, against 19%. `app-read` used about the same CPU (168% against 165%) for more requests.
- **The open is now limited by the box, not by `player-inline`.** load1 averaged 4.0 on 4 vCPUs during `player_open_now`. The probe client runs on the same box, so part of that load is the probe itself. A per-request saving on the reader shows as more `player_inline` rps, but no longer as more opens.

## `player_inline` alone, rps and p95 (ms)

| Connections | Round 2 | Round 3 |
|---|---|---|
| 1 | 11.2 / 106 | 12.0 / 95 |
| 2 | 21.8 / 110 | 12.0 / 204 |
| 5 | 21.8 / 351 | 30.8 / 368 |
| 10 | 27.7 / 604 | 30.5 / 747 |
| 15 | 28.3 / 693 | 28.9 / 891 |
| 25 | 27.0 / 1,167 | 29.4 / 1,111 |
| 50 | 27.6 / 2,299 | 29.3 / 2,330 |
| 75 | 27.2 / 3,359 | 27.9 / 3,310 |

The step at 2 connections gave 12.0 rps in round 3, the same as 1 connection. The other steps do not show this, so it reads as a stall during that 20 s step.

## Opens per minute and open p95 (ms), `player_open_now` (2 requests)

| Players | Round 2 | Round 3 |
|---|---|---|
| 1 | 645 / 103 | 668 / 107 |
| 2 | 1,199 / 127 | 1,260 / 115 |
| 5 | 1,715 / 246 | 1,701 / 260 |
| 8 | 1,546 / 463 | 1,526 / 476 |
| 10 | 1,646 / 497 | 1,695 / 481 |
| 12 | 1,620 / 646 | 1,548 / 759 |
| 14 | 1,541 / 696 | 1,586 / 991 |
| 15 | 1,594 / 699 | 1,646 / 930 |
| 25 | 1,537 / 1,191 | 1,628 / 1,228 |
| 50 | 1,547 / 2,144 | 1,696 / 2,396 |

## CPU, in % of one core, mean (`raw/cpu.log`)

| Phase | `app` (writer) R2 / R3 | `app-read` R2 / R3 | `postgres` R2 / R3 | load1 R2 / R3 |
|---|---|---|---|---|
| `player_inline` | 19 / 8 | 165 / 168 | 12 / 12 | 2.5 / 2.7 |
| `player_open_now` | 24 / 17 | 183 / 171 | 14 / 13 | 4.4 / 4.0 |

## Writes

Over the 8 minutes, `recommendation_requests` grew by 9,360 rows and `recommendation_impressions` by 114,387, about 12.2 impressions a page (`raw/snapshot.log`). `rate_limit_events` grew by 9,360, one row per page.

`recommendation_impressions` held 263,059 live rows before the run, against 720,420 when the index sizes were read earlier on 12-16. The table's disk size stayed at 1,440 MB. Something deleted rows between the two reads; this probe did not.

## What this means for the next step

R3 slice 1 did what the local measurement said, and no more. The open rate on this box is now set by the box as a whole, so further per-request savings will show mostly as headroom, not as more opens in this probe. The larger levers are unchanged:
1. **R1, a shared first page for anonymous visitors.** It takes most first opens off the origin. It needs the owner's decision on what counts as an impression.
2. **R6, caching the shared part of ranking** (about 7.7 ms of the 18 ms feed step).
3. **More box:** a larger VPS or a second reader host, priced in `docs/perf-probes/2026-12-15-scale-plan.md`.

## Files

- `player_probe.py`: unchanged from round 2.
- `run-probe.sh`: round 2's script with `player_open_origin` dropped.
- `raw/`: `player-proxy.log`, `cpu.log`, `gate.log`, `snapshot.log`.
