"""In-process operational metrics and the alert watchdog.

Single worker, so process-local counters are the whole picture (same verdict
as the SSE stream counter in server/routers/messages.py). Nothing here is
persisted: a restart starts a fresh window.

- record_request() is fed by the access log (server/observability.py): one
  sample per request with its route template, status and duration_ms.
- incr() counts named events (job failures, full queues, derived-encode
  failures, recommendation attribution failures, reel data 503s).
- snapshot() adds live gauges (job queue, DB pool, SSE streams, disk) and is
  served to admins at GET /api/ops/metrics.
- check_alerts() runs every SX_ALERT_INTERVAL_S from the app lifespan and
  logs one error per alert per SX_ALERT_COOLDOWN_S. With SENTRY_DSN set,
  error logs become Sentry events, which is how alerts reach a person.
"""

from __future__ import annotations

import logging
import math
import os
import threading
import time
from collections import Counter, deque

import sentry_sdk

from server.settings import env_int

logger = logging.getLogger("sx.alerts")

WINDOW_S = 300
# Below this many requests in the window, rates and percentiles are noise.
MIN_REQUESTS_FOR_ALERT = 20

_lock = threading.Lock()
_started = time.time()
_requests: deque[tuple[float, str, int, float, str]] = deque(maxlen=50_000)
_events: dict[str, deque[float]] = {}
_totals: Counter[str] = Counter()
_last_alert: dict[str, float] = {}


def env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, str(default)))
    except (TypeError, ValueError):
        return default


def record_request(route: str, status: int, duration_ms: float, method: str = "") -> None:
    now = time.time()
    with _lock:
        _requests.append((now, route, int(status), float(duration_ms), method))
        _totals["requests"] += 1
        if status >= 500:
            _totals["errors_5xx"] += 1


def incr(name: str) -> None:
    now = time.time()
    with _lock:
        _events.setdefault(name, deque(maxlen=10_000)).append(now)
        _totals[name] += 1
    # Mirrored to Sentry application metrics (a no-op without SENTRY_DSN).
    sentry_sdk.metrics.count(name, 1)


