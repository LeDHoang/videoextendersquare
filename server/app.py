"""Square Extender 2K — FastAPI application factory.

Serves:
  /api/*        — REST + SSE endpoints (image/video pipelines, reels)
  /media/*      — static files from output/ (Range-capable; replaces the old
                  mediaserver.py on port 8502). Dev only: in production
                  (SX_ENV=production) published media is served from R2.
  /*            — built React app (production); nothing if web/dist is absent
"""

import asyncio
import gc
import logging
import mimetypes
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

# Only the Streamlit entrypoint (app.py) called this before; the FastAPI
# stack never did, so FAL_KEY in .env was invisible to `uvicorn server.app:app`
# unless it was also exported in the shell. The platform key is no longer
# mutable through a public API.
# override=False so a stray .env baked into the image can never beat
# production secrets passed via the environment (docker -e / secret manager).
load_dotenv(override=False)

from server.media_store import CACHE_CONTROL  # noqa: E402
from server.metrics import env_float  # noqa: E402
from server.observability import RequestIDMiddleware, configure_logging, current_request_id  # noqa: E402
from server.settings import env_int, is_production, is_reader, production_config_errors  # noqa: E402

logger = logging.getLogger("server.app")
_CLEANUP_INTERVAL_S = 15 * 60


# cf-connecting-ip / true-client-ip carry the visitor's IP behind Cloudflare;
# the SDK's own PII filter only knows x-forwarded-for and x-real-ip.
_SCRUBBED_HEADERS = {
    "cookie",
    "authorization",
    "x-csrf-token",
    "set-cookie",
    "cf-connecting-ip",
    "true-client-ip",
}


# What uvicorn logs and tells each task when a stop outlasts --timeout-graceful-shutdown
# (uvicorn/server.py, Server.shutdown): every deploy cuts the open message streams this way.
_UVICORN_CANCEL_LOG = "Cancel %s running task(s), timeout graceful shutdown exceeded"
_UVICORN_CANCEL_TEXT = "Task cancelled, timeout graceful shutdown exceeded"
_uvicorn_cancelled_tasks = False


def _is_shutdown_noise(hint) -> bool:
    """The two messages of a stop that ran out of time. The first proves the stop, so a task
    cancelled at any other time is still reported (the lifespan ends only after both)."""
    global _uvicorn_cancelled_tasks
    record = (hint or {}).get("log_record")
    if record is not None and record.name == "uvicorn.error" and record.msg == _UVICORN_CANCEL_LOG:
        _uvicorn_cancelled_tasks = True
        return True
    error = ((hint or {}).get("exc_info") or (None, None))[1]
    return _uvicorn_cancelled_tasks and isinstance(error, asyncio.CancelledError) and str(error) == _UVICORN_CANCEL_TEXT


def _sentry_before_send(event, hint):
    if _is_shutdown_noise(hint):
        return None
    request_id = current_request_id()
    if request_id:
        tags = event.get("tags")
        if isinstance(tags, dict):
            tags["request_id"] = request_id
        else:
            event["tags"] = {"request_id": request_id}
    request = event.get("request") or {}
    request.pop("cookies", None)
    # Query strings carry search terms (users, GIFs) that are not ours to ship.
    request.pop("query_string", None)
    headers = request.get("headers")
    if isinstance(headers, dict):
        for name in list(headers):
            if name.lower() in _SCRUBBED_HEADERS:
                headers[name] = "[filtered]"
    # Outbound HTTP spans record the raw query: the Tenor search sends its API
    # key and the user's search terms there.
    for span in event.get("spans") or ():
        (span.get("data") or {}).pop("http.query", None)
    return event


def _sentry_before_breadcrumb(crumb, hint):
    (crumb.get("data") or {}).pop("http.query", None)
    return crumb


# The message stream polls once a second for up to 30 minutes, all in one trace. That is over
# Sentry's 1 MiB limit (413), and it takes the SDK's own loss report with it, which Sentry then
# counts as a lost error. Errors in these routes are still reported.
_UNTRACED_PATHS = {"/api/healthz", "/api/readyz", "/api/messages/events"}


def _sentry_traces_sampler(context) -> float:
    scope = context.get("asgi_scope") or {}
    if scope.get("path") in _UNTRACED_PATHS:
        return 0
    return env_float("SENTRY_TRACES_SAMPLE_RATE", 0.2)


