"""Copy of the watch pages and the guides. React imports the same two files (web/src/content/), so
the crawler page and the app always say the same."""

from __future__ import annotations

import json
from pathlib import Path

_CONTENT = Path(__file__).resolve().parents[2] / "web" / "src" / "content"


def _load(name: str):
    return json.loads((_CONTENT / name).read_text(encoding="utf-8"))


# path -> page
WATCH_PAGES: dict[str, dict] = _load("watch.json")
# path -> guide, in the order the guides page lists them
GUIDES: dict[str, dict] = {f"/guides/{guide['slug']}": guide for guide in _load("guides.json")}
