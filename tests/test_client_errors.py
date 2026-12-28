"""Browser error reports: POST /api/client-errors and the reporter script in the served pages."""

from __future__ import annotations

import json
from unittest.mock import patch

import pytest
import sentry_sdk
from fastapi.testclient import TestClient

with patch("dotenv.load_dotenv"):
    from server import app as app_module
from server import client_errors
from server.routers import reels
from server.social.auth import get_optional_auth, rate_limiter
from server.social.database import get_db

DSN = "https://key@o1.ingest.sentry.io/1"
ORIGIN = "https://echo.example"
QUEST = "Mozilla/5.0 (X11; Linux x86_64; Quest 3) AppleWebKit/537.36 OculusBrowser/41.0 Chrome/140.0 VR Safari/537.36"
STACK = (
    "TypeError: Cannot read properties of undefined (reading 'foo')\n"
    f"    at updateWorld ({ORIGIN}/player-assets/webxr_vr.js?v=abc123:5120:14)\n"
    "    at Array.forEach (<anonymous>)\n"
    f"    at async onFrame ({ORIGIN}/reels/post-1?q=secret-search:42:7)"
)


@pytest.fixture
def sent(monkeypatch):
    """The events the browser client hands to its transport, as Sentry would receive them."""
    events = []

    class Capture(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope):
            events.extend(item.payload.json for item in envelope.items if item.type == "event")

    monkeypatch.setattr(client_errors, "_transport", Capture)
    monkeypatch.setattr(rate_limiter, "_hits", {})
    client_errors._client.cache_clear()
    yield events
    client_errors._client.cache_clear()


@pytest.fixture
def client(monkeypatch, tmp_path, sent):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("SENTRY_BROWSER_DSN", DSN)
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "sit")
    monkeypatch.setenv("GIT_SHA", "a1b2c3")
    real_mount_spa = app_module.mount_spa
    monkeypatch.setattr(app_module, "mount_spa", lambda *_: None)
    app = app_module.create_app()
    static = tmp_path / "static"
    (static / "assets").mkdir(parents=True)
    (static / "index.html").write_text("<html><head><script>theme()</script></head><body></body></html>")
    real_mount_spa(app, static)
    monkeypatch.setattr(reels, "_recommendation_feed_data", lambda **_: {"items": []})
    app.dependency_overrides[get_db] = lambda: None
    app.dependency_overrides[get_optional_auth] = lambda: None
    return TestClient(app, base_url=ORIGIN)


def report(client, headers=None, **fields):
    body = {"type": "TypeError", "message": "x is undefined", "stack": STACK, "page": "/reels", **fields}
    response = client.post(
        "/api/client-errors", json=body, headers={"origin": ORIGIN, "user-agent": QUEST, **(headers or {})}
    )
    return response.status_code


def test_a_crash_reaches_sentry_with_a_readable_stack(client, sent):
    assert report(client) == 204
    [event] = sent
    assert (event["platform"], event["environment"], event["release"]) == ("javascript", "sit", "a1b2c3")
    [error] = event["exception"]["values"]
    assert (error["type"], error["value"]) == ("TypeError", "x is undefined")
    assert error["mechanism"] == {"type": "browser", "handled": False}
    # Sentry wants the throwing frame last.
    onframe, update_world = error["stacktrace"]["frames"]
    assert update_world == {
        "function": "updateWorld",
        "filename": "/player-assets/webxr_vr.js",
        "abs_path": f"{ORIGIN}/player-assets/webxr_vr.js",
        "lineno": 5120,
        "colno": 14,
        "in_app": True,
    }
    assert (onframe["function"], onframe["filename"]) == ("onFrame", "/reels")
    assert event["request"] == {"url": f"{ORIGIN}/reels", "headers": {"User-Agent": QUEST}}


def test_firefox_and_safari_stacks_are_read_too(client, sent):
    report(client, stack=f"render@{ORIGIN}/assets/index-abc.js:1:200\n@{ORIGIN}/assets/index-abc.js:1:9")
    frames = sent[0]["exception"]["values"][0]["stacktrace"]["frames"]
    assert [(f["function"], f["colno"]) for f in frames] == [("?", 9), ("render", 200)]


