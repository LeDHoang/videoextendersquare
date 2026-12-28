"""Crashes in the browser and on headsets, passed on to Sentry.

``ui/assets/client_errors.js`` posts them here from every page this server
renders: the React app and the standalone player. Going through our own server
instead of the Sentry browser SDK keeps the page light, works with the strict
``connect-src`` and with ad blockers, and means Sentry never sees the visitor's
IP address.

Off while ``SENTRY_BROWSER_DSN`` is empty: the pages carry no script and the
route answers 404.

Sentry gets only what :func:`_event` builds. The raw stack, the page's query
string and everything after the first part of its path (user names, tags, post
and conversation ids) stay here.
"""

from __future__ import annotations

import os
import re
from functools import lru_cache
from pathlib import Path

import sentry_sdk
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from server.routers.visits import _BOT
from server.social.auth import rate_limiter, request_identity, validate_origin
from server.social.database import get_db

router = APIRouter(tags=["client-errors"])

_SCRIPT = Path(__file__).resolve().parent.parent / "ui" / "assets" / "client_errors.js"
_transport = None  # tests capture events here

# Reports passed on in 24 hours. The free Sentry plan's errors are shared with
# the server's own, so one bad release must not use them up.
_DAY_S = 24 * 60 * 60
PER_ADDRESS = 20
PER_ERROR = 10
PER_DAY = 100

# Lost connections, cancelled loads, and API refusals the server already knows about.
_NOISE_TYPES = {"AbortError", "ApiError"}
_NOISE = re.compile(
    r"Script error\.?|ResizeObserver loop .*|Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?",
    re.IGNORECASE,
)

_URL = re.compile(r"[a-z][a-z0-9+.-]*://[^\s\"'<>()]+", re.IGNORECASE)
# Not urlsplit: that raises on a malformed address, and these come from anybody.
_URL_PARTS = re.compile(r"([^:]*://)(?:[^/?#]*@)?([^/?#]*)([^?#]*)")
_ASSET = re.compile(r"/(?:assets|player-assets|api/reels/player-script)/[\w./-]+")
_CHROME_FRAME = re.compile(r"\s*at (?:async )?(?:(.*?) \()?([a-z][a-z-]*://\S+?):(\d{1,9}):(\d{1,9})\)?", re.IGNORECASE)
_FIREFOX_FRAME = re.compile(r"(.*?)@([a-z][a-z-]*://\S+?):(\d{1,9}):(\d{1,9})", re.IGNORECASE)


class ClientError(BaseModel):
    type: str = Field("Error", max_length=60)
    message: str = Field("", max_length=500)
    stack: str = Field("", max_length=8000)
    page: str = Field("/", max_length=200)
    file: str = Field("", max_length=500)
    line: int = 0
    column: int = 0
    handled: bool = False


def _dsn() -> str:
    return os.environ.get("SENTRY_BROWSER_DSN", "").strip()


@lru_cache(maxsize=1)
def _reporter() -> str:
    return f"<script>{_SCRIPT.read_text(encoding='utf-8')}</script>"


def add_reporter(html: str) -> str:
    """Put the reporter first in ``<head>``, so it also sees the page's own scripts fail to start."""
    return html.replace("<head>", "<head>" + _reporter(), 1) if _dsn() else html


@lru_cache(maxsize=1)
def _client(dsn: str) -> sentry_sdk.Client:
    """Apart from the server's own client: no integrations, so nothing about this process or the
    request that carried the report is added to the event."""
    return sentry_sdk.Client(
        dsn=dsn,
        environment=os.environ.get("SENTRY_ENVIRONMENT", "").strip() or os.environ.get("SX_ENV", "development"),
        release=os.environ.get("GIT_SHA") or None,
        server_name="browser",
        default_integrations=False,
        auto_enabling_integrations=False,
        transport=_transport,
    )


def _page(path: str) -> str:
    """``/explore/tag/cats`` as ``/explore``."""
    return re.match(r"/?[\w-]{0,40}", path).group() or "/"


def _split(url: str) -> tuple[str, str]:
    """The origin and the path, without a user name, query or fragment."""
    scheme, host, path = _URL_PARTS.match(url).groups()
    return scheme + host, path


def _clean_url(match: re.Match) -> str:
    origin, path = _split(match.group())
    asset = _ASSET.match(path)
    return origin + (asset.group() if asset else "")


def _clean_message(text: str) -> str:
    text = re.sub(r'".*"', '"…"', text, flags=re.DOTALL)  # JSON.parse quotes the text it could not read
    text = _URL.sub(_clean_url, text)
    text = re.sub(r"(?<=[\w/])[?#][^\s\"')]+", "", text)
    text = re.sub(r"[^\s@]+@[^\s@]+", "[email]", text)
    text = re.sub(r"(?=[\w-]*\d)[\w-]{24,}", "[id]", text)
    return text[:300]


def _frames(report: ClientError, origin: str) -> list[dict]:
    """The stack, throwing frame first. Only lines with a script address count."""
    places = []
    for line in report.stack.splitlines()[:50]:
        match = _CHROME_FRAME.fullmatch(line[:500]) or _FIREFOX_FRAME.fullmatch(line[:500])
        if match:
            places.append(match.groups())
    if not places and _URL.match(report.file):
        places = [("", report.file, report.line, report.column)]
    frames = []
    for function, url, line, column in places:
        host, path = _split(url)
        own = host == origin
        asset = _ASSET.match(path) if own else None
        frame = {
            "function": re.sub(r"[^\w$.<> \[\]]", "", function or "")[:100] or "?",
            "filename": asset.group() if asset else _page(path) if own else host,
            "lineno": int(line),
            "colno": int(column),
            "in_app": own and not path.endswith(".min.js"),
        }
        if asset:
            frame["abs_path"] = origin + asset.group()
        frames.append(frame)
    return frames


def _event(report: ClientError, frames: list[dict], origin: str, user_agent: str) -> dict:
    error = {
        "type": re.sub(r"[^\w$.]", "", report.type) or "Error",
        "value": _clean_message(report.message),
        "mechanism": {"type": "browser", "handled": report.handled},
    }
    if frames:
        error["stacktrace"] = {"frames": frames[::-1]}
    return {
        "platform": "javascript",
        "level": "error",
        "exception": {"values": [error]},
        # Sentry reads the browser, system and headset from the user-agent.
        "request": {"url": origin + _page(report.page), "headers": {"User-Agent": user_agent[:300]}},
    }


@router.post("/api/client-errors", status_code=204)
def client_error(report: ClientError, request: Request, db: Session = Depends(get_db)):
    dsn = _dsn()
    if not dsn:
        raise HTTPException(status_code=404)
    validate_origin(request)
    origin = request.headers.get("origin", "")
    user_agent = request.headers.get("user-agent", "")
    if _BOT.search(user_agent) or report.type in _NOISE_TYPES or _NOISE.fullmatch(report.message):
        return
    frames = _frames(report, origin)
    # Browser extensions and third-party scripts throw in our pages too.
    if not report.handled and not (frames and not frames[0]["filename"].count("://")):
        return
    event = _event(report, frames, origin, user_agent)
    error = event["exception"]["values"][0]
    place = frames[0]["filename"] if frames else ""
    rate_limiter.check(db, f"client-errors-ip:{request_identity(request)}", PER_ADDRESS, _DAY_S)
    rate_limiter.check(db, f"client-errors:{error['type']}:{error['value']}:{place}", PER_ERROR, _DAY_S)
    rate_limiter.check(db, "client-errors", PER_DAY, _DAY_S)
    _client(dsn).capture_event(event)
