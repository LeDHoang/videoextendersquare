"""server/fresh_pin.py: a signed-in write keeps its author on the writer for a few seconds.

Signed-in reads go to the reader processes, whose caches can be up to 10 s
behind the writer (server/read_routes.py). After a signed-in write that can
change what they cache, the writer sets a short cookie and the proxy sends
that browser to the writer until it expires (deploy/Caddyfile).
"""
from __future__ import annotations

import re
import sys

import pytest
from fastapi import FastAPI, Response
from fastapi.testclient import TestClient

from server import fresh_pin
from server.routers import reels
from server.social import services
from server.social.auth import SESSION_COOKIE


def _app() -> FastAPI:
    app = FastAPI()

    @app.api_route("/api/{rest:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
    def anything(rest: str, response: Response, status: int = 200):
        response.status_code = status
        return {}

    app.add_middleware(fresh_pin.FreshPinMiddleware)
    return app


@pytest.fixture
def client():
    return TestClient(_app())


def _pin(response) -> str | None:
    for value in response.headers.get_list("set-cookie"):
        if value.startswith(fresh_pin.FRESH_COOKIE + "="):
            return value
    return None


@pytest.mark.parametrize("method", ["post", "put", "patch", "delete"])
def test_a_signed_in_write_sets_the_pin(client, method):
    client.cookies.set(SESSION_COOKIE, "token")
    pin = _pin(getattr(client, method)("/api/posts/p1/comments"))
    assert pin is not None
    assert f"Max-Age={fresh_pin.FRESH_PIN_S}" in pin and "HttpOnly" in pin and "Path=/" in pin


def test_the_pin_outlasts_the_readers_staleness():
    assert fresh_pin.FRESH_PIN_S > max(services._REEL_RECORDS_TTL, reels._SCAN_TTL)


def test_reads_anonymous_writes_and_failed_writes_set_no_pin(client):
    assert _pin(client.post("/api/posts/p1/comments")) is None
    client.cookies.set(SESSION_COOKIE, "token")
    assert _pin(client.get("/api/reels")) is None
    assert _pin(client.post("/api/posts/p1/comments?status=403")) is None


@pytest.mark.parametrize("method, path", [
    ("POST", "/api/events"),
    ("POST", "/api/visits"),
    ("POST", "/api/client-errors"),
    ("POST", "/api/posts/p1/view"),
    ("PUT", "/api/posts/p1/like"),
    ("DELETE", "/api/posts/p1/save"),
    ("PUT", "/api/users/ann/follow"),
    ("PUT", "/api/comments/c1/like"),
    ("POST", "/api/rewards/reels/claim"),
    ("POST", "/api/recommendations/feedback"),
    ("POST", "/api/messages/conversations/c1/messages"),
])
def test_the_writes_made_while_scrolling_set_no_pin(client, method, path):
    # Otherwise a person who scrolls would never leave the writer.
    client.cookies.set(SESSION_COOKIE, "token")
    assert _pin(client.request(method, path)) is None


def _write_routes() -> set[tuple[str, str]]:
    from server import app as _app_module  # noqa: F401 - imports every router

    routers = [m.router for name, m in sys.modules.items() if name.startswith(("server.routers.", "server.client_errors")) and hasattr(m, "router")]
    return {
        (method, route.path)
        for router in routers
        for route in router.routes
        for method in (getattr(route, "methods", None) or ())
        if method not in {"GET", "HEAD", "OPTIONS"}
    }


def test_every_exempt_rule_matches_a_real_write_route():
    # A typo in the list would pin the scrollers it was meant to let go.
    samples = {(method, re.sub(r"\{[^}]+\}", "x", path)) for method, path in _write_routes()}
    for methods, pattern in fresh_pin.EXEMPT:
        assert any(m in methods and pattern.fullmatch(p) for m, p in samples), pattern.pattern


def test_record_changing_writes_are_not_exempt():
    for method, path in [
        ("POST", "/api/posts/x/comments"), ("DELETE", "/api/comments/x"), ("PATCH", "/api/posts/x"),
        ("DELETE", "/api/posts/x"), ("PATCH", "/api/users/me"), ("POST", "/api/users/me/avatar"),
        ("POST", "/api/uploads/publish"), ("PATCH", "/api/packs/x"),
    ]:
        assert fresh_pin.pins(method, path), (method, path)


def test_only_the_writer_sets_the_pin(monkeypatch):
    from server import app as app_module

    monkeypatch.delenv("SX_ROLE", raising=False)
    assert fresh_pin.FreshPinMiddleware in [m.cls for m in app_module.create_app().user_middleware]
    monkeypatch.setenv("SX_ROLE", "reader")
    assert fresh_pin.FreshPinMiddleware not in [m.cls for m in app_module.create_app().user_middleware]
