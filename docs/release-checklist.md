# Release checklist — promoting `dev` to production

Use this list for every promotion of a `dev` commit to `main`, hotfixes included. A push to `main` deploys to `echomultiverse.com` (`docs/deploy-runbook.md`, "Automatic deploy from CI").

Commands on the VPS run in `/opt/echo`. Use `deploy/ecompose` wherever plain `docker compose` would go: it adds the secrets from Doppler (`docs/deploy-runbook.md` section 7).

Related docs:
- `docs/sit-runbook.md`: SIT, where every `dev` push deploys first, and "Backfill after promotion".
- `docs/incident-response.md`: rollback, migrations and the pre-deploy dump.
- `docs/manual-beta-checks.md`: the longer manual checks (two browsers, Quest).

## What CI enforces

These gates run without you. Each one stops the deploy, not the push: `main` still moves, but nothing reaches the VPS.

- **Promotion gate.** The `promotion-gate` job (`scripts/check_promotion.py`) passes only if the CI workflow already ran for this exact commit on a push to `dev` and concluded `success`. That run includes `make test`, the PostgreSQL and migration tests, the image build and scans, the SIT deploy and the SIT probe. A commit pushed straight to `main`, a commit whose `dev` run failed or is still running, and a `dev` commit that was not the tip of a push all get "refused".
- **Checks on `main`.** `test`, `postgres`, `docker` and `scans` run again on the same commit. The `deploy` job needs all of them and the gate.
- **Migration tests** (`tests/test_migrations.py`, SQLite in `make test` and PostgreSQL 16 in the `postgres` job): an empty database upgrades to head; head downgrades to base and upgrades again; the schema `origin/main` builds with its own migrations, filled with rows, upgrades to head and keeps its rows; and in each case the models match the migrations (no autogenerate diff). Each migration's own `tests/test_migration_*.py` also runs on PostgreSQL.
- **Build from that commit.** `deploy/deploy.sh` refuses a VPS checkout on another branch or with local changes to tracked files. It fast-forwards to the commit, then builds the image from it. On production the CI key's forced command (`deploy/ci-ssh-gate.sh`) only deploys a commit that is on `origin/main`, with that commit's own `deploy.sh`.

**Known gap.** The VPS builds its own image from the commit. It is not the image CI built and scanned. The base images are pinned by digest, `npm ci` follows `web/package-lock.json`, and the Python packages come from the hashed `requirements-lock.txt`, the same set CI tests and audits. The Debian packages (`ffmpeg` and the security updates in the `Dockerfile`) are not pinned. So a rebuild can still pick up a newer Debian package than the one CI tested. SIT builds the same commit hours earlier, so it can differ from production in the same way.

If the gate refuses a commit that did pass on `dev` (for example, the `dev` run was still going when you pushed), re-run the failed jobs of the `main` run once the `dev` run is green.

## Before promoting

1. **Pick the commit.** It must be the tip of a `dev` push, with a green CI run that includes `deploy to SIT`:
   ```bash
   gh run list --branch dev --workflow ci.yml -L 5
   ```
2. **Test it on SIT.** Check the changes by hand on `https://sit.echomultiverse.com`, and on the Quest when VR code changed (`docs/sit-runbook.md`, "Promotion").
3. **Read what changes on production:**
   ```bash
   git fetch origin
   git log --oneline origin/main..<sha>
   git diff --stat origin/main <sha> -- migrations/ deploy/ compose.yaml
   ```
   - **Migrations.** `deploy.sh` takes an age-encrypted pre-deploy dump by itself when `migrations/` changed, and refuses to deploy if the box has no `age` or no `BACKUP_AGE_RECIPIENT` in `/etc/echo-backup.env`. Read each new migration: does it rewrite or delete data, lock a big table, or need a backfill afterwards (`docs/sit-runbook.md`, "Backfill after promotion")? Does it have a working `downgrade()`? If it cannot be undone, write down how you would fix forward.
   - **Settings and secrets.** Compare `deploy/env.example`. Set any new required setting in `/opt/echo/.env`, and any new secret in Doppler's `prd` config (`docs/deploy-runbook.md` section 7), **before** promoting, or the boot check stops the app. A changed value needs `deploy/ecompose up -d app app-read` after the deploy (a restart does not reload the environment).
   - **`deploy/Caddyfile`.** Run `deploy/ecompose restart proxy` after the deploy (`docs/deploy-runbook.md` §6).
