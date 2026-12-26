"""Request IDs, the sx.access log line and JSON log format."""

from __future__ import annotations

import asyncio
import inspect
import io
import json
import logging
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.responses import StreamingResponse
from fastapi.testclient import TestClient
import pytest
import uvicorn.server

from server import observability

# server.app calls load_dotenv() at import; keep the developer's .env out of
# the test process (see test_production_boot.py).
with patch("dotenv.load_dotenv"):
    from server import app as app_module


@pytest.fixture
def json_logs(monkeypatch):
    monkeypatch.setenv("SX_LOG_FORMAT", "json")
    root = logging.getLogger()
    saved_handlers, saved_level = list(root.handlers), root.level
    stream = io.StringIO()
    observability.configure_logging(stream=stream)

    def lines() -> list[dict]:
        return [json.loads(line) for line in stream.getvalue().splitlines() if line.strip()]

    yield lines
    for handler in list(root.handlers):
        if handler not in saved_handlers:
            root.removeHandler(handler)
    for handler in saved_handlers:
        if handler not in root.handlers:
            root.addHandler(handler)
    root.setLevel(saved_level)


@pytest.fixture
def app():
    application = FastAPI()
    application.add_middleware(observability.RequestIDMiddleware)
    route_logger = logging.getLogger("tests.observability")

    @application.get("/api/ping")
    def ping():
        # Sync route: runs in the threadpool, which must still see the ID.
        route_logger.info("pinged")
        return {"request_id": observability.current_request_id()}

    @application.get("/api/healthz")
    def healthz():
        return {"ok": True}

    @application.get("/api/stream")
    def stream():
        def events():
            for index in range(3):
                yield f"data: {index}\n\n"

        return StreamingResponse(events(), media_type="text/event-stream")

    @application.get("/api/boom")
    def boom():
        raise RuntimeError("boom")

    return application


def test_valid_incoming_id_is_kept_and_echoed(app):
    client = TestClient(app)
    response = client.get("/api/ping", headers={"X-Request-ID": "edge-abc.123_XYZ"})
    assert response.headers["X-Request-ID"] == "edge-abc.123_XYZ"
    assert response.json() == {"request_id": "edge-abc.123_XYZ"}


@pytest.mark.parametrize("incoming", ["short", "has space in it", "x" * 65, "bad/slash-id", "émoji-id-123"])
def test_invalid_incoming_id_is_replaced(app, incoming):
    client = TestClient(app)
    response = client.get("/api/ping", headers={"X-Request-ID": incoming.encode("utf-8")})
    echoed = response.headers["X-Request-ID"]
    assert echoed != incoming
    assert len(echoed) == 32 and all(ch in "0123456789abcdef" for ch in echoed)
    assert response.json() == {"request_id": echoed}


def test_each_request_gets_its_own_id(app):
    client = TestClient(app)
    first = client.get("/api/ping").headers["X-Request-ID"]
    second = client.get("/api/ping").headers["X-Request-ID"]
    assert first != second
    assert observability.current_request_id() is None


def test_json_lines_carry_request_id(app, json_logs):
    client = TestClient(app)
    response = client.get("/api/ping?secret=token", headers={"X-Request-ID": "trace-0001"})
    assert response.status_code == 200
    records = json_logs()
    route_line = next(r for r in records if r["logger"] == "tests.observability")
    assert route_line["msg"] == "pinged"
    assert route_line["request_id"] == "trace-0001"
    access = [r for r in records if r["logger"] == "sx.access"]
    assert len(access) == 1
    line = access[0]
    assert line["request_id"] == "trace-0001"
    assert (line["method"], line["path"], line["status"]) == ("GET", "/api/ping", 200)
    assert isinstance(line["duration_ms"], float)
    # No query string and no client address.
    assert "secret" not in json.dumps(line)
    assert "testclient" not in json.dumps(line)
    assert {"ts", "level"} <= set(line)


def test_healthz_is_not_access_logged(app, json_logs):
    client = TestClient(app)
    response = client.get("/api/healthz")
    assert response.headers["X-Request-ID"]
    assert not [r for r in json_logs() if r["logger"] == "sx.access"]


def test_uvicorn_access_log_stays_off(json_logs):
    # uvicorn logs access lines (with the client IP) whenever this logger has
    # a handler, regardless of --no-access-log.
    access_logger = logging.getLogger("uvicorn.access")
    assert not access_logger.propagate
    # pytest 9 adds its own capture handlers to loggers that do not propagate.
    assert not [h for h in access_logger.handlers if not type(h).__module__.startswith("_pytest.")]


def test_streaming_response_is_not_buffered_and_logged_once(app, json_logs):
    client = TestClient(app)
    with client.stream("GET", "/api/stream") as response:
        assert response.headers["X-Request-ID"]
        chunks = list(response.iter_text())
    assert "".join(chunks) == "data: 0\n\ndata: 1\n\ndata: 2\n\n"
    access = [r for r in json_logs() if r["logger"] == "sx.access"]
    assert [(r["path"], r["status"]) for r in access] == [("/api/stream", 200)]


