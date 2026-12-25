# Storage design

Last updated: 2026-11-01

What the production deployment stores, where, and how the pieces connect. Three rules hold it together:

1. **PostgreSQL is the source of truth.** A post's row says what it is, who may see it, and which media files it has (`posts.media_files`).
2. **R2 is the only durable media store.** Every published file lives in the public R2 bucket and is served from `media.<domain>`.
3. **The VPS disk is a work area.** Media lands there to be encoded or probed, and leaves once R2 holds it. The one exception is the evidence of posts removed before 2026-11-01 (see [Unpublish and restore](#unpublish-and-restore)).

R2 is an object store, not a database. Postgres holds the records; R2 holds the bytes they point at.

## Where everything lives

| What | Where | Durable? | Backed up |
|---|---|---|---|
| Users, posts, slides, likes, comments, DMs, reports, credits, staff audit | Postgres, `pgdata` volume | Yes | Nightly `pg_dump -Fc` to the private R2 bucket (`deploy/backup.sh`) |
| Media record of each post (`posts.media_files`) | Postgres, same row as the post | Yes | With the dump |
| Media of every post, published or removed: originals, previews, posters, left-eye renditions | Public R2 bucket, `uploads/<name>` | Yes | No copy; R2 itself is the store |
| Avatars | `data` volume, `/app/data/avatars`, served by the app at `/avatars` | Yes | Nightly tarball to the private R2 bucket |
| Files of posts removed before 2026-11-01, whose R2 objects were deleted (moderation evidence) | `output` volume, `/app/output/uploads` | Only on this host | No (see `docs/backup-restore-runbook.md` §3) |
| Media being built: a fresh publish, a lazy rebuild, a fetched original | `output` volume, `/app/output/uploads` | No: dropped when the job ends | No |
| Staged uploads (picked but not yet published) | Container `/tmp/square_extender_api/uploads` | No: 6 h TTL, lost on restart | No |
| Upload logs: one trace per upload (staging, processing, publish, encodes) with timing, costs and errors | Private log R2 bucket, `traces/<stage_id>.json` and the pointer `by-post/<post_id>.json` | Yes, until the bucket's lifecycle rule | No |
| Upload-log files: each upload's original, kept for staff review (the processed result is not copied: staff open it in the public bucket's `jobs/<hash>/`, whose key the trace's `process_complete` event records as `result_key`, until its 30-day lifecycle rule deletes it) | Private log R2 bucket, `files/<stage_id>/source.<ext>` | Yes, until the bucket's lifecycle rule | No |
| Upload-log index: one row per trace (uploader, status, timing, cost, error, file count) for the moderation page's UPLOAD LOGS tab | Postgres, `upload_traces` | Yes | With the dump |
| API job results (outpaint, upscale, MAKE 3D) | Container `/tmp/square_extender_api/<job_id>`; once complete, also the public R2 bucket under `jobs/<hash>/` | 30 days in R2 (lifecycle rule) | No |
| Map-tile cache | `data` volume, `/app/data/map_tiles` | Rebuildable | No |
| Legacy reel metadata and comments | `output/reels_meta.json`, `output/reels_comments.json` | Legacy | No |
| Secrets (`SX_SECURITY_SECRET`, `SX_MESSAGE_ENCRYPTION_KEY`, `SX_FAL_KEY_ENCRYPTION_KEY`) | `.env` on the VPS | Yes | Password-manager escrow (`docs/deploy-runbook.md`) |

Outside the VPS:

- **Cloudflare Tunnel** (`cloudflared` container) carries every request to the app; nothing on the VPS listens publicly.
- **Cloudflare edge cache** serves `media.<domain>` with `Cache-Control: public, max-age=86400`, so a deleted object can be served for up to a day unless its URL is purged.
- **fal** runs the outpaint and stereo models; job results land in a job dir under container `/tmp`, and completed ones are copied to R2.
- **Sentry** receives errors, traces, and the `echo-backup` cron check-ins.
- **SMTP** sends account and support mail.

The compose stack is `app` (uvicorn, one worker), `postgres:16` and `cloudflared`, with the volumes `data`, `output` and `pgdata`. Container `/tmp` is not a volume.

## The R2 buckets

| Bucket | Holds | Written by | Read by |
|---|---|---|---|
| Public (`R2_PUBLIC_BUCKET`) | Post media, keyed by the path under `output/` (`uploads/<name>`); completed job results (`jobs/<hash>/`) | The app (`server/media_store.py`, `server/output.py`) | Browsers, through `SX_MEDIA_BASE_URL`; the app, when it fetches an original or a job result back |
| Private backup | `<date>/` folders with the DB dump and the avatars tarball | `deploy/backup.sh` on the host, with its own backup-only token | Restores only |
| Private upload logs (`R2_LOG_BUCKET`) | Upload traces (`traces/<stage_id>.json`), their post pointers (`by-post/<post_id>.json`), a copy of each upload's source (`files/<stage_id>/`), and, with `SX_DIRECT_UPLOADS` on, files a browser sent straight here that wait to be claimed (`incoming/<upload_id>.<ext>`) | The app (`server/upload_log.py`), with its own log-only token (`R2_LOG_ACCESS_KEY_ID`, `R2_LOG_SECRET_ACCESS_KEY`); browsers, through 15-minute signed PUT links for `incoming/` (`server/upload_parts.py`) | Staff (moderators and admins), through `GET /api/admin/upload-logs` (list, from `upload_traces`), `GET /api/admin/upload-logs/trace/<stage_id>` (one trace, with 15-minute signed links to the source and a public link to the job result) and `GET /api/admin/upload-logs/<post_id>` |

The app's R2 token (`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID`) reaches the public bucket only. Upload logs hold user ids, server paths and Fal costs, so they never go to the public bucket. The backup bucket holds no media: published media is not copied anywhere.

Direct uploads (`SX_DIRECT_UPLOADS=1`) exist because some lines reach the site's Cloudflare addresses with heavy loss while R2's own addresses stay clean: on 2026-12-20 one line in Vietnam sent 75 KB/s to the site and 3 MB/s to R2. Opening an upload (`POST /api/uploads/parts`) then also returns a signed PUT link for `incoming/<upload_id>.<ext>` in the log bucket, with the declared size signed in, so R2 refuses any other body. Claiming the upload copies the object into staging and deletes it; a browser whose PUT fails sends pieces to the same upload instead. The log token cannot change bucket settings, so two rules are set in the Cloudflare dashboard on the log bucket:

- CORS: allowed origins `https://echomultiverse.com` (and any other site origin), method `PUT`, allowed header `content-type`.
- Lifecycle: delete objects under `incoming/` after 1 day, for uploads never claimed (pending uploads live in the app process, so a restart forgets them).

R2 is on when `SX_MEDIA_BASE_URL` and `R2_PUBLIC_BUCKET` are both set; production requires them (`server/settings.py`). Without them (local development) URLs fall back to the `/media` static mount over `output/`, nothing is uploaded, and nothing is dropped, because the disk then holds the only copy.

## The media record

`posts.media_files` (migration `20261031_0018`) lists every file the post has, cover and slides and every generated sibling, keyed by its path under `output/`:

```json
{
  "uploads/abc.mp4":         {"bytes": 48211234, "codec": "hevc", "width": 3840, "height": 1920},
  "uploads/abc-preview.mp4": {"bytes": 9123412,  "codec": "h264", "width": 1920, "height": 960},
  "uploads/abc-explore.mp4": {"bytes": 812345},
  "uploads/abc-poster.jpg":  {"bytes": 64123}
}
```

The siblings an original can own are listed by `derived_files` in `server/media.py`:

| Sibling | Built for |
|---|---|
| `<stem>-preview.mp4` | H.264 web proxy of a video original the browser cannot play |
| `<stem>-explore.mp4` | Explore grid preview |
| `<stem>-poster.jpg` | Poster frame |
| `<stem>-mono.<ext>` | Left-eye 2D rendition of a stereo original (videos are always `.mp4`) |
| `<stem>-mono-explore.mp4`, `<stem>-mono-poster.jpg` | Grid assets of the left-eye rendition |

`local_media_files` builds the entries from disk: missing, empty and stale siblings (older than the original) are left out, and the video original and its `-preview.mp4` also carry the probed codec and size. `record_media_files` merges new entries into the record, so a file whose local copy was dropped stays recorded. A new or replaced original resets the record.

Readers use the record instead of the disk:

- The feed (`post_media_items`) lists a post only when its cover is recorded. Its size comes from the record and its mtime is the post's `created_at`.
- Cards and playback fields (`post_card`, `stereo_fields`, `has_media_file`) choose URLs from the recorded siblings.
- The boot requeue looks for siblings missing from the record.

A NULL record means "not recorded yet" (posts older than the migration that were never re-recorded). Those readers fall back to the disk, as before. Once a record exists it is the truth, even when the disk is empty.

## Flows

### Publish

```
staged upload (/tmp)          output/uploads/            R2 public bucket       posts row
  pick ──────────────► .part ── commit: upload, rename ──► uploads/<name>
                                  record ─────────────────────────────────────► media_files
                         derived job: build siblings ─────► uploads/<stem>-*     rerecord
                         drop_local ◄── HEAD size matches
```

1. The browser stages the file under `/tmp/square_extender_api/uploads`. A staged file not published within 6 h is swept.
2. Publishing copies it into `output/uploads` as a hidden `.part` file. `media_store.commit` uploads the object first, then renames the `.part` into place. So a file exists under its real name only once R2 has it.
3. The post row is written with `record_media_files(post, reset=True)`, which records the original.
4. **Images** have no background work. `drop_local` removes their copies as soon as the response is built.
5. **Videos** queue a derived job (`_run_derived_job` in `server/routers/uploads.py`):
   - `_fetch_inputs` brings the original back from R2 if it was dropped, plus the siblings the record lists, so the job reuses them instead of encoding them again. A fresh publish already has everything on disk and fetches nothing.
   - The build steps write each sibling through `commit` and record it (`_record_files`, then `rerecord_media_files`).
   - When the job ends, whatever happened, `drop_local` removes every copy whose R2 object exists with the same size. A post deleted while it was encoding keeps its objects, like any removed post.

A publish that fails before its row commits removes its objects with `media_store.delete`: there is no post, so there is nothing to keep.

### Lazy rebuilds at request time

`/explore-preview` and `/proxy` (`server/routers/reels.py`) build missing grid previews, posters, and H.264 proxies when a viewer asks for them. They `fetch_local` the original from R2, build, record with `rerecord_media_files`, and then `_drop_local_copies`. That last step skips posts whose publish job is still running, because the job reads those files.

### Boot requeue

A restart loses queued and running encodes. At boot, `requeue_missing_derived` looks at live video posts whose expected siblings are missing from the record, and queues them again. Their job fetches the original from R2. Unrecorded posts are only requeued when their original is still on disk.

### Unpublish and restore

Removing a post (owner delete, staff takedown) only hides it. The row is marked deleted, readers skip it, and its R2 objects and media record stay until an account deletion, PURGE MEDIA or the retention job deletes them (next section).

The object URLs keep working for anyone who has them, and the Cloudflare edge caches them for a day. **So an illegal-content takedown needs two steps:** PURGE MEDIA on the removed post (admin, `POST /api/admin/content/post/{id}/purge`), which deletes its objects from R2 and this disk and lists their URLs, then a purge of those URLs at the edge (`docs/deploy-runbook.md` §5).

A staff restore (`server/routers/admin.py`) needs the originals in the media record. `record_media_files` first adds any copies it finds on disk; without either it answers `409 MEDIA_MISSING`. It uploads local copies again with `republish_paths` before the commit, and then drops them. A post whose objects were deleted by hand has a record but no media, so do not restore it. A post purged in the app refuses the restore (`409 MEDIA_PURGED`).

Posts removed before 2026-11-01 are different. Removal then downloaded their dropped copies back to `output/uploads` and deleted the objects. Those unserved local copies are the only ones left, and a restore publishes them again. Nothing re-uploads them otherwise, because that would make staff takedowns public again.

### Deleting stored files

`server/file_deletions.py` is the one place that deletes a person's stored files. Work is a row in `file_deletions`: what (`kind` and `target`, always an id or a key taken from a database row), why, and its state. The row is written in the same transaction as the decision, so a crash or a bucket outage loses nothing, and a failed object delete never blocks an account deletion. The app runs due rows right after the request and again on its clean-up timer. A failure is retried after 15 minutes, then with doubled waits up to a day; from the third failure on it is also logged as an error (Sentry). Admins see failed and kept rows in the Overview tab, FILE DELETIONS (`GET /api/admin/file-deletions`).

| Kind | Deletes |
|---|---|
| `post` | Every published file of the post (`posts.media_files` and the names built from the original), in R2 and on disk; then sets `posts.media_purged_at`. A second pass runs a few hours later for a copy an encoder was still making |
| `trace` | One upload's `files/<trace_id>/`, its `traces/` record and its `by-post/` pointer in the log bucket. The `upload_traces` row stays, marked `erased`, so a late event cannot write the files again |
| `incoming` | One direct upload under `incoming/`. Queued when the upload opens, due a day later, so an unclaimed file goes even without the bucket's lifecycle rule |
| `render` | One job result, `jobs/<hash>/` |
| `gpu` | One Extend+ job's files in the GPU bucket |
| `avatar` | One avatar file on the `data` volume |

What starts it:

- **Account deletion** (by the person or an admin): every kind, for that user id only. It also blanks the user id, filename and error in the person's `upload_traces` rows.
- **PURGE MEDIA**: the published files at once (a failure answers 503 and changes nothing), then the post's log files and job results. KEEP THE SOURCE COPY leaves the log files.
- **Retention** (`SX_DELETED_MEDIA_PURGE_DAYS`, unset = off): the media and log files of posts deleted more than that many days ago. `scripts/batch_purge_deleted_media.py` prints what a period would delete.

Two rules hold for all of them:

- **Evidence is kept.** A post that staff removed, or a post or owner with an open report, is `held` and never deleted by account deletion or retention. PURGE MEDIA releases it; so does closing the report, when staff did not remove the post.
- **A file in use is kept.** Before a delete, the keys are compared with the media of every live post, and anything a live post uses is left alone. A Reel Pack shows covers of its live posts only, so it needs no file of a deleted post.

Not covered: database dumps and avatar tarballs in the backup bucket (they expire there), copies at fal and Modal, and the upload logs of the second and later images of a multi-image post published before 2026-12-24 (they carry no post id, so only an account deletion finds them).

### Storage quota

`SX_STORAGE_QUOTA_MB` limits the published media one person may keep (`server/storage_quota.py`; unset = no limit). Usage is the sum of `posts.media_files` bytes over the person's posts that are not deleted, so it includes the copies made after a publish. A publish that would pass the limit answers 413 `STORAGE_QUOTA_EXCEEDED`. Demo and system accounts have no limit. Settings shows the usage (`GET /api/users/me/storage`).

### Job results

A job (outpaint, upscale, MAKE 3D) writes its result into its job dir under container `/tmp`. When it completes with R2 on, `output.keep` copies the result and its web preview to the public bucket under `jobs/<hash>/`, followed by a `job.json` with the kind, the owner and the public result fields.

- `<hash>` is a keyed hash of the job id (`keyed_hash`, with `SX_SECURITY_SECRET`). Job ids appear in URLs and the bucket is public, so the keys must not be derivable from them.
- `job.json` goes last, so a job can be restored only once all its files are stored. A failed upload is logged, and the job still completes.
- `JobManager.get_job` rebuilds the record from `job.json` when a well-formed job id is not in memory: after a restart, or after the retention sweep (`SX_JOB_RETENTION_S`, 6 h). Owner checks apply as before.
- Downloads and publishing from a job call `output.fetch`, which downloads a missing file back into the job dir.
- An R2 lifecycle rule deletes `jobs/` objects after 30 days. It is set in the Cloudflare dashboard (`docs/deploy-runbook.md`).
- `output.keep` also stores a small JPEG of the result (`<stem>-poster.jpg`) under the same prefix, for gallery tiles. It is best effort: a result without one is still kept.

#### The user's list of results

The Upload page lists a person's results on any device (`GET /api/uploads/mine`). The list comes from the `user_renders` table (`server/render_index.py`), one row per job a signed-in user started: its kind, role (`square`, `3d`, `spatial`), what it was made from, how it ended, the post it became, and whether R2 holds it (`kept`).

- A row is written when the job is queued and updated when it ends. Indexing never fails a job.
- A `ready` row is listed while its files can be read: 30 days when `kept`, else only while this process holds the job (`SX_JOB_RETENTION_S`).
- A row still `working` after a restart is listed, and saved, as `failed`.
- The same route returns the caller's staged uploads that are still alive (6 h, this container only). Staged files are not synced.

Failed and cancelled jobs are not kept. Their job dirs go with the retention sweep.

### Backup and restore

`deploy/backup.sh` runs nightly at 03:15 UTC on the host. It writes the DB dump and the avatars tarball to the private bucket. Media needs no backup step: a restored database points at the same R2 objects. The only media that lives on the host alone is the evidence of posts removed before 2026-11-01; the runbook copies it across when moving hosts. See `docs/backup-restore-runbook.md`.

### Pruning older copies

Posts published before this design kept their local copies. `scripts/prune_local_media.py` frees them once:

- It records each published post first, so nothing it drops goes missing from the record.
- It then drops each copy whose R2 object exists with the same size. That includes seed media outside `uploads/` (`pairs/`, `testpipeline/` and others), which R2 holds under the same path.
- It skips unpublished posts, whose local files may be the only copy (posts removed before 2026-11-01). It keeps posts it cannot record, and copies R2 lacks or holds at another size.

```bash
docker compose exec -T app python - --dry-run < scripts/prune_local_media.py
docker compose exec -T app python - < scripts/prune_local_media.py
```

Run it in a quiet window (see the limits below).

## How the disk stays safe

`drop_local` removes a copy only when a `HEAD` on its object returns the same size. A file that never reached R2, or that R2 holds at another size, stays. It and `fetch_local` take any path under `output/`, keyed by its output-relative path, so seed media outside `uploads/` can be dropped and fetched back. `commit`, `republish_paths` and `delete` still act only on `uploads/`.

`fetch_local` downloads through a `.part` file and renames it, so a reader never sees a half-written original.

## Known limits

- **A removed post's media stays reachable by URL** until PURGE MEDIA, the owner's account deletion or the retention job deletes it, and then for up to a day from the edge cache (`docs/deploy-runbook.md` §5).
- **Kept job results depend on `SX_SECURITY_SECRET`.** A new secret gives new keys, so older results can no longer be found. They expire with the lifecycle rule.
- **An unknown job id costs one R2 read.** `get_job` asks R2 about any well-formed id it does not hold in memory.
- **Concurrent lazy builds can race a drop.** Two viewers rebuilding siblings of one post at the same time can see a file dropped under them. The request answers "transcode failed" and the client retries.
- **The prune script needs a quiet window.** Which encodes are pending is held in the app's memory, and the script runs in another process, so it cannot see them. A job running at the same time can lose an input, or its record entries, and is rebuilt on the next boot.
- **Rebuilt siblings of seed posts stay local.** `commit` uploads only under `uploads/`, so a sibling rebuilt for a seed post never reaches R2. Readers then serve whatever R2 holds at that key, which may be older or missing. This predates this design.
- **`scripts/batch_stereo_mono.py` reads local files.** It cannot process a post whose original was dropped.
- **A recorded feed item's mtime is the post's `created_at`,** not the file's mtime.
- **Stale siblings are not recorded.** A sibling older than its original is left out of the record and rebuilt.
- **Explore previews of HEVC posts on H.264 clients.** `_build_payload` in `server/routers/reels.py` plays the `-preview.mp4` proxy, and derives the Explore URL from it as `<stem>-preview-explore.mp4`. That file is never built and is not one of `derived_files`. This behavior predates this design and is unchanged.

## Code map

| Concern | Code |
|---|---|
| Upload, fetch, drop, delete, republish | `server/media_store.py` |
| Job results in R2 | `server/output.py` (`keep`, `restore`, `fetch`), `server/jobs.py` (`get_job`) |
| Sibling names and the record shape | `server/media.py` (`derived_files`, `local_media_files`, `has_media_file`) |
| Recording, feed and card reads | `server/social/services.py` (`record_media_files`, `rerecord_media_files`, `post_media_items`, `post_card`, `stereo_fields`) |
| Publish, derived job, boot requeue | `server/routers/uploads.py` |
| Lazy rebuilds | `server/routers/reels.py` (`/explore-preview`, `/proxy`, `_drop_local_copies`) |
| Takedown and restore | `server/routers/admin.py`, `server/social/staff.py`, `server/routers/social.py`, `server/routers/account_safety.py` |
| Record column | `server/social/models.py`, `migrations/versions/20261031_0018_post_media_files.py` |
| One-off prune | `scripts/prune_local_media.py` |
| Nightly backup | `deploy/backup.sh` |
| Upload logs | `server/upload_log.py`, hooks in `server/routers/video.py`, `image.py`, `uploads.py` and `server/jobs.py`; read in `server/routers/admin.py` |
