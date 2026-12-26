"""Session materialization, cursor handling, eligibility, and creator suggestions."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import threading
import time
from collections import Counter, defaultdict
from collections.abc import Iterable, Sequence
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import NamedTuple

from sqlalchemy import and_, bindparam, insert, or_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload

from server.social.geo import location_coords, location_key
from server.social.auth import SECURITY_SECRET, public_user
from server.social.models import (
    ActorCreatorAffinity,
    ActorItemAffinity,
    ActorTagAffinity,
    EngagementEvent,
    Follow,
    ItemSimilarity,
    Post,
    PostRecommendationDailyStats,
    PostRecommendationStats,
    PostTag,
    RecommendationDismissal,
    RecommendationImpression,
    RecommendationRequest,
    RecommendationSession,
    User,
    utcnow,
    uuid4_string,
)
from server.social.safety import blocked_user_ids
from server.social.services import reel_records_version

from .config import (
    CATALOG_NEWEST_SHARE,
    CREATOR_ALGORITHM_VERSION,
    CURSOR_VERSION,
    DEFAULT_PAGE_SIZE,
    EVENT_WEIGHTS,
    LONG_TAIL_MAX,
    GRID_BLOCK,
    GRID_CACHE_ANON_MAX,
    GRID_CACHE_MAX,
    GRID_CACHE_TTL_S,
    GRID_CREATOR_FREE,
    GRID_CREATOR_STEP,
    MAX_CATALOG_SIZE,
    MAX_PAGE_SIZE,
    RECENT_STATS_TTL_S,
    REELS_ALGORITHM_VERSION,
    SESSION_IDLE_MINUTES,
    SESSION_MAX_HOURS,
    SESSION_SWEEP_BATCH,
    SESSION_SWEEP_GRACE_HOURS,
    SESSION_SWEEP_MAX_BATCHES,
    TRENDING_HALF_LIFE_DAYS,
    TRENDING_WINDOW_DAYS,
    WATCHED_DAYS,
    WATCHED_MS,
)
from .events import _NAVIGATION_SKIPS, _event_value, decayed_affinity, get_or_create
from .relatedness import age_factor, block_diverse, build_idf, location_scores, text_scores, tokenize
from .ranking import rank_candidates, rerank_page, stats_quality
from .sources import gather_source_hits
from .types import (
    ActorIdentity,
    Candidate,
    CatalogItem,
    MaterializedResult,
    PipelineContext,
    PostLocation,
    RecommendationPage,
)


class RecommendationCursorError(ValueError):
    pass


def aware(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def actor_identity(user_id: str | None, anonymous_id: str | None) -> ActorIdentity:
    if user_id:
        return ActorIdentity(actor_key=f"u:{user_id}", user_id=user_id, anonymous_id=None)
    if not anonymous_id:
        raise ValueError("Anonymous recommendation requests require an anonymous identity.")
    return ActorIdentity(actor_key=f"a:{anonymous_id}", user_id=None, anonymous_id=anonymous_id)


def _canonical_json(value: dict) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def filter_hash(filters: dict) -> str:
    return hashlib.sha256(_canonical_json(filters).encode("utf-8")).hexdigest()


def _encode_cursor(session_id: str, page_index: int) -> str:
    payload = base64.urlsafe_b64encode(
        _canonical_json({"v": CURSOR_VERSION, "s": session_id, "p": page_index}).encode("utf-8")
    ).decode("ascii").rstrip("=")
    signature = hmac.new(SECURITY_SECRET.encode("utf-8"), payload.encode("ascii"), hashlib.sha256).hexdigest()[:32]
    return f"{payload}.{signature}"


def _decode_cursor(value: str) -> tuple[str, int]:
    try:
        payload, signature = value.split(".", 1)
        expected = hmac.new(SECURITY_SECRET.encode("utf-8"), payload.encode("ascii"), hashlib.sha256).hexdigest()[:32]
        if not hmac.compare_digest(signature, expected):
            raise RecommendationCursorError("Recommendation cursor signature is invalid.")
        decoded = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)).decode("utf-8"))
        if int(decoded.get("v", 0)) != CURSOR_VERSION:
            raise RecommendationCursorError("Recommendation cursor version is unsupported.")
        page_index = int(decoded["p"])
        if page_index < 0:
            raise RecommendationCursorError("Recommendation cursor page is invalid.")
        return str(decoded["s"]), page_index
    except RecommendationCursorError:
        raise
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        raise RecommendationCursorError("Recommendation cursor is malformed.") from exc


def _new_session(
    db: Session,
    *,
    actor: ActorIdentity,
    surface: str,
    seed_post_id: str | None,
    filters: dict,
    algorithm_version: str,
    restart_reason: str | None = None,
) -> RecommendationSession:
    now = utcnow()
    row = RecommendationSession(
        actor_key=actor.actor_key,
        user_id=actor.user_id,
        anonymous_id=actor.anonymous_id,
        surface=surface,
        seed_post_id=seed_post_id,
        filter_hash=filter_hash(filters),
        filters=filters,
        algorithm_version=algorithm_version,
        status="active",
        restart_reason=restart_reason,
        created_at=now,
        last_accessed_at=now,
        expires_at=now + timedelta(hours=SESSION_MAX_HOURS),
    )
    db.add(row)
    db.flush()
    _purge_actor_history(db, actor=actor, now=now, keep_session_id=row.id)
    return row


def _purge_actor_history(db: Session, *, actor: ActorIdentity, now: datetime, keep_session_id: str) -> None:
    """Delete this actor's expired sessions and stale dismissals (capped).

    Runs lazily on every new session: no scheduler needed, each purge stays
    tiny and contention-free. Engagement history survives via SET NULL FKs.
    """
    stale_ids = [
        row[0]
        for row in db.query(RecommendationSession.id)
        .filter(
            RecommendationSession.actor_key == actor.actor_key,
            RecommendationSession.id != keep_session_id,
            RecommendationSession.expires_at <= now,
        )
        .limit(100)
        .all()
    ]
    if stale_ids:
        db.query(RecommendationSession).filter(RecommendationSession.id.in_(stale_ids)).delete(
            synchronize_session=False
        )
    db.query(RecommendationDismissal).filter(
        RecommendationDismissal.actor_key == actor.actor_key,
        RecommendationDismissal.expires_at.is_not(None),
        RecommendationDismissal.expires_at <= now,
    ).delete(synchronize_session=False)


def sweep_expired_sessions(
    *, batch_size: int = SESSION_SWEEP_BATCH, max_batches: int = SESSION_SWEEP_MAX_BATCHES
) -> int:
    """Delete sessions expired past the grace window, with their requests and impressions.

    The writer's cleanup loop runs it. `_purge_actor_history` only reaches
    actors who come back; one-time visitors' rows would otherwise stay forever.
    Each batch is its own short transaction; children go first so no single
    statement cascades an unbounded number of rows.
    """
    from server.social.database import SessionLocal

    cutoff = utcnow() - timedelta(hours=SESSION_SWEEP_GRACE_HOURS)
    removed = 0
    for _ in range(max_batches):
        with SessionLocal() as db:
            ids = [
                row[0]
                for row in db.query(RecommendationSession.id)
                .filter(RecommendationSession.expires_at <= cutoff)
                .order_by(RecommendationSession.expires_at)
                .limit(batch_size)
                .all()
            ]
            if not ids:
                break
            for model in (RecommendationImpression, RecommendationRequest):
                db.query(model).filter(model.session_id.in_(ids)).delete(synchronize_session=False)
            db.query(RecommendationSession).filter(RecommendationSession.id.in_(ids)).delete(
                synchronize_session=False
            )
            db.commit()
        removed += len(ids)
        if len(ids) < batch_size:
            break
    return removed


def _resolve_session(
    db: Session,
    *,
    actor: ActorIdentity,
    surface: str,
    seed_post_id: str | None,
    filters: dict,
    algorithm_version: str,
    cursor: str | None,
) -> tuple[RecommendationSession, int, bool]:
    if not cursor:
        return _new_session(
            db,
            actor=actor,
            surface=surface,
            seed_post_id=seed_post_id,
            filters=filters,
            algorithm_version=algorithm_version,
        ), 0, False

    session_id, page_index = _decode_cursor(cursor)
    row = db.get(RecommendationSession, session_id)
    if not row:
        # Cleared by the person (forget.py) or swept: a player still open starts over.
        return _new_session(
            db,
            actor=actor,
            surface=surface,
            seed_post_id=seed_post_id,
            filters=filters,
            algorithm_version=algorithm_version,
            restart_reason="session_gone",
        ), 0, True
    if row.actor_key != actor.actor_key:
        raise RecommendationCursorError("Recommendation cursor belongs to another viewer.")
    if row.surface != surface or row.filter_hash != filter_hash(filters):
        # Filters changed mid-feed (new search, different page size, ...):
        # restart cleanly instead of 422ing — the restarted flag tells the
        # client to swap queues.
        row.status = "expired"
        return _new_session(
            db,
            actor=actor,
            surface=surface,
            seed_post_id=seed_post_id,
            filters=filters,
            algorithm_version=algorithm_version,
            restart_reason="filters_changed",
        ), 0, True
    now = utcnow()
    idle_expired = (now - aware(row.last_accessed_at)) > timedelta(minutes=SESSION_IDLE_MINUTES)
    hard_expired = aware(row.expires_at) <= now
    version_changed = row.algorithm_version != algorithm_version
    if row.status != "active" or idle_expired or hard_expired or version_changed:
        row.status = "expired"
        return _new_session(
            db,
            actor=actor,
            surface=surface,
            seed_post_id=seed_post_id,
            filters=filters,
            algorithm_version=algorithm_version,
            restart_reason="algorithm_version_changed" if version_changed else "expired_cursor",
        ), 0, True
    row.last_accessed_at = now
    return row, page_index, False


def _active_dismissals(db: Session, actor_key: str) -> tuple[set[str], set[str]]:
    now = utcnow()
    rows = db.query(RecommendationDismissal).filter(
        RecommendationDismissal.actor_key == actor_key,
        or_(RecommendationDismissal.expires_at.is_(None), RecommendationDismissal.expires_at > now),
    ).all()
    return (
        {row.post_id for row in rows if row.post_id},
        {row.creator_id for row in rows if row.creator_id},
    )


# Every published post of an active creator, newest first: the part of the
# catalog that is the same for every viewer. It is kept with the reel-record
# store it was built against, so it lasts as long as that store (its TTL) and
# is dropped by the same writes. One tuple, so a reader never sees a store
# paired with another store's items.
_catalog_base_cache: dict = {"entry": (None, ())}


def _post_location(raw) -> PostLocation | None:
    loc = raw if isinstance(raw, dict) else {}
    city, country = str(loc.get("city") or ""), str(loc.get("country") or "")
    slug = location_key(city, country)
    if not slug:
        return None
    return PostLocation(slug, city, country, location_coords(city, country, loc.get("lat"), loc.get("lon")))


def _catalog_base(db: Session) -> tuple[CatalogItem, ...]:
    store = reel_records_version(False)
    cached_store, items = _catalog_base_cache["entry"]
    if cached_store is store:
        return items
    # Plain columns, not Post entities: the catalog spans every published post
    # and needs only these.
    posts = (
        db.query(
            Post.id, Post.owner_id, Post.created_at, Post.like_count, Post.view_count,
            Post.title, Post.caption, Post.location, Post.visibility,
        )
        .join(User, User.id == Post.owner_id)
        .filter(Post.status == "published", Post.deleted_at.is_(None), User.status == "active")
        .order_by(Post.created_at.desc(), Post.id.desc())
        .all()
    )
    tags: dict[str, list[str]] = defaultdict(list)
    if posts:
        for post_id, tag_id in db.query(PostTag.post_id, PostTag.tag_id).filter(
            PostTag.post_id.in_([post.id for post in posts])
        ):
            tags[post_id].append(tag_id)
    items = tuple(
        CatalogItem(
            post_id=post.id,
            owner_id=post.owner_id,
            tag_ids=tuple(tags.get(post.id, ())),
            created_at=aware(post.created_at),
            like_count=int(post.like_count or 0),
            view_count=int(post.view_count or 0),
            text_tokens=tokenize(f"{post.title} {post.caption}"),
            location=_post_location(post.location),
            private=post.visibility == "private",
        )
        for post in posts
    )
    _catalog_base_cache["entry"] = (store, items)
    return items


# The per-request pool order, kept against the base tuple and the cap it was
# built for: the newest share first, then everything else by quality x age factor.
# Quality reads recommendation stats as of the last rebuild (when the catalog changes).
_catalog_pool_cache: dict = {"entry": (None, 0, ())}


def _catalog_pool_order(db: Session) -> tuple[CatalogItem, ...]:
    base = _catalog_base(db)
    cached_base, cached_cap, order = _catalog_pool_cache["entry"]
    if cached_base is base and cached_cap == MAX_CATALOG_SIZE:
        return order
    newest = int(MAX_CATALOG_SIZE * CATALOG_NEWEST_SHARE)
    now = datetime.now(timezone.utc)
    stats = {row.post_id: row for row in db.query(PostRecommendationStats).all()}
    # `base` is newest first, so the stable sort keeps ties newest first.
    rest = sorted(
        base[newest:],
        key=lambda item: -stats_quality(stats.get(item.post_id), item.like_count, item.view_count)
        * age_factor(max(0.0, (now - item.created_at).total_seconds() / 86400.0)),
    )
    order = (*base[:newest], *rest)
    _catalog_pool_cache["entry"] = (base, MAX_CATALOG_SIZE, order)
    return order


def _long_tail_ids(
    db: Session,
    *,
    actor: ActorIdentity,
    outside: Sequence[CatalogItem],
    seed_ids: list[str],
    fresh_actor: bool = False,
) -> frozenset[str]:
    """Posts past the pool that this viewer likely wants, up to LONG_TAIL_MAX."""
    if not outside:
        return frozenset()
    picked: dict[str, None] = {}

    def take(ids: Iterable[str], limit: int) -> None:
        taken = 0
        for post_id in ids:
            if taken >= limit or len(picked) >= LONG_TAIL_MAX:
                return
            if post_id not in picked:
                picked[post_id] = None
                taken += 1

    newest_first = sorted(outside, key=lambda item: (item.created_at, item.post_id), reverse=True)
    # A fresh actor has no affinity rows.
    top_creators = [] if fresh_actor else [
        row[0]
        for row in db.query(ActorCreatorAffinity.creator_id)
        .filter(ActorCreatorAffinity.actor_key == actor.actor_key, ActorCreatorAffinity.score > 0)
        .order_by(ActorCreatorAffinity.score.desc())
        .limit(20)
        .all()
    ]
    by_creator: dict[str, list[str]] = defaultdict(list)
    for item in newest_first:
        by_creator[item.owner_id].append(item.post_id)
    for creator_id in top_creators:
        take(by_creator.get(creator_id, ())[:5], 5)

    top_tags = set() if fresh_actor else {
        row[0]
        for row in db.query(ActorTagAffinity.tag_id)
        .filter(ActorTagAffinity.actor_key == actor.actor_key, ActorTagAffinity.score > 0)
        .order_by(ActorTagAffinity.score.desc())
        .limit(20)
        .all()
    }
    if top_tags:
        take((item.post_id for item in newest_first if top_tags.intersection(item.tag_ids)), 50)

    if seed_ids:
        outside_ids = {item.post_id for item in outside}
        similar = (
            db.query(ItemSimilarity.target_post_id)
            .filter(ItemSimilarity.source_post_id.in_(set(seed_ids)))
            .order_by(ItemSimilarity.score.desc())
            .all()
        )
        take((row[0] for row in similar if row[0] in outside_ids), LONG_TAIL_MAX)

        seed = _catalog_index(db).get(seed_ids[0])
        if seed is not None and seed.location is not None:
            slug = seed.location.slug
            take((item.post_id for item in newest_first if item.location and item.location.slug == slug), 20)
    return frozenset(picked)


# The catalog by post id, its IDF table and a memo of caption TF-IDF vectors,
# derived from `_catalog_base` and kept against the same items tuple, so they
# are rebuilt whenever it is.
_catalog_index_cache: dict = {"entry": (None, {})}
_catalog_idf_cache: dict = {"entry": (None, {}, {})}


def _catalog_index(db: Session) -> dict[str, CatalogItem]:
    base = _catalog_base(db)
    cached_base, index = _catalog_index_cache["entry"]
    if cached_base is base:
        return index
    index = {item.post_id: item for item in base}
    _catalog_index_cache["entry"] = (base, index)
    return index


def _catalog_idf(db: Session) -> tuple[dict[str, float], dict[str, dict[str, float]]]:
    """The IDF table and the vector memo that goes with it."""
    base = _catalog_base(db)
    cached_base, idf, vectors = _catalog_idf_cache["entry"]
    if cached_base is base:
        return idf, vectors
    idf, vectors = build_idf(base), {}
    _catalog_idf_cache["entry"] = (base, idf, vectors)
    return idf, vectors


def _catalog(
    db: Session,
    *,
    actor: ActorIdentity,
    allowed_post_ids: set[str] | None,
    excluded_post_ids: set[str],
    surface: str,
    extra_post_ids: frozenset[str] = frozenset(),
    capped: bool = True,
    fresh_actor: bool = False,
) -> dict[str, CatalogItem]:
    hidden_users = blocked_user_ids(db, actor.user_id)
    # A fresh actor has dismissed nothing.
    dismissed_posts, dismissed_creators = (set(), set()) if fresh_actor else _active_dismissals(db, actor.actor_key)
    if allowed_post_ids is not None and not allowed_post_ids:
        return {}
    followed = None
    if surface == "following":
        if not actor.user_id:
            return {}
        followed = {actor.user_id}
        followed.update(
            row[0] for row in db.query(Follow.followee_id).filter(Follow.follower_id == actor.user_id)
        )
    excluded_creators = hidden_users | dismissed_creators
    excluded = excluded_post_ids | dismissed_posts
    catalog: dict[str, CatalogItem] = {}
    for item in _catalog_pool_order(db):
        if item.owner_id in excluded_creators or item.post_id in excluded:
            continue
        if allowed_post_ids is not None and item.post_id not in allowed_post_ids:
            continue
        # A private post comes in only when the caller's allowlist revealed it.
        if item.private and (allowed_post_ids is None or item.post_id not in allowed_post_ids):
            continue
        if followed is not None and item.owner_id not in followed:
            continue
        # Past the cap only the extras get in; the rest of the base is still scanned for them.
        if capped and len(catalog) >= MAX_CATALOG_SIZE and item.post_id not in extra_post_ids:
            continue
        catalog[item.post_id] = item
    return catalog


# Last week's daily stats for every post, each day decayed by its age, keyed by
# post then column. They are the same for every viewer, so one read serves all
# requests for RECENT_STATS_TTL_S, and a new day starts a new read.
_recent_stats_cache: dict = {"entry": (None, 0.0, {})}
_DAILY_COLUMNS = ("impressions", "qualified_views", "completions", "likes", "saves", "shares")


def _recent_stats(db: Session) -> dict[str, dict[str, float]]:
    today = utcnow().date()
    now = time.monotonic()
    cached_day, at, totals_by_post = _recent_stats_cache["entry"]
    if cached_day == today and now - at < RECENT_STATS_TTL_S:
        return totals_by_post
    totals_by_post = {}
    # Plain columns, not entities: hydrating the rows cost more than the query.
    for post_id, day, *values in db.query(
        PostRecommendationDailyStats.post_id,
        PostRecommendationDailyStats.day,
        *(getattr(PostRecommendationDailyStats, column) for column in _DAILY_COLUMNS),
    ).filter(PostRecommendationDailyStats.day > today - timedelta(days=TRENDING_WINDOW_DAYS)):
        weight = 0.5 ** (max(0, (today - day).days) / TRENDING_HALF_LIFE_DAYS)
        totals = totals_by_post.setdefault(post_id, {})
        for column, value in zip(_DAILY_COLUMNS, values):
            totals[column] = totals.get(column, 0.0) + weight * int(value or 0)
    _recent_stats_cache["entry"] = (today, now, totals_by_post)
    return totals_by_post


class PostStats(NamedTuple):
    impressions: int
    qualified_views: int
    completions: int
    skips: int
    fast_skips: int
    likes: int
    saves: int
    shares: int
    negative_feedback: int
    total_watch_ms: int


# Lifetime counters for every post, keyed by post. Like _recent_stats they are the
# same for every viewer, so one read serves all requests for RECENT_STATS_TTL_S.
_post_stats_cache: dict = {"entry": (0.0, {})}


def _post_stats(db: Session) -> dict[str, PostStats]:
    now = time.monotonic()
    at, stats_by_post = _post_stats_cache["entry"]
    if at and now - at < RECENT_STATS_TTL_S:
        return stats_by_post
    # Plain columns, not entities, so the cache holds no session-bound rows.
    stats_by_post = {
        post_id: PostStats(*(int(value or 0) for value in values))
        for post_id, *values in db.query(
            PostRecommendationStats.post_id,
            *(getattr(PostRecommendationStats, column) for column in PostStats._fields),
        )
    }
    _post_stats_cache["entry"] = (now, stats_by_post)
    return stats_by_post


def _pipeline_context(
    db: Session,
    *,
    actor: ActorIdentity,
    session: RecommendationSession | None,
    surface: str,
    seed_post_id: str | None,
    allowed_post_ids: set[str] | None,
    manual_order: list[str] | None,
    scope_order: list[str] | None = None,
    pool_only: bool = False,
    capped: bool = True,
    extra_post_ids: frozenset[str] = frozenset(),
    fresh_session: bool = False,
    fresh_actor: bool = False,
) -> PipelineContext:
    # A session created in this request has no impressions and no events yet.
    delivered = set()
    if session is not None and not fresh_session:
        delivered = {
            row[0]
            for row in db.query(RecommendationImpression.post_id)
            .filter(
                RecommendationImpression.session_id == session.id,
                RecommendationImpression.post_id.is_not(None),
            )
            .all()
        }
    top_items = 24
    # A fresh actor (anonymous cookie minted in this request) has no rows anywhere.
    item_rows = [] if fresh_actor else (
        db.query(ActorItemAffinity)
        .filter(ActorItemAffinity.actor_key == actor.actor_key)
        .order_by(ActorItemAffinity.score.desc(), ActorItemAffinity.last_event_at.desc())
        .limit(top_items)
        .all()
    )
    now = utcnow()

    def _score(row) -> float:
        return decayed_affinity(float(row.score or 0.0), row.last_event_at, now)

    item_affinity = {row.post_id: _score(row) for row in item_rows}
    # Seeds by decayed score; the stable sort keeps the newest first among ties.
    seed_ids = [
        post_id
        for post_id, score in sorted(item_affinity.items(), key=lambda pair: -pair[1])
        if score > 0
    ][:8]
    if seed_post_id:
        seed_ids.insert(0, seed_post_id)

    if surface != "following" and not pool_only and capped:
        extra_post_ids = extra_post_ids | _long_tail_ids(
            db, actor=actor, outside=_catalog_pool_order(db)[MAX_CATALOG_SIZE:], seed_ids=seed_ids,
            fresh_actor=fresh_actor,
        )
    items = _catalog(
        db,
        actor=actor,
        allowed_post_ids=allowed_post_ids,
        excluded_post_ids=delivered,
        surface=surface,
        extra_post_ids=extra_post_ids,
        capped=capped,
        fresh_actor=fresh_actor,
    )
    post_ids = set(items)
    # Disliked reels among the candidates; the top-24 rows above hold only the strongest.
    # Fewer than 24 rows means they are all of the actor's rows, so there is nothing more
    # to read (a first-time visitor has none).
    if len(item_rows) == top_items and post_ids:
        item_affinity.update(
            (row.post_id, _score(row))
            for row in db.query(ActorItemAffinity).filter(
                ActorItemAffinity.actor_key == actor.actor_key,
                ActorItemAffinity.score < 0,
                ActorItemAffinity.post_id.in_(post_ids),
            )
        )
    owner_ids = {item.owner_id for item in items.values()}
    tag_ids = {tag_id for item in items.values() for tag_id in item.tag_ids}

    creator_affinity = {}
    if owner_ids and not fresh_actor:
        creator_affinity = {
            row.creator_id: _score(row)
            for row in db.query(ActorCreatorAffinity)
            .filter(
                ActorCreatorAffinity.actor_key == actor.actor_key,
                ActorCreatorAffinity.creator_id.in_(owner_ids),
            )
            .all()
        }
    tag_affinity = {}
    if tag_ids and not fresh_actor:
        tag_affinity = {
            row.tag_id: _score(row)
            for row in db.query(ActorTagAffinity)
            .filter(
                ActorTagAffinity.actor_key == actor.actor_key,
                ActorTagAffinity.tag_id.in_(tag_ids),
            )
            .all()
        }
    related: dict[str, tuple[float, tuple[str, ...]]] = {}
    # History seeds count half on Related, where the opened reel is the main seed.
    affinity_weight = 0.5 if surface == "related" else 1.0
    if seed_ids and post_ids:
        similarities = db.query(ItemSimilarity).filter(
            ItemSimilarity.source_post_id.in_(set(seed_ids)),
            ItemSimilarity.target_post_id.in_(post_ids),
        ).all()
        related_seeds: dict[str, list[str]] = defaultdict(list)
        related_scores: dict[str, float] = defaultdict(float)
        for row in similarities:
            related_scores[row.target_post_id] = max(related_scores[row.target_post_id], float(row.score or 0.0))
            related_seeds[row.target_post_id].append(row.source_post_id)
        for post_id, score in related_scores.items():
            related[post_id] = (score, tuple(related_seeds[post_id][:4]))

        seed_tags: dict[str, set[str]] = defaultdict(set)
        for row in db.query(PostTag).filter(PostTag.post_id.in_(set(seed_ids))):
            seed_tags[row.post_id].add(row.tag_id)
        if seed_tags:
            for item in items.values():
                item_tags = set(item.tag_ids)
                best, matched = 0.0, []
                for seed_id in dict.fromkeys(seed_ids):
                    overlap = len(seed_tags.get(seed_id, set()) & item_tags)
                    if not overlap:
                        continue
                    # Per-seed Jaccard, shrunk by overlap / (overlap + 1) like co-watch
                    # support, so one shared tag is weak evidence.
                    jaccard = overlap / len(seed_tags[seed_id] | item_tags)
                    weight = 1.0 if seed_id == seed_post_id else affinity_weight
                    best = max(best, jaccard * overlap / (overlap + 1.0) * weight)
                    matched.append(seed_id)
                if matched:
                    old_score, old_seeds = related.get(item.post_id, (0.0, ()))
                    related[item.post_id] = (max(old_score, best), old_seeds or tuple(matched[:4]))

    seed_items: tuple[tuple[CatalogItem, float], ...] = ()
    scores_by_text: dict[str, tuple[float, tuple[str, ...]]] = {}
    scores_by_location: dict[str, tuple[float, tuple[str, ...]]] = {}
    if seed_ids:
        index = _catalog_index(db)
        seed_items = tuple(
            (index[post_id], 1.0 if post_id == seed_post_id else affinity_weight)
            for post_id in dict.fromkeys(seed_ids)
            if post_id in index
        )
        idf, vectors = _catalog_idf(db)
        scores_by_text = text_scores(list(seed_items), items, idf, vectors=vectors)
        scores_by_location = location_scores(list(seed_items), items)
        for post_id, (score, seeds) in (*scores_by_text.items(), *scores_by_location.items()):
            if score > related.get(post_id, (0.0, ()))[0]:
                related[post_id] = (score, seeds)

    stats = {}
    if post_ids:
        all_stats = _post_stats(db)
        stats = {post_id: all_stats[post_id] for post_id in post_ids if post_id in all_stats}
    recent_by_post = _recent_stats(db) if post_ids else {}
    recent_stats = {post_id: recent_by_post[post_id] for post_id in post_ids if post_id in recent_by_post}
    following_ids = set()
    if actor.user_id and not fresh_actor:
        following_ids = {
            row[0]
            for row in db.query(Follow.followee_id).filter(Follow.follower_id == actor.user_id).all()
        }

    session_creator: dict[str, float] = defaultdict(float)
    session_tag: dict[str, float] = defaultdict(float)
    # Events sent without an impression (a like from a grid or profile) carry no
    # session id; count the actor's own since this session began.
    actor_column = (
        EngagementEvent.user_id == actor.user_id
        if actor.user_id
        else EngagementEvent.anonymous_id == actor.anonymous_id
    )
    session_events = [] if session is None or fresh_session else (
        db.query(EngagementEvent)
        .filter(
            or_(
                EngagementEvent.recommendation_session_id == session.id,
                and_(
                    EngagementEvent.recommendation_session_id.is_(None),
                    actor_column,
                    EngagementEvent.created_at >= session.created_at,
                ),
            ),
            EngagementEvent.post_id.is_not(None),
            # Only events that carry a signal, so impressions don't crowd them out of the last 100.
            EngagementEvent.event_type.in_(EVENT_WEIGHTS),
        )
        .order_by(EngagementEvent.created_at.desc())
        .limit(100)
        .all()
    )
    event_post_ids = {event.post_id for event in session_events if event.post_id}
    event_posts = {}
    if event_post_ids:
        event_posts = {
            post.id: post
            for post in db.query(Post)
            .options(selectinload(Post.tags))
            .filter(Post.id.in_(event_post_ids))
            .all()
        }
    for event in session_events:
        post = event_posts.get(event.post_id)
        if not post:
            continue
        value = _event_value(event)
        session_creator[post.owner_id] += value
        for link in post.tags:
            session_tag[link.tag_id] += value

    exposures = Counter(
        owner_id
        for (owner_id,) in (
            []
            if session is None or fresh_session
            else db.query(Post.owner_id)
            .join(RecommendationImpression, RecommendationImpression.post_id == Post.id)
            .filter(RecommendationImpression.session_id == session.id)
            .all()
        )
    )
    watched_post_ids: frozenset[str] = frozenset()
    # The anonymous grid actor has no ids; its actor_column would match every signed-in event.
    if (
        manual_order is None and scope_order is None and items and not fresh_actor
        and (actor.user_id or actor.anonymous_id)
    ):
        watched_post_ids = frozenset(
            post_id
            for (post_id,) in db.query(EngagementEvent.post_id)
            .filter(
                actor_column,
                EngagementEvent.created_at >= utcnow() - timedelta(days=WATCHED_DAYS),
                or_(
                    EngagementEvent.event_type == "complete",
                    and_(
                        EngagementEvent.event_type == "view",
                        EngagementEvent.watch_ms >= WATCHED_MS,
                    ),
                    # A skip the viewer chose; SQL NOT IN is false for NULL, so allow NULL explicitly.
                    and_(
                        EngagementEvent.event_type == "skip",
                        or_(
                            EngagementEvent.navigation_reason.is_(None),
                            EngagementEvent.navigation_reason.notin_(_NAVIGATION_SKIPS),
                        ),
                    ),
                ),
            )
            .distinct()
            .all()
            if post_id in items
        )
    return PipelineContext(
        actor=actor,
        surface=surface,
        now=utcnow(),
        session_id=session.id if session is not None else "",
        seed_post_id=seed_post_id,
        manual_order=manual_order,
        scope_order=scope_order,
        items=items,
        following_ids=following_ids,
        creator_affinity=creator_affinity,
        tag_affinity=tag_affinity,
        item_affinity=item_affinity,
        related_scores=related,
        session_creator_affinity=dict(session_creator),
        session_tag_affinity=dict(session_tag),
        stats=stats,
        recent_stats=recent_stats,
        exposures_by_creator=dict(exposures),
        seed_items=seed_items,
        text_scores=scores_by_text,
        location_scores=scores_by_location,
        pool_only=pool_only,
        watched_post_ids=watched_post_ids,
    )


def rank_pool(
    db: Session, *, actor: ActorIdentity, allowed_post_ids: set[str]
) -> tuple[list[Candidate], frozenset[str]]:
    """Score every allowed post (capped to the catalog pool) for one actor; no session, no rerank.

    Also returns the ids the actor already watched or skipped.
    """
    context = _pipeline_context(
        db,
        actor=actor,
        session=None,
        surface="for_you",
        seed_post_id=None,
        allowed_post_ids=allowed_post_ids,
        manual_order=None,
        pool_only=True,
        capped=True,
    )
    return rank_candidates(context, gather_source_hits(context)), context.watched_post_ids


# (actor key, filters key, seed) -> (created monotonic, ids, basis). It only saves ranking
# again for the next first page of the same grid: later pages carry their order in
# the cursor (_list_page in server/routers/reels.py), so the processes' copies may
# differ. The basis is one of the affinity rows the order came from, None without any:
# once that row is gone the person cleared their personalization (forget.py), which no
# other process hears about, and the order must not be served again.
_grid_cache: dict[tuple[str, str, int], tuple[float, list[str], str | None]] = {}
_grid_cache_lock = threading.Lock()
_GRID_ANONYMOUS_KEY = "grid:anonymous"


def rank_grid(
    db: Session, *, actor: ActorIdentity, allowed_post_ids: set[str], filters_key: str, seed: int
) -> list[str]:
    key = (actor.actor_key, filters_key, seed)
    now = time.monotonic()
    entry = _grid_cache.get(key)
    affinity = db.query(ActorCreatorAffinity.id)
    if entry is not None and now - entry[0] < GRID_CACHE_TTL_S and (
        entry[2] is None or affinity.filter(ActorCreatorAffinity.id == entry[2]).first()
    ):
        return entry[1]
    basis = affinity.filter(ActorCreatorAffinity.actor_key == actor.actor_key).limit(1).scalar()
    ranked, watched = rank_pool(db, actor=actor, allowed_post_ids=allowed_post_ids)
    owner_of = {candidate.item.post_id: candidate.item.owner_id for candidate in ranked}
    # Watched reels go after all unwatched ones; each part is spread on its own.
    ids = [
        post_id
        for part in (
            [candidate.item.post_id for candidate in ranked if candidate.item.post_id not in watched],
            [candidate.item.post_id for candidate in ranked if candidate.item.post_id in watched],
        )
        for post_id in block_diverse(part, owner_of, GRID_BLOCK, GRID_CREATOR_FREE, GRID_CREATOR_STEP)
    ]
    with _grid_cache_lock:
        _grid_cache[key] = (now, ids, basis)
        # Anonymous keys evict only among themselves, so they cannot push out
        # signed-in entries.
        anonymous = actor.actor_key == _GRID_ANONYMOUS_KEY
        peers = [k for k in _grid_cache if (k[0] == _GRID_ANONYMOUS_KEY) == anonymous]
        while len(peers) > (GRID_CACHE_ANON_MAX if anonymous else GRID_CACHE_MAX):
            oldest = min(peers, key=lambda k: _grid_cache[k][0])
            del _grid_cache[oldest]
            peers.remove(oldest)
    return ids


def _provenance(candidate) -> dict:
    return {
        "sources": [
            {
                "name": hit.source,
                "rank": hit.rank,
                "raw_score": round(hit.raw_score, 6),
                "seed_post_ids": list(hit.seed_post_ids),
            }
            for hit in sorted(candidate.hits.values(), key=lambda value: (value.rank, value.source))
        ],
        "features": {key: round(value, 6) for key, value in candidate.features.items()},
    }


def _page_from_request(
    session: RecommendationSession,
    request: RecommendationRequest,
    rows: list[RecommendationImpression],
    *,
    restarted: bool,
    has_more: bool,
) -> RecommendationPage:
    results = tuple(
        MaterializedResult(
            target_id=row.post_id or row.creator_id or "",
            impression_id=row.id,
            position=row.position,
            primary_source=row.primary_source,
            source_rank=row.source_rank,
            retrieval_score=float(row.retrieval_score or 0.0),
            final_score=float(row.final_score or 0.0),
            reason_key=row.reason_key,
            provenance=dict(row.provenance or {}),
        )
        for row in sorted(rows, key=lambda value: value.position)
        if row.post_id or row.creator_id
    )
    return RecommendationPage(
        session_id=session.id,
        request_id=request.id,
        algorithm_version=session.algorithm_version,
        page_index=request.page_index,
        items=results,
        next_cursor=_encode_cursor(session.id, request.page_index + 1) if has_more else None,
        has_more=has_more,
        restarted=restarted,
    )


def get_reel_page(
    db: Session,
    *,
    actor: ActorIdentity,
    surface: str = "for_you",
    seed_post_id: str | None = None,
    allowed_post_ids: set[str] | None = None,
    manual_order: list[str] | None = None,
    scope_order: list[str] | None = None,
    filters: dict | None = None,
    cursor: str | None = None,
    limit: int = DEFAULT_PAGE_SIZE,
    pool_only: bool = False,
    extra_post_ids: frozenset[str] = frozenset(),
    fresh_actor: bool = False,
) -> RecommendationPage:
    started = time.perf_counter()
    limit = max(1, min(int(limit), MAX_PAGE_SIZE))
    normalized_filters = dict(filters or {})
    normalized_filters["limit"] = limit
    session, page_index, restarted = _resolve_session(
        db,
        actor=actor,
        surface=surface,
        seed_post_id=seed_post_id,
        filters=normalized_filters,
        algorithm_version=REELS_ALGORITHM_VERSION,
        cursor=cursor,
    )
    # Persist session setup first: concurrent requests for the same
    # unmaterialized page race on uq_recommendation_request_session_page.
    # With the session committed, the loser can roll back just its own
    # materialization inserts and replay the winner's rows below.
    db.commit()
    existing = db.query(RecommendationRequest).filter(
        RecommendationRequest.session_id == session.id,
        RecommendationRequest.page_index == page_index,
    ).first()
    if existing:
        return _replay_reel_page(
            db,
            actor=actor,
            session=session,
            page_index=page_index,
            restarted=restarted,
            allowed_post_ids=allowed_post_ids,
            surface=surface,
            seed_post_id=seed_post_id,
            manual_order=manual_order,
            scope_order=scope_order,
            pool_only=pool_only,
            extra_post_ids=extra_post_ids,
        )
    for attempt in range(2):
        try:
            return _materialize_reel_page(
                db,
                actor=actor,
                session=session,
                surface=surface,
                seed_post_id=seed_post_id,
                allowed_post_ids=allowed_post_ids,
                manual_order=manual_order,
                scope_order=scope_order,
                page_index=page_index,
                restarted=restarted,
                limit=limit,
                started=started,
                pool_only=pool_only,
                extra_post_ids=extra_post_ids,
                # No cursor, or a restart, means _resolve_session built this session just now.
                fresh_session=not cursor or restarted,
                fresh_actor=fresh_actor,
            )
        except IntegrityError:
            db.rollback()
            existing = None
            for _ in range(5):
                existing = db.query(RecommendationRequest).filter(
                    RecommendationRequest.session_id == session.id,
                    RecommendationRequest.page_index == page_index,
                ).first()
                if existing is not None:
                    break
                time.sleep(0.02)
            if existing is None:
                # No other request made this page: a replay refilling an earlier
                # page took one of its reels first. Rank again without it.
                if attempt == 0:
                    continue
                raise
            break
    return _replay_reel_page(
        db,
        actor=actor,
        session=session,
        page_index=page_index,
        restarted=restarted,
        allowed_post_ids=allowed_post_ids,
        surface=surface,
        seed_post_id=seed_post_id,
        manual_order=manual_order,
        scope_order=scope_order,
        pool_only=pool_only,
        extra_post_ids=extra_post_ids,
    )


def _replay_reel_page(
    db: Session,
    *,
    actor: ActorIdentity,
    session: RecommendationSession,
    page_index: int,
    restarted: bool,
    allowed_post_ids: set[str] | None,
    surface: str,
    seed_post_id: str | None = None,
    manual_order: list[str] | None = None,
    scope_order: list[str] | None = None,
    pool_only: bool = False,
    extra_post_ids: frozenset[str] = frozenset(),
    attempts: int = 3,
) -> RecommendationPage:
    """A page asked for again: its stored reels, without those no longer eligible.

    A reel dismissed, blocked, made private or deleted since the page was made
    leaves a gap. The gap is filled with reels the session has not shown yet,
    at the same positions, so the page stays full unless the feed has run out;
    the dropped row keeps its impression (reward claims point at it) and moves
    to a negative position, outside every page. has_more is worked out again:
    true only while a later page or an unshown reel is still eligible.
    """
    existing = db.query(RecommendationRequest).filter(
        RecommendationRequest.session_id == session.id,
        RecommendationRequest.page_index == page_index,
    ).first()
    if existing is None:
        raise RecommendationCursorError("Recommendation page no longer exists.")
    rows = db.query(RecommendationImpression).filter(
        RecommendationImpression.request_id == existing.id,
        RecommendationImpression.position >= 0,
    ).all()
    shown = db.query(RecommendationImpression.post_id, RecommendationImpression.position).filter(
        RecommendationImpression.session_id == session.id,
    ).all()
    start = page_index * existing.requested_count
    end = start + existing.requested_count
    page_ids = {row.post_id for row in rows if row.post_id}
    # Reels of earlier pages, and dropped rows, are behind the viewer: they never count as more.
    behind = {post_id for post_id, position in shown if post_id and position < start}
    later = {post_id for post_id, position in shown if post_id and position >= end}
    eligible = _catalog(
        db,
        actor=actor,
        allowed_post_ids=allowed_post_ids,
        excluded_post_ids=behind,
        surface=surface,
        extra_post_ids=frozenset(page_ids),
    )
    live = [row for row in rows if row.post_id in eligible]
    dropped = [row for row in rows if row.post_id not in eligible]
    ahead = set(eligible) - page_ids
    if dropped and ahead - later:
        try:
            refill = _refill_page(
                db,
                actor=actor,
                session=session,
                request_id=existing.id,
                dropped=dropped,
                lowest_position=min((position for _, position in shown), default=0),
                surface=surface,
                seed_post_id=seed_post_id,
                allowed_post_ids=allowed_post_ids,
                manual_order=manual_order,
                scope_order=scope_order,
                pool_only=pool_only,
                extra_post_ids=extra_post_ids,
            )
        except IntegrityError:
            # A concurrent replay refilled the same gap first: replay its page.
            db.rollback()
            if attempts <= 1:
                raise
            return _replay_reel_page(
                db,
                actor=actor,
                session=session,
                page_index=page_index,
                restarted=restarted,
                allowed_post_ids=allowed_post_ids,
                surface=surface,
                seed_post_id=seed_post_id,
                manual_order=manual_order,
                scope_order=scope_order,
                pool_only=pool_only,
                extra_post_ids=extra_post_ids,
                attempts=attempts - 1,
            )
        live.extend(refill)
        ahead -= {row.post_id for row in refill}
    db.commit()
    return _page_from_request(session, existing, live, restarted=restarted, has_more=bool(ahead))


def _refill_page(
    db: Session,
    *,
    actor: ActorIdentity,
    session: RecommendationSession,
    request_id: str,
    dropped: list[RecommendationImpression],
    lowest_position: int,
    surface: str,
    seed_post_id: str | None,
    allowed_post_ids: set[str] | None,
    manual_order: list[str] | None,
    scope_order: list[str] | None,
    pool_only: bool,
    extra_post_ids: frozenset[str],
) -> list[SimpleNamespace]:
    """Rank the reels this session has not shown and put the best into the dropped rows' places."""
    context = _pipeline_context(
        db,
        actor=actor,
        session=session,
        surface=surface,
        seed_post_id=seed_post_id,
        allowed_post_ids=allowed_post_ids,
        manual_order=manual_order,
        scope_order=scope_order,
        pool_only=pool_only,
        capped=not pool_only,
        extra_post_ids=extra_post_ids,
    )
    ranked = rank_candidates(context, gather_source_hits(context))
    picked = _select_candidates(context, ranked, len(dropped), surface=surface, seed_post_id=seed_post_id)
    if not picked:
        return []
    table = RecommendationImpression.__table__
    # Two dropped rows can never share a position: each gets its own below the lowest one.
    below = min(lowest_position, 0)
    db.execute(
        update(table).where(table.c.id == bindparam("row_id")).values(position=bindparam("new_position")),
        [{"row_id": row.id, "new_position": below - 1 - index} for index, row in enumerate(dropped)],
    )
    now = utcnow()
    positions = sorted(row.position for row in dropped)
    rows = [
        _impression_row(candidate, request_id=request_id, session_id=session.id, position=position, now=now)
        for candidate, position in zip(picked, positions)
    ]
    db.execute(insert(table), [vars(row) for row in rows])
    return rows