def _init_sentry() -> None:
    """Errors, traces, logs and metrics, active only when SENTRY_DSN is set (backend only, no PII)."""
    dsn = os.environ.get("SENTRY_DSN", "").strip()
    if not dsn:
        return
    import sentry_sdk

    sentry_sdk.init(
        dsn=dsn,
        environment=os.environ.get("SENTRY_ENVIRONMENT", "").strip()
        or os.environ.get("SX_ENV", "development"),
        release=os.environ.get("GIT_SHA") or None,
        send_default_pii=False,
        traces_sampler=_sentry_traces_sampler,
        enable_logs=True,
        max_request_body_size="never",
        # Frame locals hold the raw ASGI scope (cookies, auth, CSRF, client IP,
        # query string), which before_send never sees.
        include_local_variables=False,
        before_send=_sentry_before_send,
        before_send_transaction=_sentry_before_send,
        before_breadcrumb=_sentry_before_breadcrumb,
    )


def _check_disk() -> None:
    from server.routers.health import disk_status

    for volume in disk_status():
        if not volume["ok"]:
            logger.error("Low disk space on %s: %s GB free", volume["volume"], volume["free_gb"])


async def _cleanup_loop():
    """Periodically reclaim finished job records and expired staged uploads."""
    from server.billing.runtime import reap_stale_reservations, reconcile_pending_requests
    from server import event_retention, file_deletions, upload_parts, upload_work
    from server.jobs import job_manager
    from server.routers import image, messages, video, visits
    from server.social.auth import prune_shared_rate_limits
    from server.social.index_bloat import rebuild_bloated_indexes
    from server.social.recommendations.service import sweep_expired_sessions

    while True:
        await asyncio.sleep(_CLEANUP_INTERVAL_S)
        # Each step is isolated so one failure cannot skip the rest; failures
        # are logged (and reach Sentry) but never crash the loop.
        for step in (
            job_manager.cleanup_old,
            job_manager.sweep_orphan_dirs,
            image.cleanup_stale_uploads,
            video.cleanup_stale_uploads,
            upload_parts.sweep,
            upload_work.sweep,
            messages.cleanup_message_events,
            reconcile_pending_requests,
            reap_stale_reservations,
            prune_shared_rate_limits,
            _backfill_media_info,
            _check_disk,
            sweep_expired_sessions,
            rebuild_bloated_indexes,
            visits.prune,
            event_retention.purge_old_events,
            file_deletions.purge_expired_posts,
            file_deletions.run_due,
        ):
            try:
                await asyncio.to_thread(step)
            except Exception:
                logger.exception("Cleanup step %s failed", getattr(step, "__name__", step))


def _alert_interval_s() -> int:
    return env_int("SX_ALERT_INTERVAL_S", 60, minimum=5)


async def _alert_loop():
    """Check the alert thresholds in server/metrics.py; crossings are error logs (Sentry)."""
    from server import metrics

    while True:
        await asyncio.sleep(_alert_interval_s())
        try:
            await asyncio.to_thread(metrics.check_alerts)
        except Exception:
            logger.exception("Alert check failed")


async def _metrics_flush_loop():
    """A reader's request window, to the process_metrics table every FLUSH_S, so the
    writer's alert watchdog and /admin Overview see it (server/metrics.py)."""
    from server import metrics

    while True:
        try:
            await asyncio.to_thread(metrics.publish_summary)
        except Exception as exc:
            # A warning, not an error event every 15 s: the writer's reader_silent alert reports it.
            logger.warning("Metrics flush failed: %s", exc)
        await asyncio.sleep(metrics.FLUSH_S)


def _fal_price_sync_s() -> int:
    """Seconds between fal price syncs (server/fal_prices.py); 0 turns the sync off."""
    return env_int("SX_FAL_PRICE_SYNC_S", 3600, minimum=0)


def _sync_fal_prices() -> None:
    from server import fal_prices
    from server.social.database import SessionLocal

    with SessionLocal() as db:
        fal_prices.sync(db)


def _sync_fal_schemas() -> None:
    from server import fal_schemas
    from server.social.database import SessionLocal

    with SessionLocal() as db:
        fal_schemas.sync(db)


