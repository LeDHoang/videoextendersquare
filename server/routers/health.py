"""Health router — system probe results as JSON.

Uses the shared probe logic from `core.probes`/`core.tooling` (single source
of truth with the Streamlit fallback) but returns structured JSON instead of
Streamlit widgets.
"""

import logging
import os
import shutil
import tempfile
import threading
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.orm import Session

from core import probes as _probes
from core import tooling as _tooling
from server.settings import env_int, is_production
from server.social.auth import AuthContext, require_admin
from server.social.database import EXPECTED_SCHEMA_REVISION, get_db

router = APIRouter(tags=["health"])
logger = logging.getLogger(__name__)

# Cache probes in-process (same idea as st.cache_resource) but with a TTL.
# Probes spawn ffmpeg smoke-tests (up to seconds each), so re-probing on every
# 8s frontend poll would hammer the machine. The frontend polls the cheap
# cached snapshot; only ?refresh=true (RECHECK button) or TTL expiry rebuilds.
_CACHE_TTL_S = 60.0
_cached_probes: dict | None = None
_cached_at: float = 0.0
_cache_lock = threading.Lock()
_rebuild_lock = threading.Lock()
# system_memory() may spawn nvidia-smi (10 s timeout); keep it off the
# per-request path for the 8s poller.
_SYSTEM_TTL_S = 10.0
_cached_system: dict | None = None
_system_at: float = 0.0


def _probe_to_dict(p) -> dict:
    return {
        "id": p.id,
        "label": p.label,
        "ok": p.ok,
        "severity": p.severity,
        "detail": p.detail,
        "fix": p.fix,
    }


def _system_snapshot() -> dict:
    global _cached_system, _system_at
    now = time.time()
    with _cache_lock:
        if _cached_system is None or (now - _system_at) > _SYSTEM_TTL_S:
            _cached_system = _probes.system_memory()
            _system_at = now
        return _cached_system


def _rebuild_probes() -> None:
    """Re-run the probes into the cache. Caller holds ``_rebuild_lock``; this releases it."""
    global _cached_probes, _cached_at
    try:
        _tooling.ensure_ffmpeg_on_path()
        # Build probes without Streamlit dependency
        probes = _probes.build_probes()
        with _cache_lock:
            _cached_probes = {k: _probe_to_dict(v) for k, v in probes.items()}
            _cached_at = time.time()
    finally:
        _rebuild_lock.release()


def _is_admin(request: Request, db: Session) -> bool:
    from server.social.auth import get_optional_auth

    context = get_optional_auth(request, db)
    return context is not None and context.user.role == "admin"


@router.get("/api/health")
def get_health(request: Request, refresh: bool = False, db: Session = Depends(get_db)):
    """Return system probe results.

    Cached snapshot is served for up to ``_CACHE_TTL_S`` so the 8s frontend
    poller stays cheap. ?refresh=true (sidebar RECHECK) forces a re-probe for
    admins only; everyone else silently gets the cached snapshot, since a
    re-probe spawns several ffmpeg smoke-tests.
    """
    # The session is only used (and a connection only checked out) when a
    # refresh is requested and a session cookie is present.
    if refresh and not _is_admin(request, db):
        refresh = False

    now = time.time()
    from_cache = True
    expired = _cached_probes is None or (now - _cached_at) > _CACHE_TTL_S
    # One rebuild at a time. While it runs, other pollers get the previous
    # snapshot instead of parking a threadpool thread behind the ffmpeg
    # smoke-tests; only the very first build and an admin refresh wait.
    wait = refresh or _cached_probes is None
    if (refresh or expired) and _rebuild_lock.acquire(blocking=wait):
        if wait:
            _rebuild_probes()
            from_cache = False
        else:
            # Stale-while-revalidate: the poll that finds the snapshot expired
            # returns it right away and the rebuild runs off the request path.
            threading.Thread(target=_rebuild_probes, name="health-probes", daemon=True).start()
    with _cache_lock:
        cached_probes, cached_at = _cached_probes, _cached_at

    if is_production():
        # Public endpoint: status only. Paths, versions, fixes, the platform key and
        # host memory stay off it; admins read the server through /api/ops/*.
        return {
            "probes": {
                key: {field: probe[field] for field in ("id", "label", "ok", "severity")}
                for key, probe in (cached_probes or {}).items()
            }
        }

    fal = _probe_to_dict(_probes.fal_key_probe())

    return {
        "probes": cached_probes,
        "fal_key": fal,
        "from_cache": from_cache,
        "refreshed_at": cached_at,
        # Informational only, never part of the ENG ok-count.
        "system": _system_snapshot(),
    }


@router.get("/api/healthz")
async def healthz():
    """Liveness: the process is up and serving. No I/O.

    async on purpose: a sync handler waits for a threadpool slot behind the
    sync feed/DB handlers, which pushed the Docker HEALTHCHECK past its
    timeout under load. On the event loop it answers in milliseconds.
    """
    return {"ok": True}


def disk_status() -> list[dict]:
    """Free space on the volumes the app writes to (output/ and the job tempdir)."""
    minimum_gb = env_int("SX_DISK_MIN_FREE_GB", 5, minimum=0)
    out = []
    for label, path in (("output", Path("output")), ("tmp", Path(tempfile.gettempdir()))):
        try:
            free_gb = shutil.disk_usage(path).free / (1024 ** 3)
        except OSError:
            out.append({"volume": label, "ok": False, "free_gb": None})
            continue
        out.append({"volume": label, "ok": free_gb >= minimum_gb, "free_gb": round(free_gb, 1)})
    return out