def _select_candidates(
    context: PipelineContext,
    ranked: list,
    limit: int,
    *,
    surface: str,
    seed_post_id: str | None,
    pinned=None,
) -> list:
    seed_owner = None
    if surface == "related" and seed_post_id:
        # The seed may already be delivered (pages 1+), so resolve it from the seed items.
        seed_owner = next(
            (item.owner_id for item, _ in context.seed_items if item.post_id == seed_post_id), None
        )
    explore = not context.pool_only and surface != "following"
    # Unwatched reels fill the page first; the watched ones only top it up.
    head = [pinned] if pinned else []
    unwatched = [c for c in ranked if c is not pinned and c.item.post_id not in context.watched_post_ids]
    watched = [c for c in ranked if c is not pinned and c.item.post_id in context.watched_post_ids]
    first = rerank_page(unwatched, limit - len(head), explore=explore, preselected=head, seed_owner=seed_owner)
    rest = rerank_page(
        watched,
        limit - len(head) - len(first),
        explore=False,
        preselected=[*head, *first],
        seed_owner=seed_owner,
    )
    return [*head, *first, *rest]


def _impression_row(candidate, *, request_id: str, session_id: str, position: int, now: datetime) -> SimpleNamespace:
    primary_hit = candidate.hits.get(candidate.primary_source)
    return SimpleNamespace(
        id=uuid4_string(),
        request_id=request_id,
        session_id=session_id,
        post_id=candidate.item.post_id,
        creator_id=None,
        position=position,
        primary_source=candidate.primary_source,
        source_rank=primary_hit.rank if primary_hit else None,
        retrieval_score=candidate.retrieval_score,
        final_score=candidate.final_score,
        reason_key=candidate.reason_key,
        provenance=_provenance(candidate),
        delivered_at=now,
        first_visible_at=None,
    )


