"""Per-request work of /player-inline that does not depend on the request.

The 2026-12-16 probe put the origin's open limit on player-inline
(docs/perf-probes/2026-12-16/README.md). Two pieces of its per-request CPU
gave the same result every time: scanning the icon folder (about 0.9 ms) and
a regex pass over the 284 KB player script to fill in the feed data (about
1.9 ms).
"""
import os
import re

from server.routers import reels


def _reference_fill(text, payload, feed_data, start_idx):
    """The fill as it was: one regex substitution over the whole text."""
    values = {
        "__VIDEO_DATA_JSON__": reels._json_for_script(payload),
        "__FEED_STATE_JSON__": reels._json_for_script(feed_data),
        "loadVideo(0);": f"loadVideo({start_idx});",
    }
    return re.sub(
        r"__VIDEO_DATA_JSON__|__FEED_STATE_JSON__|loadVideo\(0\);", lambda m: values[m.group(0)], text
    )


SCRIPT = (
    "const videos = __VIDEO_DATA_JSON__;\nconst feed = __FEED_STATE_JSON__;\n"
    "init(); loadVideo(0);\n// again: __VIDEO_DATA_JSON__ loadVideo(0);\n"
)


def test_fill_matches_the_regex_substitution_even_with_slot_names_in_the_data(monkeypatch):
    monkeypatch.setattr(reels, "_player_data_split_cache", {})
    payload = [{"title": "__FEED_STATE_JSON__ loadVideo(0); </script>", "path": "a.mp4"}]
    feed = {"cursor": "c", "note": "__VIDEO_DATA_JSON__"}
    for start in (0, 3):
        assert reels._fill_player_data(SCRIPT, payload, feed, start) == _reference_fill(SCRIPT, payload, feed, start)
    assert reels._fill_player_data("no slots here", payload, feed, 0) == "no slots here"


def test_fill_splits_each_script_text_once(monkeypatch):
    monkeypatch.setattr(reels, "_player_data_split_cache", {})
    splits = []
    pattern = reels._PLAYER_DATA_SPLIT

    class Counting:
        def split(self, text):
            splits.append(len(text))
            return pattern.split(text)

    monkeypatch.setattr(reels, "_PLAYER_DATA_SPLIT", Counting())
    for start in range(5):
        reels._fill_player_data(SCRIPT, [], {}, start)
    assert splits == [len(SCRIPT)]


def _write(path, text, mtime_ns):
    path.write_text(text, encoding="utf-8")
    os.utime(path, ns=(mtime_ns, mtime_ns))


def test_icons_are_rescanned_every_call_outside_production(tmp_path, monkeypatch):
    monkeypatch.delenv("SX_ENV", raising=False)
    monkeypatch.setattr(reels, "ICON_DIR", tmp_path)
    monkeypatch.setattr(reels, "_icon_cache", {"sigs": {}, "snippets": {}})
    _write(tmp_path / "heart.svg", "<svg>one</svg>", 1_000_000_000)
    assert reels._icon_snippets() == {"HEART": "<svg>one</svg>"}
    _write(tmp_path / "heart.svg", "<svg>two</svg>", 2_000_000_000)
    assert reels._icon_snippets() == {"HEART": "<svg>two</svg>"}


def test_production_rescans_the_icons_at_most_every_few_seconds(tmp_path, monkeypatch):
    # The icons ship in the image, so a change only comes with a deploy.
    monkeypatch.setenv("SX_ENV", "production")
    monkeypatch.setattr(reels, "ICON_DIR", tmp_path)
    monkeypatch.setattr(reels, "_icon_cache", {"sigs": {}, "snippets": {}})
    now = [100.0]
    monkeypatch.setattr(reels.time, "monotonic", lambda: now[0])
    _write(tmp_path / "heart.svg", "<svg>one</svg>", 1_000_000_000)
    assert reels._icon_snippets() == {"HEART": "<svg>one</svg>"}

    _write(tmp_path / "heart.svg", "<svg>two</svg>", 2_000_000_000)
    now[0] += reels._ICON_RECHECK_S / 2
    assert reels._icon_snippets() == {"HEART": "<svg>one</svg>"}
    now[0] += reels._ICON_RECHECK_S
    assert reels._icon_snippets() == {"HEART": "<svg>two</svg>"}
