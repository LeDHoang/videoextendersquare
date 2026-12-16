"""Keep a signed-in person on the writer for a few seconds after their own write.

Signed-in reads go to the reader processes (deploy/Caddyfile), whose caches of
the shared reel data can be up to 10 s behind the writer (server/read_routes.py).
Viewer state (likes, saves, follows, blocks) is read fresh on every request, so
it needs nothing. A person's own comment, post, edit or profile change does: after
a signed-in write, the writer sets FRESH_COOKIE, and the proxy sends requests
that carry it to the writer, which is always fresh, until it expires.

Every signed-in write sets it, except the ones in EXEMPT: the writes a player
makes while someone scrolls. They change nothing a reader shows that person, and
pinning them would keep every scroller on the writer. A new write route is pinned
unless it is added there. A client can drop or forge the cookie; that only
changes its own freshness.

Design and numbers: docs/perf-probes/2026-12-17-signed-in-readers-design.md.
"""
from __future__ import annotations

import re

from starlette.datastructures import MutableHeaders
from starlette.requests import Request

from server.social.auth import COOKIE_SECURE, SESSION_COOKIE

FRESH_COOKIE = "echo_fresh"
# Longer than the readers' caches (_REEL_RECORDS_TTL, _SCAN_TTL: 10 s).
FRESH_PIN_S = 15

_SEGMENT = r"[^/]+"
EXEMPT: tuple[tuple[frozenset[str], re.Pattern], ...] = tuple(
    (frozenset(methods.split()), re.compile(pattern.replace("{}", _SEGMENT)))
    for methods, pattern in (
        # Engagement and view counts: quiet, never shown back.
        ("POST", "/api/events"),
        ("POST", "/api/posts/{}/view"),
        ("POST", "/api/reels/view"),
        ("POST", "/api/reels/diag"),
        # Viewer state, read fresh on every request; the player updates the count itself.
        ("PUT DELETE", "/api/posts/{}/(like|save)"),
        ("POST", "/api/reels/(like|unlike)"),
        ("PUT DELETE", "/api/comments/{}/like"),
        ("POST", "/api/reels/comments/{}/like"),
        ("PUT DELETE", "/api/users/{}/follow"),
        ("PUT DELETE", "/api/packs/{}/(like|save|progress)"),
        # Not part of the cached reel data.
        ("POST", "/api/rewards/reels/claim"),
        ("POST", "/api/recommendations/feedback"),
        ("POST", "/api/billing/(estimate|quote)"),
        ("POST DELETE", "/api/messages/.+"),
    )
)


def pins(method: str, path: str) -> bool:
    """Whether a signed-in `method path` that succeeds sets the pin."""
    if method in {"GET", "HEAD", "OPTIONS"}:
        return False
    return not any(method in methods and pattern.fullmatch(path) for methods, pattern in EXEMPT)


def _cookie() -> str:
    value = f"{FRESH_COOKIE}=1; Max-Age={FRESH_PIN_S}; Path=/; HttpOnly; SameSite=Lax"
    return value + ("; Secure" if COOKIE_SECURE else "")


class FreshPinMiddleware:
    """Sets FRESH_COOKIE on a successful signed-in write that `pins`. Writer only."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (
            scope["type"] != "http"
            or not pins(scope["method"], scope["path"])
            or SESSION_COOKIE not in Request(scope).cookies
        ):
            await self.app(scope, receive, send)
            return

        async def send_with_pin(message):
            if message["type"] == "http.response.start" and message["status"] < 400:
                MutableHeaders(scope=message).append("set-cookie", _cookie())
            await send(message)

        await self.app(scope, receive, send_with_pin)
