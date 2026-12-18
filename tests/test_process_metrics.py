"""Request metrics from every process: the readers publish a summary of their
window to the process_metrics table, and the writer's snapshot and alert
watchdog merge them with its own (server/metrics.py)."""

from __future__ import annotations

import logging
from datetime import timedelta

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server import metrics
from server.social import database
from server.social.database import Base
from server.social.models import ProcessMetrics, utcnow


@pytest.fixture(autouse=True)
def session(tmp_path, monkeypatch):
    metrics.reset_for_tests()
    engine = create_engine("sqlite:///" + str(tmp_path / "metrics.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr(database, "SessionLocal", Session)
    yield Session
    metrics.reset_for_tests()
    engine.dispose()


def publish_as(monkeypatch, key: str, samples, events=()) -> None:
    """Record samples as if in another process, publish its row, then forget them here."""
    with monkeypatch.context() as patched:
        patched.setattr(metrics, "_process_key", lambda: key)
        patched.setenv("SX_ROLE", "reader")
        for route, status, duration in samples:
            metrics.record_request(route, status, duration, "GET")
        for name in events:
            metrics.incr(name)
        metrics.publish_summary()
        metrics.reset_for_tests()


def age_row(Session, key: str, seconds: int) -> None:
    with Session() as db:
        row = db.get(ProcessMetrics, key)
        row.updated_at = utcnow() - timedelta(seconds=seconds)
        db.commit()


def test_without_reader_rows_the_snapshot_is_the_writers_exact_window():
    for duration in (10.0, 20.0, 30.0):
        metrics.record_request("/api/items/{id}", 200, duration, "GET")
    snap = metrics.snapshot()
    assert snap["requests"] == metrics.request_window()
    assert [row["role"] for row in snap["processes"]] == ["writer"]


def test_reader_requests_and_events_are_merged_into_the_snapshot(monkeypatch, session):
    publish_as(
        monkeypatch, "reader:host:11",
        [("/api/reels", 200, 40.0)] * 45 + [("/api/reels", 500, 40.0)] * 5,
        events=["reel_data_unavailable"],
    )
    publish_as(monkeypatch, "reader:host:12", [("/api/reels/feed", 200, 900.0)] * 20)
    for _ in range(30):
        metrics.record_request("/api/messages/events", 200, 5.0, "GET")

    snap = metrics.snapshot()
    requests = snap["requests"]
    assert requests["count"] == 100
    assert requests["errors_5xx"] == 5
    assert requests["error_rate"] == 0.05
    assert requests["status"] == {"2xx": 95, "5xx": 5}
    # 80 of 100 requests are at most 40 ms; the slowest 20 took 900 ms.
    assert 38 <= requests["p50_ms"] <= 42
    assert 855 <= requests["p95_ms"] <= 945
    routes = {row["route"]: row for row in requests["routes"]}
    assert routes["/api/reels"]["count"] == 50
    assert routes["/api/reels"]["errors_5xx"] == 5
    assert routes["/api/reels/feed"]["max_ms"] == 900.0
    assert routes["/api/messages/events"]["count"] == 30
    assert snap["events"]["reel_data_unavailable"] == 1
    by_key = {row["process"]: row for row in snap["processes"]}
    assert by_key["reader:host:11"]["count"] == 50
    assert by_key["reader:host:11"]["role"] == "reader"
    assert by_key["writer"]["count"] == 30


def test_one_slow_or_failing_reader_alerts_while_the_total_looks_healthy(monkeypatch):
    publish_as(monkeypatch, "reader:host:11", [("/api/reels", 200, 3000.0)] * 25)
    publish_as(monkeypatch, "reader:host:12", [("/api/reels", 500, 30.0)] * 25)
    for _ in range(1000):
        metrics.record_request("/api/reels", 200, 20.0, "GET")

    alerts = metrics.evaluate_alerts(metrics.snapshot())
    assert "p95" not in alerts and "5xx_rate" not in alerts
    assert "reader:host:11" in alerts["reader_p95"]
    assert "reader:host:12" in alerts["reader_5xx_rate"]


def test_a_quiet_reader_raises_no_rate_alert(monkeypatch):
    publish_as(monkeypatch, "reader:host:11", [("/api/reels", 500, 3000.0)] * 5)
    alerts = metrics.evaluate_alerts(metrics.snapshot())
    assert not {"reader_p95", "reader_5xx_rate"} & set(alerts)


def test_a_reader_that_stops_reporting_is_left_out_alerted_then_pruned(monkeypatch, session):
    publish_as(monkeypatch, "reader:host:11", [("/api/reels", 200, 10.0)] * 30)
    age_row(session, "reader:host:11", metrics.PROCESS_STALE_S + 5)

    snap = metrics.snapshot()
    assert snap["requests"]["count"] == 0
    assert "reader:host:11" in metrics.evaluate_alerts(snap)["reader_silent"]

    age_row(session, "reader:host:11", metrics.PROCESS_PRUNE_S + 5)
    snap = metrics.snapshot()
    assert "reader_silent" not in metrics.evaluate_alerts(snap)
    with session() as db:
        assert db.get(ProcessMetrics, "reader:host:11") is None


def test_a_reader_that_shuts_down_removes_its_row(monkeypatch, session):
    monkeypatch.setattr(metrics, "_process_key", lambda: "reader:host:11")
    metrics.publish_summary()
    metrics.forget_summary()
    metrics.publish_summary()  # a flush that was already running when the loop stopped
    with session() as db:
        assert db.get(ProcessMetrics, "reader:host:11") is None


def test_publishing_again_replaces_the_row(monkeypatch, session):
    publish_as(monkeypatch, "reader:host:11", [("/api/reels", 200, 10.0)] * 3)
    publish_as(monkeypatch, "reader:host:11", [("/api/reels", 200, 10.0)] * 7)
    with session() as db:
        rows = db.query(ProcessMetrics).all()
    assert [(row.process_key, row.payload["count"]) for row in rows] == [("reader:host:11", 7)]


def test_a_failed_reader_read_leaves_the_writers_alerts(monkeypatch, caplog):
    def broken():
        raise RuntimeError("no process_metrics table")

    monkeypatch.setattr(metrics, "_published_rows", broken)
    for _ in range(30):
        metrics.record_request("/api/broken", 500, 10.0, "GET")
    caplog.set_level(logging.ERROR, logger="sx.alerts")
    snap = metrics.snapshot()
    assert snap["requests"]["errors_5xx"] == 30
    assert "5xx_rate" in metrics.evaluate_alerts(snap)
    assert "Could not read the other processes' metrics" in caplog.text
