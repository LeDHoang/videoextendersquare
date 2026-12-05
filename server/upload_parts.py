"""Uploads sent in parts.

On a slow connection one request carrying a whole file runs for minutes, and
Cloudflare ends a request whose body is still arriving after about 125 s. The
browser then sends the file a piece at a time (routers/upload_parts.py), each
piece a short request, and hands the finished upload to /api/image/upload or
/api/video/upload by its id, where it is staged like a file sent whole.

A piece is written at the offset it names, and only right after the bytes
already held: one sent again after a failure replaces what part of it arrived.
Pending uploads live in this process, like STAGED_UPLOADS: the app runs one
writer process (deploy/entrypoint.sh).
"""

from __future__ import annotations

import os
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

from server import media as SM
from server import stage_convert

# Largest piece one request may carry.
PART_MAX = 16 * 1024 * 1024
# An upload with no piece for this long is dropped.
TTL_S = 2 * 3600
# Uploads one account may have under way at once.
OPEN_PER_OWNER = 12

EXTS = {
    "image": SM.IMAGE_EXTS | stage_convert.STILL_EXTS,
    "video": SM.VIDEO_EXTS | stage_convert.VIDEO_EXTS,
}


class NotFound(Exception):
    """No such upload, or not the caller's."""


class OutOfOrder(Exception):
    """A piece that would leave a gap, or an upload not yet whole."""

    def __init__(self, message: str, received: int):
        super().__init__(message)
        self.received = received


@dataclass
class Pending:
    owner: int
    kind: str
    name: str
    size: int
    path: str
    received: int = 0
    touched: float = 0.0


PENDING: dict[str, Pending] = {}
_LOCK = threading.Lock()


def parts_dir() -> Path:
    d = SM.staging_dir() / "parts"
    d.mkdir(parents=True, exist_ok=True)
    return d


def max_bytes(kind: str) -> int:
    return SM.max_image_upload_bytes() if kind == "image" else SM.max_video_upload_bytes()


def sweep(now: float | None = None) -> int:
    """Drop uploads with no piece for TTL_S; returns how many."""
    now = time.time() if now is None else now
    with _LOCK:
        stale = [key for key, pending in PENDING.items() if now - pending.touched > TTL_S]
        dropped = [PENDING.pop(key) for key in stale]
    for pending in dropped:
        Path(pending.path).unlink(missing_ok=True)
    return len(dropped)


def start(owner: int, kind: str, name: str, size: int) -> str:
    """Open an upload of *size* bytes; raises UploadRejected / StagingFull."""
    sweep()
    if kind not in EXTS:
        raise SM.UploadRejected(f"Unknown kind: {kind}")
    ext = SM._safe_ext(name, EXTS[kind])
    if size <= 0:
        raise SM.UploadRejected("The file is empty")
    if size > max_bytes(kind):
        raise SM.UploadRejected(f"File exceeds the {max_bytes(kind) // (1024 * 1024)}MB upload limit")
    with _LOCK:
        if sum(1 for pending in PENDING.values() if pending.owner == owner) >= OPEN_PER_OWNER:
            raise SM.UploadRejected("Too many uploads under way. Wait for one to finish.")
        # Bytes still to come count as held, so uploads under way cannot
        # together pass the ceiling (staged_bytes has the ones that came).
        held = SM.staged_bytes() + sum(pending.size - pending.received for pending in PENDING.values())
        if held + size > SM.staged_bytes_max():
            raise SM.StagingFull("Upload storage is full. Try again later.")
        key = uuid.uuid4().hex
        path = parts_dir() / f"{key}.{ext}"
        path.touch()
        PENDING[key] = Pending(owner, kind, name, size, str(path), 0, time.time())
    return key


def _get(key: str, owner: int) -> Pending:
    pending = PENDING.get(key)
    if pending is None or pending.owner != owner:
        raise NotFound("No such upload")
    return pending


def write(key: str, owner: int, offset: int, body: bytes) -> int:
    """Write one piece at *offset*; returns the bytes now held."""
    with _LOCK:
        pending = _get(key, owner)
        if offset < 0 or offset > pending.received:
            raise OutOfOrder("This piece does not follow the bytes received", pending.received)
        if offset + len(body) > pending.size:
            raise SM.UploadRejected("This piece runs past the size given at the start")
        with open(pending.path, "r+b") as out:
            out.truncate(offset)
            out.seek(offset)
            out.write(body)
        pending.received = offset + len(body)
        pending.touched = time.time()
        return pending.received


def claim(key: str, owner: int, kind: str) -> tuple[str, str]:
    """Hand over a whole upload as a staged file: (path, name it was picked as)."""
    with _LOCK:
        pending = _get(key, owner)
        if pending.kind != kind:
            raise SM.UploadRejected(f"This upload is not an {kind}" if kind == "image" else f"This upload is not a {kind}")
        if pending.received != pending.size:
            raise OutOfOrder("The upload is not finished", pending.received)
        del PENDING[key]
    dest = SM.staging_dir() / f"{uuid.uuid4().hex[:10]}{Path(pending.path).suffix}"
    os.replace(pending.path, dest)
    return str(dest), pending.name