async def _fal_price_loop():
    """Keep credit prices and options on fal's live ones; the first sync runs at startup."""
    while True:
        try:
            await asyncio.to_thread(_sync_fal_prices)
        except Exception:
            logger.exception("fal price sync failed")
        try:
            await asyncio.to_thread(_sync_fal_schemas)
        except Exception:
            logger.exception("fal schema sync failed")
        await asyncio.sleep(_fal_price_sync_s())


def _backfill_media_info() -> None:
    """Fill reel duration/size for posts that predate the probe (see services.backfill_media_info)."""
    if os.environ.get("SX_MEDIA_BACKFILL", "1").strip().lower() in {"0", "false", "no", "off"}:
        return
    from server.social.services import backfill_media_info

    count = backfill_media_info()
    if count:
        logger.info("Backfilled duration/size for %d posts", count)


def _shutdown_drain_s() -> int:
    return env_int("SX_SHUTDOWN_DRAIN_S", 15, minimum=0)


async def _drain_workers() -> None:
    """Shutdown: cancel queued jobs/encodes, give running ones SX_SHUTDOWN_DRAIN_S."""
    from server.jobs import job_manager
    from server.routers.uploads import shutdown_derived_pool

    drain_s = _shutdown_drain_s()
    jobs, derived = await asyncio.gather(
        asyncio.to_thread(job_manager.shutdown, drain_s),
        asyncio.to_thread(shutdown_derived_pool, drain_s),
        return_exceptions=True,
    )
    for name, result in (("jobs", jobs), ("derived encodes", derived)):
        if isinstance(result, BaseException):
            logger.error("Draining %s failed", name, exc_info=result)
        else:
            logger.info("Drained %s: %s", name, result)


def _freeze_startup_heap() -> None:
    """The ~200k objects alive after import never die, yet every full
    collection walked them: up to 64 ms pauses, 5 ms of GC per list request.
    Frozen, they are skipped (pauses under 2 ms); the higher generation-0
    threshold then makes collections 14x rarer (0.7 ms per request)."""
    gc.collect()
    gc.freeze()
    gc.set_threshold(10_000, 10, 10)


@asynccontextmanager
async def lifespan(app: FastAPI):
    from core.tooling import ensure_ffmpeg_on_path, pick_encoder
    from server.social import init_database
    from server.social.legacy import import_legacy_social

    errors = production_config_errors()
    if errors:
        raise RuntimeError("Production configuration is unsafe:\n- " + "\n- ".join(errors))

    init_database()
    if is_reader():
        # Jobs, encodes, staged uploads and every startup and periodic task
        # below belong to the one writer process (server/read_routes.py).
        # A reader only publishes its request metrics for the writer's watchdog.
        from server import metrics
        flush_task = asyncio.create_task(_metrics_flush_loop())
        _freeze_startup_heap()
        try:
            yield
        finally:
            gc.unfreeze()
            flush_task.cancel()
            try:
                await asyncio.to_thread(metrics.forget_summary)
            except Exception:
                logger.exception("Could not remove this reader's metrics row")
        return
    from server.social.turnstile import log_turnstile_status
    log_turnstile_status()
    from server.social.email import log_email_status
    log_email_status()
    if not is_production():
        # Dev convenience only: turns loose files in output/ into posts.
        await asyncio.to_thread(import_legacy_social)
    from server.billing.runtime import reap_stale_reservations, reconcile_pending_requests
    await asyncio.to_thread(reconcile_pending_requests)
    await asyncio.to_thread(reap_stale_reservations)
    try:
        from server.billing.service import require_billing_secrets
        require_billing_secrets()
    except Exception as exc:
        # Option B fail-closed: billing routes 503 on their own; the rest of
        # the app (free local processing, reels) keeps running. Loud so a
        # misconfigured deploy cannot sit half-broken unnoticed.
        logger.error("Billing secrets misconfigured; paid endpoints will refuse work: %s", exc)

    # Must run before pipeline modules are imported by routers.
    ensure_ffmpeg_on_path()

    # Pre-warm the HEVC encoder probe at startup rather than inside the first
    # job — it spawns up to 4 ffmpeg smoke-tests, and jobs can now run
    # concurrently (see server/jobs.py), so doing this lazily would mean the
    # first few concurrent jobs all block on the same probe lock.
    try:
        pick_encoder()
    except Exception:
        pass  # health checks / job errors surface this properly later

    # Single worker: no encode is running yet, so any .part file is a leftover
    # of a background publish encode the last process died in.
    from server.media import sweep_part_files
    try:
        swept = sweep_part_files()
        if swept:
            logger.info("Removed %d stale .part files from output/uploads", swept)
    except OSError:
        logger.exception("Could not sweep stale .part files")

    # A previous lifespan in this process (tests) may have drained the pools.
    from server.jobs import job_manager
    from server.routers.uploads import start_derived_pool
    job_manager.start()
    start_derived_pool()

    # The last synced fal prices and options, before the first request is priced.
    from server import fal_prices, fal_schemas
    from server.social.database import SessionLocal
    with SessionLocal() as db:
        fal_prices.load(db)
        fal_schemas.load(db)

    cleanup_task = asyncio.create_task(_cleanup_loop())
    alert_task = asyncio.create_task(_alert_loop())
    price_task = asyncio.create_task(_fal_price_loop()) if _fal_price_sync_s() else None
    # Off the startup path: probing a large library can take a while.
    backfill_task = asyncio.create_task(asyncio.to_thread(_backfill_media_info))
    _freeze_startup_heap()
    try:
        yield
    finally:
        gc.unfreeze()
        cleanup_task.cancel()
        alert_task.cancel()
        if price_task is not None:
            price_task.cancel()
        backfill_task.cancel()
        await _drain_workers()


