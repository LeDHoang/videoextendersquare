# Incident response — invite-only beta

One operator is on call for the beta. This page is what to do when something breaks.
Commands run on the VPS in `/opt/echo` (`docs/deploy-runbook.md`).
Once the box has a Doppler token (`docs/deploy-runbook.md` section 7), run `deploy/ecompose` wherever this page says `docker compose`.

## Alerts

| Source | Fires on | Where it comes from |
|---|---|---|
| Sentry uptime monitor "ECHO production readyz" | `/api/readyz` not 200 (app down, or DB unreachable: 503) | `docs/deploy-runbook.md` §Alerts |
| Sentry | New or spiking server errors, tagged with `GIT_SHA` and the request ID | `SENTRY_DSN` |
| Sentry (browser project) | Crashes in the web app and the VR player, desktop and headset | `SENTRY_BROWSER_DSN`; reading a stack: §Browser crash stacks |
| Sentry (`ALERT …` from `sx.alerts`) | Watchdog thresholds, at most once per alert per 15 min: 5xx rate ≥ 5% or p95 ≥ 2 s over 5 min, job queue full, DB pool exhausted, ≥ 3 processing failures in 5 min, report or sign-up spike (hour vs previous hour). Each alert key is its own Sentry issue (fingerprint `sx-alert`, key), and the rule "Server watchdog: ALERT / Low disk space" emails on every production event, at most once per issue per 30 min | `server/metrics.py`, `SX_ALERT_*` in `RUNNING.md` |
| Sentry (`ALERT account_…` from `sx.alerts`) | One account or identity over a limit, once per account per cooldown: credits reserved in the last hour, accounts signed in from one IP or one device in 24 h, credits spent by an account younger than 24 h. Also several people reporting one target (24 h) or one account (7 days), and a burst of posts, comments and messages from a new account. An admin scales these limits with Moderation ▸ Overview ▸ Alert sensitivity. The same rows show on Moderation ▸ Overview ▸ Flagged accounts | `_per_account_alerts` in `server/metrics.py`, `GET /api/moderation/stats/accounts` |
| Sentry (`Low disk space …`) | Free space on the data or output volume below `SX_DISK_MIN_FREE_GB` (checked every 15 min) | `_check_disk` in `server/app.py` |
| fal.ai | Spend limit or spend alert on the platform `FAL_KEY` | fal.ai dashboard |
| Sentry Crons (`echo-backup`) | Nightly backup failed or did not run | `BACKUP_SENTRY_CRON_URL` |
| healthchecks.io (optional) | Nightly backup failed or did not run | `BACKUP_PING_URL` |
| Support inbox | A user writes in (`SX_SUPPORT_EMAIL`) | `docs/moderation-runbook.md` |

For live numbers, an admin can open the Moderation ▸ Overview tab (Operations block) or
`GET /api/ops/metrics`: requests, 5xx and p95 by route over the last 5 min, job queue, DB pool, open SSE streams,
failure counters and disk. The numbers are per process and reset on restart.

## Severity

| Level | Meaning | Examples | Response |
|---|---|---|---|
| SEV1 | Site down, data loss or exposure, or an illegal-content emergency | readyz 503 for more than 5 min; leaked secret; wrong user sees private data; CSAM report | Start now. Tell invitees within 1 hour. |
| SEV2 | A core feature is broken for everyone | Publishing fails; DMs fail; media does not load; fal spend runaway | Start within 4 hours. Tell invitees if it lasts over 4 hours. |
| SEV3 | Degraded or limited to a few users | One job type failing; slow Explore; map tiles offline | Next working day. |

## First 15 minutes

1. **Look.** Is it down for everyone?
   ```bash
   curl -fsS https://<domain>/api/readyz; curl -fsS http://127.0.0.1:8000/api/readyz
   docker compose ps
   docker compose logs --tail=200 app
   ```
   If the public URL fails but loopback works, the problem is the Tunnel or
   Cloudflare (`docker compose logs cloudflared`, the Cloudflare status page).
2. **Note the start time** and what changed last: a deploy (`git log -1`), a
   config change, an env value, or a provider outage (Cloudflare, OVHcloud, fal.ai).
