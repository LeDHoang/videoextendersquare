"""Recommendation attribution validation and incremental aggregate updates."""

from __future__ import annotations

import math
import os
from datetime import datetime, timezone

from sqlalchemy import and_, func, or_
from sqlalchemy.orm import Session

from server.social.counts import stepped
from server.social.models import (
    ActorCreatorAffinity,
    ActorItemAffinity,
    ActorTagAffinity,
    CoWatchPair,
    EngagementEvent,
    ItemSimilarity,
    Post,
    PostRecommendationDailyStats,
    PostRecommendationStats,
    RecommendationImpression,
    RecommendationSession,
    utcnow,
)

from .config import AFFINITY_HALF_LIFE_DAYS, EVENT_WEIGHTS, NEGATIVE_AFFINITY_FADE_DAYS


class RecommendationAttributionError(ValueError):
    pass


def _insert_or_ignore(db: Session, model, values: dict | list[dict]):
    """INSERT ... ON CONFLICT DO NOTHING of one row or many, for the session's database."""
    bind = db.get_bind() if hasattr(db, "get_bind") else None
    dialect = getattr(getattr(bind, "dialect", None), "name", "sqlite") or "sqlite"
    if dialect == "postgresql":
        from sqlalchemy.dialects.postgresql import insert
    else:
        from sqlalchemy.dialects.sqlite import insert
    return insert(model.__table__).values(values).on_conflict_do_nothing()


def get_or_create(db: Session, model, *filters, lock: bool = False, **create_kwargs):
    """Fetch-or-insert robust to concurrent writers.

    Two requests (double-click, two tabs, auto-fired view + manual like) can
    pass the initial SELECT together. A naive ORM add + flush then collides:
    with SQLite DEFERRED transactions both flushes can succeed locally and
    the loser blows up at COMMIT time — outside any SAVEPOINT — leaving the
    session unusable (PendingRollbackError) and the request a 500.

    Instead this issues an atomic INSERT ... ON CONFLICT DO NOTHING and then
    SELECTs the winner's row. The loser never raises; both callers converge
    on the same persisted row.

    ``lock`` keeps other writers off the row until the commit, for a new value
    that depends on the old one. It reads the row again, so flush own changes first.
    """
    query = db.query(model).filter(*filters)
    if lock:
        query = query.populate_existing().with_for_update()
    row = query.first()
    if row is not None:
        return row
    stmt = _insert_or_ignore(db, model, create_kwargs)
    for _ in range(3):
        db.execute(stmt)
        row = query.first()
        if row is not None:
            return row
    # Winner rolled back between our INSERT and SELECT (or another anomaly):
    # fall back to a plain ORM insert so the original error surfaces loudly.
    row = model(**create_kwargs)
    db.add(row)
    db.flush()
    return row


def resolve_attribution(
    db: Session,
    *,
    impression_id: str,
    user_id: str | None,
    anonymous_id: str | None,
    post_id: str | None,
    event_type: str,
    context: dict,
) -> tuple[RecommendationImpression, bool]:
    impression = db.get(RecommendationImpression, impression_id)
    if not impression:
        raise RecommendationAttributionError("Recommendation impression was not found.")
    session = db.get(RecommendationSession, impression.session_id)
    if not session:
        raise RecommendationAttributionError("Recommendation session was not found.")
    if user_id:
        valid_actor = session.user_id == user_id
    else:
        valid_actor = bool(anonymous_id and session.user_id is None and session.anonymous_id == anonymous_id)
    if not valid_actor:
        raise RecommendationAttributionError("Recommendation impression belongs to another viewer.")
    if post_id and impression.post_id != post_id:
        raise RecommendationAttributionError("Recommendation impression does not match this post.")
    target_creator_id = str((context or {}).get("target_user_id") or "")
    if impression.creator_id and target_creator_id and impression.creator_id != target_creator_id:
        raise RecommendationAttributionError("Recommendation impression does not match this creator.")
    if impression.post_id and target_creator_id:
        impression_post = db.get(Post, impression.post_id)
        if not impression_post or impression_post.owner_id != target_creator_id:
            raise RecommendationAttributionError("Recommendation impression does not match this creator.")

    duplicate = False
    if event_type == "impression":
        duplicate = impression.first_visible_at is not None
        if not duplicate:
            impression.first_visible_at = utcnow()
    elif event_type in {"complete", "skip"}:
        duplicate = db.query(EngagementEvent.id).filter(
            EngagementEvent.recommendation_impression_id == impression.id,
            EngagementEvent.event_type.in_(("complete", "skip")),
        ).first() is not None
    return impression, duplicate


