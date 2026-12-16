# Signed-in capacity after phase 2, 2026-12-17

Phase 2 of `docs/perf-probes/2026-12-17-signed-in-readers-design.md`: a signed-in page load asks the writer less.
- `GET /api/messages/unread-count` replaces the two 50-conversation `/api/messages/bootstrap` calls. The inbox pages load when the messages page, the dock or a share opens.
- `GET /api/account/fal-key` loads only where the key shows: the settings drawer, and the create and wallet pages.

The baseline is phase 1, `docs/perf-probes/2026-12-17-phase1/README.md`.

**Release and timing.**
- Production ran `5244c38e`, deployed by about 01:46 ICT on 12-17.
- The probe ran from about 01:49 to 02:00 ICT, through the proxy on the VPS loopback, after the gate saw load1 0.47.
- Every request in every step returned 200.
- The probe's open list follows the new SPA: 10 requests, with `unread-count` in place of the two bootstraps and no fal key.
- The SPA change itself is checked by `web/src/hooks/MessagingContext.test.jsx` and `web/src/hooks/WalletContext.test.jsx`, and on SIT by the served bundle. It was not checked in a signed-in browser on production.

## The short answer

- **New signed-in people: about 12 a second (about 700–770 a minute) at most**, up from about 10 after phase 1 and 4–5 before it. At 5 people opening back to back, the slowest 5% waited 0.59 s, against 0.72 s after phase 1 and 1.4 s before.
- **One signed-in person alone: p50 215 ms, p95 248 ms**, against 252 / 300 ms after phase 1.
- **The writer is no longer the limit.** Its requests now stay flat as load rises, and the reader requests (`player-inline`, the 60-reel list) grow. The writer averaged 51% of a core during `signed_open`, against 77% after phase 1.
- **The design estimated about 950 a minute once readers-bound; the probe got about 750.**
- **Signed-in and signed-out together:** at 5 people of each, about 870 signed-out and 380 signed-in opens a minute, about 14 and 6 new people a second. The slowest 5% waited 0.51 s signed out and 1.1 s signed in.

## Results

### `signed_open`: the signed-in open, 10 requests

| People opening back to back | Opens a minute | Open p50 / p95 ms | Phase 1: opens a minute, p95 ms |
|---|---|---|---|
| 1 | 272 | 215 / 248 | 235, 300 |
| 2 | 367 | 309 / 381 | 401, 406 |
| 5 | 705 | 412 / 588 | 592, 718 |
| 8 | 714 | 604 / 1,044 | 597, 1,115 |
| 10 | 773 | 729 / 1,117 | 563, 1,491 |
| 12 | 714 | 948 / 1,472 | 560, 1,829 |
| 15 | 726 | 1,204 / 1,657 | 519, 2,247 |
| 25 | 756 | 1,827 / 2,642 | 543, 3,965 |
| 50 | 743 | 3,382 / 5,772 | 567, 6,347 |

**Where the time goes as load rises** (median ms per request):

| Request | Served by | 1 person | 10 people | 25 people |
|---|---|---|---|---|
| `player-inline` | readers | 107 | 352 | 900 |
| `/api/reels` (60 reels) | readers | 45 | 163 | 697 |
| `/api/auth/me` | readers | 8 | 44 | 49 |
| `/api/billing/catalog` | readers | 4 | 12 | 15 |
| `/api/billing/wallet` | writer | 11 | 30 | 32 |
| `/api/messages/unread-count` | writer | 12 | 28 | 30 |
| `/api/config` | writer | 10 | 25 | 26 |
| `/api/health` | writer | 3 | 8 | 7 |
| `/api/messages/capabilities` | writer | 3 | 7 | 7 |

After phase 1, at 25 people, the writer's wallet took 414 ms and the two bootstraps 384 + 386 ms. Now the queue is on the readers.

`unread-count` costs 12 ms, close to the 15 ms of one bootstrap it replaced. It now sets the floor on the writer; making it cheaper is a later step.

### `signed_inline`: `player-inline` alone, signed in

| Connections | rps | p95 ms |
|---|---|---|
| 1 | 9.0 | 128 |
| 2 | 17.3 | 132 |
| 5 | 22.7 | 326 |
| 10 | 22.2 | 767 |
| 25 | 22.9 | 1,380 |
| 50 | 22.8 | 2,657 |

The same as phase 1, about 21–23 a second: phase 2 did not change `player-inline`.

### `mixed`: signed-in and signed-out opens at the same time

| People of each opening back to back | Signed out: opens a minute, p95 ms | Signed in: opens a minute, p95 ms |
|---|---|---|
| 1 | 575, 123 | 263, 291 |
| 2 | 859, 226 | 360, 533 |
| 5 | 872, 506 | 379, 1,117 |
| 8 | 802, 867 | 349, 1,844 |
| 10 | 878, 924 | 394, 1,918 |
| 15 | 734, 1,755 | 324, 3,649 |
| 25 | 840, 2,460 | 382, 5,526 |
| 50 | 891, 5,049 | 360, 10,858 |

Together they reach about 1,250 opens a minute, about 21 new people a second, against about 1,130 after phase 1.

### CPU, in % of one core (`raw/cpu.log`)

| Phase | `app` (writer) mean / max | `app-read` (3 processes) mean / max | `postgres` mean / max |
|---|---|---|---|
| `signed_inline` | 0 / 2 | 155 / 256 | 20 / 38 |
| `signed_open` | 51 / 115 | 137 / 215 | 23 / 36 |
| `mixed` | 38 / 118 | 166 / 241 | 23 / 54 |

## What this means

The limit is now the readers' work on `player-inline` and the 60-reel list, the same work that limits signed-out opens. The next gains are the ones in the design's "what this means": drop or defer the 60-reel list on the reels page, and make `player-inline` cheaper for everyone (R1 and R6 in `docs/perf-probes/2026-12-15-redesign.md`).

**Caveat.** As before, the probe accounts are new, with no history, follows or messages. Real users may cost more per open.

## How to run it again

As in `docs/perf-probes/2026-12-17-signed-in/README.md`, with this folder's `signed_probe.py` and `run-probe.sh`.

## Files

- `signed_probe.py`: the phase 1 probe with the phase 2 open list.
- `run-probe.sh`: the gate, the accounts, the snapshots, and the `signed_inline`, `signed_open` and `mixed` phases.
- `raw/`: `signed.log`, `cpu.log`, `gate.log`, `snapshot.log`, `accounts.log`, `run.out`. They hold no tokens.
