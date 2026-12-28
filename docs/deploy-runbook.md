# Deploy runbook — invite-only beta

One OVHcloud VPS (VPS-2 in Hillsboro, Oregon: 4 vCPU / 8 GB / 75 GB) runs `compose.yaml`: the app (`app`), its read-only processes (`app-read`), the proxy that splits requests between them (`proxy`), `postgres:16` and `cloudflared`. Nothing listens on a public port. Traffic arrives through a Cloudflare Tunnel, and public media is served from a Cloudflare R2 bucket on `media.<domain>`.

Related docs:
- `deploy/env.example`: the production `.env` template. Secrets themselves come from Doppler through `deploy/ecompose` (section 7).
- `docs/backup-restore-runbook.md`: nightly backups and the restore drill.
- `docs/manual-beta-checks.md`: the manual checks to run before inviting users.
- `docs/to-beta.md`: release blockers and infrastructure verdicts.
- `docs/sit-runbook.md`: SIT (`sit.echomultiverse.com`), where every `dev` push deploys before promotion to `main`.
- `docs/release-checklist.md`: what to check before promoting `dev` to `main`, the smoke checks after the deploy, and the rollback steps.

## 1. One-time dashboard checklist

Complete each item once per environment. Tick it in your own copy of this list.

**Production progress (2026-11-07).** The domain `echomultiverse.com` is registered at Cloudflare and live through the Tunnel. The Cloudflare steps below are all done.
- Done:
  - Cloudflare account, with a payment method on file (R2 requires one).
  - R2 public bucket `publicmedia` and the private backup bucket, both with location hint `apac`. `r2.dev` is not enabled.
  - Two Account API tokens, each with Object Read & Write scoped to one bucket. The app token's four `R2_*` values are in `.env`. A list/put/get/delete test with the app's client (`server/media_store.py`) passed.
  - Tunnel created and its token in `TUNNEL_TOKEN`. The token decodes, and its account matches `R2_ACCOUNT_ID`. The dashboard shows "Waiting for your Tunnel to connect" until cloudflared runs on the VPS.
  - fal account, with a spend limit and prepaid credit. `FAL_KEY` is in `.env`.
  - Sentry project `ledhoang/videoextendersquare-server`, with its DSN in `SENTRY_DSN`. The "Server watchdog: ALERT / Low disk space" alert rule emails on a new issue, and a test event delivered the email. A smoke test confirmed that traces, logs and metrics arrive, and that outbound query strings are stripped.
  - VPS (2026-10-29): OVHcloud VPS-2 in Hillsboro, Debian 13, provisioned and hardened (section "OVHcloud VPS" below). Docker is installed and the repo is cloned to `/opt/echo`.
  - Server `.env` (2026-10-29): built from `deploy/env.example`. The secrets were generated on the VPS with `openssl rand`, and a copy is kept off the box. The `<domain>` URL values and SMTP are still placeholders.
  - App and Postgres (2026-10-29): `docker compose up -d --build` runs both, healthy. The app listens on `127.0.0.1:8000` only. `/api/readyz` reports the database ok at schema `20261022_0017` and the output directory writable. cloudflared is not started yet.
- Done with the domain (2026-11-07):
  - the Tunnel public hostname `echomultiverse.com` → `http://proxy:8000`, with cloudflared running;
  - the `media.echomultiverse.com` custom domain, the `jobs/` lifecycle rule and CORS;
  - the Transform Rule, the Cache Rules, SSL/TLS Full and Always Use HTTPS;
  - the 30-day lifecycle rule on the backup bucket;
  - `SX_PUBLIC_URL`, `SX_PUBLIC_BASE_URL` and `SX_MEDIA_BASE_URL` in the VPS `.env`, app restarted.
  - Checked with curl: HTTP→HTTPS 301; `/api/*` always `cf-cache-status: DYNAMIC` (until the anonymous list rule below is applied); media returns 206 with ACAO, `Vary: Origin` and `Content-Range`, and `MISS` then `HIT`.
- Origin traffic is restricted to the Tunnel (checked 2026-11-07): ufw allows only 22/tcp, the app listens on loopback only, and a forged `CF-Connecting-IP` is rejected by Cloudflare.
- HSTS is on (2026-11-07), raised 2026-11-17 to `max-age=15552000` (6 months) with includeSubDomains; no preload. Checked with curl on `echomultiverse.com`, `sit` and `media`.
- SMTP is done (2026-11-14, Resend). The restore drill and the nightly backup to the private bucket are done (2026-11-01).

### Cloudflare

- [x] **Tunnel.** Go to Zero Trust → Networks → Tunnels and create a tunnel. Copy its connector token into `TUNNEL_TOKEN` in `.env`.
  - Add a public hostname: `<domain>` → service `http://proxy:8000`. `proxy` is the compose service name (section "Read service" below).
  - Leave **HTTP Host Header** empty, which is the default. cloudflared then keeps the browser's `Host`. `validate_origin` in `server/social/auth.py` compares `Origin` with `Host`, so every mutating request returns 403 `ORIGIN_DENIED` if you override `Host`.
- [x] **R2 public bucket.** Create it with location hint **`apac`** (Asia-Pacific).
  - Connect the custom domain `media.<domain>`. Do not enable the `r2.dev` URL.
  - Set `R2_PUBLIC_BUCKET` and `SX_MEDIA_BASE_URL=https://media.<domain>`.
  - Add a lifecycle rule that deletes objects with the prefix `jobs/` after **30 days**. Completed job results live there (`docs/storage-design.md` §Job results).
- [x] **R2 private backup bucket.** Create it with location hint `apac`, and leave it with no public access and no custom domain.
  - Add a lifecycle rule that deletes objects after **30 days**.
- [ ] **R2 private GPU bucket (Extend+).** Create it with location hint `apac`. Leave it with no public access, no custom domain and no CORS: the GPU worker reaches it only through presigned URLs, server to server.
  - Add a lifecycle rule that deletes objects with the prefix `extend-plus/` after **2 days**. The dispatcher deletes a job's `extend-plus/<id>/` itself once the job ends; this rule catches a failed delete.
  - Set `SX_GPU_BUCKET` to its name, and add the bucket to the app token below.