def _materialize_reel_page(
    db: Session,
    *,
    actor: ActorIdentity,
    session: RecommendationSession,
    surface: str,
    seed_post_id: str | None,
    allowed_post_ids: set[str] | None,
    manual_order: list[str] | None,
    scope_order: list[str] | None,
    page_index: int,
    restarted: bool,
    limit: int,
    started: float,
    pool_only: bool = False,
    extra_post_ids: frozenset[str] = frozenset(),
    fresh_session: bool = False,
    fresh_actor: bool = False,
) -> RecommendationPage:
    context = _pipeline_context(
        db,
        actor=actor,
        session=session,
        surface=surface,
        seed_post_id=seed_post_id,
        allowed_post_ids=allowed_post_ids,
        manual_order=manual_order,
        scope_order=scope_order,
        pool_only=pool_only,
        capped=not pool_only,
        extra_post_ids=extra_post_ids,
        fresh_session=fresh_session,
        fresh_actor=fresh_actor,
    )
    hits = gather_source_hits(context)
    ranked = rank_candidates(context, hits)
    pinned = None
    if page_index == 0 and seed_post_id:
        pinned = next((candidate for candidate in ranked if candidate.item.post_id == seed_post_id), None)
    selected = _select_candidates(
        context, ranked, limit, surface=surface, seed_post_id=seed_post_id, pinned=pinned
    )
    has_more = len(ranked) > len(selected)
    # One INSERT for the request and one for its impressions, as plain rows:
    # the ORM's per-object bookkeeping cost more CPU than the statements
    # (docs/perf-probes/2026-12-15-redesign.md, R3). The ids are made here, so
    # nothing is read back, and latency_ms is known before the write, so no
    # UPDATE follows it. A concurrent duplicate page still fails on
    # uq_recommendation_request_session_page and is replayed by the caller.
    now = utcnow()
    request = SimpleNamespace(
        id=uuid4_string(),
        session_id=session.id,
        page_index=page_index,
        requested_count=limit,
        returned_count=len(selected),
        candidate_count=len(ranked),
        latency_ms=max(0, round((time.perf_counter() - started) * 1000)),
        fallback_reason=None if ranked else "no_eligible_candidates",
        diagnostics={
            "has_more": has_more,
            "source_counts": dict(Counter(candidate.primary_source for candidate in selected)),
        },
        created_at=now,
    )
    db.execute(insert(RecommendationRequest.__table__), [vars(request)])
    base_position = page_index * limit
    rows = [
        _impression_row(candidate, request_id=request.id, session_id=session.id, position=base_position + offset, now=now)
        for offset, candidate in enumerate(selected)
    ]
    if rows:
        db.execute(insert(RecommendationImpression.__table__), [vars(row) for row in rows])
    db.commit()
    return _page_from_request(session, request, rows, restarted=restarted, has_more=has_more)