def _event_value(event: EngagementEvent) -> float:
    value = float(EVENT_WEIGHTS.get(event.event_type, 0.0))
    if event.event_type == "view":
        if event.watch_ratio is not None:
            quality = max(0.0, min(1.0, float(event.watch_ratio)))
        else:
            quality = max(0.0, min(1.0, float(event.watch_ms or 0) / 10000.0))
        value = 0.5 + 1.5 * quality
    elif event.event_type == "complete" and event.duration_ms and event.duration_ms < 3000:
        value *= 0.5
    elif event.event_type == "skip":
        if event.navigation_reason in _NAVIGATION_SKIPS:
            return 0.0
        if event.watch_ratio is not None and event.watch_ratio >= 0.5:
            value = -0.25
        elif _is_fast_skip(event):
            value = -2.0
    return value


# Skips caused by navigation or errors, not by the viewer judging the reel.
_NAVIGATION_SKIPS = frozenset(
    {"playback_error", "background", "unload", "filter_change", "not_interested", "hide_creator"}
)


def _is_fast_skip(event: EngagementEvent) -> bool:
    """A skip under 1.5s that was neither navigation nor most of a short reel."""
    return (
        event.event_type == "skip"
        and event.navigation_reason not in _NAVIGATION_SKIPS
        and not (event.watch_ratio is not None and event.watch_ratio >= 0.5)
        and (event.watch_ms or 0) < 1500
    )


# Event type -> (total column, step).
_POST_COUNTS = {
    "impression": ("impressions", 1),
    "view": ("qualified_views", 1),
    "complete": ("completions", 1),
    "skip": ("skips", 1),
    "like": ("likes", 1),
    "unlike": ("likes", -1),
    "save": ("saves", 1),
    "unsave": ("saves", -1),
    "share": ("shares", 1),
    "share_sent": ("shares", 1),
    "not_interested": ("negative_feedback", 1),
    "hide_creator": ("negative_feedback", 1),
}


def _update_post_stats(db: Session, event: EngagementEvent) -> None:
    if not event.post_id:
        return
    stats = get_or_create(
        db, PostRecommendationStats, PostRecommendationStats.post_id == event.post_id, post_id=event.post_id
    )
    column, step = _POST_COUNTS.get(event.event_type, (None, 0))
    if column:
        setattr(stats, column, stepped(getattr(PostRecommendationStats, column), step))
    if _is_fast_skip(event):
        stats.fast_skips = stepped(PostRecommendationStats.fast_skips, 1)
    stats.total_watch_ms = stepped(PostRecommendationStats.total_watch_ms, max(0, int(event.watch_ms or 0)))
    stats.updated_at = utcnow()
    _update_daily_stats(db, event)


# Event type -> (daily column, step); trending reads these per UTC day.
_DAILY_COUNTS = {
    "impression": ("impressions", 1),
    "view": ("qualified_views", 1),
    "complete": ("completions", 1),
    "like": ("likes", 1),
    "unlike": ("likes", -1),
    "save": ("saves", 1),
    "unsave": ("saves", -1),
    "share": ("shares", 1),
    "share_sent": ("shares", 1),
}


def _update_daily_stats(db: Session, event: EngagementEvent) -> None:
    counted = _DAILY_COUNTS.get(event.event_type)
    if not counted:
        return
    column, step = counted
    created = event.created_at or utcnow()
    # SQLite hands back naive datetimes; they are UTC.
    day = (created if created.tzinfo else created.replace(tzinfo=timezone.utc)).astimezone(timezone.utc).date()
    # A new row every day per post, so first writes race often: insert-or-select.
    row = get_or_create(
        db,
        PostRecommendationDailyStats,
        PostRecommendationDailyStats.post_id == event.post_id,
        PostRecommendationDailyStats.day == day,
        post_id=event.post_id,
        day=day,
    )
    setattr(row, column, stepped(getattr(PostRecommendationDailyStats, column), step))


def _identity_values(event: EngagementEvent) -> tuple[str | None, str | None, str | None]:
    if event.user_id:
        return f"u:{event.user_id}", event.user_id, None
    if event.anonymous_id:
        return f"a:{event.anonymous_id}", None, event.anonymous_id
    return None, None, None


def decayed_affinity(score: float, last_event_at: datetime | None, now: datetime) -> float:
    """*score* halved every AFFINITY_HALF_LIFE_DAYS whole days since *last_event_at*;
    a negative score fades linearly to 0 over NEGATIVE_AFFINITY_FADE_DAYS instead."""
    if last_event_at is None:
        return score
    if last_event_at.tzinfo is None:
        last_event_at = last_event_at.replace(tzinfo=timezone.utc)
    days = max(0, (now - last_event_at).days)
    if score < 0:
        return score * max(0.0, 1.0 - days / NEGATIVE_AFFINITY_FADE_DAYS)
    return score * 0.5 ** (days / AFFINITY_HALF_LIFE_DAYS)