- [x] **R2 API tokens.** Create two tokens:
  - The app token: Object Read & Write, scoped to the **public bucket only** (plus the GPU bucket once Extend+ is on). It goes into `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.
  - The backup token: Object Read & Write, scoped to the **backup bucket only**. It goes into the host's rclone config only, never into `.env`.
- [x] **Public bucket CORS policy:**
  ```json
  [
    {
      "AllowedOrigins": ["https://<domain>"],
      "AllowedMethods": ["GET", "HEAD"],
      "AllowedHeaders": ["Range"],
      "ExposeHeaders": ["Content-Range", "Accept-Ranges", "Content-Length", "ETag"],
      "MaxAgeSeconds": 86400
    }
  ]
  ```
- [x] **Response Header Transform Rule on `media.<domain>`.** Go to Rules → Transform Rules → Modify Response Header.
  - When the hostname equals `media.<domain>`, *set static* `Access-Control-Allow-Origin: https://<domain>`.
  - Also set `Vary: Origin`.
  - Why the rule is needed:
    - React `<video>` and `<img>` tags send no `crossorigin`, so the first request for an object carries no `Origin`.
    - R2 then answers without ACAO, and the edge caches that copy.
    - WebXR loads the same URL with `crossOrigin = "anonymous"` and gets the cached copy without ACAO. The texture is tainted and the reel renders black.
    - A static header makes every cached copy CORS-safe, whichever request filled the cache.
- [x] **Cache Rules** (Caching → Cache Rules), in this order:
  1. When the hostname is `<domain>`, the URI path starts with `/api/` and does **not** start with `/api/reels/map-tiles/`: **Bypass cache**. Without this rule, authenticated JSON and SSE could be cached at the edge.
  2. When the hostname is `media.<domain>`: **Eligible for cache** ("Cache Everything"), with edge TTL respecting origin or 1 day.
  - Map tiles (`/api/reels/map-tiles/*`) stay cacheable. They are public, and the app sends cache headers for them.
- [x] **Cache Rule for anonymous list responses.** It lets the edge answer anonymous visitors from the nearest colo instead of Oregon, about 200 ms per request from Asia (`docs/perf-probes/2026-11-11/bottlenecks.md`, fix 5).
  - **Verified on production 2026-12-14** (`docs/verify-2026-12-14/cache-rule.md`). The rule was found already applied, and its date is unknown. The dashboard read-out matches the steps below. Curl checks pass: `HIT` within 30 s for anonymous requests, `DYNAMIC` with the session cookie, other routes never cached. Warm TTFB from Vietnam is about 650 ms on the origin path and about 70 ms from the edge. A deleted post left the edge 7 s after the origin (limit 30 s). The signed-in browser check was not run.
  - What the app sends (`server/edge_cache.py`), for `GET` and `HEAD` of exactly `/api/reels`, `/api/reels/tags`, `/api/reels/locations` and `/api/config`:
    - no `echo_session` cookie, status 200, no `refresh` parameter or `refresh=false` (the SPA sends it on every grid load): `Cache-Control: public, max-age=0, s-maxage=30`;
    - anything else (a session cookie, valid or not; an error; `refresh=true`): `Cache-Control: private, no-store`;
    - `Vary: Cookie` on both.
  - Why only these four: an anonymous response of each has no viewer fields and depends only on the URL. Auth is the `echo_session` cookie only, and none of them sets a cookie. `/api/reels/feed`, `/api/reels/tags/<tag>`, `/api/reels/locations/<key>`, `/api/reels/locations/activity` and `/api/config/models` are not included.
  - The cookie check in the expression is the only guard at the edge. As far as we know, Cloudflare ignores `Vary: Cookie` when it builds the cache key, so a rule without the cookie check would serve one cached copy to everybody. The app still marks signed-in responses `private, no-store` in case the rule is wrong.
  - Steps:
    1. Edit rule 1 so it leaves these requests out. Append to its expression:
       ```
       and not (http.request.uri.path in {"/api/reels" "/api/reels/tags" "/api/reels/locations" "/api/config"} and not http.cookie contains "echo_session=")
       ```
    2. Add a rule after rule 1, named "Anonymous list responses":
       - Expression:
         ```
         (http.host eq "<domain>" and http.request.method in {"GET" "HEAD"} and http.request.uri.path in {"/api/reels" "/api/reels/tags" "/api/reels/locations" "/api/config"} and not http.cookie contains "echo_session=")
         ```
       - Cache eligibility: **Eligible for cache**.
       - Edge TTL: **Use cache-control header if present, bypass cache if not**. The app's `s-maxage=30` sets the TTL. Errors and signed-in responses carry `no-store`, so they are never stored.
       - Browser TTL: **Respect origin TTL**. A zone-wide Browser Cache TTL must not raise `max-age=0`, or a browser would show the anonymous list after sign-in.
       - Cache key: leave the default. The query string is part of the key, and the key must not ignore it.
    - Use exact paths (`in {...}`), never "starts with". A prefix would also catch `/api/reels/feed` and `/api/config/models`.
    - Edits to rule 1 make the order safe either way. Cloudflare applies every matching Cache Rule in order, and a later rule overrides an earlier one's setting.
  - Verify after applying:
    ```bash
    curl -s -o /dev/null -D - 'https://<domain>/api/reels/tags' | grep -iE 'cf-cache-status|cache-control'
    curl -s -o /dev/null -D - 'https://<domain>/api/reels/tags' | grep -iE 'cf-cache-status|cache-control'
    curl -s -o /dev/null -D - -H 'Cookie: echo_session=x' 'https://<domain>/api/reels/tags' | grep -iE 'cf-cache-status|cache-control'
    curl -s -o /dev/null -D - 'https://<domain>/api/reels/feed' | grep -iE 'cf-cache-status'
    ```
    Expect `MISS` then `HIT` with `public, max-age=0, s-maxage=30` unchanged. With the cookie, expect `DYNAMIC` (or `BYPASS`) and `private, no-store`. `/api/reels/feed` stays `DYNAMIC`.
  - Signed in, the site must still show your likes, saves and follows after a reload. Sign out, then check that the feed shows none of them.
  - What goes stale for anonymous visitors, per colo, for up to 30 s: a new post, a removed or hidden post, counts (likes, views), tag and location suggestions, and the kill-switch state in `/api/config`. Publishing clears the app's own caches, and the app filters hidden posts on every request, so for those the edge TTL is the whole delay. Counts can lag 10 s more, from the app's reel-record cache. The kill switch is enforced on the server, so a stale `/api/config` only shows a job button as on for up to 30 s. Signed-in viewers see no added staleness.
  - To roll back, disable the new rule. Rule 1 then sends the four paths to the default behaviour, which does not cache JSON.
  - **Applied 2026-12-16 (about 02:30 ICT): the SPA's anonymous boot calls too.** The app also marks `/api/auth/me`, `/api/billing/catalog` and `/api/health` cacheable (`docs/perf-probes/2026-12-15-scale-plan.md`, rank 4). Both expressions above, rule 1 ("api bypass") and "Anonymous list responses", now use this path set, with the cookie check unchanged. In the dashboard the rule order is "api bypass", "media cache", "Anonymous list responses". Checked with curl right after: each of the three gave `MISS` then `HIT`, with `public, max-age=0, s-maxage=30`; with `Cookie: echo_session=x`, `DYNAMIC` and `private, no-store`; anonymous `/api/auth/me` answers `{"user":null}`; `/api/health?refresh=true` gives `BYPASS` and `private, no-store`; `/api/reels/feed` stays `DYNAMIC`. To roll back, put the four-path set back in both expressions. The path set:
    ```
    {"/api/reels" "/api/reels/tags" "/api/reels/locations" "/api/config" "/api/auth/me" "/api/billing/catalog" "/api/health"}
    ```
    Verify with the curl steps above on `/api/auth/me`: `HIT` without the cookie, and `DYNAMIC` with `private, no-store` with it.