def test_nothing_personal_is_passed_on(client, sent):
    report(
        client,
        headers={"cookie": "echo_session=cookie-secret", "cf-connecting-ip": "203.0.113.9", "x-csrf-token": "csrf-secret"},
        message=(
            f"Bad {ORIGIN}/reset-password?token=tok-secret for bob@example.com in /login?next=/messages/9 "
            "https://media.example/dm/pic-secret.jpg?X-Amz-Signature=sig 0f8fad5b-d9cb-469f-a165-70867728950e "
            'Unexpected token h, "{"text":"hello secret"}" is not valid JSON'
        ),
        page="/explore/tag/secret-term",
        stack=f"Error: secret-first-line\n    at f ({ORIGIN}/profile/secret-name?q=secret-q#secret-hash:1:2)",
    )
    text = json.dumps(sent[0])
    for private in ("secret", "bob@", "tok-", "Signature", "203.0.113.9", "0f8fad5b", "/messages/9"):
        assert private not in text, private
    assert "user" not in sent[0]
    assert sent[0]["request"]["url"] == f"{ORIGIN}/explore"
    assert sent[0]["exception"]["values"][0]["value"].startswith(f"Bad {ORIGIN} for [email] in /login ")


def test_the_server_host_name_and_python_details_stay_out(client, sent):
    report(client)
    assert sent[0]["server_name"] == "browser"
    assert "modules" not in sent[0]
    assert "runtime" not in sent[0].get("contexts", {})


@pytest.mark.parametrize("fields", [
    {"stack": "Error: x\n    at a (chrome-extension://abcdef/inject.js:1:2)\n    at b (" + ORIGIN + "/assets/a.js:1:2)"},
    {"stack": "Error: x\n    at a (https://challenges.cloudflare.com/turnstile/api.js:1:2)"},
    {"stack": "", "message": "Script error."},
    {"message": "ResizeObserver loop completed with undelivered notifications."},
    {"message": "Failed to fetch"},
    {"type": "AbortError"},
    {"type": "ApiError"},
])
def test_noise_is_dropped(client, sent, fields):
    assert report(client, **fields) == 204
    assert sent == []


def test_a_malformed_address_is_not_a_server_error(client, sent):
    broken = "http://[bad:1:2"
    assert report(client, message=f"see {broken}", stack=f"    at f ({broken})", file=broken) == 204
    assert report(client, message=f"see {broken}", stack=f"    at f ({broken})", handled=True) == 204
    assert report(client, message="a", stack="", file="a:b://c", handled=True) == 204
    assert report(client, message="b", stack="    at f (https://bob:secret@cdn.example/a.js:1:2)", handled=True) == 204
    assert "secret" not in json.dumps(sent)


def test_crawlers_are_dropped(client, sent):
    report(client, headers={"user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)"})
    assert sent == []


def test_a_syntax_error_has_no_stack_but_its_place(client, sent):
    report(client, type="SyntaxError", stack="", file=f"{ORIGIN}/player-assets/vr_lens.js?v=1", line=3, column=9)
    [frame] = sent[0]["exception"]["values"][0]["stacktrace"]["frames"]
    assert (frame["filename"], frame["lineno"], frame["colno"]) == ("/player-assets/vr_lens.js", 3, 9)


def test_an_error_our_own_code_reports_needs_no_stack(client, sent):
    # enterVR: a DOMException from requestSession has no frames.
    report(client, type="NotSupportedError", message="No XR device", stack="", handled=True)
    [error] = sent[0]["exception"]["values"]
    assert error["mechanism"]["handled"] is True
    assert "stacktrace" not in error


def test_limits_per_error_per_address_and_per_day(client, sent, monkeypatch):
    monkeypatch.setattr(client_errors, "PER_ERROR", 2)
    monkeypatch.setattr(client_errors, "PER_ADDRESS", 4)
    assert [report(client) for _ in range(3)] == [204, 204, 429]
    assert report(client, message="another") == 204
    assert report(client, message="a third") == 429
    assert len(sent) == 3

    monkeypatch.setattr(rate_limiter, "_hits", {})
    monkeypatch.setattr(client_errors, "PER_DAY", 1)
    assert [report(client, message=m) for m in ("a", "b")] == [204, 429]


def test_other_sites_cannot_report(client, sent):
    assert report(client, headers={"origin": "https://evil.example"}) == 403
    assert sent == []


@pytest.mark.parametrize("path", ["/", "/explore", "/api/reels/player"])
def test_pages_carry_the_reporter_before_any_other_script(client, path):
    html = client.get(path).text
    assert html.count("__echoReportError = ") == 1
    first = html.index("<script")
    assert html.index("__echoReportError = ") < html.index("</script>", first)
    assert html[first:].startswith("<script nonce=")


def test_off_without_a_dsn(client, sent, monkeypatch):
    monkeypatch.setenv("SENTRY_BROWSER_DSN", " ")
    # The server's own DSN does not turn it on.
    monkeypatch.setenv("SENTRY_DSN", DSN)
    for path in ("/", "/api/reels/player"):
        assert "__echoReportError = " not in client.get(path).text
    assert report(client) == 404
    assert sent == []