3. **Stop the bleeding** before finding the root cause:
   - bad deploy: roll back (below);
   - fal.ai spend runaway: revoke or rotate `FAL_KEY` in the fal dashboard, set
     `FAL_KEY=` in `.env`, then `docker compose up -d app` (local engines keep working);
   - abuse from one account: suspend it from `/moderation`;
   - abuse from many accounts, or any runaway you cannot pin down: an admin opens
     `/moderation` Overview, KILL SWITCHES. PAUSE FREE USAGE stops free jobs,
     publishing and Explore previews; PAUSE ALL PROCESSING also stops cloud jobs and
     uploads. Tick "also cancel queued and running jobs" to stop work already in the
     queue (reserved credits are released). No deploy; it applies to the next
     request, survives a restart and is in the audit log. RESUME when it is over;
   - disk full: `df -h /`, then `docker system prune` (images and build cache only;
     never `-a --volumes`);
   - database down: `docker compose logs postgres`, then `docker compose restart postgres`.
4. **Leaked secret:** rotate it now. `SX_SECURITY_SECRET` rotation signs everyone
   out. `SX_MESSAGE_ENCRYPTION_KEY` and `SX_FAL_KEY_ENCRYPTION_KEY` **cannot** be
   rotated without losing the data they encrypt; treat a leak of either as SEV1,
   restrict VPS access and get advice before changing them. Update the escrow copy.
5. **Tell invitees** if the severity calls for it (template below).
6. **Write a short timeline** as you go, in `logs/incident-<date>.md` on your
   machine (gitignored). It becomes the post-incident note.

Search logs by request ID: a Sentry event's `request_id` tag matches the
`X-Request-ID` header and the `request_id` field in the app's JSON logs.
For a slow or failing request, the event's trace in Sentry shows its spans (DB queries, outbound HTTP calls) and the logs it wrote.

```bash
docker compose logs app | grep '<request-id>'
```

### Browser crash stacks

- `/player-assets/*.js` is not minified: the function and line are the source's.
- `/player-assets/reels.html` is the player's last inline script. Add the line of its
  bare `<script>` tag in `ui/assets/reels.html`, minus 1 (2872 on 2026-12-28).
  On the standalone page the file reads `/api`: subtract 39 instead, the lines the
  server adds to `<head>`.
- `/assets/*.js` is minified. A build is the same with and without source maps, so check
  out the event's release and build it again; the file name must match the one in Sentry:

```bash
cd web && npm ci && npx vite build --outDir /tmp/echo-map --sourcemap hidden
```

```bash
node -e 'const [f,l,c]=process.argv.slice(1);const e=new (require("module").SourceMap)(JSON.parse(require("fs").readFileSync(f))).findEntry(l-1,c-1);console.log(e.originalSource,e.originalLine+1)' /tmp/echo-map/assets/<file>.js.map <line> <column>
```

## Rollback

`compose.yaml` always builds `echo-app:latest`. Each deploy also tags the new
image with its commit (`docs/deploy-runbook.md` §3), so earlier builds stay
available:

```bash
docker images echo-app                       # tags are short commit SHAs
```

`deploy/deploy.sh` keeps 5 on production (the new one, the one it replaced and
the newest 3 others) and removes older ones once the new release is ready.
Five covers rolling back past a bad release and the one or two before it;
older releases mostly need a schema downgrade too, and a rebuild from git
(below) works for any commit. Each tag costs only the layers that changed.

If the deploy you are undoing added **no** migration
(`git diff <previous-sha> HEAD --stat -- migrations/` is empty):

```bash
docker tag echo-app:<previous-sha> echo-app:latest
docker compose --profile tunnel up -d --no-build
```

If it **did** add a migration, read "Migrations" first: the old image cannot
start on the newer schema.

If the old image is gone, rebuild it: `git checkout <previous-sha>`, then
`docker compose build --build-arg GIT_SHA=<previous-sha>` and `up -d`. Return to
the branch with `git checkout -` afterwards.

A restart drops jobs in flight. Queued jobs are cancelled and refunded during the
shutdown drain (`SX_SHUTDOWN_DRAIN_S`), and missing previews and posters are
re-encoded at the next boot.

After a rollback, leave `main` where it is: never force-push it back. The VPS
checkout only fast-forwards, and the CI key only deploys commits on
`origin/main`. Fix forward through `dev` and SIT, then promote
(`docs/release-checklist.md`).

## Migrations

Migrations only go forward in normal operation. The entrypoint runs
`alembic upgrade head` on every start, and the app refuses to boot unless the
database is at the revision its code expects.

- An old image **cannot start** on a schema migrated by a newer one: its Alembic
  does not know the newer revision, so `alembic upgrade head` fails and the
  container exits.
- **Prefer fixing forward**: a new commit and deploy, with the schema left as is.
- If you must roll back across a migration, downgrade **with the new image still
  running**, then switch images:
  ```bash
  docker compose exec app alembic downgrade <previous-revision>
  docker tag echo-app:<previous-sha> echo-app:latest
  docker compose --profile tunnel up -d --no-build
  ```
  A downgrade drops the tables and columns the migration added, with their data.