4. **Pick a quiet moment.** A deploy restarts the app and drops running jobs and staged uploads. Check the job queue in the Operations block of the `/moderation` Overview (admin only), or wait until it is empty.
5. **Write down the rollback point:** the production commit (`git rev-parse origin/main`) and, on the VPS, its image tag (`docker images echo-app`). The current schema revision is `EXPECTED_SCHEMA_REVISION` in `server/social/database.py` at that commit.
6. **Promote** with a fast-forward. Never force-push `main`:
   ```bash
   git push origin <sha>:refs/heads/main
   ```
7. **Watch the run:** `gh run watch` on the new `main` run. The deploy job ends with `deployed <short sha>` once `/api/readyz` answers on the new build.

## After the deploy: smoke checks

Do these within 15 minutes of `deployed`.

1. **Readiness.** `curl -fsS https://echomultiverse.com/api/readyz` returns 200 and `{"ok":true}`. It is 503 when the database, the schema revision, the output directory or the disk is not right; the reason is in the app log.
2. **The right build.** On the VPS: `deploy/ecompose ps` shows `app`, `app-read`, `proxy`, `postgres` and `cloudflared` up, `app` healthy. `deploy/ecompose exec app printenv GIT_SHA` prints the promoted commit.
3. **Sentry.** In project `videoextendersquare-server`, filter environment `production` and the new release (the commit SHA). Expect no new issue. The uptime monitor "ECHO production readyz" stays up.
4. **App log.** `deploy/ecompose logs --since 15m app app-read | grep -iE 'error|traceback'` shows nothing new.
5. **Key pages**, signed out, in a private window: `/`, `/reels` (a reel plays, the next one follows), `/explore`, one `/reels?post=<id>` share link, `/login`, `/support`. No console errors; media loads from `media.echomultiverse.com`.
6. **Signed in**: the feed shows your likes and follows, `/upload` opens, and one message sends. Publish a test post only if the release touched upload or publish, then delete it.
7. **Migrations**, if any: `deploy/ecompose exec app alembic current` shows the new head. Start the backfill checks if the migration needs one.
8. **Record it**: the commit and the time (ICT) in the deploy state line at the top of `docs/to-beta.md`.

## Rollback

Prefer fixing forward: a new commit on `dev`, through SIT, then promoted. Roll back when production is broken now and the fix is not ready. Full steps and the reasons: `docs/incident-response.md`, "Rollback" and "Migrations".

1. **No new migration** in the bad release (`git diff --stat <previous-sha> <bad-sha> -- migrations/` is empty). On the VPS, in `/opt/echo`:
   ```bash
   docker tag echo-app:<previous-short-sha> echo-app:latest
   deploy/ecompose --profile tunnel up -d --no-build
   ```
   Add `--profile extend-plus` when Extend+ is on.
2. **With a new migration**: downgrade first, **while the new image still runs**, then switch images:
   ```bash
   deploy/ecompose exec app alembic downgrade <previous-revision>
   docker tag echo-app:<previous-short-sha> echo-app:latest
   deploy/ecompose --profile tunnel up -d --no-build
   ```
   A downgrade drops the tables and columns the migration added, with their data. If the downgrade fails or the data matters, restore the pre-deploy dump (`~/pre-deploy-<time>.dump.age`, encrypted; the private key stays off the VPS) instead: `docs/incident-response.md`, "Restore a pre-deploy dump".
3. **Check** the rollback with smoke checks 1 to 5.
4. **Leave `main` where it is.** Do not force-push it back: the VPS checkout only fast-forwards, and the CI key only deploys commits on `origin/main`. The next promotion of a fixed `dev` commit moves both forward. Until then, do not re-run the `main` deploy, or it ships the bad build again.
5. **Write it up** (`docs/incident-response.md`, "After the incident").