def _update_affinity_row(row, value: float, event: EngagementEvent) -> None:
    at = event.created_at or utcnow()
    # Decay the old score first, so a new event does not revive a stale one.
    old = decayed_affinity(float(row.score or 0.0), row.last_event_at, at)
    row.score = max(-40.0, min(80.0, old + value))
    if value > 0:
        row.positive_count = int(row.positive_count or 0) + 1
    elif value < 0:
        row.negative_count = int(row.negative_count or 0) + 1
    row.last_event_at = at
    row.updated_at = utcnow()


def _update_co_watch(db: Session, actor_key: str, post_id: str) -> None:
    """Refresh co-watch pairs and similarities between *post_id* and the
    actor's 20 most recent watches, with a fixed number of set-based queries
    (one per table, and an insert plus a second read where rows are missing)
    instead of several per pair."""
    recent = (
        db.query(ActorItemAffinity.post_id)
        .filter(
            ActorItemAffinity.actor_key == actor_key,
            ActorItemAffinity.post_id != post_id,
            ActorItemAffinity.qualified_watches > 0,
        )
        .order_by(ActorItemAffinity.last_event_at.desc())
        .limit(20)
        .all()
    )
    others = [row.post_id for row in recent]
    if not others:
        return
    keys = [tuple(sorted((post_id, other))) for other in others]
    touches_post = or_(
        and_(CoWatchPair.left_post_id == post_id, CoWatchPair.right_post_id.in_(others)),
        and_(CoWatchPair.right_post_id == post_id, CoWatchPair.left_post_id.in_(others)),
    )

    now = utcnow()

    def load_pairs():
        rows = db.query(CoWatchPair).filter(CoWatchPair.actor_key == actor_key, touches_post)
        return {(pair.left_post_id, pair.right_post_id): pair for pair in rows}

    pairs = load_pairs()
    # Sorted, so two writers that add the same rows take them in one order.
    missing = [
        {"actor_key": actor_key, "left_post_id": left_id, "right_post_id": right_id}
        for left_id, right_id in sorted(set(keys) - set(pairs))
    ]
    if missing:
        db.execute(_insert_or_ignore(db, CoWatchPair, missing))
        pairs = load_pairs()
    for left_id, right_id in keys:
        pair = pairs.get((left_id, right_id)) or get_or_create(
            db,
            CoWatchPair,
            CoWatchPair.actor_key == actor_key,
            CoWatchPair.left_post_id == left_id,
            CoWatchPair.right_post_id == right_id,
            actor_key=actor_key,
            left_post_id=left_id,
            right_post_id=right_id,
        )
        pair.last_seen_at = now

    supports = {
        (left_id, right_id): count
        for left_id, right_id, count in db.query(
            CoWatchPair.left_post_id, CoWatchPair.right_post_id, func.count(CoWatchPair.id)
        )
        .filter(touches_post)
        .group_by(CoWatchPair.left_post_id, CoWatchPair.right_post_id)
    }
    viewers = dict(
        db.query(ActorItemAffinity.post_id, func.count(ActorItemAffinity.id))
        .filter(ActorItemAffinity.post_id.in_([post_id, *others]), ActorItemAffinity.qualified_watches > 0)
        .group_by(ActorItemAffinity.post_id)
        .all()
    )

    def load_similarities():
        rows = db.query(ItemSimilarity).filter(
            ItemSimilarity.method == "co_watch",
            ItemSimilarity.model_version == "co-watch-v1",
            or_(
                and_(ItemSimilarity.source_post_id == post_id, ItemSimilarity.target_post_id.in_(others)),
                and_(ItemSimilarity.target_post_id == post_id, ItemSimilarity.source_post_id.in_(others)),
            ),
        )
        return {(row.source_post_id, row.target_post_id): row for row in rows}

    similarities = load_similarities()
    wanted = {*keys, *((right_id, left_id) for left_id, right_id in keys)}
    missing = [
        {"source_post_id": source_id, "target_post_id": target_id, "method": "co_watch", "model_version": "co-watch-v1"}
        for source_id, target_id in sorted(wanted - set(similarities))
    ]
    if missing:
        db.execute(_insert_or_ignore(db, ItemSimilarity, missing))
        similarities = load_similarities()
    for left_id, right_id in keys:
        support = supports.get((left_id, right_id), 0)
        cosine = support / math.sqrt(max(1, viewers.get(left_id, 0)) * max(1, viewers.get(right_id, 0)))
        score = cosine * support / (support + 3.0)
        for source_id, target_id in ((left_id, right_id), (right_id, left_id)):
            similarity = similarities.get((source_id, target_id)) or get_or_create(
                db,
                ItemSimilarity,
                ItemSimilarity.source_post_id == source_id,
                ItemSimilarity.target_post_id == target_id,
                ItemSimilarity.method == "co_watch",
                ItemSimilarity.model_version == "co-watch-v1",
                source_post_id=source_id,
                target_post_id=target_id,
                method="co_watch",
                model_version="co-watch-v1",
            )
            similarity.support = support
            similarity.score = score
            similarity.updated_at = now


