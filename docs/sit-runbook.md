# SIT runbook — sit.echomultiverse.com

SIT is a second copy of the app, on the prod VPS, that every push to `dev` deploys to. The CI job `deploy-sit` waits for every check, deploys the `dev` commit as the unix user `echosit`, and then runs `scripts/verify_staging.cjs` against `https://sit.echomultiverse.com`. Promote to `main` only a commit whose `deploy-sit` job is green.

How SIT is kept away from prod:
- `echosit` has its own **rootless Docker daemon**. It is not in the `docker` group and has no sudo, so it cannot reach prod's daemon, images or volumes.
- A **systemd slice** caps its CPU and memory, image builds included, and gives prod about 5x the CPU under contention.
- An **nftables rule** stops `echosit` (and SIT's containers) from connecting to prod's app, proxy and Postgres.
- The **GitHub `sit` environment** holds only `echosit`'s key, and only `dev` may deploy through it.

Files:
- `deploy/compose.sit.yaml`: the compose override (OOM priority, memory split, Mailpit).
- `deploy/env.sit.example`: the SIT `.env` template.
- `deploy/sit/`: the host config this runbook installs.
- `docs/archive/superpowers/specs/2026-11-12-sit-environment-design.md`: the design and its reasons.

## One-time setup

An admin with sudo does every step, in this order. Steps 0 and 6–7 happen outside the VPS.

### 0. GitHub

In Settings → Environments:
- `production`: Deployment branches and tags → Selected branches → `main` only. Without this, a `dev` commit could edit `ci.yml`, declare `environment: production` and read the prod SSH key.
- Create `sit`: Selected branches → `dev` only. Add these secrets:
  - `VPS_HOST`, `VPS_KNOWN_HOSTS`: copies of the `production` values.
  - `VPS_SIT_USER`: `echosit`.
  - `VPS_SIT_SSH_KEY`: the private half of a new key pair (step 1), used only by SIT.
  - `SIT_PROBE_EMAIL`, `SIT_PROBE_PEER`, `SIT_PROBE_PASSWORD`: the probe accounts (step 6).

There are no repo-level secrets; keep it that way.

Do this step before the first push to `dev` that carries the `deploy-sit` job. GitHub creates a missing environment on first use, with no branch rule and no secrets.

### 1. The user

```bash
sudo useradd --create-home --shell /bin/bash echosit    # no password: SSH keys only
grep echosit /etc/subuid /etc/subgid                    # rootless Docker needs both ranges
sudo install -d -m 700 -o echosit -g echosit ~echosit/.ssh
ssh-keygen -t ed25519 -N '' -C echosit-ci -f echosit_ci # on your machine; private half -> VPS_SIT_SSH_KEY
echo echosit | sudo tee -a /etc/cron.deny /etc/at.deny  # cron and at jobs would run outside echosit's slice
sudo -u echosit crontab -l                              # must say echosit is not allowed
sudo sshd -T | grep -i '^allowusers'                    # if this prints a list, add echosit to AllowUsers
```

Write `~echosit/.ssh/authorized_keys` (owner `echosit`, mode 600). The CI key gets `restrict`, which drops forwarding and the pty:

```
restrict ssh-ed25519 AAAA... echosit-ci
ssh-ed25519 AAAA... you@laptop
```

The second line is optional: your own key, without `restrict`, so you can log in as `echosit`. Do the `echosit` steps below over that SSH login. `sudo -u echosit` gives no systemd user session, and `systemctl --user` fails there.

### 2. Rootless Docker

Check every command against Docker's rootless docs (docs.docker.com/engine/security/rootless) for the package on the box. Section 2 of `docs/deploy-runbook.md` installed `docker-ce` from Docker's repo. Debian's `docker.io` package differs.

Simulate the install first. An upgrade of `docker-ce`, `docker-ce-cli` or `containerd.io` restarts prod's daemon:

```bash
sudo apt-get -s install docker-ce-rootless-extras uidmap dbus-user-session slirp4netns nftables | grep '^Inst'
```

If the output lists one of those three packages, pin `docker-ce-rootless-extras` to the installed `docker-ce` version (`docker-ce-rootless-extras="$(dpkg-query -W -f='${Version}' docker-ce)"`) and simulate again. Then install:

```bash
sudo apt-get install docker-ce-rootless-extras uidmap dbus-user-session slirp4netns nftables

# The two host-wide changes and echosit's own limits (deploy/sit/).
uid="$(id -u echosit)"
sudo install -D -m 644 deploy/sit/delegate.conf /etc/systemd/system/user@.service.d/delegate.conf
sudo install -D -m 644 deploy/sit/user-slice.conf /etc/systemd/system/user.slice.d/50-sit-priority.conf
sudo install -D -m 644 deploy/sit/echosit-slice.conf "/etc/systemd/system/user-$uid.slice.d/50-sit-limits.conf"
sudo systemctl daemon-reload
sudo loginctl enable-linger echosit    # echosit's user manager, and its daemon, run without a login
```

Run the `deploy/sit/` commands from a directory that holds the `dev` copies of those files. Before SIT's first promotion, `main` (and so `/opt/echo`) does not have them yet:

```bash
sudo -u <prod-user> git -C /opt/echo fetch --quiet origin dev    # moves only origin/dev, not the checkout
cd "$(mktemp -d)" && mkdir -p deploy/sit
for f in delegate.conf user-slice.conf echosit-slice.conf echosit.nft echosit-nft.service user-at-nft.conf; do
  git -C /opt/echo show "origin/dev:deploy/sit/$f" > "deploy/sit/$f"
done
```

After the first promotion, `/opt/echo` has them and this is not needed.

Then, logged in as `echosit`:

```bash
dockerd-rootless-setuptool.sh install
systemctl --user enable --now docker
echo 'export DOCKER_HOST=unix:///run/user/'"$(id -u)"'/docker.sock' >> ~/.bashrc
export DOCKER_HOST="unix:///run/user/$(id -u)/docker.sock"
docker info
cat "/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers"
```

Expected:
- `docker info`: Security Options lists `rootless`, Cgroup Version is `2`, and there is no `WARNING: No cpu ...` or `No memory limit support` line.
- `cgroup.controllers` lists `cpuset cpu io memory pids`.

As the admin, `systemctl show "user-$uid.slice" -p CPUWeight -p CPUQuotaPerSecUSec -p MemoryHigh -p MemoryMax` shows the values from `echosit-slice.conf`.

**Rollback** of the two host-wide changes:

```bash
sudo rm /etc/systemd/system/user@.service.d/delegate.conf
sudo rm /etc/systemd/system/user.slice.d/50-sit-priority.conf
sudo systemctl daemon-reload
```

Remove echosit's own limits with `sudo systemctl revert "user-$(id -u echosit).slice"`.

### 3. Measure before settling the numbers

On prod, at idle and again during a video encode:

```bash
docker stats --no-stream
free -m
df -h
docker system df
```

- Memory: if idle prod plus SIT's 3 GB (`MemoryMax`) leaves no headroom on the 8 GB box, lower `MemoryHigh` and `MemoryMax` in `echosit-slice.conf`. Or have `deploy.sh` stop the SIT stack before it builds when `DEPLOY_BRANCH` is not `main`. A SIT outage during a deploy is fine.
- Disk: the rootless daemon shares no layers with the root one. It stores a second copy of the images, the build cache and the whisper model. `deploy.sh` keeps SIT's newest 3 image tags and prunes build cache older than 72 h.

Re-run `docker stats --no-stream` and `free -m` once SIT is up (step 5).

### 4. nftables and the isolation checks

Confirm prod's bridges sit inside `172.16.0.0/12`, the range the rule blocks:

```bash
docker network inspect $(docker network ls -q) --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}'
```

The box's firewall is ufw. Do not enable `nftables.service` or add to `/etc/nftables.conf`: Debian's stock file starts with `flush ruleset`, which would wipe ufw's and Docker's rules at boot. `deploy/sit/echosit.nft` touches only its own table, and its own unit loads it:

`echosit.nft` is a template. The rule matches echosit's uid and its whole subuid range (`@ECHOSIT_UID@`, `@ECHOSIT_SUBUIDS@`): echosit can enter a user namespace, switch to a subuid and still use the host's network. `/etc/subuid` must have exactly one `echosit` line.

```bash
uid="$(id -u echosit)"
subuids="$(awk -F: '$1 == "echosit" { print $2 "-" ($2 + $3 - 1) }' /etc/subuid)"
sed -e "s/@ECHOSIT_UID@/$uid/" -e "s/@ECHOSIT_SUBUIDS@/$subuids/" deploy/sit/echosit.nft > echosit.nft
sudo nft -c -f echosit.nft                             # syntax check, changes nothing
sudo install -m 644 echosit.nft /etc/echosit.nft
sudo install -m 644 deploy/sit/echosit-nft.service /etc/systemd/system/echosit-nft.service
systemctl cat user@.service | grep After=              # must name systemd-user-sessions.service
sudo systemctl daemon-reload
sudo systemctl enable --now echosit-nft.service
sudo nft list table inet echosit_guard
# Fail closed: echosit's user manager, and its Docker daemon, need the guard.
sudo install -D -m 644 deploy/sit/user-at-nft.conf "/etc/systemd/system/user@$uid.service.d/10-echosit-nft.conf"
sudo systemctl daemon-reload
systemctl show "user@$uid.service" -p Requires         # lists echosit-nft.service
```

The unit runs `Before=systemd-user-sessions.service`, so the rule is in place before echosit's user manager starts its daemon. If `user@.service` is not ordered after `systemd-user-sessions.service`, change the unit's `Before=` to match. The `user-at-nft.conf` drop-in stops echosit's user manager whenever the guard is not loaded.

Find prod Postgres's address on its bridge, for the checks below:

```bash
docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' $(docker compose -f /opt/echo/compose.yaml ps -q postgres)
```

Isolation checks. Each command must fail, except the last:

```bash
for f in /opt/echo/.env*; do sudo -u echosit cat "$f"; done   # Permission denied for every file
sudo -u echosit cat /opt/echo/.git/config            # Permission denied, or a remote URL with no token in it
sudo -u echosit ls ~<prod-user>                      # Permission denied (VPS_USER's home: dumps, rclone config)
sudo -u echosit docker -H unix:///var/run/docker.sock ps   # permission denied
sudo -u echosit ls /var/lib/docker                   # Permission denied
sudo -u echosit curl -sS -m 5 http://127.0.0.1:8000/api/readyz   # Connection refused
sudo -u echosit curl -sS -m 5 http://127.0.0.1:8080/              # Connection refused
sudo -u echosit bash -c 'echo > /dev/tcp/<prod-pg-ip>/5432'        # Connection refused
sudo -u echosit curl -fsS -m 5 http://127.0.0.1:8001/api/readyz  # 200, once step 5 has run
```

Logged in as `echosit`, the subuid route must be blocked too (util-linux 2.38 or later). It must print `Connection refused`:

```bash
unshare --user --map-root-user --map-auto setpriv --reuid=1 --regid=1 --clear-groups \
  bash -c 'echo > /dev/tcp/127.0.0.1/8000'
```

Once step 5 has run, check from inside a SIT container too. As `echosit` in `~/echo-sit`, this must fail:

```bash
docker compose exec app python -c "import socket; socket.create_connection(('<prod-pg-ip>', 5432), timeout=5)"
```

**Rollback:** remove the `user@$uid.service.d/10-echosit-nft.conf` drop-in and run `sudo systemctl daemon-reload` first; otherwise the next step also stops echosit's user manager. Then `sudo systemctl disable --now echosit-nft.service` deletes the table. Then remove `/etc/echosit.nft` and the unit file.

### 5. First start

Logged in as `echosit`:

Give `echosit` its own read-only deploy key for the repo. Never a personal access token, and never prod's key:

```bash
ssh-keygen -t ed25519 -N '' -C echosit-github -f ~/.ssh/github_ro
printf 'Host github.com\n  IdentityFile ~/.ssh/github_ro\n  IdentitiesOnly yes\n' >> ~/.ssh/config
cat ~/.ssh/github_ro.pub    # GitHub: Settings -> Deploy keys -> Add, "Allow write access" unticked
```

```bash
git clone git@github.com:<owner>/<repo>.git ~/echo-sit && cd ~/echo-sit
git checkout dev
git fetch origin dev                               # must work: every deploy runs it
cp deploy/env.sit.example .env && chmod 600 .env   # fill in every <...>
docker compose up -d --build
curl -fsS http://127.0.0.1:8001/api/readyz
docker compose --profile tunnel up -d              # start SIT's cloudflared
```

`.env` notes:
- `COMPOSE_FILE` in it adds `deploy/compose.sit.yaml`, so plain `docker compose` commands pick up the override.
- Since 2026-12-17 SIT's secrets live in Doppler config `sit`, and `.env` holds settings only. The read-only service token is `~/.config/echo/doppler-token` (mode 600). Run every compose command as `deploy/ecompose ...`; plain `docker compose` stops on the missing `POSTGRES_PASSWORD`. Adding, rotating and restoring: `docs/deploy-runbook.md` section 7.
- Generate fresh secrets with `openssl rand`, as for prod. Never reuse prod's.
- The R2 keys are SIT's own bucket token (Cloudflare checklist below).

The CI deploy reads `SX_APP_PORT=8001` from this `.env` for its readiness check.

### 6. Probe accounts

Registering needs the verification mail, which only SIT's Mailpit sees. Create the two accounts once from your machine, through a tunnel to Mailpit:

```bash
ssh -L 8025:127.0.0.1:8025 echosit@<vps>     # leave it open
node scripts/verify_staging.cjs \
  --app https://sit.echomultiverse.com --media https://sit-media.echomultiverse.com \
  --email <probe-email> --peer <probe-peer-email> --password <probe-password> \
  --mailpit http://127.0.0.1:8025 --open-signup
```

Both addresses must be in `SX_REGISTRATION_ALLOWLIST`. Store them, and the password, as `SIT_PROBE_EMAIL`, `SIT_PROBE_PEER` and `SIT_PROBE_PASSWORD` in the `sit` environment. From then on, CI runs only log in.

The probe accounts count as `new` for the first `SX_TRUST_NEW_HOURS`, which caps publishes at 2 an hour. SIT's `.env` raises the `SX_NEW_PUBLISH_*` and `SX_NEW_UPLOAD_HOURLY_MAX` limits (see `deploy/env.sit.example`) so a run of dev pushes still passes.

The same tunnel opens Mailpit's UI at `http://127.0.0.1:8025` for password resets.

### 7. Sentry

SIT reports to the same Sentry project with `environment=sit`. The three alert rules (watchdog and low disk, high-priority issues, Seer pull requests) have their environment set to `production` (done 2026-11-13), so SIT errors do not page you. Give any new alert rule the same environment.

## Cloudflare checklist

Mirrors `docs/deploy-runbook.md` §Cloudflare.

**Status 2026-12-09:** SIT has run on these since 2026-11 (CI probe 26/26 through Cloudflare Access on 2026-11-29; `sit.echomultiverse.com` answers 302 to the Access login, and `sit-media.echomultiverse.com` answers through R2). The boxes were not ticked step by step; confirm each one in the Cloudflare dashboard before ticking it.

- [ ] Tunnel `echo-sit`. Put its connector token into `TUNNEL_TOKEN`. Add the public hostname `sit.echomultiverse.com` with service `http://proxy:8000`, as prod uses. Leave HTTP Host Header empty. SIT's `cloudflared` runs on the SIT daemon's network, so `proxy` resolves to the SIT proxy.
- [ ] R2 bucket for SIT public media, location hint `apac`:
  - custom domain `sit-media.echomultiverse.com`
  - a 30-day lifecycle rule on `jobs/`
  - no CORS policy on the bucket: the Transform Rule below sets `Access-Control-Allow-Origin`, and a bucket policy would add a second copy of the header, which browsers reject and the probe flags
  - an app token scoped to this bucket only, with its four values in the SIT `.env`
- [ ] Private R2 bucket for SIT's Extend+ GPU files, location hint `apac`: no public access, no custom domain, no CORS, a 2-day lifecycle rule on `extend-plus/`, and added to the SIT app token. Its name goes in `SX_GPU_BUCKET`. Never prod's GPU bucket. Setup and switches: `docs/deploy-runbook.md` §Extend+.
- [x] Private R2 bucket `echo-sit-logs` for SIT's upload logs and direct uploads, location hint `apac` (2026-12-21): no public access, no custom domain, its own log-only token (Object Read & Write on this bucket only) in Doppler `sit` as `R2_LOG_ACCESS_KEY_ID` and `R2_LOG_SECRET_ACCESS_KEY`. Never prod's log bucket or token. Rules:
  - CORS: allowed origin `https://sit.echomultiverse.com`, method `PUT`, allowed header `content-type`, max age 3600
  - lifecycle: delete `incoming/` after 1 day (unclaimed direct uploads)
- [ ] Transform Rule on `sit-media`: set a static `Access-Control-Allow-Origin: https://sit.echomultiverse.com` and `Vary: Origin`.
- [ ] Transform Rule on `sit`: set `X-Robots-Tag: noindex, nofollow`.
- [ ] Cache Rules: add the SIT hostnames to rule 1 (the `/api/` bypass) and rule 2 (cache everything for media), with `http.host in {...}`.

## Promotion

1. Merge feature branches into `dev`, as today. CI deploys SIT and runs the probe.
2. Test by hand on `https://sit.echomultiverse.com`, including on the Quest.
3. Fast-forward `main` to the tested `dev` commit, with `git push origin <sha>:main`, or with `git merge --ff-only` and a push. Never move `main` to a SHA whose `deploy-sit` job is not green.
4. The prod deploy job runs on the same SHA, rebuilt on the VPS. Its `promotion-gate` job refuses the deploy unless that SHA's `dev` run passed, `deploy-sit` included.
5. Hotfixes take the same path: into `dev`, through SIT, then onto `main`. Nothing is pushed straight to `main`, so the fast-forward always works.

GitHub does not stop the push itself: `main` still moves, but the deploy is refused. Branch protection with required checks on `main` would refuse the push too; it is not set. The full list: `docs/release-checklist.md`.

## Backfill after promotion

The first promotion that carries migration `20261206_0033` marks every live video post `copies_state='pending'`. The prod media worker then builds each post's copies from its master, new uploads first. Existing posts stay live on their old files the whole time.

1. **Before promotion**, check that the worker can reach every master. In `/opt/echo` on the VPS:

   ```bash
   git fetch origin dev
   git show origin/dev:scripts/backfill_preflight.py | docker compose exec -T app python -
   ```

   (`scripts/` is not in the image, and before promotion the checkout is on `main`, which does not have the script yet: it is piped in from `dev`.) It is read-only and runs on the old image too, where `pending` and `failed` print as `null`. It prints the number of videos the migration will queue (published or processing), their total minutes, how many sit outside `uploads/`, and every post whose master is neither in `output/` nor in R2 (`unreachable`); it exits 1 when that list is not empty. Fix or note each unreachable post before promoting: the worker would spend its 3 attempts on it and mark it `failed`.
2. **Expect a long run.** Prod held 51 minutes of video at the last count. The worker spends 2–11 s per second of video (see "Media worker memory" below), so about 2 to 9 hours.
3. **Watch progress** in `docker compose exec postgres psql -U echo echo`:

   ```sql
   SELECT copies_state, count(*) FROM posts WHERE media_type='video' AND deleted_at IS NULL GROUP BY 1;
   ```

   Worker logs: `docker compose logs --tail 100 media-worker`.
4. **A failed copy job does not hide a published post.** After 3 attempts it is `copies_state='failed'` and keeps playing its old files. Fix the cause, then requeue it:

   ```sql
   UPDATE posts SET copies_state='pending', copies_attempts=0, copies_claimed_at=NULL, status=CASE WHEN status='failed' THEN 'processing' ELSE status END WHERE id='<id>';
   ```

   The `CASE` brings a new upload the worker failed (`status='failed'`) back to `processing`, so it appears once its copies exist; a published post stays published.
5. **Only when `pending` and `failed` are both 0** may the branch that removes the old readers (`feat/drop-legacy-readers`) go to `dev`. Until then the feed still serves the old `-preview.mp4` files, and a `failed` post may have nothing else a browser without HEVC can play. Fix and requeue each `failed` post until it is `ready`, or delete it.

## Day-to-day

In `~/echo-sit` as `echosit`, `docker compose` below means `deploy/ecompose` (secrets come from Doppler; `docs/deploy-runbook.md` section 7).

- Stop SIT and free its RAM: `docker compose stop` as `echosit` in `~/echo-sit`. The next `dev` deploy starts it again (`up -d`).
- Logs: `docker compose logs --tail 100 app` as `echosit` in `~/echo-sit`.
- Rollback to an earlier SIT build: `deploy.sh` keeps 3 `echo-app:<sha>` tags (the new one, the one it replaced and the newest other), pruned only after the new build is ready. Production keeps 5. Retag one as `echo-app:latest`, then run `docker compose up -d`.
- Media worker (`media-worker` service, `server/media_worker.py`): builds every video post's copies (`-2k.mp4` headset, `-mono.mp4` 2D, `-explore.mp4`, `-poster.jpg`) in one ffmpeg pass, outside the app, under its own memory limit (1792m on SIT, 2g on prod). Logs: `docker compose logs --tail 100 media-worker`. Queue: `posts.copies_state` (`pending`, `ready`, `failed`); new posts go before the backfill. Requeue one post: `UPDATE posts SET copies_state='pending', copies_attempts=0, copies_claimed_at=NULL, status=CASE WHEN status='failed' THEN 'processing' ELSE status END WHERE id='<id>';` in `docker compose exec postgres psql -U echo echo`.
- Use SIT to try the "anonymous list responses" Cache Rule before it goes on prod (`docs/deploy-runbook.md`).

## Known limits

- The disk is shared and not split by user. If SIT fills it, prod is hurt too. `SX_DISK_MIN_FREE_GB=10` and the tag pruning reduce this risk, but do not remove it.
- `io.weight` takes effect only under the BFQ scheduler. The VPS disk most likely uses `none` or `mq-deadline`, so SIT disk I/O is probably not deprioritised.
- Rootless networking (slirp4netns or pasta) is slower than the root bridge. That is acceptable for SIT.
- SIT has no platform fal key: platform generation reports "temporarily unavailable". A tester's own fal key (BYOK) still works.
- `web/index.html` preconnects to `media.echomultiverse.com`. On SIT this does nothing useful and causes no harm.

## Media worker memory (measured 2026-12-06)

Prod image, `docker run --memory 1792m --cpus 2`, the worker's one pass plus its poster cut. Peak is ffmpeg's max RSS; no run was OOM-killed.

| Sample | Peak | Time |
|---|---|---|
| Q360 3840×7680 TB, 10-bit HEVC, 5.4 s | 1382 MB | 61 s |
| 8K SBS 7680×3840 HEVC, 6 s | 1214 MB | 23 s |
| 5.7K 360 5760×2880 HEVC, 5 s | 1034 MB | 13 s |
| 4K phone 3840×2160 H.264, rotated, 5 s | 792 MB | 9 s |
| MV-HEVC fixture | 170 MB | 1 s |

- Most of the peak is the HEVC decoder (0.5–0.6 GB on 8K) and the 4096 px headset encoder. The headset encoder runs with `sliced-threads=1:rc-lookahead=5` (`server/media_copies.py`), which saves ~300 MB.
- The poster is cut from the finished grid clip, not by a branch of the pass: a branch that waits for its frame made ffmpeg hold about 1 s of every branch's frames (+620 MB on 8K).
- Limits: 1792m on SIT (SIT's other containers use ~1.25 GB of the 3 GB slice), 2g on prod.

Upload detection (frame grabs in the app): one decoder thread, keyframes only, frames at most 2048 px. Q360: 313 MB (was 1.85 GB). A clip with a single keyframe falls back to decoding every frame on one thread: ~500 MB on 8K (was 1.4 GB).

### Live check on SIT (2026-12-06, 05:00–05:30 ICT)

- Uploads: fisheye SBS 180, back-to-back 360, EAC, right-eye-first SBS, squeezed (1.333), pitch/roll-tilted 360, a rotated phone clip and no-audio clips. Every post was hidden while processing ("Getting ready…" for the owner only, absent from `/api/reels`) and went live once its copies existed. The worker built each in 10–21 s.
- App memory stayed at 1.0–1.08 GB (`docker stats`) while the worker ran; the worker peaked at 1.1 GB.
- Quest 3S: 2D played each post's `-mono.mp4`; VR played the master with the right geometry (fisheye unwarped, EAC unfolded, tilt levelled, squeezed target square, rotated clip portrait). A media error on the master moved VR to the `-2k.mp4` copy at the same playhead.
- A `_00_`/`_10_` pair was refused with the export message.
- OOM drill (worker `mem_limit: 300m`): ffmpeg was killed 3 times, the post went `failed` ("Couldn't prepare this video. Upload it again." for the owner), the app stayed healthy and the worker process kept running. Limit restored to 1792m.
- Backfill: SIT's one existing video drained to `ready` on the first start; it plays its 2D copy in 2D and its master in VR.
