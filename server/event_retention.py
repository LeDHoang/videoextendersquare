"""Delete raw viewing events (``engagement_events``) older than SX_ENGAGEMENT_EVENT_KEEP_DAYS. Off by default.

Public counts do not come from these rows: views, likes, saves, the ranking stats and
what the feed learned about a person are added up when an event arrives and kept in
their own tables. What still reads old events, and how far back:

- 7 days: For You, to skip reels the person already watched (``WATCHED_DAYS``);
- up to 30 days: shares in the map's activity (``RECENT_ACTIVITY_MAX_DAYS``; the app asks for 7);
- hours: the running feed session, the daily contribution cap and reward claims.

So a period under 30 days changes that map activity, and one under 7 repeats watched reels.
"""

from __future__ import annotations

import logging
from datetime import timedelta

from server.settings import env_int
from server.social.models import EngagementEvent, utcnow

logger = logging.getLogger(__name__)


def keep_days() -> int:
    """Days a raw viewing event is kept; 0 (the default) keeps it for good."""
    return env_int("SX_ENGAGEMENT_EVENT_KEEP_DAYS", 0, minimum=0)


def purge_old_events(*, batch_size: int = 1000, max_batches: int = 20) -> int:
    """Delete events past the period, oldest first; returns how many.

    The writer's cleanup loop runs it. Each batch is its own short transaction, and a
    run stops after *max_batches*, so a first run over a long history spreads out."""
    from server.social.database import SessionLocal

    days = keep_days()
    if not days:
        return 0
    cutoff = utcnow() - timedelta(days=days)
    removed = 0
    for _ in range(max_batches):
        with SessionLocal() as db:
            ids = [
                row[0]
                for row in db.query(EngagementEvent.id)
                .filter(EngagementEvent.created_at < cutoff)
                .order_by(EngagementEvent.created_at)
                .limit(batch_size)
            ]
            if ids:
                db.query(EngagementEvent).filter(EngagementEvent.id.in_(ids)).delete(synchronize_session=False)
                db.commit()
        removed += len(ids)
        if len(ids) < batch_size:
            break
    if removed:
        logger.info("Retention: deleted %d viewing events older than %d days", removed, days)
    return removed
