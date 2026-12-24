"""Operational metrics and the alert watchdog.

Counters live in process memory. The writer is one process, but the reads of
server/read_routes.py (signed in or not) are served by SX_READ_WORKERS reader
processes. Each reader publishes a summary of its window to the
process_metrics table every FLUSH_S (publish_summary, one row per process,
replaced in place), and the writer's snapshot() merges the fresh rows with its
own samples, so /admin Overview and the alerts see every process. Latency is
merged as histograms with 5% wide buckets, so merged percentiles are within
5% of the exact value; with no reader reporting, the writer's own window is
served exact. A restart starts a fresh window.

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
import socket
import threading
import time
from collections import Counter, deque

import sentry_sdk

from server.settings import env_int, is_reader

logger = logging.getLogger("sx.alerts")

WINDOW_S = 300
# Below this many requests in the window, rates and percentiles are noise.
MIN_REQUESTS_FOR_ALERT = 20
# How often a reader publishes its window. A row older than PROCESS_STALE_S is
# left out of the merge and raises reader_silent; one older than
# PROCESS_PRUNE_S is deleted, so the alert ends once a gone process is pruned.
FLUSH_S = 15
PROCESS_STALE_S = 60
PROCESS_PRUNE_S = 600
_BUCKET_RATIO = 1.05

_lock = threading.Lock()
_started = time.time()
_requests: deque[tuple[float, str, int, float, str]] = deque(maxlen=50_000)
_events: dict[str, deque[float]] = {}
_totals: Counter[str] = Counter()
_last_alert: dict[str, float] = {}
_publish_lock = threading.Lock()
_forgotten = False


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
    routes.sort(key=_route_order, reverse=True)
    return {
        "count": len(samples),
        "errors_5xx": errors,
        "error_rate": round(errors / len(samples), 4) if samples else 0.0,
        "p50_ms": _percentile(durations, 0.50),
        "p95_ms": _percentile(durations, 0.95),
        "status": dict(Counter(_status_class(sample[2]) for sample in samples)),
        "routes": routes[:10],
    }


def _route_order(row: dict) -> tuple:
    return (row["errors_5xx"], row["p95_ms"] or 0)


def _empty_tally() -> dict:
    return {"count": 0, "errors_5xx": 0, "rate_limited": 0, "max_ms": 0.0, "status": {}, "latency": {}}


def _bucket(duration_ms: float) -> str:
    """Latency histogram bucket: bucket b holds durations in (1.05^(b-1), 1.05^b] ms."""
    return "0" if duration_ms <= 1 else str(math.ceil(math.log(duration_ms) / math.log(_BUCKET_RATIO)))


def _tally(row: dict, status: int, duration_ms: float) -> None:
    row["count"] += 1
    row["errors_5xx"] += status >= 500
    row["rate_limited"] += status == 429
    row["max_ms"] = max(row["max_ms"], duration_ms)
    status_class = _status_class(status)
    row["status"][status_class] = row["status"].get(status_class, 0) + 1
    bucket = _bucket(duration_ms)
    row["latency"][bucket] = row["latency"].get(bucket, 0) + 1


def _fold(into: dict, row: dict) -> None:
    for key in ("count", "errors_5xx", "rate_limited"):
        into[key] += row[key]
    into["max_ms"] = max(into["max_ms"], row["max_ms"])
    for field in ("status", "latency"):
        for key, value in row[field].items():
            into[field][key] = into[field].get(key, 0) + value


def _histogram_percentile(row: dict, fraction: float) -> float | None:
    if not row["count"]:
        return None
    rank = max(1, math.ceil(fraction * row["count"]))
    seen = 0
    for bucket in sorted(row["latency"], key=int):
        seen += row["latency"][bucket]
        if seen >= rank:
            return round(min(_BUCKET_RATIO ** int(bucket), row["max_ms"]), 1)
    return round(row["max_ms"], 1)


def summarize(now: float | None = None) -> dict:
    """This process's window as mergeable totals: counts, status classes and a latency histogram, overall and per route."""
    cutoff = (now or time.time()) - WINDOW_S
    with _lock:
        samples = [sample for sample in _requests if sample[0] >= cutoff]
    summary = _empty_tally()
    routes: dict[str, dict] = {}
    for _ts, route, status, duration, method in samples:
        _tally(summary, status, duration)
        key = f"{method} {route}"
        if key not in routes:
            routes[key] = {**_empty_tally(), "method": method, "route": route}
        _tally(routes[key], status, duration)
    summary["routes"] = routes
    summary["events"] = event_window(now)
    return summary


