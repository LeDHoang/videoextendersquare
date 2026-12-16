# Signed-in capacity after phase 1, 2026-12-17

Phase 1 of `docs/perf-probes/2026-12-17-signed-in-readers-design.md`: the reader processes serve signed-in reads, and a signed-in write pins its author to the writer for 15 s (`server/fresh_pin.py`, `deploy/Caddyfile`). The baseline is the run before it, `docs/perf-probes/2026-12-17-signed-in/README.md`.

**Release and timing.**
- Production ran `42d8a6e7`, deployed at about 01:08 ICT on 12-17. The proxy restarted at about 01:08 ICT to load the new Caddyfile.
- The probe ran from about 01:11 to 01:22 ICT, through the proxy on the VPS loopback, after the gate saw load1 0.40.
- Every request in every step returned 200.

## Routing checked live before the probe

One probe account, each request tagged with its own `X-Request-ID`, then the IDs looked up in each container's log. The same check passed on SIT first.

| Request | Served by | `echo_fresh` set |
|---|---|---|
| `GET /api/auth/me`, signed in | `app-read` | no |
| `GET /api/reels`, signed in | `app-read` | no |
| `PATCH /api/users/me`, signed in | `app` | yes, `Max-Age=15` |
| `GET /api/auth/me` with `echo_fresh` | `app` | no |
| `GET /api/reels?refresh=true`, signed in | `app` | no |
| `GET /api/reels`, signed out | `app-read` | no |

## The short answer

- **New signed-in people: about 10 a second (about 595 a minute) at most, up from about 4–5.** At 5 people opening back to back, the slowest 5% waited 0.72 s, against 1.4 s before.
- **Signed-in `player-inline` alone: about 21 a second, up from about 10.**
- **One signed-in person alone still waits about 0.25 s** (p50 252 ms, p95 300 ms). Phase 1 adds capacity; it does not make one open faster.
- **Signed-in and signed-out together:** at 5 people of each opening back to back, about 800 signed-out and 335 signed-in opens a minute, about 13 and 5–6 new people a second. The slowest 5% waited 0.58 s signed out and 1.4 s signed in.
- **The design estimated about 800 signed-in opens a minute; the probe got about 595.** The writer is still the limit for a signed-in open: the requests it serves queue first (table below), and the ones on the readers do not.

## Results

### `signed_inline`: `player-inline` alone, signed in

| Connections | rps | p95 ms | Before: rps / p95 ms |
|---|---|---|---|
| 1 | 8.3 | 161 | 9.3 / 126 |
| 2 | 8.8 | 285 | 9.5 / 256 |
| 5 | 20.6 | 381 | 9.7 / 636 |
| 10 | 21.4 | 618 | 10.0 / 1,101 |
| 15 | 20.8 | 1,043 | |
| 25 | 19.8 | 1,572 | 9.8 / 2,743 |
| 50 | 21.7 | 2,659 | 9.7 / 5,219 |

### `signed_open`: the signed-in open, 12 requests

| People opening back to back | Opens a minute | Open p50 / p95 ms | Before: opens a minute, p95 ms |
|---|---|---|---|
| 1 | 235 | 252 / 300 | 237, 327 |
| 2 | 401 | 289 / 406 | 276, 529 |
| 5 | 592 | 475 / 718 | 267, 1,424 |
| 8 | 597 | 771 / 1,115 | 269, 2,219 |
| 10 | 563 | 1,042 / 1,491 | 274, 2,521 |
| 12 | 560 | 1,280 / 1,829 | |
| 15 | 519 | 1,654 / 2,247 | 260, 3,899 |
| 25 | 543 | 2,596 / 3,965 | 271, 6,613 |
| 50 | 567 | 4,821 / 6,347 | 280, 13,900 |

**Where the time goes as load rises** (median ms per request):

| Request | Served by | 1 person | 10 people | 25 people |
|---|---|---|---|---|
| `player-inline` | readers | 110 | 283 | 280 |
| `/api/reels` (60 reels) | readers | 46 | 98 | 95 |
| `/api/auth/me` | readers | 8 | 33 | 32 |
| `/api/billing/catalog` | readers | 4 | 10 | 10 |
| `/api/billing/wallet` | writer | 11 | 109 | 414 |
| `/api/messages/bootstrap` ×2 | writer | 15 + 15 | 96 + 105 | 384 + 386 |
| `/api/config` | writer | 11 | 83 | 321 |
| `/api/account/fal-key` | writer | 8 | 78 | 343 |
| `/api/health` | writer | 3 | 21 | 106 |

Past 10 people, the reader requests stay flat and the writer requests keep growing: the writer sets the limit.

### `mixed`: signed-in and signed-out opens at the same time

A signed-out open here is what reaches the origin for a visitor with no cookie: the `/reels` shell and `player-inline`.

| People of each opening back to back | Signed out: opens a minute, p95 ms | Signed in: opens a minute, p95 ms |
|---|---|---|
| 1 | 547, 136 | 222, 391 |
| 2 | 726, 261 | 234, 767 |
| 5 | 798, 575 | 336, 1,437 |
| 8 | 801, 955 | 350, 1,990 |
| 10 | 774, 1,198 | 322, 2,648 |
| 15 | 758, 1,830 | 334, 4,603 |
| 25 | 786, 3,062 | 313, 6,999 |
| 50 | 835, 5,110 | 273, 14,290 |

Together they reach about 1,130 opens a minute, about 19 new people a second, before the wait grows. Signed out alone reached about 1,600 a minute in round 3 (`docs/perf-probes/2026-12-16-r3/README.md`): signed-in opens now share the readers with signed-out ones, as the design expected.

### CPU, in % of one core (`raw/cpu.log`)

| Phase | `app` (writer) mean / max | `app-read` (3 processes) mean / max | `postgres` mean / max | load1 max |
|---|---|---|---|---|
| `signed_inline` | 19 / 99 | 148 / 248 | 25 / 41 | |
| `signed_open` | 77 / 150 | 118 / 199 | 26 / 46 | |
| `mixed` | 49 / 116 | 160 / 233 | 24 / 34 | 6.3 |

Before phase 1, the readers sat at 1% during the signed-in run. Now they carry most of it.

## What this means

Phase 2 removes the writer requests a signed-in open does not need at once: the two inbox pages become one unread count, and the fal key loads only where it shows. With one person opening, that takes about 35 ms of the writer's roughly 70 ms per open (the unread count costs a few ms back). The wallet, config and health stay; the next step for them is serving `/api/config` and `/api/health` from the readers.

**Caveat.** As before, the probe accounts are new, with no history, follows or messages. Real users may cost more per open.

## How to run it again

As in `docs/perf-probes/2026-12-17-signed-in/README.md`, with this folder's `signed_probe.py` and `run-probe.sh`. The runner here runs `signed_inline`, `signed_open` and `mixed`. The `mixed` target gives each signed-out request its own `CF-Connecting-IP`, so no per-IP limit applies.

## Files

- `signed_probe.py`: adds the `mixed` target to the 2026-12-17 probe.
- `run-probe.sh`: the gate, the accounts, the snapshots and the three phases.
- `raw/`: `signed.log`, `cpu.log`, `gate.log`, `snapshot.log`, `accounts.log`, `run.out`. They hold no tokens.