def dismiss_recommendation(
    db: Session,
    *,
    actor: ActorIdentity,
    action: str,
    post: Post,
) -> RecommendationDismissal:
    if action not in {"not_interested", "hide_creator"}:
        raise ValueError("Unsupported recommendation feedback action.")
    target_type = "post" if action == "not_interested" else "creator"
    now = utcnow()
    if target_type == "post":
        row = get_or_create(
            db,
            RecommendationDismissal,
            RecommendationDismissal.actor_key == actor.actor_key,
            RecommendationDismissal.target_type == "post",
            RecommendationDismissal.post_id == post.id,
            actor_key=actor.actor_key,
            user_id=actor.user_id,
            anonymous_id=actor.anonymous_id,
            target_type="post",
            post_id=post.id,
            reason=action,
        )
    else:
        row = get_or_create(
            db,
            RecommendationDismissal,
            RecommendationDismissal.actor_key == actor.actor_key,
            RecommendationDismissal.target_type == "creator",
            RecommendationDismissal.creator_id == post.owner_id,
            actor_key=actor.actor_key,
            user_id=actor.user_id,
            anonymous_id=actor.anonymous_id,
            target_type="creator",
            creator_id=post.owner_id,
            reason=action,
        )
    row.reason = action
    row.created_at = now
    row.expires_at = now + timedelta(days=90) if target_type == "post" else None
    return row


