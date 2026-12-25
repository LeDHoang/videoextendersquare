"""Server work on a fresh video upload (joining lenses, converting, reading it)
can take minutes, and Cloudflare drops a reply that takes over 100 s. The work
runs here: the request waits INLINE_WAIT_S for it and replies with the result
when it is done by then, else replies at once that it is under way, and the
page asks for the result (GET /api/video/upload/{stage_id}). A page that asks
to defer gets that reply at once.

Work is kept from the start, so a page reloaded mid-work finds it again: the
caller's work no page has collected yet is listed (GET /api/uploads/mine).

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
# Work is dropped this long after it started, once it is done: as long as the
# stage it describes lives (STAGE_TTL_S in server/routers/video.py).
KEEP_S = 6 * 60 * 60

_POOL = ThreadPoolExecutor(max_workers=1, thread_name_prefix="upload-work")


class NotFound(Exception):
    """No such work, or not the caller's."""


@dataclass
class Work:
    owner: int
    future: Future
    filename: str | None = None
    started: float = field(default_factory=time.time)
    # A page has its result (or error): it is no longer listed.
    collected: bool = False


WORK: dict[str, Work] = {}
_LOCK = threading.Lock()


def sweep(now: float | None = None) -> int:
    """Drop finished work started over KEEP_S ago; returns how many."""
    now = time.time() if now is None else now
    with _LOCK:
        stale = [key for key, work in WORK.items() if work.future.done() and now - work.started > KEEP_S]
        for key in stale:
            del WORK[key]
    return len(stale)


def drop_owner(owner) -> None:
    """Forget *owner*'s work (their account was closed); what has not started never runs."""
    with _LOCK:
        dropped = [WORK.pop(key) for key in [key for key, work in WORK.items() if work.owner == owner]]
    for work in dropped:
        work.future.cancel()


def run(key: str, owner: int, fn, filename: str | None = None, defer: bool = False) -> dict | None:
    """Start *fn*; its result when done within INLINE_WAIT_S (at once when
    *defer*), else None. Its error is raised."""
    work = Work(owner, _POOL.submit(fn), filename)
    with _LOCK:
        WORK[key] = work
    if defer:
        return None
    try:
        meta = work.future.result(timeout=INLINE_WAIT_S)
    except Timeout:
        return None
    finally:
        # Answered in this request (or failed in it): the page has it.
        work.collected = work.future.done()
    return meta


def result(key: str, owner: int) -> dict | None:
    """The work's result (None while it runs); its error is raised. Asked again, it answers the same."""
    with _LOCK:
        work = WORK.get(key)
        if work is None or work.owner != owner:
            raise NotFound("No such upload")
        if not work.future.done():
            return None
        work.collected = True
    return work.future.result()


def pending(owner: int) -> list[dict]:
    """The caller's work no page has collected: running, or done while no page asked."""
    with _LOCK:
        mine = [(key, work) for key, work in WORK.items() if work.owner == owner and not work.collected]
    return [{"stage_id": key, "filename": work.filename, "done": work.future.done()} for key, work in mine]