def _render(summary: dict) -> dict:
    """A summary in request_window()'s shape, percentiles read off the histogram."""
    routes = [
        {
            "method": row["method"],
            "route": row["route"],
            "count": row["count"],
            "errors_5xx": row["errors_5xx"],
            "rate_limited": row["rate_limited"],
            "p50_ms": _histogram_percentile(row, 0.50),
            "p95_ms": _histogram_percentile(row, 0.95),
            "max_ms": round(row["max_ms"], 1),
        }
        for row in summary["routes"].values()
    ]
    routes.sort(key=_route_order, reverse=True)
    count = summary["count"]
    return {
        "count": count,
        "errors_5xx": summary["errors_5xx"],
        "error_rate": round(summary["errors_5xx"] / count, 4) if count else 0.0,
        "p50_ms": _histogram_percentile(summary, 0.50),
        "p95_ms": _histogram_percentile(summary, 0.95),
        "status": dict(summary["status"]),
        "routes": routes[:10],
    }


def _role() -> str:
    return "reader" if is_reader() else "writer"


def _process_key() -> str:
    # Hostname too: PIDs repeat across containers.
    return f"{_role()}:{socket.gethostname()}:{os.getpid()}"


def publish_summary() -> None:
    """Replace this process's row in process_metrics with its current window (readers, every FLUSH_S)."""
    from server.social.database import SessionLocal
    from server.social.models import ProcessMetrics, utcnow

    payload = summarize()
    with _publish_lock:
        if _forgotten:
            return
        with SessionLocal() as db:
            db.merge(ProcessMetrics(process_key=_process_key(), role=_role(), updated_at=utcnow(), payload=payload))
            db.commit()


def forget_summary() -> None:
    """Delete this process's row on a clean shutdown, so only a process that dies raises reader_silent.
    A flush still running in its thread when the loop is cancelled cannot write the row back."""
    global _forgotten
    from server.social.database import SessionLocal
    from server.social.models import ProcessMetrics

    with _publish_lock:
        _forgotten = True
        with SessionLocal() as db:
            db.query(ProcessMetrics).filter(ProcessMetrics.process_key == _process_key()).delete()
            db.commit()


def _published_rows() -> list[dict]:
    """Every other process's published row with its age in seconds; rows past PROCESS_PRUNE_S are deleted."""
    from server.social.auth import aware
    from server.social.database import SessionLocal
    from server.social.models import ProcessMetrics, utcnow

    now = utcnow()
    with SessionLocal() as db:
        rows = [
            {"process": row.process_key, "role": row.role, "payload": row.payload,
             "age_s": round((now - aware(row.updated_at)).total_seconds())}
            for row in db.query(ProcessMetrics).all()
        ]
        gone = [row["process"] for row in rows if row["age_s"] > PROCESS_PRUNE_S]
        if gone:
            db.query(ProcessMetrics).filter(ProcessMetrics.process_key.in_(gone)).delete(synchronize_session=False)
            db.commit()
    return [row for row in rows if row["age_s"] <= PROCESS_PRUNE_S]


def _process_row(process: str, role: str, age_s: int, window: dict) -> dict:
    return {
        "process": process, "role": role, "age_s": age_s, "count": window["count"],
        "errors_5xx": window["errors_5xx"], "error_rate": window["error_rate"], "p95_ms": window["p95_ms"],
    }


