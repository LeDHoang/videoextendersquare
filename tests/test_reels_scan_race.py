"""A reels request made while the post scan runs gets the new scan, not the old one.

The reels page asks /api/reels and /api/reels/player-inline at once. Right
after a publish, the first of them rescans; the second used to see the
cache stamped fresh and return the list from before the publish, so a link
to the new post showed "Reel not available".
"""
from __future__ import annotations

import threading

from server.routers import reels

OLD = [{"rel_path": "uploads/old.mp4"}]
NEW = [{"rel_path": "uploads/new.mp4"}, *OLD]


def test_a_request_during_a_rescan_waits_for_it(monkeypatch):
    scanning, release = threading.Event(), threading.Event()

    def slow_scan(_db):
        scanning.set()
        release.wait(5)
        return [dict(row) for row in NEW]

    monkeypatch.setattr(reels, "slide_media_paths", lambda _db: set())
    monkeypatch.setattr(reels, "post_media_items", slow_scan)
    monkeypatch.setattr(reels, "is_production", lambda: True)
    monkeypatch.setitem(reels._scan_cache, "at", 0.0)
    monkeypatch.setitem(reels._scan_cache, "data", [dict(row) for row in OLD])

    results = {}
    first = threading.Thread(target=lambda: results.update(first=reels._scan_cached(None)))
    second = threading.Thread(target=lambda: results.update(second=reels._scan_cached(None)))
    first.start()
    assert scanning.wait(5)
    second.start()
    second.join(0.3)
    release.set()
    first.join(5)
    second.join(5)

    assert results["first"] == NEW
    assert results["second"] == NEW


def test_an_invalidation_during_a_rescan_still_forces_the_next_one(monkeypatch):
    calls = []

    def scan(_db):
        calls.append(1)
        if len(calls) == 1:
            reels.invalidate_scan_cache()  # a publish lands while the first scan reads
            return [dict(row) for row in OLD]
        return [dict(row) for row in NEW]

    monkeypatch.setattr(reels, "slide_media_paths", lambda _db: set())
    monkeypatch.setattr(reels, "post_media_items", scan)
    monkeypatch.setattr(reels, "is_production", lambda: True)
    monkeypatch.setitem(reels._scan_cache, "at", 0.0)
    monkeypatch.setitem(reels._scan_cache, "data", [])

    assert reels._scan_cached(None) == OLD
    assert reels._scan_cached(None) == NEW
