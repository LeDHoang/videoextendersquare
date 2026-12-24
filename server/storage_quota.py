"""How much published media one person may keep: ``SX_STORAGE_QUOTA_MB`` (unset or 0: no limit).

Counts every recorded file of the person's live posts: originals, copies and
posters (``posts.media_files``). A deleted post stops counting at once, though its
files stay until they are purged. Only ``real`` accounts have a limit; the seeded
demo accounts own gigabytes on purpose.
"""

from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy.orm import Session

from server.settings import env_int
from server.social.models import Post, User

_MB = 1024 * 1024


def limit_bytes(user: User) -> int | None:
    megabytes = env_int("SX_STORAGE_QUOTA_MB", 0, minimum=0)
    return megabytes * _MB if megabytes and user.account_type == "real" else None


def used_bytes(db: Session, user_id: str) -> int:
    rows = db.query(Post.media_files).filter(Post.owner_id == user_id, Post.deleted_at.is_(None))
    return sum(int(entry.get("bytes") or 0) for (files,) in rows for entry in (files or {}).values())


def usage(db: Session, user: User) -> dict:
    return {"used_bytes": used_bytes(db, user.id), "limit_bytes": limit_bytes(user)}


def _size(count: int) -> str:
    return f"{count / (1024 * _MB):.1f} GB" if count >= 1024 * _MB else f"{round(count / _MB)} MB"


def check(db: Session, user: User, incoming: int) -> None:
    """Refuse a publish of *incoming* bytes that would pass the person's limit.

    The copies made after the publish are not known yet, so usage can end a
    little over the limit; the next publish is then refused."""
    limit = limit_bytes(user)
    if limit is None:
        return
    used = used_bytes(db, user.id)
    if used + incoming <= limit:
        return
    raise HTTPException(status_code=413, detail={
        "code": "STORAGE_QUOTA_EXCEEDED",
        "message": (
            f"Not enough storage. Your posts use {_size(used)} of {_size(limit)}, and this one needs {_size(incoming)}. "
            "Delete a post to make room."
        ),
        "used_bytes": used,
        "limit_bytes": limit,
    })
