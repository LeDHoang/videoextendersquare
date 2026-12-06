"""Extend+ switches and timers. Env is read on each call, never cached."""
from __future__ import annotations

import os
from datetime import timedelta

from server.features import feature_enabled

PER_USER = 3
MAX_ATTEMPTS = 2

EXPIRES = timedelta(minutes=60)
QUEUED_DEADLINE = timedelta(minutes=30)
RUN_DEADLINE = timedelta(minutes=40)
FINALIZE_STALE = timedelta(minutes=10)
POLL = timedelta(seconds=15)


def enabled() -> bool:
    return feature_enabled("SX_EXTEND_PLUS_ENABLED", default=False)


def _int_env(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def max_running() -> int:
    return _int_env("SX_EXTEND_PLUS_MAX_RUNNING", 1)


def max_queued() -> int:
    return _int_env("SX_EXTEND_PLUS_MAX_QUEUED", 10)