def cluster_window() -> tuple[dict, dict, list[dict]]:
    """Requests and events over the writer and every reader that reported within PROCESS_STALE_S, and one row per process."""
    now = time.time()
    own = request_window(now)
    events = event_window(now)
    processes = [_process_row("writer", "writer", 0, own)]
    try:
        rows = _published_rows()
    except Exception:
        logger.exception("Could not read the other processes' metrics")
        rows = []
    fresh = [row for row in rows if row["age_s"] <= PROCESS_STALE_S]
    for row in rows:
        processes.append(_process_row(row["process"], row["role"], row["age_s"], _render({**row["payload"], "routes": {}})))
    if not fresh:
        return own, events, processes
    merged = summarize(now)
    for row in fresh:
        payload = row["payload"]
        _fold(merged, payload)
        for key, route in payload["routes"].items():
            if key in merged["routes"]:
                _fold(merged["routes"][key], route)
            else:
                merged["routes"][key] = route
        for name, value in payload["events"].items():
            events[name] = events.get(name, 0) + value
    return _render(merged), events, processes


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

    requests, events, processes = cluster_window()
    return {
        "window_s": WINDOW_S,
        "uptime_s": round(time.time() - _started),
        "requests": requests,
        "events": events,
        "processes": processes,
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

    from server.extend_plus import config, dispatcher, jobs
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
        paused = (config.paused(db) or {}).get("reason")
    return {
        "oldest_queued_s": round((now - aware(oldest)).total_seconds()) if oldest else 0,
        "failures_hour": int(failures or 0),
        "holds_past_deadline": holds,
        "spend_usd_today": spend / 1_000_000,
        "paused": paused,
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

    Each signed-in tab holds one message stream, and the streams stay on the writer.
    docs/perf-probes/2026-12-17-signed-in/README.md (the online step): 800 streams held
    open did not slow signed-in opens (p95 513 ms, against 546 ms with none); more than
    800 was not tested. Since 2026-12-17 the signed-in reads (/api/reels, the feed,
    player-inline, auth/me) run on the readers, which only takes work off the writer,
    so 800 needs no new probe to stay. The phase 1 and 2 probes of the same day
    (docs/perf-probes/2026-12-17-phase1, -phase2) did not repeat the streams step, so
    800 streams together with signed-in opens on the readers, which share Postgres and
    the 4 vCPUs, is not measured. Raising 800 needs that probe, with more than 800 streams.
    How many new people a second can start watching is a separate limit, which the
    p95 alerts watch. Rerun the probes when the server or code changes.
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
    alerts.update(_reader_alerts(snap.get("processes", []), limits))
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
        # The dispatcher pauses while one more run no longer fits, so mostly just under the ceiling.
        if ceiling and (extend_plus["spend_usd_today"] >= ceiling or extend_plus.get("paused") == "daily_spend"):
            alerts["extend_plus_spend"] = (
                f"Extend+ GPU spend ${extend_plus['spend_usd_today']:.2f} today reached the ${ceiling:.2f} ceiling"
            )
    return alerts


def _reader_alerts(processes: list[dict], limits: dict) -> dict[str, str]:
    """Each reader on its own: one slow or failing process of three can hide in the merged window.
    The keys name no process, so a restart (new PID) does not open a new Sentry issue."""
    readers = [row for row in processes if row["role"] == "reader"]
    alerts = {}
    silent = [row for row in readers if row["age_s"] > PROCESS_STALE_S]
    if silent:
        alerts["reader_silent"] = (
            f"No metrics for over {PROCESS_STALE_S} s from {', '.join(row['process'] for row in silent)}: "
            "the process died, hangs or cannot reach the database"
        )
    live = [row for row in readers if row["age_s"] <= PROCESS_STALE_S and row["count"] >= MIN_REQUESTS_FOR_ALERT]
    failing = [row for row in live if row["error_rate"] >= limits["error_rate"]]
    if failing:
        alerts["reader_5xx_rate"] = f"Reader 5xx rate over the last {WINDOW_S // 60} min: " + "; ".join(
            f"{row['process']} {row['error_rate']:.1%} ({row['errors_5xx']} of {row['count']})" for row in failing
        )
    slow = [row for row in live if (row["p95_ms"] or 0) >= limits["p95_ms"]]
    if slow:
        alerts["reader_p95"] = f"Reader p95 latency over the last {WINDOW_S // 60} min (limit {limits['p95_ms']} ms): " + "; ".join(
            f"{row['process']} {row['p95_ms']} ms" for row in slow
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
    global _forgotten
    _forgotten = False
    with _lock:
        _requests.clear()
        _events.clear()
        _totals.clear()
        _last_alert.clear()