- [ ] **Map tiles: keep OpenStreetMap for the beta.** The tile proxy (`server/routers/map_tiles.py`) defaults to the keyless OSM standard tiles. It meets the [OSM tile usage policy](https://operations.osmfoundation.org/policies/tiles/) at invite-only scale:
  - it sends an identifying `User-Agent`;
  - it fetches each tile upstream at most once and caches it on disk;
  - a per-IP guard stops clients from enumerating tiles through the proxy;
  - the edge caches tiles too (the Cache Rule above).
  - Attribution is a license requirement. Every tile response carries `X-Map-Attribution`, and the VR map shows "© OPENSTREETMAP" (from `/api/reels/map-tiles/attribution`) whenever tiles are visible. Keep it visible if the map UI changes.
  - If OSM blocks or rate-limits the server, the Earth view still works: the globe uses the bundled texture, and city zoom falls back to "MAP OFFLINE — CITY VIEW".
  - **Before the public launch**, switch to a provider with a commercial plan by setting `SX_MAP_TILES_URL` (and `SX_MAP_LABELS_URL` for split label layers, for example keyed CARTO or Esri), and update the attribution and the privacy page.
- [ ] **Search engines and AI crawlers** (after the crawler-readability branch is in production; decision 2026-12-13: allow all, AI training included).
  - Security → Bots / AI Crawl Control: allow AI crawlers on `echomultiverse.com` and `media.echomultiverse.com`. Turn off Cloudflare's managed `robots.txt` on the main host, so the app's own `robots.txt` is served. On the media host, either turn the managed file off or set its content signals to `search=yes, ai-input=yes, ai-train=yes`.
  - Bot Fight Mode must not challenge verified bots (Googlebot, Bingbot).
  - Google Search Console: add the domain property (DNS TXT record in Cloudflare) and submit `https://echomultiverse.com/sitemap.xml`.
  - Bing Webmaster Tools: import the site from Search Console (Bing also feeds ChatGPT search).
  - IndexNow: set `SX_INDEXNOW_KEY` in the production `.env` (`openssl rand -hex 16`; never on SIT) and restart. Check that `https://echomultiverse.com/indexnow.txt` returns the key, then publish a public reel and look for "IndexNow accepted" in the app log; Bing Webmaster Tools shows the submissions under IndexNow.
  - Check: `python -I scripts/verify_seo.py --base https://echomultiverse.com` exits 0; Google Rich Results Test on one video reel, one profile and `/about` finds the video and breadcrumb items with no errors.
  - Watch crawl volume in Cloudflare analytics for two weeks. Record the dates in `docs/to-beta.md`.
  - Then the off-site steps (social profiles and `sameAs`, listings, communities): `docs/seo-presence.md`.
- [x] **SSL/TLS:**
  - Set the mode to Full.
  - Turn on **Always Use HTTPS**.
  - **HSTS: done (2026-11-07).** Turned on after HTTPS was verified on both hosts, at 1 month (the dashboard has no shorter value). **Raised 2026-11-17** to 6 months with includeSubDomains on, after checking that every web host in DNS (`echomultiverse.com`, `sit`, `media`, `sit-media`) redirects HTTP to HTTPS. Preload stays off for the beta. Any new subdomain must serve HTTPS from day one: browsers that saw the header refuse plain HTTP on every `*.echomultiverse.com` name for 6 months.

### OVHcloud VPS

- [x] **Firewall (2026-10-29).** `ufw default deny incoming` and `ufw allow 22/tcp`, so inbound is **TCP 22 only**. The app port 8000 is bound to `127.0.0.1` in `compose.yaml`, so Docker's habit of bypassing ufw for published ports does not expose it. The Tunnel is outbound-only.
- [x] **Updates and SSH (2026-10-29).** `unattended-upgrades` is enabled. SSH accepts keys only, set in `/etc/ssh/sshd_config.d/01-hardening.conf`. Keep the `01-` prefix: `50-cloud-init.conf` turns password auth on, and sshd keeps the first value it reads.

### Alerts

- [ ] **fal.ai.** On the dashboard, set a spend limit and an alert for the platform `FAL_KEY`.
- [x] **Uptime monitor.** An HTTPS monitor on `https://<domain>/api/readyz`. It returns 200 when the DB is reachable and 503 when it is not. **Done 2026-12-14 in Sentry** (see the Sentry item below); UptimeRobot is not needed.
- [x] **Sentry.** Create a project and set `SENTRY_DSN`. Releases are tagged with `GIT_SHA`, which is passed as a build arg.
  The in-app watchdog (`SX_ALERT_*`) and the low-disk check log errors, and Sentry turns those into events.
  In Sentry, add an alert rule that notifies you on every new issue whose message starts with `ALERT ` or `Low disk space`.
  The same DSN also sends traces (`SENTRY_TRACES_SAMPLE_RATE`, default 0.2; health checks are skipped), INFO+ logs, and the watchdog counters as metrics. All of these fit in the free Developer plan. Profiling is not included in that plan, so it stays off.
  After the domain is live, add a Sentry uptime monitor on `https://<domain>/api/readyz` (the free plan includes one). It can replace UptimeRobot.
  **Done:** production reports to Sentry with traces, logs and metrics (2026-10-27), and the watchdog rule emails on every event (checked on production 2026-11-19). Uptime monitor (2026-12-14): Sentry "ECHO production readyz" (id `10901817`, project `videoextendersquare-server`), `GET https://echomultiverse.com/api/readyz` every 60 s from three US regions, timeout 10 s, down after 3 failed checks in a row (about 3 minutes), up after 1, environment `production` so the rule "Send a notification for high priority issues" (production only) emails on it. It was Sentry's own monitor on the home page, which answers 200 even when the database is down; it now checks readyz. First checks 200, seen in the app log. Alert email tested 2026-12-17: the monitor URL was pointed at `/api/readyz-alert-test` (404) at 00:27 ICT; after 3 failed checks Sentry opened the outage issue `VIDEOEXTENDERSQUARE-SERVER-1J` at 00:29 ICT and the owner received the "Downtime detected" email. URL set back to `/api/readyz`; the issue resolved itself at 00:32 ICT.
- [ ] **Browser crashes in Sentry.** The code is off until this is done:
  1. In Sentry, create a project of its own (platform: Browser JavaScript), so its issues and alert rules stay apart from the server's. The free plan's error quota is shared, which is why the server passes on at most 100 reports a day.
  2. In that project, turn on the inbound filters for browser extensions and web crawlers, and add an alert rule for new issues.
  3. Set `SENTRY_BROWSER_DSN` to its DSN on SIT and deploy. Then cause a real crash: open the site, paste this in the browser console, and wait for the issue `crash probe` in the browser project:

     ```js
     document.head.append(Object.assign(document.createElement('script'), { textContent: `throw new Error('crash probe')\n//# sourceURL=${location.origin}/assets/probe.js` }));
     ```

     In the network panel, `POST /api/client-errors` must answer 204. The reporter hides a refused report, so the script in the page's source proves nothing: a 302 is Cloudflare Access, a 404 means the DSN is not set.
  4. Do the same on production.
- [x] **Backups.** Set `BACKUP_SENTRY_CRON_URL` for `deploy/backup.sh`, which creates a Sentry cron monitor on the first run. A healthchecks.io check (`BACKUP_PING_URL`) also works. **Done 2026-11-01:** the Sentry `echo-backup` check-in is ok.

### Secret escrow

Store these in a password manager **outside the VPS** before the first user signs up. Doppler (section 7) is where the box reads them; this escrow is the copy that survives losing Doppler:

- [x] `SX_SECURITY_SECRET`
- [x] `SX_MESSAGE_ENCRYPTION_KEY`. Losing it makes every DM and all report evidence unreadable.
- [x] `SX_FAL_KEY_ENCRYPTION_KEY`. Losing it makes saved per-user fal keys unreadable.
- [ ] The R2 app token and the R2 backup token.
- [ ] The backup age private key (`docs/backup-restore-runbook.md`). Keep it only here, never on the VPS. Losing it makes every backup unreadable.
- [ ] `TUNNEL_TOKEN`.
- [ ] `POSTGRES_PASSWORD`.

The first three were escrowed 2026-10-29 (`docs/to-beta.md`, Secrets section). For the rest, escrow is not recorded item by item (2026-12-09): confirm in the password manager and tick them.

A database backup is useless without the first three secrets (`docs/backup-restore-runbook.md`).

## 2. First deploy

Run these as a non-root sudo user on the VPS.

```bash
# Docker Engine + compose plugin (docs.docker.com/engine/install/debian) and rclone
# from rclone.org (the Debian package is too old for R2; docs/backup-restore-runbook.md), then:
sudo mkdir -p /opt/echo && sudo chown "$USER" /opt/echo
git clone <repo-url> /opt/echo && cd /opt/echo
cp deploy/env.example .env && chmod 600 .env    # fill in every <...>
docker compose build --build-arg GIT_SHA="$(git rev-parse HEAD)"
docker compose up -d                              # app + postgres, loopback only
curl -fsS http://127.0.0.1:8000/api/readyz        # 200 = DB reachable
docker compose --profile tunnel up -d             # start cloudflared
```

If the app exits immediately, read `docker compose logs app`. With `SX_ENV=production`, the boot check lists every missing or unsafe value at once.

The entrypoint runs `alembic upgrade head` on every start. It then starts **one** uvicorn worker. Never scale the `app` service or add `--workers` to it: JobManager and the staged-upload registries are in-process. Read capacity is added with `app-read` instead (section "Read service" below).

## 3. Routine deploy

```bash
cd /opt/echo && git pull
git diff --stat HEAD@{1} HEAD -- migrations/      # non-empty: take an encrypted pre-deploy dump first (docs/incident-response.md, "Migrations")
docker compose build --build-arg GIT_SHA="$(git rev-parse HEAD)"
docker tag echo-app:latest "echo-app:$(git rev-parse --short=12 HEAD)"   # kept for rollback
docker compose --profile tunnel up -d             # add --profile extend-plus when Extend+ is on
docker compose ps                                  # app should turn "healthy"
```

Rollback, the pre-deploy dump and migrations: `docs/incident-response.md`.

### Python packages and the lock

`requirements*.txt` hold the version ranges and are the files you edit. `make lock` resolves them with `uv` for the image (Linux x86_64, Python 3.12) into two hashed locks. Do not edit those by hand:

- `requirements-lock.txt`: the runtime set, from `requirements-captions.txt` (which includes `requirements.txt`). The `Dockerfile` installs it and `pip-audit` checks it.
- `requirements-dev-lock.txt`: the same versions plus the test tools from `requirements-dev.txt`. CI installs it for the tests.

```bash
make lock                                         # after editing requirements*.txt; keeps every pin that still fits
make lock LOCK_ARGS="--upgrade-package pillow"    # move one package
make lock LOCK_ARGS="--upgrade"                   # move everything the ranges allow
```

Commit the locks with the change. CI ("Python locks match their inputs") fails when they do not match. `make install` on a Mac still installs from the ranges; to get CI's exact set there, run `pip install --require-hashes -r requirements-dev-lock.txt` in a Python 3.12 venv.

### Dependency updates

Dependabot (`.github/dependabot.yml`) opens at most one grouped PR per ecosystem each Monday, against `dev`: pip, npm (`web/`), GitHub Actions, the `Dockerfile` base images and the compose images. Major versions of pip and npm packages, PostgreSQL and Node, and a new Python minor, are left out: take them by hand. It reads its config from `main`, so changes to that file work only after a promotion.

- **pip PR fails the lock check:** Dependabot edits pins one by one. Check out its branch, run `make lock`, and push.
- **Security PRs:** GitHub opens these against `main`, whatever the config says. Do not merge them there (`promotion-gate` would refuse the deploy). Make the same change on `dev` and promote it. An alert closes when the fix reaches `main`.
- **Service images:** the `docker` CI job scans the `postgres`, `caddy` and `cloudflared` images pinned in `compose.yaml`. Fixable HIGH and CRITICAL findings show as warnings and a table in the run summary. They do not fail the run, because the fix is a new upstream build. A changed `postgres` or `cloudflared` pin restarts that service on the next deploy.

### Extend+ (GPU dispatcher)

The `gpu-dispatcher` service runs Extend+ jobs on Modal (`docs/extend-plus-gpu-inference.md`). It is in the compose profile `extend-plus`. `deploy/deploy.sh` adds that profile only when `.env` sets `SX_EXTEND_PLUS_BACKEND`: without a backend the dispatcher exits, and its restart policy would loop it.

To turn it on:

1. Create the private GPU bucket and add it to the app token (§1 Cloudflare).
2. Use a Modal service-user token, not a personal one. The Modal app `vrop-extend-plus` must already be deployed in that workspace (`modal deploy modal/vrop_modal.py::app` from `scripts/vr-outpaint`), with the `vrop-hf` secret and the filled `vrop-weights` volume.
3. Set these in `.env` (`deploy/env.example` explains each): `SX_EXTEND_PLUS_BACKEND=modal`, `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, `SX_GPU_BUCKET`, `SX_EXTEND_PLUS_GPU_USD_PER_H=5.53`, `SX_EXTEND_PLUS_DAILY_USD`, and `SX_EXTEND_PLUS_ENABLED=1`. Leave either price value empty and spend is neither counted nor capped. Extend+ is paid in credits only, so `SX_CREDITS_ENABLED=1` must be on too: with credits off the page shows "CREDITS ARE OFF HERE" and the Make button stays disabled.
4. Run `docker compose --profile tunnel --profile extend-plus up -d`. Later deploys keep it running.
5. Check `docker compose ps gpu-dispatcher` shows it up and not restarting, and its log shows no error.

Access starts at admins only. An admin widens it with `PUT /api/admin/extend-plus` (`access`: admin, allowlist or all; `allowlist`: user ids). There is no UI for it yet.

The staff console shows admins an EXTEND+ card: whether dispatch is paused, why and since when, today's spend against the ceiling, and whether the dispatcher is alive. PAUSE stops new jobs and new GPU runs; RESUME clears any pause. Dispatch pauses by itself when today's spend leaves no room for one more run at its worst case ($3.73 at $5.53/h), so set `SX_EXTEND_PLUS_DAILY_USD` well above that.

Submits are refused while the dispatcher has been silent for over 5 minutes. A deploy restart stays under that. The first deploy with this check refuses them until the new dispatcher's first tick.

To turn it off, set `SX_EXTEND_PLUS_ENABLED=0` (no new jobs), let open jobs finish, then empty `SX_EXTEND_PLUS_BACKEND` and run `docker compose stop gpu-dispatcher`.

### Automatic deploy from CI

A push to `main` runs the CI checks and the `promotion-gate` job. When all of them pass, the `deploy` job in `.github/workflows/ci.yml` SSHes to the VPS and runs `deploy/deploy.sh` for that commit. It does the steps above, takes the pre-deploy dump when `migrations/` changed, and waits for `/api/readyz`. A push to `dev` runs the same checks and deploys to SIT (`docs/sit-runbook.md`); a pull request runs the checks only. The script refuses to run if the VPS checkout is not on `main` or has local changes to tracked files.

`promotion-gate` (`scripts/check_promotion.py`) refuses the deploy unless CI already passed for the same commit on a push to `dev`, SIT deploy and probe included. Follow `docs/release-checklist.md` for every promotion.

One-time setup:

1. Use the VPS user that owns `/opt/echo` and is in the `docker` group (the deploy writes to the checkout and reads `.env`). Add the public half of a new SSH key, used only by CI, to its `~/.ssh/authorized_keys`. Password auth is already off. Check that `git fetch origin main` works for that user in `/opt/echo`. Then bind the key to a forced command: install `deploy/ci-ssh-gate.sh` as `/usr/local/bin/echo-ci-deploy` (owner root, mode 0755) and start the key's line with `restrict,command="/usr/local/bin/echo-ci-deploy" `. The key can then only deploy a commit that is already on `origin/main`, with that commit's own `deploy/deploy.sh`.
2. In GitHub, create an environment named `production`. Optionally add a required reviewer there to gate each deploy.
3. Add these Actions secrets (to the `production` environment): `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY` (the private key) and `VPS_KNOWN_HOSTS` (the output of `ssh-keyscan -t ed25519 <host>`, run from a machine you trust).

The job does not know whether the job queue is idle, so an automatic deploy can drop in-flight jobs (see below). Merge to `main` when the queue is quiet.

A restart drops in-flight jobs and staged uploads, because both live in container `/tmp`. Completed jobs are read back from R2. Deploy when the job queue is idle.

## 4. Operations

| Task | Command |
|---|---|
| Tail logs | `docker compose logs -f --tail=200 app` (`app-read` and `proxy` have their own) |
| Check CPU and memory | `docker stats` |
| Check ffmpeg niceness | `docker compose exec app ps -o ni,comm -C ffmpeg` |
| Open a psql shell | `docker compose exec postgres psql -U echo echo` |
| Check the schema revision | `docker compose exec app alembic current`. Expect `20261101_0020`. |
| Check disk | `df -h /` and `docker system df` |

Logs rotate at 10 MB × 5 files per service (json-file driver).

Resource caps (since 2026-12-18; peaks from `docker stats` in the production probes under `docs/perf-probes/`, 2026-11-22 to 2026-12-17):

| Service | CPUs | Memory | Measured peak | Why this limit |
|---|---|---|---|---|
| app | 3 | 3g (was 6g) | 1.23 GB (2026-12-14, after days of uptime; 0.4 GB after a restart) | the peak, plus upload detection (up to 0.5 GB on 8K, `docs/sit-runbook.md`) and one local ffmpeg video job (`SX_VIDEO_WORKERS=1`), assumed like the media worker's 1.4 GB: **not measured in the app** |
| app-read | 3 | 1g (was 2g) | 541 MiB for 3 processes (2026-12-17 load probe) | about 2x; add 300m per extra `SX_READ_WORKERS` |
| media-worker | 2 | 1792m (was 2g) | 1.38 GB on 8K 10-bit HEVC | every 4K and 8K sample passed at 1792m, and SIT runs at it (`docs/sit-runbook.md`, "Media worker memory") |
| gpu-dispatcher | 0.5 | 512m | not measured (off on production) | unchanged |
| postgres | 1.5 | 1g (was none) | 458 MiB, page cache included | about 2x; `shared_buffers` stays at the image's 128 MB, the rest is cache |
| proxy | — | 128m (was none) | 80 MiB | as on SIT; request bodies stream, so uploads are not held in memory |
| cloudflared | — | 128m (was none) | 60 MiB | about 2x, as on SIT |

ffmpeg also runs under `nice 10`. The CPU caps add up to more than the 4 vCPUs. Each is a ceiling, not a reservation: the readers use what the writer and encodes leave idle. Encodes cannot starve the database.

Memory: the box has 7.7 GB and SIT's slice may take up to 3 GB of it (`deploy/sit/echosit-slice.conf`). The production limits add up to 7.5 GB (7 GB without `gpu-dispatcher`), so together with SIT, and with a production image build (which has no cap) running beside the live stack, the limits can exceed RAM; they cannot all be full at once on this box. What they do: each one is about twice its measured peak, so a leak or an oversized decode is killed inside its own container. What fits is the measured load: production about 3.8 GB at its peaks, SIT at most 3 GB, the host about 0.5 GB. If the host still runs out, the kernel picks by `oom_score_adj`: SIT's containers (500, its media worker 1000) first, then production's media worker (200, its post goes back to the queue), then the app, readers, proxy and tunnel (0), and Postgres (-500) last. To make the limits fit strictly, lower `MemoryMax` in SIT's slice (an owner step on the box, `docs/sit-runbook.md`) or stop SIT during production work. Re-measure with `docker stats` during a load probe and a 4K upload, and change a limit when its peak passes half of it.

A change to a service's limits recreates its container on the next deploy. For `postgres` that is a few seconds of database restart: the app's pool reconnects.

Health checks:
- The Docker HEALTHCHECK (`deploy/healthcheck.sh`, in the image as `sx-healthcheck`) calls `/api/healthz` every 30 s, with a 10 s timeout and 3 retries. After about 90 s with no answer, the container is marked unhealthy.
- `restart: unless-stopped` restarts a container only when it exits, and an unhealthy one does not exit. So the same script restarts a hung `app` or `app-read`: once the container has answered at least once, the third missed check in a row SIGKILLs every process but PID 1. PID 1 is tini (`init: true`), which then exits, and Docker restarts the container. Misses before the first answer (startup, a long migration) are only reported, so a slow start is never killed. The entrypoint clears the count at each start. `SX_HEALTH_RESTART_AFTER` in `.env` sets the number of misses (default 3); `0` turns the restart off, for example to attach a debugger to a hung process. The script writes one line to the container log when it acts: `docker compose logs app | grep sx-healthcheck`.
- A restart of the writer costs what a deploy costs: jobs in flight are lost and SSE streams reconnect. That is the price of not leaving a hung writer up until someone notices. No past production run recorded an unhealthy app (the probes and `docs/verify-2026-12-14/`); `/api/healthz` answered in 0.4 s at most under 100 load-test users. If a kill ever turns out wrong, raise `SX_HEALTH_RESTART_AFTER`.
- `app-read` runs 3 processes behind one port. If only one of them hangs, the check usually reaches a live one, so that container is rarely restarted; Caddy's `lb_try_duration` sends the requests on.
- Why not an autoheal container: it restarts unhealthy containers through the Docker socket, and the socket is root on the host. On production that container would sit next to containers that parse untrusted uploads. A host cron job that runs `docker restart` would avoid the socket mount, but it needs setup on each box. The in-container restart needs neither.
- `proxy`: `wget` of a loopback-only port that Caddy answers itself (`:8090` in `deploy/Caddyfile`), so an app outage does not mark the proxy unhealthy. `cloudflared`: `cloudflared tunnel ready` against its metrics port (`127.0.0.1:20241`, loopback only); it fails while the tunnel has no connection to Cloudflare's edge. Both report status only (`docker compose ps`); they are not restarted by it.
- `/api/healthz` is async and does no I/O, so it stays fast when sync handlers fill the threadpool. Under 100 load-test users before this change, it waited for a threadpool slot: p95 2.2 s, max 3.3 s, against the old 4 s probe timeout. After the change: p95 0.2 s, max 0.4 s (1.1 s p95 right after a restart).
- `/api/readyz` checks the DB and storage. It still runs in the threadpool and uses a pool connection, so it slows down under load. It is for humans and scripts, not the HEALTHCHECK.
- `/api/health` (ffmpeg probes, cached 60 s) rebuilds in one request at a time. Other polls get the previous snapshot meanwhile.
- The app service sets `init: true`. tini runs as PID 1 and reaps orphaned processes. Before, they stayed as `[python] <defunct>`. To check: `docker compose exec app ps -eo stat,args | grep -c defunct`. Expect `0`.

### Index space after a mass delete

VACUUM never makes an index file smaller, so the indexes of a swept table keep the size of its busiest moment. On production, load probes filled `recommendation_impressions` to 2.2 million rows in November 2026. On 2026-12-26 it had 1,280 rows and still 987 MB of indexes.

**Automatic.** `server/social/index_bloat.py` runs in the writer's cleanup loop, every 15 minutes and first 15 minutes after a start. It rebuilds an index of `recommendation_impressions`, `recommendation_sessions`, `recommendation_requests` or `rate_limit_events` that is over 8 MB plus 500 bytes per live row, one at a time, with `REINDEX INDEX CONCURRENTLY`. Each rebuild logs `Rebuilt index <name> (was <n> MB)`. So the first run after a deploy already does most of the one-off below; the one-off also takes the indexes under 8 MB. On production that leaves `rate_limit_events` (about 3 MB an index) and the smaller session and request indexes as they are.

`Cleanup step rebuild_bloated_indexes failed` with `lock timeout` means a transaction stayed open for over 30 s (a backup, a forgotten psql session). The next run removes what the failed one left and tries again. If it repeats, look for the open transaction:

```sql
SELECT pid, now() - xact_start AS age, state, left(query, 80) FROM pg_stat_activity WHERE xact_start IS NOT NULL ORDER BY xact_start;
```

**One-off, for SIT and production.** The owner approves each box separately. Run it on SIT first (as `echosit`, in `~/echo-sit`), then on production (in `/opt/echo`); the commands are the same. No downtime: reads and writes go on. Do not run it during a load probe or the nightly backup.

1. Check the free disk space and the sizes. The new indexes are built beside the old ones, so the space needed is what the live rows need, not the old size: a few MB at 1,300 rows. If a load probe has just filled the tables, allow 1 GB, or wait 31 hours for the sweep. Keep at least 1 GB free either way.

   ```bash
   df -h /
   deploy/ecompose exec -T postgres psql -U echo echo -c "SELECT relname, n_live_tup AS live_rows, pg_size_pretty(pg_table_size(relid)) AS heap, pg_size_pretty(pg_indexes_size(relid)) AS indexes FROM pg_stat_user_tables WHERE relname IN ('recommendation_impressions','recommendation_sessions','recommendation_requests','rate_limit_events') ORDER BY pg_indexes_size(relid) DESC" -c "SELECT pg_size_pretty(pg_database_size(current_database())) AS database" < /dev/null
   ```

2. Rebuild. Keep one `-c` per statement: two statements in one `-c` run as a transaction, and `REINDEX CONCURRENTLY` refuses that.

   ```bash
   deploy/ecompose exec -T postgres psql -U echo echo -v ON_ERROR_STOP=1 \
     -c "SET lock_timeout = '60s'" \
     -c "REINDEX TABLE CONCURRENTLY recommendation_impressions" \
     -c "REINDEX TABLE CONCURRENTLY recommendation_sessions" \
     -c "REINDEX TABLE CONCURRENTLY recommendation_requests" \
     -c "REINDEX TABLE CONCURRENTLY rate_limit_events" < /dev/null
   ```

   Expect `SET` and four times `REINDEX`, in seconds. Measured on a laptop with 1,284 live rows: 0.6 s from 33 MB and 1.7 s from 182 MB of impression indexes. The VPS was not measured. The time follows the live rows and the open transactions, each of which it waits for.

3. Check the result. Run the size query of step 1 again: with about 1,300 impressions, their indexes should be near 1 MB, and production's database about 1.2 GB smaller. Then this must return no rows:

   ```bash
   deploy/ecompose exec -T postgres psql -U echo echo -c "SELECT indexrelid::regclass AS invalid_index FROM pg_index WHERE NOT indisvalid" < /dev/null
   ```

**After a failure** (a lock timeout, a lost connection, a full disk). The old indexes stay in use and nothing is lost, but an invalid index ending in `_ccnew` or `_ccold` can remain. It takes space, and writes may still update it. Remove it, then go back to step 1:

```bash
deploy/ecompose exec -T postgres psql -U echo echo <<'SQL'
SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', indexrelid::regclass)
FROM pg_index WHERE NOT indisvalid AND indexrelid::regclass::text ~ '_cc(new|old)\d*"?$' \gexec
SQL
```

It prints `DROP INDEX` once per index. The cleanup loop also drops the ones on the four tables above within 15 minutes, but not the `pg_toast` one that `REINDEX TABLE` can leave: that needs this command.

## 5. Takedowns

Removing a post only hides it in the app. Its R2 objects stay until they are purged (`docs/storage-design.md`, "Deleting stored files"), and their URLs keep working for anyone who has them. **The Cloudflare edge can also keep serving a cached copy for up to 1 day.** For an urgent takedown (CSAM, legal request, doxxing):

1. Remove the content in the app (admin delete).
2. Delete the post's objects in R2: in `/moderation` → CONTENT, find the removed post and press **PURGE MEDIA** (admin only). It deletes every object of the post (video, poster, previews, web proxy, stereo variants, slides) and lists their URLs. It cannot be undone and the post cannot be restored afterwards. It also deletes the post's job results and its source copies in the log bucket, unless KEEP THE SOURCE COPY is ticked (evidence); copies that could not be deleted are tried again and listed under Overview, FILE DELETIONS. If the bucket cannot be reached it answers 503 and changes nothing; then delete `uploads/<stem>.<ext>` and every `uploads/<stem>-*` object by hand in R2 (`posts.media_files` lists every key).
3. Go to Cloudflare → Caching → Configuration → **Custom Purge** → purge by URL. Purge every URL that PURGE MEDIA listed.
   - Once the anonymous list rule is applied, the edge also keeps listing a removed post to anonymous visitors for up to 30 s per colo (in `/api/reels`, tag and location suggestions). That expires by itself, and purge by URL cannot reach every query-string variant. If it cannot wait 30 s, use **Purge Everything** for the zone. That also empties the media cache, so R2 serves every object again once.
4. Verify the takedown:
   ```bash
   curl -sI https://media.<domain>/<key>
   ```
   Expect `404`, with no `cf-cache-status: HIT`.

## 6. Read service

One process cannot use more than one core, and the `app` service must stay one process. `app-read` runs more processes of the same image with `SX_ROLE=reader`, and `proxy` (Caddy, `deploy/Caddyfile`) decides per request which service answers. The reasons and the code-side list are in `server/read_routes.py`.

**What goes where**

| Request | Served by |
|---|---|
| `GET` of `/api/reels`, `/api/reels/feed`, `/api/reels/player`, `/api/reels/player-inline`, `/api/reels/tags` or `/api/recommendations/creators`, with no `echo_session` cookie | `app-read` |
| The same while `app-read` is down or restarting | `app` (the proxy falls back within 3 s) |
| Everything else: signed-in requests, every write, jobs, uploads, SSE, admin, the SPA | `app` |

A reader refuses any other request with 404 `NOT_ON_READER`, so a mistake in the proxy rule cannot reach a write route on a reader. It runs no migrations, jobs, encodes or periodic tasks, and mounts `data` and `output` read-only.

**What differs on a reader**

- **Staleness, at most 10 s.** A reader does not hear the writer's cache invalidation. A new or edited post, a comment or a like count can be up to 10 s old for an anonymous visitor. Deleted, unpublished and blocked posts are filtered by a query on every request, so a takedown applies at once. Signed-in users are served by the writer and see their own writes at once.
- **Rate limits.** The 60 per minute limits on the feed and on creators are counted in the `rate_limit_events` table, so they hold over all processes together. This costs one more insert and commit per feed or creators request. The writer's cleanup loop deletes rows older than one hour.
- **Metrics.** Every 15 s each reader process writes a summary of its last 5 minutes to the `process_metrics` table: request and 5xx counts, status classes, a latency histogram per route, and its event counts. It is one row per process, replaced in place, never a write per request. The writer merges the rows under 60 s old into `/admin` Overview and into the watchdog's `5xx_rate` and `p95` (`server/metrics.py`). `GET /api/ops/metrics` also lists each process under `processes`. Merged percentiles come from 5%-wide buckets, so they are within 5% of the exact value; with no reader reporting, the writer's own numbers are exact.
  - Each reader is also checked alone, because one bad process of three can hide in the total. `ALERT reader_5xx_rate` and `ALERT reader_p95` use the `SX_ALERT_5XX_RATE` and `SX_ALERT_P95_MS` limits and name the process (`reader:<container>:<pid>`).
  - `ALERT reader_silent` means a reader's row is more than 60 s old: the process died, hangs or cannot reach the database. A clean stop deletes the row, so a normal deploy raises no alert. A deploy that also restarts Postgres raises it once, because the old reader cannot delete its row (seen on 2026-12-27). The writer deletes rows older than 10 minutes, which ends the alert. Check `docker compose ps app-read` and `docker compose logs --tail=50 app-read`.
  - Reader requests are also in `docker compose logs app-read` (`sx.access` lines) and in Sentry traces.
- **Database connections.** Each process holds up to 15 (pool 5 plus 10 overflow): 15 for the writer plus 15 per reader process, against Postgres's default of 100. Keep `SX_READ_WORKERS` at 4 or lower.

**Sizing.** `SX_READ_WORKERS` in `.env` sets the number of reader processes (default 3). Raise the `cpus` cap of `app-read` in `compose.yaml` with it: one core per process.

**Ports on the VPS.** `127.0.0.1:8000` is the writer alone, as before; `deploy/deploy.sh` waits for `/api/readyz` there. `127.0.0.1:8080` (`SX_PROXY_PORT`) is the proxy, which is what visitors get.

**Turning it on in production (one time).** A deploy starts `app-read` and `proxy`, but visitors keep reaching `app` directly until the Tunnel points at the proxy:

1. Deploy, then check both paths on the VPS:
   ```bash
   docker compose ps                                              # app, app-read, proxy up
   curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/api/readyz    # 200, from the writer
   curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/api/reels      # 200, from a reader
   docker compose logs --tail=5 app-read | grep sx.access          # the /api/reels line is here
   ```
2. In Zero Trust → Networks → Tunnels → the tunnel → Public hostname, change the service from `http://app:8000` to `http://proxy:8000`. Leave **HTTP Host Header** empty, as before.
3. Load the site signed out and signed in, publish a post, and watch `docker compose logs -f proxy app-read` for errors.

**Turning it off.** Change the public hostname back to `http://app:8000`. Nothing else has to change; `app` serves every route by itself. `docker compose stop app-read` alone also works: the proxy then sends reads to the writer.

**Adding a route to the readers.** Add the path to `READ_PATHS` in `server/read_routes.py` and to the `@read` matcher in `deploy/Caddyfile` (a test keeps the two equal). The route must be a GET with no other method on the same path, must keep nothing in process memory that another process needs, and any rate limit it checks must pass `shared=True`.

**Deploying a Caddyfile change.** `docker compose up -d` (`deploy/deploy.sh`) does not recreate `proxy` when only `deploy/Caddyfile` changed: the file is a bind mount and Caddy runs with `admin off`, so it never reloads by itself. After the deploy has replaced `app-read`, run `docker compose restart proxy`. Do not restart the proxy before the new readers are up: an old reader answers a new path with 404 `NOT_ON_READER`, and `lb_policy first` does not fall back to the writer on a 404.

## 7. Secrets (Doppler)

Secrets live in Doppler (Developer plan, free), project `echo`: config `prd` for production, `sit` for SIT. `.env` keeps only settings (flags, URLs, limits, `SX_APP_PORT`, `COMPOSE_FILE` on SIT), because `deploy.sh` greps it and compose reads it. Decided 2026-12-17 (`docs/to-beta.md`, Secrets section).

**How a box gets them.** Each box holds one read-only Doppler service token for its own config, in `~/.config/echo/doppler-token` (mode 600) of the deploying user: `debian` on production, `echosit` on SIT. `deploy/ecompose` wraps `docker compose`. On each run it:
- downloads the config's secrets once (`curl`, token on stdin, never on a command line);
- writes them single-quoted to a mode-600 file in tmpfs (`$XDG_RUNTIME_DIR`, else `/dev/shm`);
- names that file in `SX_SECRETS_FILE`, the second `env_file` of every app service in `compose.yaml`, which wins over `.env`;
- exports them for compose's own `${POSTGRES_PASSWORD}` and `${TUNNEL_TOKEN}`;
- runs compose, then removes the file.

`deploy.sh` and `backup.sh` call compose only through it.

- **Always use `deploy/ecompose`** on a box with a token, wherever the runbooks say `docker compose` (from the checkout: `deploy/ecompose logs -f app`). Plain `docker compose` there stops with `required variable POSTGRES_PASSWORD is missing a value`.
- A box with no token file falls back to plain `docker compose`, with secrets from `.env`. Production and SIT both have a token since 2026-12-20 and 2026-12-17.
- **Doppler down.** If the download fails, `ecompose` exits non-zero and runs nothing, so running containers are untouched. Reboots do not need Doppler, because Docker keeps each container's environment and restarts it as is. A deploy, a recreate and the nightly backup do need Doppler, and they fail loudly when it is down: the CI log, or the Sentry cron monitor for backups. Retry when it is back.
- Every secret value must be one line without a single quote. `ecompose` refuses anything else, and compose never runs.
- Anyone in the `docker` group can read a running container's environment (`docker inspect`). That was true with `.env` too. Do not run `docker compose config` or `docker inspect` in a shared screen or log: both print the values.

**Add a secret.**
1. In Doppler, add it to `sit`, then deploy `dev` (push, or re-run the SIT deploy job).
2. Check SIT.
3. Add it to `prd`. The next production deploy picks it up, or run `deploy/ecompose up -d app app-read media-worker` in `/opt/echo`.
4. Add the name, with an empty or placeholder value, to `deploy/env.example` so the template stays complete. Never commit a value.

**Rotate a secret.** Change the value in Doppler, then recreate the services that read it: `deploy/ecompose up -d <services>`. `restart` does not reload the environment. Then revoke the old value at its provider. Every secret falls in one of three classes:

| Class | Secrets | Notes |
|---|---|---|
| Rotate freely | `TUNNEL_TOKEN`, `R2_*`, `FAL_KEY`, `MODAL_TOKEN_*`, `SX_TURNSTILE_SECRET`, `SX_SMTP_PASSWORD`, `SENTRY_AUTH_TOKEN`, `STRIPE_*`, `SX_TENOR_API_KEY`, `SX_INDEXNOW_KEY` | Make the new key at the provider, put it in Doppler, recreate, then revoke the old key. `TUNNEL_TOKEN` also needs `cloudflared`: `deploy/ecompose --profile tunnel up -d cloudflared`. |
| Rotate with side effects | `SX_SECURITY_SECRET`, `POSTGRES_PASSWORD` | `SX_SECURITY_SECRET` signs sessions and the anonymous and device cookies, so everyone is signed out. `POSTGRES_PASSWORD` is read by Postgres only when the volume is created: first run `deploy/ecompose exec postgres psql -U echo echo -c "ALTER USER echo PASSWORD '<new>'"`, then change it in Doppler and recreate `app app-read media-worker`. |
| Never rotate without a migration | `SX_MESSAGE_ENCRYPTION_KEY`, `SX_FAL_KEY_ENCRYPTION_KEY` | Stored DMs, report evidence and saved fal keys are encrypted with them. A new value makes them unreadable. Rotating needs a re-encrypt migration first. |

**Rotate the Doppler service token itself.**
1. Generate a new read-only service token on the same config.
2. On the box, as the deploying user, run `umask 077; cat > ~/.config/echo/doppler-token`, paste the token, then press Ctrl-D.
3. Check with `deploy/ecompose ps`.
4. Revoke the old token in Doppler.

**Restore after losing the VPS.** Doppler holds every secret, so nothing on the box is needed:
1. Set up the new box as in section 2, but use `deploy/env.example` only for the settings (no secret lines).
2. Generate a new read-only service token for `prd` and revoke the lost box's token in Doppler.
3. Save the new token as `~/.config/echo/doppler-token` (mode 600).
4. Build and start with `deploy/ecompose`.
5. For the database, follow `docs/backup-restore-runbook.md`.

The backup age private key is not in Doppler on purpose. It stays only in the password manager (section 1, "Secret escrow").

**If Doppler itself is lost** (account locked, vendor gone), the escrow copies in the password manager are the fallback. They are needed above all for the three keys a backup cannot be read without (section 1). `doppler secrets download --no-file --format env` (or the dashboard's export) gives a plain copy at any time. Keep that copy only in the password manager.

**Moving a box onto Doppler** (SIT done 2026-12-17, production 2026-12-20; on production a `config --hash` check before and after showed that `up -d` would recreate nothing, and it did not):
1. Make a one-day Read/Write service token for the box's config. On the box, upload the non-empty secrets from `.env` with it, never printing values.
2. Check that each name downloads equal to `.env` with the read token, which must get 403 on a write.
3. Put the read token in place.
4. Deploy with `ecompose` and check `/api/readyz`.
5. Remove the secret lines from `.env`. Delete `.env.bak-*` copies that hold secrets.
6. Recreate once more with `deploy/ecompose up -d` and check again.
7. Revoke the import token.
