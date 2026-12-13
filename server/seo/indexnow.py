"""IndexNow: tell Bing, Yandex and the other IndexNow engines at once when a reel or pack changes.

On only when SX_INDEXNOW_KEY (8 to 128 letters, digits or dashes) and SX_PUBLIC_URL are set:
set the key in production only. The key file is served at /indexnow.txt.

A commit that publishes a public reel or Reel Pack, or changes the status, visibility or
deletion of one, queues its URL; a background thread sends the queue every few seconds.
Takedowns are sent too, so the engines recrawl and drop the page. New private or draft
items are never sent. Sending is best effort: a failed batch is logged and dropped.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import urllib.request
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException
from fastapi.responses import PlainTextResponse
from sqlalchemy import event, inspect
from sqlalchemy.orm import Session

from server.social.models import Post, ReelPack

logger = logging.getLogger(__name__)

ENDPOINT = "https://api.indexnow.org/indexnow"
KEY_PATH = "/indexnow.txt"
SEND_EVERY = 5.0
BATCH = 10_000
_KEY = re.compile(r"^[A-Za-z0-9-]{8,128}$")
_PATHS = {Post: "reels", ReelPack: "packs"}
_TAKEDOWN_COLUMNS = frozenset({"status", "visibility", "deleted_at"})

_pending: set[str] = set()
_lock = threading.Lock()
_worker: threading.Thread | None = None

router = APIRouter(include_in_schema=False)


def key() -> str:
    value = os.environ.get("SX_INDEXNOW_KEY", "").strip()
    return value if _KEY.match(value) else ""


def _root() -> str:
    return os.environ.get("SX_PUBLIC_URL", "").strip().rstrip("/")


@router.api_route(KEY_PATH, methods=["GET", "HEAD"])
def key_file() -> PlainTextResponse:
    if not key():
        raise HTTPException(status_code=404)
    return PlainTextResponse(key())


def _listed(row) -> bool:
    return row.deleted_at is None and row.status == "published" and row.visibility == "public"


@event.listens_for(Session, "after_flush")
def _note_changes(session, flush_context) -> None:
    # after_flush: ids are assigned, and new/dirty and attribute history still show this flush.
    root = _root()
    if not key() or not root:
        return
    urls = session.info.setdefault("indexnow_urls", set())
    for row in session.new:
        if type(row) in _PATHS and _listed(row):
            urls.add(f"{root}/{_PATHS[type(row)]}/{row.id}")
    for row in (*session.dirty, *session.deleted):
        if type(row) in _PATHS:
            state = inspect(row)
            if row in session.deleted or any(state.attrs[name].history.has_changes() for name in _TAKEDOWN_COLUMNS):
                urls.add(f"{root}/{_PATHS[type(row)]}/{row.id}")


@event.listens_for(Session, "after_commit")
def _queue_after_commit(session) -> None:
    urls = session.info.pop("indexnow_urls", None)
    if urls:
        with _lock:
            _pending.update(urls)
        _start_worker()


@event.listens_for(Session, "after_rollback")
def _forget_rolled_back(session) -> None:
    session.info.pop("indexnow_urls", None)


def _start_worker() -> None:
    global _worker
    with _lock:
        if _worker is not None and _worker.is_alive():
            return
        _worker = threading.Thread(target=_run, name="indexnow", daemon=True)
        _worker.start()


def _run() -> None:
    while True:
        time.sleep(SEND_EVERY)
        drain()


def drain() -> None:
    """Send every queued URL now, in batches of at most BATCH."""
    with _lock:
        urls = sorted(_pending)
        _pending.clear()
    root, current_key = _root(), key()
    if not urls or not root or not current_key:
        return
    for start in range(0, len(urls), BATCH):
        _send({
            "host": urlsplit(root).hostname,
            "key": current_key,
            "keyLocation": root + KEY_PATH,
            "urlList": urls[start:start + BATCH],
        })


def _send(payload: dict) -> None:
    request = urllib.request.Request(
        ENDPOINT,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            logger.info("IndexNow accepted %d URLs (%s)", len(payload["urlList"]), response.status)
    except Exception as exc:  # best effort: the sitemap still lists every page
        logger.warning("IndexNow submission of %d URLs failed: %s", len(payload["urlList"]), exc)