def _output_writable() -> bool:
    probe = Path("output") / f".readyz-{uuid.uuid4().hex}"
    try:
        probe.parent.mkdir(parents=True, exist_ok=True)
        probe.write_bytes(b"ok")
        probe.unlink()
        return True
    except OSError:
        return False


@router.get("/api/readyz")
def readyz(db: Session = Depends(get_db)):
    """Readiness: database reachable at the expected schema, storage usable."""
    checks: dict[str, dict] = {}
    try:
        db.execute(text("SELECT 1"))
        installed = {row[0] for row in db.execute(text("SELECT version_num FROM alembic_version"))}
        checks["database"] = {"ok": True}
        checks["schema"] = {"ok": EXPECTED_SCHEMA_REVISION in installed, "expected": EXPECTED_SCHEMA_REVISION}
    except Exception as exc:
        checks["database"] = {"ok": False, "error": type(exc).__name__}
        checks["schema"] = {"ok": False, "expected": EXPECTED_SCHEMA_REVISION}
    finally:
        db.rollback()
    checks["output_writable"] = {"ok": _output_writable()}
    disks = disk_status()
    checks["disk"] = {"ok": all(d["ok"] for d in disks), "volumes": disks}
    ok = all(c["ok"] for c in checks.values())
    status_code = 200 if ok else 503
    if is_production():
        # Public endpoint: status only. The failing checks go to the server log.
        if not ok:
            logger.warning("readyz failing: %s", {name: check for name, check in checks.items() if not check["ok"]})
        return JSONResponse({"ok": ok}, status_code=status_code)
    return JSONResponse({"ok": ok, "checks": checks}, status_code=status_code)


@router.get("/api/ops/metrics")
def ops_metrics(
    response: Response,
    context: AuthContext = Depends(require_admin),
    db: Session = Depends(get_db),
):
    """Admin-only operations snapshot: request window, events, job queue, DB pool, SSE, disk, email setup."""
    del context
    from server import metrics
    from server.social.email import smtp_configured

    response.headers["Cache-Control"] = "no-store"
    return {**metrics.snapshot(db), "email_configured": smtp_configured()}


# GET /api/ops/sentry: the Sentry issues for this server's environment, so admins see
# them on the Overview without opening Sentry. The DSN only sends; reading needs a
# token with event:read (SENTRY_AUTH_TOKEN). Cached so Overview loads stay under
# Sentry's rate limits, and a short timeout because this runs on the writer.
_SENTRY_TTL_S = 60.0
_SENTRY_TIMEOUT_S = 4.0
_sentry_cache: dict = {"at": 0.0, "body": None}
_sentry_lock = threading.Lock()
# Red on the Overview: issues Sentry marks as new, back after a resolve, or growing.


def _fetch_sentry_issues() -> dict:
    import httpx

    token = os.environ.get("SENTRY_AUTH_TOKEN", "").strip()
    org = os.environ.get("SENTRY_ORG", "").strip()
    project = os.environ.get("SENTRY_PROJECT", "").strip()
    if not (token and org and project):
        return {"configured": False}
    # As in server/app.py _init_sentry: SIT runs SX_ENV=production but tags its events sit.
    environment = os.environ.get("SENTRY_ENVIRONMENT", "").strip() or os.environ.get("SX_ENV", "development")
    base = os.environ.get("SENTRY_API_URL", "https://sentry.io").strip().rstrip("/")
    try:
        response = httpx.get(
            f"{base}/api/0/organizations/{org}/issues/",
            params={
                "project": project,
                "environment": environment,
                "query": "is:unresolved",
                "statsPeriod": "24h",
                "sort": "date",
                "limit": 25,
            },
            headers={"Authorization": f"Bearer {token}"},
            timeout=_SENTRY_TIMEOUT_S,
        )
        response.raise_for_status()
        rows = response.json()
    except Exception as exc:
        # Never a 500: that would itself count as a server error and reach Sentry.
        return {"configured": True, "environment": environment, "error": f"Sentry did not answer ({type(exc).__name__})"}
    issues = [
        {
            "short_id": row.get("shortId"),
            "title": row.get("title"),
            "culprit": row.get("culprit"),
            "level": row.get("level"),
            "substatus": row.get("substatus"),
            "count": int(row.get("count") or 0),
            "first_seen": row.get("firstSeen"),
            "last_seen": row.get("lastSeen"),
            "url": row.get("permalink"),
        }
        for row in rows
    ]
    return {"configured": True, "environment": environment, "issues": issues}


def sentry_issues() -> dict:
    with _sentry_lock:
        if _sentry_cache["body"] is None or time.time() - _sentry_cache["at"] >= _SENTRY_TTL_S:
            _sentry_cache["body"] = _fetch_sentry_issues()
            _sentry_cache["at"] = time.time()
        return {**_sentry_cache["body"], "fetched_at": _sentry_cache["at"]}


@router.get("/api/ops/sentry")
def ops_sentry(response: Response, context: AuthContext = Depends(require_admin)):
    """Admin-only: unresolved Sentry issues seen in the last 24 h for this environment."""
    del context
    response.headers["Cache-Control"] = "no-store"
    return sentry_issues()