class CachedStaticFiles(StaticFiles):
    """StaticFiles with the same Cache-Control R2 uploads carry. Not immutable:
    previews and stereo proxies are rebuilt in place under the same URL, and
    the ETag still revalidates them."""

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = CACHE_CONTROL
        return response


class HashedAssetFiles(StaticFiles):
    """Vite build output. Content-hashed names (``index-CJh6BpX3.js``) never
    change in place, so browsers and the edge may keep them for a year.
    Unhashed files copied from ``web/public/assets`` keep ETag revalidation."""

    _HASHED = re.compile(r"-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$")

    def file_response(self, full_path, *args, **kwargs):
        response = super().file_response(full_path, *args, **kwargs)
        if self._HASHED.search(str(full_path)):
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return response


def register_media_types() -> None:
    """Content types Python 3.12 (the production image) lacks: .webp avatars would go out as
    application/octet-stream, which link-preview crawlers reject."""
    mimetypes.add_type("image/webp", ".webp")


def mount_spa(app: FastAPI, static_dir: Path) -> None:
    """Serve the built React app from *static_dir*, if it exists.

    HTML documents are read once and get the request's CSP nonce stamped on
    their <script> tags per request (server/security_headers.py).
    """
    if not static_dir.is_dir():
        return
    static_dir = static_dir.resolve()
    from fastapi.responses import HTMLResponse

    from server.security_headers import nonce_request_html
    from server.seo import cache as seo_cache
    from server.seo import meta as seo_meta
    from server.seo import pages as seo_pages
    from server.seo import render as seo_render

    app.mount("/assets", HashedAssetFiles(directory=static_dir / "assets"), name="web-assets")
    html_cache: dict[Path, str] = {}

    def html_document(request: Request, file: Path, page=None) -> HTMLResponse:
        if file not in html_cache:
            html_cache[file] = file.read_text(encoding="utf-8")
        html = html_cache[file] if page is None else seo_render.render_into(html_cache[file], page)
        # Per-request nonce: never let a shared cache replay a stale one.
        return HTMLResponse(
            nonce_request_html(request, html),
            status_code=200 if page is None else page.status,
            headers={"Cache-Control": "no-cache"},
        )

    def crawler_page(full_path: str, request: Request):
        """The crawler view of an app route (server/seo), or None when it cannot be built."""
        path = "/" + full_path.strip("/")
        query = {"post": request.query_params["post"]} if request.query_params.get("post") else {}
        key = path + ("?post=" + query["post"] if query else "")
        root = seo_meta.site_root(request)

        def build():
            from server.social import database

            with database.SessionLocal() as db:
                return seo_pages.resolve(path, query, root, db)

        try:
            return seo_cache.cached_page(root + key, build)
        except Exception:
            # A broken resolver must never take the site down: serve the plain shell.
            logger.exception("crawler page failed for %s", path)
            return None

    @app.api_route("/{full_path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    def spa(full_path: str, request: Request):
        # Unknown API or media paths are real 404s, not the SPA shell
        # (in production /media is unmounted and must not look like 200).
        if full_path.startswith(("api/", "media/")):
            raise HTTPException(status_code=404)
        file = (static_dir / full_path).resolve()
        if full_path and file.is_file() and file.is_relative_to(static_dir):
            if file.suffix.casefold() == ".html":
                return html_document(request, file)
            return FileResponse(str(file))
        return html_document(request, static_dir / "index.html", crawler_page(full_path, request))


def include_seo_routes(app: FastAPI) -> None:
    """Crawler and well-known routes that must be registered before the SPA catch-all."""
    from server.asset_links import router as asset_links_router
    from server.seo.indexnow import router as indexnow_router
    from server.seo.sitemap import router as sitemap_router

    app.include_router(sitemap_router)
    app.include_router(indexnow_router)
    app.include_router(asset_links_router)


def create_app() -> FastAPI:
    configure_logging()
    _init_sentry()
    # Production serves no API docs: /docs, /redoc and /openapi.json would
    # list every route and schema to anyone.
    docs_off = {"docs_url": None, "redoc_url": None, "openapi_url": None} if is_production() else {}
    app = FastAPI(title="Square Extender 2K", version="2.0", lifespan=lifespan, **docs_off)

    # CORS for the Vite dev server (port 5173). Credentials are on, so keep
    # the surface tight: only the methods/headers the frontend actually sends
    # (CSRF protection in server/social/auth.py is the real defense).
    dev_origins = os.environ.get("SX_DEV_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[o.strip() for o in dev_origins.split(",") if o.strip()],
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "X-CSRF-Token"],
        expose_headers=["X-Request-ID"],
    )
    # Edge-cache headers on the anonymous list routes (server/edge_cache.py).
    from server.edge_cache import EdgeCacheMiddleware

    app.add_middleware(EdgeCacheMiddleware)
    # Security headers + CSP (+ POST /api/csp-report). Wraps CORS; the
    # request-ID middleware is added after this so it stays outermost.
    from server.security_headers import install_security_headers

    install_security_headers(app)
    if is_reader():
        from server.read_routes import ReaderOnlyMiddleware

        app.add_middleware(ReaderOnlyMiddleware)
    else:
        # A signed-in write keeps its author on the writer for a few seconds
        # (server/fresh_pin.py).
        from server.fresh_pin import FreshPinMiddleware

        app.add_middleware(FreshPinMiddleware)
    # Added last, so it is the outermost middleware: CORS preflights and
    # errors get an ID too (security headers sit inside it).
    app.add_middleware(RequestIDMiddleware)

    from server import client_errors
    from server.routers import account_data, account_safety, account_security, admin, billing, config, extend_plus, health, image, map_tiles, messages, model_info, packs, reels, rewards, social, stereo_convert, support, upload_parts, uploads, video, visits

    production = is_production()
    modules = [health, config, model_info, billing, image, video, extend_plus, account_data, account_safety, account_security, admin, social, packs, messages, reels, map_tiles, rewards, uploads, upload_parts, stereo_convert, support, visits, client_errors]
    for module in modules:
        app.include_router(module.router)
    # The player's vendored scripts, outside /api/ so the edge caches them.
    app.include_router(reels.asset_router)

    output_dir = Path("output").resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    if not production:
        # Static media serving (replaces mediaserver.py port 8502).
        # Starlette's StaticFiles supports HTTP Range requests, so video seeking
        # inside the Reels iframe works. Never in production: output/
        # holds unpublished uploads, logs and test folders. Published media is
        # served from R2 (SX_MEDIA_BASE_URL) there.
        app.mount("/media", CachedStaticFiles(directory=output_dir), name="media")

    register_media_types()
    avatar_dir = Path("data/avatars").resolve()
    avatar_dir.mkdir(parents=True, exist_ok=True)
    app.mount("/avatars", StaticFiles(directory=avatar_dir), name="avatars")

    # Built React app (production). Mounted last so /api and /media win.
    include_seo_routes(app)
    mount_spa(app, Path(__file__).resolve().parent / "static")

    return app


app = create_app()