def dismiss_creator_recommendation(
    db: Session,
    *,
    actor: ActorIdentity,
    creator_id: str,
    reason: str = "dismiss_creator",
) -> RecommendationDismissal:
    row = get_or_create(
        db,
        RecommendationDismissal,
        RecommendationDismissal.actor_key == actor.actor_key,
        RecommendationDismissal.target_type == "creator",
        RecommendationDismissal.creator_id == creator_id,
        actor_key=actor.actor_key,
        user_id=actor.user_id,
        anonymous_id=actor.anonymous_id,
        target_type="creator",
        creator_id=creator_id,
        reason=reason,
    )
    now = utcnow()
    row.reason = reason
    row.created_at = now
    row.expires_at = None if reason == "hide_creator" else now + timedelta(days=90)
    return row


def get_creator_page(
    db: Session,
    *,
    actor: ActorIdentity,
    cursor: str | None = None,
    limit: int = 8,
) -> tuple[RecommendationPage, list[dict]]:
    limit = max(1, min(int(limit), 20))
    filters = {"limit": limit}
    session, page_index, restarted = _resolve_session(
        db,
        actor=actor,
        surface="creator_follow",
        seed_post_id=None,
        filters=filters,
        algorithm_version=CREATOR_ALGORITHM_VERSION,
        cursor=cursor,
    )
    # See get_reel_page: persist session setup so a materialization race can
    # roll back to it and replay the winner's rows.
    db.commit()
    existing = db.query(RecommendationRequest).filter(
        RecommendationRequest.session_id == session.id,
        RecommendationRequest.page_index == page_index,
    ).first()
    if existing:
        return _replay_creator_page(db, actor=actor, session=session, page_index=page_index, restarted=restarted)
    try:
        return _materialize_creator_page(
            db, actor=actor, session=session, page_index=page_index,
            restarted=restarted, limit=limit,
        )
    except IntegrityError:
        db.rollback()
        existing = None
        for _ in range(5):
            existing = db.query(RecommendationRequest).filter(
                RecommendationRequest.session_id == session.id,
                RecommendationRequest.page_index == page_index,
            ).first()
            if existing is not None:
                break
            time.sleep(0.02)
        if existing is None:
            raise
        return _replay_creator_page(db, actor=actor, session=session, page_index=page_index, restarted=restarted)


