"""The media worker's queue: video posts whose copies_state is "pending".

A claim is a lease (copies_claimed_at) taken under FOR UPDATE SKIP LOCKED,
so a second worker never takes the same post; a lease older than LEASE_S
is taken again. New (processing) posts go before the backfill. Each claim
counts an attempt; after MAX_ATTEMPTS the post fails. Callers commit.
"""
from __future__ import annotations

import logging
from datetime import datetime, timedelta

from sqlalchemy import case, or_
from sqlalchemy.orm import Session

from server.social.counts import stepped
from server.social.models import Post, User

logger = logging.getLogger("sx.media_worker")

MAX_ATTEMPTS = 3
LEASE_S = 7200


def claim_next(db: Session, now: datetime) -> Post | None:
    expired = now - timedelta(seconds=LEASE_S)
    while True:
        post = (
            db.query(Post)
            .filter(
                Post.copies_state == "pending",
                Post.media_type == "video",
                Post.deleted_at.is_(None),
                or_(Post.copies_claimed_at.is_(None), Post.copies_claimed_at < expired),
            )
            .order_by(case((Post.status == "processing", 0), else_=1), Post.created_at.desc())
            .with_for_update(skip_locked=True)
            .first()
        )
        if post is None:
            return None
        if (post.copies_attempts or 0) >= MAX_ATTEMPTS:
            fail(db, post)
            db.flush()
            continue
        post.copies_claimed_at = now
        post.copies_attempts = (post.copies_attempts or 0) + 1
        db.flush()
        return post


def finish(db: Session, post: Post) -> None:
    post.copies_state = "ready"
    post.copies_claimed_at = None
    if post.status == "processing":
        post.status = "published"
        # Publish left the hidden post out of its owner's count.
        post.owner.post_count = stepped(User.post_count, 1)


def release(db: Session, post: Post) -> None:
    if (post.copies_attempts or 0) >= MAX_ATTEMPTS:
        fail(db, post)
        return
    post.copies_claimed_at = None


def fail(db: Session, post: Post) -> None:
    post.copies_state = "failed"
    post.copies_claimed_at = None
    if post.status == "processing":
        post.status = "failed"
    # An error, so Sentry opens an issue: the attempts themselves may only have logged warnings.
    logger.error("Gave up on the copies of post %s after %s attempts", post.id, post.copies_attempts)


def release_stale_claims(db: Session) -> int:
    """Clear every lease: the one worker calls this at start, when no job of its own runs."""
    return (
        db.query(Post)
        .filter(Post.copies_state == "pending", Post.copies_claimed_at.isnot(None))
        .update({Post.copies_claimed_at: None}, synchronize_session="fetch")
    )
