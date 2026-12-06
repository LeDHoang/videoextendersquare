"""Check what the copies backfill will have to do, before it runs.

Migration 0033 marks every live video post ``copies_state='pending'`` and the
media worker then builds its copies from the master. This lists how much
video that is and which masters the worker could not find (neither in
./output nor in R2), so they can be fixed or noted before promotion:

    .venv/bin/python scripts/backfill_preflight.py

Run from the repo root. Read-only: it writes nothing to the DB, disk or R2.
Exits 1 when a master is unreachable.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Callable

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # repo root

from server.social.models import Post  # noqa: E402


def preflight(db, output_dir: Path, stored: Callable[[str], bool]) -> dict:
    # The posts migration 0033 marks pending.
    videos = (
        db.query(Post)
        .filter(Post.media_type == "video", Post.deleted_at.is_(None), Post.status.in_(("published", "processing")))
        .order_by(Post.id)
        .all()
    )
    # Before promotion the running image has no copies_state: those counts are None.
    has_state = all(hasattr(post, "copies_state") for post in videos)
    unreachable = [
        {"id": post.id, "media_path": post.media_path}
        for post in videos
        if not (output_dir / post.media_path).is_file() and not stored(post.media_path)
    ]
    return {
        "videos": len(videos),
        "minutes": round(sum(post.duration_ms or 0 for post in videos) / 60_000, 1),
        "outside_uploads": sum(1 for post in videos if not post.media_path.startswith("uploads/")),
        "pending": sum(1 for post in videos if post.copies_state == "pending") if has_state else None,
        "failed": sum(1 for post in videos if post.copies_state == "failed") if has_state else None,
        "unreachable": unreachable,
    }


def _r2_has(rel: str) -> bool:
    from server import media_store

    if not media_store.enabled():
        return False
    try:
        media_store.client().head_object(Bucket=media_store._bucket(), Key=rel)
        return True
    except Exception as ex:
        if media_store._missing(ex):
            return False
        raise


def main() -> None:
    from server.social.database import SessionLocal

    with SessionLocal() as db:
        report = preflight(db, Path("output"), _r2_has)
    print(json.dumps(report, indent=2))
    sys.exit(1 if report["unreachable"] else 0)


if __name__ == "__main__":
    main()