def _replay_creator_page(
    db: Session,
    *,
    actor: ActorIdentity,
    session: RecommendationSession,
    page_index: int,
    restarted: bool,
) -> tuple[RecommendationPage, list[dict]]:
    followed = set()
    if actor.user_id:
        followed = {
            row[0]
            for row in db.query(Follow.followee_id).filter(Follow.follower_id == actor.user_id).all()
        }
    hidden = blocked_user_ids(db, actor.user_id)
    _, dismissed = _active_dismissals(db, actor.actor_key)
    hard_excluded = hidden | dismissed | followed
    if actor.user_id:
        hard_excluded.add(actor.user_id)

    existing = db.query(RecommendationRequest).filter(
        RecommendationRequest.session_id == session.id,
        RecommendationRequest.page_index == page_index,
    ).first()
    if existing is None:
        raise RecommendationCursorError("Recommendation page no longer exists.")
    rows = db.query(RecommendationImpression).filter(
        RecommendationImpression.request_id == existing.id,
        RecommendationImpression.creator_id.is_not(None),
    ).order_by(RecommendationImpression.position).all()
    eligible_ids = {row.creator_id for row in rows if row.creator_id not in hard_excluded}
    users = {
        user.id: user
        for user in db.query(User).filter(
            User.id.in_(eligible_ids) if eligible_ids else False,
            User.status == "active",
        ).all()
    }
    valid_rows = [row for row in rows if row.creator_id in users]
    db.commit()
    page = _page_from_request(
        session, existing, valid_rows, restarted=restarted,
        has_more=bool((existing.diagnostics or {}).get("has_more")),
    )
    return page, [public_user(users[row.creator_id], actor.user_id, False) for row in valid_rows]


