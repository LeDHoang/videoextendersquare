"""Extend+ switches and timers. Env is read on each call, never cached."""
from __future__ import annotations

import os
from datetime import datetime, timedelta

from sqlalchemy.orm import Session

from server.features import feature_enabled
from server.social.auth import aware
from server.social.models import AppSetting, User

# app_settings keys. Access is admin | allowlist | all; the dispatcher sets the pause.
ACCESS_KEY = "extend_plus_access"
ALLOWLIST_KEY = "extend_plus_allowlist"
PAUSED_KEY = "extend_plus_paused"
WARM_SPEND_KEY = "extend_plus_warm_spend"  # {day, microusd}: what the warm workers cost today (UTC)
HEARTBEAT_KEY = "extend_plus_heartbeat"  # {at}: the dispatcher's last tick
ACCESS_MODES = ("admin", "allowlist", "all")

PER_USER = 3
MAX_ATTEMPTS = 2

EXPIRES = timedelta(minutes=60)
QUEUED_DEADLINE = timedelta(minutes=30)
RUN_DEADLINE = timedelta(minutes=40)
FINALIZE_STALE = timedelta(minutes=10)
# A dispatcher silent for longer is taken as dead, and submits are refused. A deploy's restart (about a
# minute) and a tick held by a slow source upload stay well under it.
HEARTBEAT_STALE = timedelta(minutes=5)
POLL = timedelta(seconds=5)  # as often as the UI asks (JobWatcher), so the tile shows fresh progress


def enabled() -> bool:
    return feature_enabled("SX_EXTEND_PLUS_ENABLED", default=False)


def _int_env(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def max_running() -> int:
    return _int_env("SX_EXTEND_PLUS_MAX_RUNNING", 3)


def max_queued() -> int:
    return _int_env("SX_EXTEND_PLUS_MAX_QUEUED", 10)


def _setting(db: Session, key: str):
    row = db.get(AppSetting, key)
    return row.value if row is not None else None


def access(db: Session) -> str:
    value = _setting(db, ACCESS_KEY)
    return value if value in ACCESS_MODES else "admin"


def allowlist(db: Session) -> list[str]:
    value = _setting(db, ALLOWLIST_KEY)
    return [str(user_id) for user_id in value] if isinstance(value, list) else []


def paused(db: Session) -> dict | None:
    """The dispatcher's pause ({reason, at}), or None while dispatch runs."""
    return _setting(db, PAUSED_KEY) or None


def dispatcher_seen(db: Session) -> datetime | None:
    """When the dispatcher last ticked, or None if it never did."""
    value = _setting(db, HEARTBEAT_KEY)
    return aware(datetime.fromisoformat(value["at"])) if value else None


def dispatcher_alive(db: Session, now: datetime) -> bool:
    seen = dispatcher_seen(db)
    return seen is not None and now - seen <= HEARTBEAT_STALE


def extend_plus_allowed(db: Session, user: User | None) -> bool:
    """Whether this caller may use Extend+. Admins always may."""
    if user is None:
        return False
    mode = access(db)
    if mode == "all" or user.role == "admin":
        return True
    return mode == "allowlist" and user.id in allowlist(db)
