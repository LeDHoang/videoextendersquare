"""The agent repo map (.claude/skills/repo-map/SKILL.md) names real paths.

Agents trust the map, so a renamed or moved file must not leave it pointing
at nothing. Checks every backticked repo path in the map and in the repo
section of CLAUDE.md.
"""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCS = [ROOT / ".claude/skills/repo-map/SKILL.md", ROOT / "CLAUDE.md"]
TOP = ("server/", "pipeline/", "core/", "web/", "ui/", "deploy/", "docs/", "scripts/", "migrations/", "tests/", "mobile/", ".github/", ".claude/")
FILES = {"compose.yaml", "AGENTS.md", ".clinerules"}
# Named as places to skip; they exist only on a developer machine.
LOCAL_ONLY = {".claude/worktrees/"}


def _paths(text: str) -> set[str]:
    found = set()
    for span in re.findall(r"`([^`\s]+)`", text):
        path = span.split(":", 1)[0]  # pipeline/video_worker.py:process_video
        if path in LOCAL_ONLY:
            continue
        if path in FILES or (path.startswith(TOP) and "*" not in path and "{" not in path and "<" not in path):
            found.add(path)
    return found


def test_map_paths_exist():
    missing = sorted(
        f"{doc.name}: {path}"
        for doc in DOCS
        for path in _paths(doc.read_text())
        if not (ROOT / path).exists()
    )
    assert not missing, "repo map names missing paths:\n" + "\n".join(missing)


def test_map_names_enough_paths():
    # Guards the regex: a map that yields only a few paths means parsing broke.
    assert len(_paths(DOCS[0].read_text())) > 40