def _materialize_creator_page(
    db: Session,
    *,
    actor: ActorIdentity,
    session: RecommendationSession,
    page_index: int,
    restarted: bool,
    limit: int,
) -> tuple[RecommendationPage, list[dict]]:
    followed = set()
    if actor.user_id:
        followed = {
            row[0]
            for row in db.query(Follow.followee_id).filter(Follow.follower_id == actor.user_id).all()
        }
    hidden = blocked_user_ids(db, actor.user_id)
    _, dismissed = _active_dismissals(db, actor.actor_key)
    hard_excluded = hidden | dismissed | followed
    if actor.user_id:
        hard_excluded.add(actor.user_id)

    served = {
        row[0]
        for row in db.query(RecommendationImpression.creator_id).filter(
            RecommendationImpression.session_id == session.id,
            RecommendationImpression.creator_id.is_not(None),
        ).all()
    }
    excluded = hard_excluded | served
    users = db.query(User).filter(User.status == "active")
    if excluded:
        users = users.filter(~User.id.in_(excluded))
    users = users.limit(MAX_CATALOG_SIZE).all()
    user_ids = {user.id for user in users}

    eligible_post_rows = (
        db.query(Post)
        .options(selectinload(Post.tags))
        .filter(
            Post.owner_id.in_(user_ids) if user_ids else False,
            Post.status == "published",
            Post.deleted_at.is_(None),
            Post.visibility == "public",
        )
        .all()
    )
    posts_by_creator: dict[str, list[Post]] = defaultdict(list)
    for post in eligible_post_rows:
        posts_by_creator[post.owner_id].append(post)
    users = [user for user in users if posts_by_creator.get(user.id)]
    user_ids = {user.id for user in users}
    now = utcnow()
    affinities = {
        row.creator_id: decayed_affinity(float(row.score or 0.0), row.last_event_at, now)
        for row in db.query(ActorCreatorAffinity).filter(
            ActorCreatorAffinity.actor_key == actor.actor_key,
            ActorCreatorAffinity.creator_id.in_(user_ids) if user_ids else False,
        ).all()
    }
    tag_scores = {
        row.tag_id: decayed_affinity(float(row.score or 0.0), row.last_event_at, now)
        for row in db.query(ActorTagAffinity).filter(
            ActorTagAffinity.actor_key == actor.actor_key,
            ActorTagAffinity.score > 0,
        ).all()
    }
    two_hop = Counter()
    if followed:
        for (creator_id,) in db.query(Follow.followee_id).filter(
            Follow.follower_id.in_(followed),
            Follow.followee_id.in_(user_ids) if user_ids else False,
        ).all():
            two_hop[creator_id] += 1

    scored = []
    for user in users:
        creator_posts = posts_by_creator[user.id]
        newest = max(aware(post.created_at) for post in creator_posts)
        age_days = max(0.0, (now - newest).total_seconds() / 86400.0)
        tag_overlap = sum(
            max(0.0, tag_scores.get(link.tag_id, 0.0))
            for post in creator_posts[:20]
            for link in post.tags
        )
        affinity = affinities.get(user.id, 0.0)
        social = math.log1p(two_hop.get(user.id, 0))
        popularity = math.tanh(math.log1p(max(0, user.follower_count) + len(creator_posts)) / 6.0)
        freshness = math.exp(-age_days / 45.0)
        score = 1.8 * math.tanh(max(0.0, affinity) / 8.0) + 0.8 * math.tanh(tag_overlap / 8.0) + 0.7 * social + 0.5 * popularity + 0.4 * freshness
        if affinity > 0:
            source, reason = "creator_affinity", "creator_you_watch"
        elif social > 0:
            source, reason = "social_expansion", "followed_by_people_you_follow"
        elif tag_overlap > 0:
            source, reason = "tag_affinity", "topics_you_watch"
        else:
            source, reason = "popular_active", "popular_creator"
        scored.append((score, newest, user, source, reason, tag_overlap, social))
    scored.sort(key=lambda row: (-row[0], -row[1].timestamp(), row[2].id))
    selected = scored[:limit]
    has_more = len(scored) > len(selected)
    request = RecommendationRequest(
        session_id=session.id,
        page_index=page_index,
        requested_count=limit,
        returned_count=len(selected),
        candidate_count=len(scored),
        diagnostics={"has_more": has_more},
        fallback_reason=None if scored else "no_eligible_creators",
    )
    db.add(request)
    db.flush()
    rows = []
    serialized = []
    for offset, (score, _newest, user, source, reason, tag_overlap, social) in enumerate(selected):
        row = RecommendationImpression(
            request_id=request.id,
            session_id=session.id,
            creator_id=user.id,
            position=page_index * limit + offset,
            primary_source=source,
            source_rank=offset + 1,
            retrieval_score=score,
            final_score=score,
            reason_key=reason,
            provenance={
                "features": {
                    "creator_affinity": round(affinities.get(user.id, 0.0), 6),
                    "tag_overlap": round(tag_overlap, 6),
                    "two_hop": round(social, 6),
                }
            },
        )
        db.add(row)
        rows.append(row)
        serialized.append(public_user(user, actor.user_id, False))
    db.flush()
    db.commit()
    return _page_from_request(session, request, rows, restarted=restarted, has_more=has_more), serialized