def test_unhandled_error_is_logged_as_500(app, json_logs):
    client = TestClient(app, raise_server_exceptions=False)
    response = client.get("/api/boom")
    assert response.status_code == 500
    access = [r for r in json_logs() if r["logger"] == "sx.access"]
    assert [(r["path"], r["status"]) for r in access] == [("/api/boom", 500)]


def test_records_outside_a_request_have_null_request_id(json_logs):
    logging.getLogger("tests.observability").warning("boot")
    assert json_logs()[-1]["request_id"] is None


def test_log_format_defaults(monkeypatch):
    monkeypatch.delenv("SX_LOG_FORMAT", raising=False)
    monkeypatch.delenv("SX_ENV", raising=False)
    assert observability.log_format() == "text"
    monkeypatch.setenv("SX_ENV", "production")
    assert observability.log_format() == "json"
    monkeypatch.setenv("SX_LOG_FORMAT", "text")
    assert observability.log_format() == "text"


def test_text_format_shows_request_id(monkeypatch):
    monkeypatch.setenv("SX_LOG_FORMAT", "text")
    root = logging.getLogger()
    saved_handlers = list(root.handlers)
    stream = io.StringIO()
    handler = observability.configure_logging(stream=stream)
    try:
        token = observability._request_id.set("trace-0002")
        try:
            logging.getLogger("tests.observability").warning("inside")
        finally:
            observability._request_id.reset(token)
        logging.getLogger("tests.observability").warning("outside")
    finally:
        root.removeHandler(handler)
        for saved in saved_handlers:
            if saved not in root.handlers:
                root.addHandler(saved)
    inside, outside = stream.getvalue().splitlines()
    assert "tests.observability [trace-0002]: inside" in inside
    assert "tests.observability: outside" in outside


def test_app_echoes_request_id_and_sentry_tags_it():
    client = TestClient(app_module.create_app())
    response = client.get("/api/healthz", headers={"X-Request-ID": "trace-0003"})
    assert response.headers["X-Request-ID"] == "trace-0003"

    token = observability._request_id.set("trace-0004")
    try:
        event = app_module._sentry_before_send({"tags": {"area": "jobs"}}, None)
    finally:
        observability._request_id.reset(token)
    assert event["tags"] == {"area": "jobs", "request_id": "trace-0004"}
    assert "tags" not in app_module._sentry_before_send({}, None)


def _uvicorn_event(message, *args, error=None):
    """(event, hint) as the Sentry logging integration makes them for a uvicorn.error record."""
    record = logging.LogRecord("uvicorn.error", logging.ERROR, "server.py", 1, message, args, None)
    hint = {"log_record": record}
    if error is not None:
        hint["exc_info"] = (type(error), error, None)
    return {"logger": record.name}, hint


def test_sentry_drops_only_what_uvicorn_cancels_at_shutdown(monkeypatch):
    monkeypatch.setattr(app_module, "_uvicorn_cancelled_tasks", False)
    shutdown_text = "Task cancelled, timeout graceful shutdown exceeded"
    cancelled = _uvicorn_event("Exception in ASGI application\n", error=asyncio.CancelledError(shutdown_text))
    plain_cancel = _uvicorn_event("Exception in ASGI application\n", error=asyncio.CancelledError())
    crash = _uvicorn_event("Exception in ASGI application\n", error=RuntimeError("boom"))

    # Running: every cancelled task is reported, whatever its text says.
    for event, hint in (cancelled, plain_cancel, crash):
        assert app_module._sentry_before_send(dict(event), hint) is not None

    # uvicorn's stop ran out of time: its own two messages go, the rest stays.
    event, hint = _uvicorn_event("Cancel %s running task(s), timeout graceful shutdown exceeded", 3)
    assert app_module._sentry_before_send(event, hint) is None
    assert app_module._sentry_before_send(*cancelled) is None
    for event, hint in (plain_cancel, crash):
        assert app_module._sentry_before_send(dict(event), hint) is not None


def test_uvicorn_still_words_its_shutdown_messages_as_the_sentry_filter_expects():
    source = inspect.getsource(uvicorn.server.Server.shutdown)
    assert app_module._UVICORN_CANCEL_LOG in source
    assert app_module._UVICORN_CANCEL_TEXT in source


def _sentry_init_environment(monkeypatch, sentry_environment):
    monkeypatch.setenv("SENTRY_DSN", "https://k@o0.ingest.sentry.io/0")
    monkeypatch.setenv("SX_ENV", "production")
    monkeypatch.setenv("SENTRY_ENVIRONMENT", sentry_environment)
    with patch("sentry_sdk.init") as init:
        app_module._init_sentry()
    return init.call_args.kwargs["environment"]


def test_sentry_environment_override_wins(monkeypatch):
    assert _sentry_init_environment(monkeypatch, "sit") == "sit"


def test_sentry_environment_blank_falls_back_to_sx_env(monkeypatch):
    assert _sentry_init_environment(monkeypatch, "  ") == "production"
