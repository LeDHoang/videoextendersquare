# Production probe after the edge release, 2026-12-16

This run measures production after the release that serves the player scripts from the Cloudflare edge (`docs/perf-probes/2026-12-15-scale-plan.md`).

**Release and timing.**
- Production runs `32636437`, deployed at 01:09 ICT. The proxy was restarted at about 01:30 ICT, so the new reader routes took effect then.
- The probe ran from 01:33 to 01:45 ICT, through the proxy on the VPS loopback, with `player_probe.py` and `run-probe.sh`.
- It started at a load1 of 0.44.
- Every request in every step returned 200.

## The short answer

- **The open the origin actually serves now saturates at about 1,050–1,090 per minute, against about 600 on 12-14: 1.8 times.** The scale plan estimated 1.9 times.
- **The 1.5 s open p95 now holds up to about 15–20 players at once, against 10.** At 10 players the open p95 is 677 ms, against 1,306 ms. At 15 players it is 989 ms. At 25 it is 1,630 ms.
- **The writer is no longer the limit.** During the origin open, `app` averaged 22% of one core, against 96% on 12-14. `app-read` ran at its 2-CPU cap (mean 125%, p95 186%). The limit is now `player-inline` on `app-read`.
- **The 12-14 open, replayed whole on loopback, is unchanged: about 610–636 per minute.** Loopback skips Cloudflare, so the 12 scripts still reach the origin in this replay. It shows the release did not slow anything down.
- **Cloudflare stores the scripts.** For each of the 12 `/player-assets/*.js`, the first request after the deploy gave `MISS` and the second `HIT`. `/api/auth/me` gives `public, max-age=0, s-maxage=30` and `DYNAMIC`, as expected until the owner edits the Cache Rule.

## What was measured

**Three targets, each a closed loop of players opening back to back, 20 s per step:**
- **`player_inline`:** the player route alone.
- **`player_open`:** the 12-14 open: 20 requests, all sent to the origin.
- **`player_open_origin`:** what a first anonymous open still sends to the origin once the edge holds the rest. That is 5 requests: the shell, `/api/health`, `/api/billing/catalog`, `/api/auth/me` and `player-inline`.
  - The edge now serves `/api/config`, `/api/reels` and the 12 scripts, except for the first visitor at each colo for each script version.
  - The new SPA no longer asks `/api/messages/capabilities` when anonymous.

**Why the comparison is fair.** On 12-14 the origin served 18 of the 20 requests of a real open. Only `/api/reels` and `/api/config` came from the edge. The 12-14 `player_open` measured all 20, so it slightly overstates the old origin load, by about 2 of 20 requests. Compare `player_open_origin` today with `player_open` on 12-14.

### Opens per minute and open p95 (ms)

| Players | 12-14 `player_open` | 12-16 `player_open` | 12-16 `player_open_origin` |
|---|---|---|---|
| 1 | 311 / 223 | 296 / 233 | 546 / 129 |
| 2 | 484 / 318 | 505 / 281 | 608 / 228 |
| 5 | 618 / 609 | 636 / 678 | 1,040 / 473 |
| 8 | 627 / 1,115 | 614 / 1,089 | 1,068 / 634 |
| 10 | 603 / **1,306** | 611 / 1,577 | 1,090 / **677** |
| 12 | 600 / 1,879 | 636 / 1,696 | 1,035 / 826 |
| 14 | 610 / 2,083 | 619 / 2,015 | 1,068 / 912 |
| 15 | 597 / 2,311 | 624 / 2,540 | 1,056 / 989 |
| 25 | 610 / 3,652 | 612 / 3,739 | 1,029 / 1,630 |
| 50 | 601 / 7,506 | 594 / 7,914 | 1,078 / 3,103 |

### `player_inline` alone

`player_inline` alone peaks at 19.6–20.6 rps, against 20.9–22.3 rps on 12-14. That is about 5% lower: inside run-to-run noise, or the cost of the 63 commits in this release. The p95 at 10 connections is 610 ms, against 643 ms.

### CPU, in % of one core, mean / p95 (`raw/cpu.log`)

| Phase | `app` (writer) | `app-read` (2-CPU cap) | `postgres` | load1 |
|---|---|---|---|---|
| `player_inline` | 16 / 60 | 136 / 191 | 12 / 19 | 1.8 |
| `player_open` (20 requests) | 84 / 129 | 92 / 145 | 9 / 14 | 4.1 |
| `player_open_origin` | 22 / 108 | 125 / 186 | 8 / 13 | 3.0 |

The VPS has 4 vCPUs. During `player_open_origin`, every container except `app-read` used about 0.35 of a core together.

### Writes

Over the 12 minutes, `recommendation_impressions` grew by about 100,500 rows, and the WAL by about 1.4 GB (`raw/snapshot.log`). These are the per-open writes the scale plan's rank 5 and rank 9 address.

## What this means for the next step

The origin open is now limited by `app-read` alone. The writer sits mostly idle, and about 1.5 vCPU of the box is unused during opens. In order of effort, the levers are:

1. **More `app-read` capacity on the same box:** 3 workers and a 3-CPU cap. This is a config change.
2. **The owner's Cache Rule edit:** it removes `health`, `catalog` and `auth/me` from the origin.
3. **Cheaper `player-inline`:** the redesign's R1 (shared first page) and R3 (one write per page).

## Files

- `player_probe.py`: the 12-14 probe plus the `player_open_origin` target.
- `run-probe.sh`: the gate, the snapshots and the three phases.
- `raw/`: `player-proxy.log`, `cpu.log`, `gate.log`, `snapshot.log`.
