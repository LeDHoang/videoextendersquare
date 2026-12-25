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

Some lines reach Cloudflare's proxied site addresses with heavy loss while R2's
own addresses stay clean (75 KB/s against 3 MB/s from one line in Vietnam). With
direct uploads on (:func:`direct_enabled`), opening an upload also gives the
browser a signed link to PUT the whole file to the private log bucket; claiming
it then copies the object into staging. A browser whose PUT fails sends pieces
to the same upload instead.
"""

from __future__ import annotations

import logging
import os
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

from server import media as SM
from server import media_store, stage_convert, upload_log
from server.features import feature_enabled

# Largest piece one request may carry.
PART_MAX = 16 * 1024 * 1024
# An upload with no piece for this long is dropped.
TTL_S = 2 * 3600
# Uploads one account may have under way at once.
OPEN_PER_OWNER = 12
# Where a file sent straight to the log bucket waits to be claimed. The
# bucket's lifecycle rule should delete what is left here after a day.
DIRECT_PREFIX = "incoming/"
# How long a signed link stays usable.
DIRECT_URL_S = 15 * 60

logger = logging.getLogger(__name__)

EXTS = {
    "image": SM.IMAGE_EXTS | stage_convert.STILL_EXTS,
    "video": SM.VIDEO_EXTS | stage_convert.VIDEO_EXTS,
}


class NotFound(Exception):
    """No such upload, or not the caller's."""


class StoreUnavailable(Exception):
    """The log bucket could not hand over a file sent straight to it; the upload stays open."""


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
    # Log-bucket key the browser may PUT the whole file to; "" when direct uploads are off.
    remote: str = ""


PENDING: dict[str, Pending] = {}
_LOCK = threading.Lock()


def parts_dir() -> Path:
    d = SM.staging_dir() / "parts"
    d.mkdir(parents=True, exist_ok=True)
    return d


def direct_enabled() -> bool:
    """Files may go straight to the private log bucket: ``SX_DIRECT_UPLOADS`` is on and the bucket is set."""
    return feature_enabled("SX_DIRECT_UPLOADS", default=False) and upload_log.enabled()


def _drop_remote(key: str) -> None:
    try:
        upload_log.client().delete_object(Bucket=upload_log._bucket(), Key=key)
    except Exception as ex:
        logger.warning("Direct upload %s: could not delete the object: %s", key, ex)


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
        if pending.remote:
            _drop_remote(pending.remote)
    return len(dropped)


def drop_owner(owner) -> None:
    """Drop every upload *owner* has under way (their account was closed). What they sent
    straight to the log bucket goes with its ``incoming`` row (server/file_deletions.py)."""
    with _LOCK:
        dropped = [PENDING.pop(key) for key in [key for key, pending in PENDING.items() if pending.owner == owner]]
    for pending in dropped:
        Path(pending.path).unlink(missing_ok=True)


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
    direct = direct_enabled()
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
        remote = f"{DIRECT_PREFIX}{key}.{ext}" if direct else ""
        PENDING[key] = Pending(owner, kind, name, size, str(path), 0, time.time(), remote)
    return key


def direct_url(key: str) -> str | None:
    """A signed link to PUT the whole file to, or None when direct uploads are off.

    The size given at the start is signed into it, so R2 refuses any other body.
    It is a credential for that one object: never log it."""
    pending = PENDING.get(key)
    if pending is None or not pending.remote:
        return None
    return upload_log.client().generate_presigned_url(
        "put_object",
        Params={"Bucket": upload_log._bucket(), "Key": pending.remote, "ContentLength": pending.size},
        ExpiresIn=DIRECT_URL_S,
    )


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
    """Hand over a whole upload as a staged file: (path, name it was picked as).

    One sent in pieces is already on this disk; one sent straight to the log
    bucket is copied down, and its object deleted."""
    with _LOCK:
        pending = _get(key, owner)
        if pending.kind != kind:
            raise SM.UploadRejected(f"This upload is not an {kind}" if kind == "image" else f"This upload is not a {kind}")
        if pending.received != pending.size and not pending.remote:
            raise OutOfOrder("The upload is not finished", pending.received)
        del PENDING[key]
    dest = SM.staging_dir() / f"{uuid.uuid4().hex[:10]}{Path(pending.path).suffix}"
    if pending.received == pending.size:
        os.replace(pending.path, dest)
        return str(dest), pending.name
    part = dest.with_name(f".{dest.name}.part")
    try:
        upload_log.client().download_file(upload_log._bucket(), pending.remote, str(part))
    except Exception as ex:
        part.unlink(missing_ok=True)
        # Keep the upload, so the browser can still finish it or claim it again.
        with _LOCK:
            PENDING[key] = pending
        if media_store._missing(ex):
            raise OutOfOrder("The upload is not finished", pending.received) from ex
        logger.warning("Direct upload %s: could not fetch the object: %s", pending.remote, ex)
        raise StoreUnavailable("Could not fetch the upload from storage. Try again.") from ex
    os.replace(part, dest)
    Path(pending.path).unlink(missing_ok=True)
    _drop_remote(pending.remote)
    return str(dest), pending.name