def _daily_contribution_cap() -> int:
    try:
        return max(1, int(os.environ.get("SX_EVENT_DAILY_CAP", "5")))
    except ValueError:
        return 5


def contribution_allowed(db: Session, event: EngagementEvent) -> bool:
    """Whether this event may still move affinity, co-watch and post stats.

    An event type counts at most once per (actor, post, impression). Without
    an impression it counts at most SX_EVENT_DAILY_CAP times per actor, post
    (or target creator) and UTC day. The event row itself is always kept.
    """
    if event.user_id:
        actor_filter = EngagementEvent.user_id == event.user_id
    elif event.anonymous_id:
        actor_filter = EngagementEvent.anonymous_id == event.anonymous_id
    else:
        return True
    base = db.query(EngagementEvent).filter(
        actor_filter,
        EngagementEvent.id != event.id,
        EngagementEvent.event_type == event.event_type,
        EngagementEvent.post_id == event.post_id
        if event.post_id
        else EngagementEvent.post_id.is_(None),
    )
    if event.recommendation_impression_id:
        return base.filter(
            EngagementEvent.recommendation_impression_id == event.recommendation_impression_id
        ).first() is None
    now = event.created_at or utcnow()
    day_start = datetime(now.year, now.month, now.day, tzinfo=now.tzinfo)
    cap = _daily_contribution_cap()
    base = base.filter(EngagementEvent.created_at >= day_start)
    if event.post_id:
        return base.count() < cap
    # Post-less events (follow, profile_open...) are scoped to the target creator.
    target = str((event.context or {}).get("target_user_id") or "")
    same_target = sum(
        1
        for row in base.limit(cap * 50).all()
        if str((row.context or {}).get("target_user_id") or "") == target
    )
    return same_target < cap


def update_aggregates(db: Session, event: EngagementEvent) -> None:
    if not contribution_allowed(db, event):
        return
    _update_post_stats(db, event)
    actor_key, user_id, anonymous_id = _identity_values(event)
    value = _event_value(event)
    if not actor_key or value == 0:
        return

    post = db.get(Post, event.post_id) if event.post_id else None
    target_creator_id = post.owner_id if post else str((event.context or {}).get("target_user_id") or "") or None
    item_row = None
    # The affinity rows are read again under a lock, so what is pending goes first.
    db.flush()
    if post:
        item_row = get_or_create(
            db,
            ActorItemAffinity,
            ActorItemAffinity.actor_key == actor_key,
            ActorItemAffinity.post_id == post.id,
            lock=True,
            actor_key=actor_key,
            user_id=user_id,
            anonymous_id=anonymous_id,
            post_id=post.id,
        )
        _update_affinity_row(item_row, value, event)
        item_row.total_watch_ms = int(item_row.total_watch_ms or 0) + max(0, int(event.watch_ms or 0))
        if event.event_type == "view":
            item_row.qualified_watches = int(item_row.qualified_watches or 0) + 1

    if target_creator_id:
        creator_row = get_or_create(
            db,
            ActorCreatorAffinity,
            ActorCreatorAffinity.actor_key == actor_key,
            ActorCreatorAffinity.creator_id == target_creator_id,
            lock=True,
            actor_key=actor_key,
            user_id=user_id,
            anonymous_id=anonymous_id,
            creator_id=target_creator_id,
        )
        _update_affinity_row(creator_row, value, event)

    if post:
        # Sorted, so two events of one viewer lock the same tags in one order.
        for link in sorted(post.tags, key=lambda link: link.tag_id):
            tag_row = get_or_create(
                db,
                ActorTagAffinity,
                ActorTagAffinity.actor_key == actor_key,
                ActorTagAffinity.tag_id == link.tag_id,
                lock=True,
                actor_key=actor_key,
                user_id=user_id,
                anonymous_id=anonymous_id,
                tag_id=link.tag_id,
            )
            _update_affinity_row(tag_row, value, event)
        if event.event_type == "view":
            db.flush()
            _update_co_watch(db, actor_key, post.id)
