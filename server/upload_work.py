"""Server work on a fresh video upload (joining lenses, converting, reading it)
can take minutes, and Cloudflare drops a reply that takes over 100 s. The work
runs here: the request waits INLINE_WAIT_S for it and replies with the result
when it is done by then, else replies at once that it is under way, and the
page asks for the result (GET /api/video/upload/{stage_id}).

One video at a time: a 360° conversion holds gigabytes. Like STAGED_UPLOADS
this lives in the one writer process (deploy/entrypoint.sh).
"""

from __future__ import annotations

import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from concurrent.futures import TimeoutError as Timeout
from dataclasses import dataclass, field

from server.settings import env_int

# How long a request waits for the work before replying that it is under way.
INLINE_WAIT_S = float(env_int("SX_UPLOAD_INLINE_WAIT_S", 20, minimum=0))
# A result nobody asked for within this long is dropped.
KEEP_S = 3600

_POOL = ThreadPoolExecutor(max_workers=1, thread_name_prefix="upload-work")


class NotFound(Exception):
    """No such work, or not the caller's."""


@dataclass
class Work:
    owner: int
    future: Future
    started: float = field(default_factory=time.time)


WORK: dict[str, Work] = {}
_LOCK = threading.Lock()


def sweep(now: float | None = None) -> int:
    """Drop finished work nobody asked for within KEEP_S; returns how many."""
    now = time.time() if now is None else now
    with _LOCK:
        stale = [key for key, work in WORK.items() if work.future.done() and now - work.started > KEEP_S]
        for key in stale:
            del WORK[key]
    return len(stale)


def run(key: str, owner: int, fn) -> dict | None:
    """Start *fn*; its result when done within INLINE_WAIT_S, else None. Its error is raised."""
    future = _POOL.submit(fn)
    try:
        return future.result(timeout=INLINE_WAIT_S)
    except Timeout:
        with _LOCK:
            WORK[key] = Work(owner, future)
        return None


def result(key: str, owner: int) -> dict | None:
    """The work's result once (None while it runs); its error is raised once."""
    with _LOCK:
        work = WORK.get(key)
        if work is None or work.owner != owner:
            raise NotFound("No such upload")
        if not work.future.done():
            return None
        del WORK[key]
    return work.future.result()
