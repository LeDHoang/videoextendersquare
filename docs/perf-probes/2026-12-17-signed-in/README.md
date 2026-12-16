# Signed-in capacity probe, 2026-12-17

Every earlier probe ran signed out. This one measures signed-in visitors, using 100 probe accounts. The 2026-12-16 probes cover the signed-out side (`docs/perf-probes/2026-12-16-r3/README.md`).

**Release and timing.**
- Production ran `186524e5`, deployed by another session at about 23:59 ICT on 12-16, after `0cb262b3`.
- The probe ran from 00:10 to 00:21 ICT on 12-17, through the proxy on the VPS loopback. It started at a load1 of 0.16.
- Every request in every step returned 200, every message stream included. The run stopped only at its last step.

## The short answer

- **New signed-in people: about 4–5 a second (about 270 a minute) at most.** Below that, the wait for the first reel stays under 1.5 s for 95% of opens. At 5 people opening back to back, the slowest 5% waited 1.4 s. At 10, they waited 2.5 s.
- **One signed-in person alone waits about 0.25 s, with the slowest 5% at 0.33 s**, measured on the server. Signed out, it is about 0.1 s.
- **Signed-in `player-inline` alone peaks at about 10 a second (600 a minute)**, against 29–31 signed out. All signed-in requests run on the one writer process, on one CPU core.
- **People online are not the limit up to 800.** With 800 message streams held open, the open time did not change: p95 513 ms, against 546 ms with none. Postgres CPU rose from about 14% to 37–44% of a core. Above 800 was not tested.
- **The earlier estimate was too high.** It assumed about 600–700 signed-in opens a minute. A signed-in open sends 12 requests that the edge does not cache, about 0.25 s of writer CPU in all.

## Where a signed-in open spends its time

Median per request with one person opening (`signed_open` at 1):

| Request | ms |
|---|---|
| `player-inline` | 106 |
| `/api/reels` (the 60-reel list) | 48 |
| `/api/messages/bootstrap` ×2 | 32 |
| `/api/billing/wallet` | 12 |
| `/api/config` | 11 |
| `/api/account/fal-key` | 9 |
| `/api/auth/me` | 7 |
| `/reels`, `health`, `catalog`, `capabilities` | 15 |

`player-inline` and the 60-reel list are 60% of the open.

## Results

### `signed_inline`: `player-inline` alone, signed in

| Connections | rps | p95 ms |
|---|---|---|
| 1 | 9.3 | 126 |
| 2 | 9.5 | 256 |
| 5 | 9.7 | 636 |
| 10 | 10.0 | 1,101 |
| 25 | 9.8 | 2,743 |
| 50 | 9.7 | 5,219 |

### `signed_open`: the signed-in open, 12 requests

| People opening back to back | Opens a minute | Open p50 / p95 ms |
|---|---|---|
| 1 | 237 | 245 / 327 |
| 2 | 276 | 412 / 529 |
| 5 | 267 | 1,087 / 1,424 |
| 8 | 269 | 1,711 / 2,219 |
| 10 | 274 | 2,146 / 2,521 |
| 15 | 260 | 3,383 / 3,899 |
| 25 | 271 | 5,318 / 6,613 |
| 50 | 280 | 9,878 / 13,900 |

### `online`: message streams held open while 2 people open back to back

| Streams | Opens a minute | Open p95 ms |
|---|---|---|
| 0 | 264 | 546 |
| 50 | 277 | 513 |
| 100 | 275 | 541 |
| 200 | 291 | 505 |
| 400 | 233 | 733 |
| 800 | 280 | 513 |

The 400 step is the only slower one, and 800 is not, so it reads as noise. Each signed-in tab holds one stream (`/api/messages/events`), and each stream asks the database once a second.

### CPU, in % of one core (`raw/cpu.log`)

| Phase | `app` (writer) mean / max | `postgres` mean / max | load1 |
|---|---|---|---|
| `signed_inline` | 83 / 130 | 10 / 14 | 1.3 |
| `signed_open` | 102 / 169 | 14 / 26 | 1.8 |
| `online` | 79 / 211 | 12 / 44 | 1.6 |

The readers sat idle at 1%. The box stayed at load1 1.3–1.8 of 4, so the limit is the one writer process, not the box. The writer went above 100% a few times, with its memory doubling to about 375 MiB for one sample. That reads as a short-lived second process in the container; this run does not explain it.

## What this means

Signed-in capacity is about a sixth of signed-out capacity, and it is set by one process on one core while three cores sit idle. In order of effect:

1. **Let the readers serve signed-in reads** (`player-inline`, `/api/reels`, the feed), with a way for people to see their own likes and comments at once. That spreads signed-in opens over the 3 reader cores.
2. **Drop or defer the 60-reel `/api/reels` list on the reels page.** The player builds its own feed, and the list is about 20% of a signed-in open.
3. **Make `player-inline` cheaper for everyone**: R1 and R6 in `docs/perf-probes/2026-12-15-redesign.md`.

**Caveat.** The probe accounts are new, so they take the cold-start ranking path, with no history, follows or messages. Real users with history may cost more per open.

## How to run it again

The probe needs the owner's go-ahead: it signs in 100 accounts and loads the production writer for about 11 minutes.

1. Copy `scripts/probe_accounts.py`, `signed_probe.py` and `run-probe.sh` to `/tmp/probe-20261217-signed` (or a new folder, and change `D` in `run-probe.sh`) on the VPS.
2. Start it detached: `cd <folder> && setsid -f sh run-probe.sh > run.log 2>&1 < /dev/null`.
3. Wait for the file `done`, then copy back `signed.log`, `cpu.log`, `gate.log`, `snapshot.log` and `accounts.log`.

**What the run does:**
- **Before the steps:** it waits for load1 < 0.5. Then it enables `probe_001` to `probe_100` and writes their session tokens to a 0600 file in the folder.
- **During the steps:** `signed_probe.py` checks that every token signs in as its own account, and stops otherwise. A bad cookie would still answer 200, as an anonymous visitor.
- **At any exit:** it disables the accounts, which revokes every token, and deletes the token file.

**About the probe accounts:**
- Each has `account_type` "probe", no email and no password, so nobody can sign in to them.
- While disabled, the sitemap, search, profiles and creator suggestions do not list them.
- Counts of real accounts skip them.
- `tests/test_probe_accounts.py` covers all of this.

## Files

- `signed_probe.py`: the three targets and the sign-in check.
- `run-probe.sh`: the gate, the accounts, the snapshots and the three phases.
- `raw/`: `signed.log`, `cpu.log`, `gate.log`, `snapshot.log`, `accounts.log`. They hold no tokens.
- `scripts/probe_accounts.py`: makes, enables and disables the probe accounts.