- If the downgrade fails, or the data in those tables matters, restore the dump
  taken before the deploy ("Restore a pre-deploy dump" below). A restore loses
  everything written since that dump.
- `deploy/deploy.sh` takes that dump by itself on every production deploy that
  changes `migrations/`. **To take one by hand** (umask keeps it private; it is
  encrypted to the nightly backups' public key, so no plaintext touches the disk):
  ```bash
  (umask 077; deploy/ecompose exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' < /dev/null \
    | age -r "$(sed -n 's/^BACKUP_AGE_RECIPIENT=//p' /etc/echo-backup.env | tail -n 1 | tr -d "\"'")" \
    > ~/pre-deploy-$(date -u +%Y%m%dT%H%M%SZ).dump.age)
  ```
  Never redirect a plain `pg_dump` to a file on the VPS: it holds emails,
  password hashes and the rows of erased accounts.

### Restore a pre-deploy dump

The dumps are `~/pre-deploy-<UTC time>.dump.age` (mode 600) in the home of
the user that owns `/opt/echo` and runs the deploys. `deploy.sh` keeps the
newest 3 and deletes any older than 30 days; `deploy/backup.sh` applies the
30-day rule every night too. Why: a pre-deploy dump is for undoing one of the
last few migrations, and rolling back across more than three is a restore
from the nightly backups anyway (`docs/backup-restore-runbook.md`). 30 days
is the nightly backups' own retention, so a dump never keeps an erased
account longer than the backups do. Each dump is tens of MB: the limit is
about privacy, not disk.

The private key is in the password manager and **never goes on the VPS**.
Decrypt on your own machine and stream the plaintext straight through, so it
is never written to a disk on either side. `<vps>` is an SSH login as the user
that owns `/opt/echo` (the dumps are readable only by it).

1. Stop everything that writes, in `/opt/echo`:
   ```bash
   deploy/ecompose stop app app-read media-worker gpu-dispatcher
   ```
2. Recreate the database empty (the restore must not meet the tables the newer
   migration added):
   ```bash
   deploy/ecompose exec -T postgres sh -c 'dropdb --force -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"' < /dev/null
   ```
3. On your machine, with the key saved as `./echo-backup.key` (mode 600):
   ```bash
   ssh <vps> 'cat ~/pre-deploy-<time>.dump.age' \
     | age -d -i ./echo-backup.key \
     | ssh <vps> 'cd /opt/echo && deploy/ecompose exec -T postgres sh -c '"'"'pg_restore --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"'"'"''
   rm ./echo-backup.key
   ```
   Rehearsed on 2026-12-18 against a local Postgres with a throwaway key: the
   dump file held no plaintext, and the restore brought back the old rows and
   the old `alembic_version` without the newer table.
4. The database is now at the revision of the release **before** the deploy,
   so start that release's image, not the new one:
   ```bash
   docker tag echo-app:<previous-sha> echo-app:latest
   deploy/ecompose --profile tunnel up -d --no-build
   deploy/ecompose exec app alembic current     # the previous revision
   ```
   If `echo-app:<previous-sha>` was pruned (production keeps 5 rollback tags),
   rebuild it as in "Rollback".

### Interrupted migration

PostgreSQL runs each Alembic migration in a transaction, so a migration killed
halfway is rolled back and `alembic current` still shows the previous revision.

1. `docker compose logs app` shows the failing migration and error.
2. `docker compose exec app alembic current` shows where the schema is.
3. If it is the previous revision, fix the cause (disk, lock, bad data) and restart
   the app; the entrypoint retries the upgrade. While the app keeps crash-looping,
   stop it with `docker compose stop app`.
4. If the schema is in a state no revision describes (a migration with
   non-transactional steps, or manual edits), restore the pre-deploy dump
   ("Restore a pre-deploy dump" above).

## Message to invitees

Send from the operator address, BCC to invitees. Keep it short and factual.

> **Subject:** ECHO is [down / having problems with X]
>
> Hi — since [time, timezone], [what users see: "the site does not load" /
> "publishing fails"]. [Your data is safe. / We are checking whether any data was
> affected and will tell you within 24 hours.]
>
> We are working on it and will write again by [time], or sooner when it is fixed.
> You do not need to do anything [/ please do X].
>
> — [name]

When it is fixed, reply on the same thread with what happened, what was affected,
and what changes to prevent it. For a data exposure, say which data and whose,
and check the notification duties that apply **(confirm with lawyer)**.

## After the incident

Within a week, write a short note in `logs/` (or the issue tracker): timeline,
cause, what helped, what to change. Turn each change into a task in
`docs/todolist.md`.