def _percentile(values: list[float], fraction: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    index = max(0, math.ceil(fraction * len(ordered)) - 1)
    return round(ordered[index], 1)


def _status_class(status: int) -> str:
    return "429" if status == 429 else f"{status // 100}xx"


def request_window(now: float | None = None) -> dict:
    """Request counts, status classes and latency over the last WINDOW_S, plus the slowest routes."""
    cutoff = (now or time.time()) - WINDOW_S
    with _lock:
        samples = [sample for sample in _requests if sample[0] >= cutoff]
    durations = [sample[3] for sample in samples]
    errors = sum(1 for sample in samples if sample[2] >= 500)
    by_route: dict[tuple[str, str], list[tuple[int, float]]] = {}
    for _ts, route, status, duration, method in samples:
        by_route.setdefault((method, route), []).append((status, duration))
    routes = [
        {
            "method": method,
            "route": route,
            "count": len(rows),
            "errors_5xx": sum(1 for status, _ in rows if status >= 500),
            "rate_limited": sum(1 for status, _ in rows if status == 429),
            "p50_ms": _percentile([duration for _, duration in rows], 0.50),
            "p95_ms": _percentile([duration for _, duration in rows], 0.95),
            "max_ms": round(max(duration for _, duration in rows), 1),
        }
        for (method, route), rows in by_route.items()
    ]
    routes.sort(key=lambda row: (row["errors_5xx"], row["p95_ms"] or 0), reverse=True)
    return {
        "count": len(samples),
        "errors_5xx": errors,
        "error_rate": round(errors / len(samples), 4) if samples else 0.0,
        "p50_ms": _percentile(durations, 0.50),
        "p95_ms": _percentile(durations, 0.95),
        "status": dict(Counter(_status_class(sample[2]) for sample in samples)),
        "routes": routes[:10],
    }


def event_window(now: float | None = None) -> dict[str, int]:
    cutoff = (now or time.time()) - WINDOW_S
    with _lock:
        return {name: sum(1 for ts in stamps if ts >= cutoff) for name, stamps in _events.items()}


def _pool_gauges() -> dict:
    from server.social.database import engine

    pool = engine.pool
    gauges = {"class": type(pool).__name__}
    for name in ("size", "checkedout", "overflow"):
        method = getattr(pool, name, None)
        if callable(method):
            gauges[name] = method()
    max_overflow = getattr(pool, "_max_overflow", None)
    if isinstance(max_overflow, int) and "size" in gauges:
        # max_overflow < 0 means unbounded.
        gauges["capacity"] = gauges["size"] + max_overflow if max_overflow >= 0 else None
    return gauges


def _sse_gauges() -> dict:
    from server.routers import messages

    return {"open_streams": sum(messages._SSE_STREAMS.values())}


def snapshot(db=None) -> dict:
    from server.jobs import job_manager
    from server.routers.health import disk_status

    return {
        "window_s": WINDOW_S,
        "uptime_s": round(time.time() - _started),
        "requests": request_window(),
        "events": event_window(),
        "totals": dict(_totals),
        "jobs": job_manager.queue_depth(),
        "db_pool": _pool_gauges(),
        "sse": _sse_gauges(),
        "disk": disk_status(),
        "extend_plus": _extend_plus_or_empty(),
        "limits": alert_limits(db),
    }


def _extend_plus_or_empty() -> dict:
    """The Extend+ gauges, or {} while the feature is off or they cannot be read: the other alerts still run."""
    from server.extend_plus import config

    if not config.enabled():
        return {}
    try:
        return extend_plus_gauges()
    except Exception:
        logger.exception("Could not read the Extend+ gauges")
        return {}


def extend_plus_gauges() -> dict:
    """Extend+ health from its job table (the dispatcher runs in its own container)."""
    from datetime import timedelta

    from sqlalchemy import func

    from server.extend_plus import dispatcher, jobs
    from server.social.auth import aware
    from server.social.database import SessionLocal
    from server.social.models import ExtendPlusJob, utcnow

    now = utcnow()
    with SessionLocal() as db:
        oldest = db.query(func.min(ExtendPlusJob.created_at)).filter(ExtendPlusJob.status == "queued").scalar()
        failures = db.query(func.count(ExtendPlusJob.id)).filter(
            ExtendPlusJob.status == "failed", ExtendPlusJob.finished_at >= now - timedelta(hours=1),
        ).scalar()
        live = db.query(ExtendPlusJob).filter(ExtendPlusJob.status.notin_(jobs.TERMINAL)).all()
        # Every hold ends within its deadline + 10 min (spec 6.4); one still open past that is stuck.
        holds = sum(
            1 for job in live
            if (deadline := job.run_deadline_at or job.expires_at) and aware(deadline) + timedelta(minutes=10) < now
        )
        spend = dispatcher.daily_spend_microusd(db, now)
    return {
        "oldest_queued_s": round((now - aware(oldest)).total_seconds()) if oldest else 0,
        "failures_hour": int(failures or 0),
        "holds_past_deadline": holds,
        "spend_usd_today": spend / 1_000_000,
    }


def alert_limits(db=None) -> dict:
    """The watchdog's thresholds, served with the snapshot so the Overview colours by the same numbers.

    The community and abuse limits are scaled by the staff-set sensitivity
    (``server/alert_sensitivity.py``); callers holding a request ``db`` pass it.
    """
    from server import alert_sensitivity

    steps = alert_sensitivity.state(db)

    def scaled(group: str, name: str, default: int, minimum: int) -> int:
        return alert_sensitivity.scale(env_int(name, default, minimum=minimum), steps[group], minimum)

    return {
        "min_requests": MIN_REQUESTS_FOR_ALERT,
        "error_rate": env_float("SX_ALERT_5XX_RATE", 0.05),
        "p95_ms": env_int("SX_ALERT_P95_MS", 2000, minimum=1),
        "failures": env_int("SX_ALERT_FAILURES", 3, minimum=1),
        "extend_plus_queued_s": env_int("SX_ALERT_EXTEND_PLUS_QUEUED_S", 1800, minimum=60),
        "disk_min_free_gb": env_int("SX_DISK_MIN_FREE_GB", 5, minimum=0),
        **_online_limits(),
        "spike_min": scaled("community", "SX_MOD_SPIKE_MIN", 10, 1),
        "open_reports": scaled("community", "SX_ALERT_OPEN_REPORTS", 20, 1),
        "open_support_requests": scaled("community", "SX_ALERT_OPEN_SUPPORT", 10, 1),
        "reporters_per_target": scaled("community", "SX_ALERT_REPORTERS_PER_TARGET", 3, 2),
        "reporters_per_account": scaled("community", "SX_ALERT_REPORTERS_PER_ACCOUNT", 5, 2),
        "new_account_activity": scaled("community", "SX_ALERT_NEW_ACCOUNT_ACTIVITY", 30, 1),
        "user_spend_hourly": scaled("abuse", "SX_ALERT_USER_SPEND_HOURLY", 300, 1),
        "accounts_per_ip": scaled("abuse", "SX_ALERT_ACCOUNTS_PER_IP", 5, 2),
        "accounts_per_device": scaled("abuse", "SX_ALERT_ACCOUNTS_PER_DEVICE", 3, 2),
        "new_account_spend": scaled("abuse", "SX_ALERT_NEW_ACCOUNT_SPEND", 100, 1),
    }


def _online_limits() -> dict:
    """How many signed-in people the server can serve at once, from the latest load probe.

    docs/perf-probes/2026-11-12/README.md: signed-in requests stay on the single writer,
    whose feed ceiling was 18.6 rps. A viewer fetches a feed page about every 5 reels
    (~50 s), so ~930 viewers; 800 leaves room for the unprobed /api/events posts.
    Rerun the probe and update SX_CAPACITY_ONLINE when the server or code changes.
    """
    capacity = env_int("SX_CAPACITY_ONLINE", 800, minimum=1)
    return {"online_capacity": capacity, "online_warn": max(1, capacity * 7 // 10)}


def _online_capacity() -> dict[str, str]:
    """Warn when signed-in people online reach 70% of the probed capacity."""
    from server.routers.account_safety import online_now
    from server.social.database import SessionLocal
    from server.social.models import utcnow

    limits = _online_limits()
    with SessionLocal() as db:
        _, online = online_now(db, utcnow())
    if online < limits["online_warn"]:
        return {}
    return {"online_capacity": (
        f"{online} people online (warning at {limits['online_warn']}, capacity {limits['online_capacity']})"
    )}


def _registration_and_report_spikes() -> dict[str, str]:
    """Reports and sign-ups in the last hour against the hour before (moderation-stats spike rule),
    and the open report queue and support inbox against their backlog limits."""
    from datetime import timedelta

    from sqlalchemy import func

    from server.routers.account_safety import _windowed
    from server.social.database import SessionLocal
    from server.social.models import Report, SupportRequest, User, utcnow

    now = utcnow()
    spikes = {}
    with SessionLocal() as db:
        limits = alert_limits(db)
        floor = limits["spike_min"]
        for label, column in (("reports", Report.created_at), ("registrations", User.created_at)):
            def count(start, end, column=column):
                return db.query(func.count()).select_from(column.class_).filter(column > start, column <= end).scalar()

            window = _windowed(count, now, timedelta(hours=1), floor)
            if window["spike"]:
                spikes[f"{label}_spike"] = (
                    f"{label} spike: {window['current']} in the last hour (previous hour {window['previous']})"
                )
        for key, model, name in (("open_reports", Report, "reports"), ("open_support_requests", SupportRequest, "support requests")):
            waiting = db.query(func.count(model.id)).filter(model.status == "open").scalar() or 0
            if waiting >= limits[key]:
                spikes[f"{key}_backlog"] = f"{waiting} open {name} waiting for staff (limit {limits[key]})"
    return spikes


def _per_account_alerts() -> dict[str, str]:
    """One alert per flagged account or shared IP/device (``flagged_accounts``)."""
    from server.routers.account_safety import flagged_accounts
    from server.social.database import SessionLocal
    from server.social.models import utcnow

    with SessionLocal() as db:
        rows = flagged_accounts(db, utcnow())
    alerts = {}
    for row in rows:
        names = ", ".join("@" + user["username"] for user in row["users"])
        alerts[f"account_{row['signal']}:{row['key']}"] = (
            f"{row['signal'].replace('_', ' ')}: {row['value']} (limit {row['limit']}) for {names}"
        )
    return alerts


def evaluate_alerts(snap: dict) -> dict[str, str]:
    """Alert key -> message for every threshold the snapshot crosses."""
    alerts: dict[str, str] = {}
    limits = snap.get("limits") or alert_limits()
    requests = snap["requests"]
    if requests["count"] >= MIN_REQUESTS_FOR_ALERT:
        max_rate = limits["error_rate"]
        if requests["error_rate"] >= max_rate:
            alerts["5xx_rate"] = (
                f"5xx rate {requests['error_rate']:.1%} over the last {WINDOW_S // 60} min "
                f"({requests['errors_5xx']} of {requests['count']} requests)"
            )
        max_p95 = limits["p95_ms"]
        if (requests["p95_ms"] or 0) >= max_p95:
            alerts["p95"] = f"p95 latency {requests['p95_ms']} ms over the last {WINDOW_S // 60} min (limit {max_p95} ms)"
    jobs = snap["jobs"]
    if jobs["active"] >= jobs["capacity"]:
        alerts["queue_full"] = f"Processing queue full: {jobs['active']} of {jobs['capacity']} job slots in use"
    pool = snap["db_pool"]
    if pool.get("capacity") and pool.get("checkedout", 0) >= pool["capacity"]:
        alerts["db_pool"] = f"DB pool exhausted: {pool['checkedout']} of {pool['capacity']} connections checked out"
    failures = snap["events"].get("job_failed", 0) + snap["events"].get("derived_failed", 0)
    max_failures = limits["failures"]
    if failures >= max_failures:
        alerts["processing_failures"] = f"{failures} processing failures in the last {WINDOW_S // 60} min"
    extend_plus = snap.get("extend_plus")
    if extend_plus:
        max_age = limits["extend_plus_queued_s"]
        if extend_plus["oldest_queued_s"] >= max_age:
            alerts["extend_plus_queue_age"] = (
                f"Extend+ job queued for {extend_plus['oldest_queued_s'] // 60} min (limit {max_age // 60} min)"
            )
        if extend_plus["failures_hour"] >= max_failures:
            alerts["extend_plus_failures"] = f"{extend_plus['failures_hour']} Extend+ failures in the last hour"
        if extend_plus["holds_past_deadline"]:
            alerts["extend_plus_stuck_holds"] = (
                f"{extend_plus['holds_past_deadline']} Extend+ credit holds open past their deadline"
            )
        ceiling = env_float("SX_EXTEND_PLUS_DAILY_USD", 0.0)
        if ceiling and extend_plus["spend_usd_today"] >= ceiling:
            alerts["extend_plus_spend"] = (
                f"Extend+ GPU spend ${extend_plus['spend_usd_today']:.2f} today reached the ${ceiling:.2f} ceiling"
            )
    return alerts


def check_alerts() -> list[str]:
    """Log each crossed threshold once per cool-down; returns the keys logged."""
    alerts = evaluate_alerts(snapshot())
    try:
        alerts.update(_registration_and_report_spikes())
    except Exception:
        logger.exception("Could not compute report/registration spikes")
    try:
        alerts.update(_per_account_alerts())
    except Exception:
        logger.exception("Could not compute per-account alerts")
    try:
        alerts.update(_online_capacity())
    except Exception:
        logger.exception("Could not count people online")
    cooldown = env_int("SX_ALERT_COOLDOWN_S", 900, minimum=0)
    now = time.time()
    logged = []
    for key, message in alerts.items():
        if now - _last_alert.get(key, -math.inf) < cooldown:
            continue
        _last_alert[key] = now
        # One Sentry issue per alert key: by default every "ALERT %s: %s" line
        # groups into one issue, so the first-seen email rule fires only once ever.
        with sentry_sdk.new_scope() as scope:
            scope.fingerprint = ["sx-alert", key]
            logger.error("ALERT %s: %s", key, message, extra={"alert": key})
        logged.append(key)
    return logged


def reset_for_tests() -> None:
    with _lock:
        _requests.clear()
        _events.clear()
        _totals.clear()
        _last_alert.clear()
