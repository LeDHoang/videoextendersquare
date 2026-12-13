"""Short caches for crawler pages and sitemaps, dropped by any commit that changes what they show.

A crawler fetching the same page twice within SEO_CACHE_TTL costs one DB read.
A takedown (delete, removal, suspension, visibility change) commits a change to
one of _WATCHED_MODELS, which drops both caches at once in this process.
"""

from __future__ import annotations

import time
from typing import Callable, TypeVar

from sqlalchemy import event, inspect
from sqlalchemy.orm import Session

from server.social.models import Post, PostSlide, PostTag, ReelPack, ReelPackItem, ReelPackTag, Tag, User

SEO_CACHE_TTL = 60.0
MAX_PAGE_ENTRIES = 10_000
SITEMAP_CACHE_TTL = 3600.0

_WATCHED_MODELS = (Post, PostSlide, User, Tag, PostTag, ReelPack, ReelPackItem, ReelPackTag)
# Counters and activity stamps written on every view; a page may show them a minute old.
QUIET_COLUMNS = frozenset({
    "view_count", "legacy_view_count", "like_count", "comment_count", "save_count",
    "follower_count", "following_count", "post_count", "last_seen_at", "dwell_ms",
})

T = TypeVar("T")
# New stores on clear, never emptied ones: a build that started before a clear
# finishes into the store it holds, which nobody reads any more.
_stores: dict[str, dict] = {"pages": {}, "sitemaps": {}}


def clear_cache() -> None:
    _stores.update({"pages": {}, "sitemaps": {}})


def _cached(kind: str, ttl: float, key: str, build: Callable[[], T]) -> T:
    store = _stores[kind]
    hit = store.get(key)
    now = time.monotonic()
    if hit is not None and hit[0] > now:
        return hit[1]
    value = build()
    store[key] = (now + ttl, value)
    return value


def cached_page(key: str, build: Callable[[], T]) -> T:
    """A crawler page; 404s are cheap and their paths come from anyone, so they are never stored."""
    store = _stores["pages"]
    hit = store.get(key)
    now = time.monotonic()
    if hit is not None and hit[0] > now:
        return hit[1]
    value = build()
    if getattr(value, "status", 200) != 404:
        if len(store) >= MAX_PAGE_ENTRIES:
            _stores["pages"] = store = {}
        store[key] = (now + SEO_CACHE_TTL, value)
    return value


def cached_sitemap(key: str, build: Callable[[], T]) -> T:
    return _cached("sitemaps", SITEMAP_CACHE_TTL, key, build)


def _changes_pages(session: Session) -> bool:
    for row in (*session.new, *session.deleted):
        if isinstance(row, _WATCHED_MODELS):
            return True
    for row in session.dirty:
        if isinstance(row, _WATCHED_MODELS):
            changed = {attr.key for attr in inspect(row).attrs if attr.history.has_changes()}
            if changed - QUIET_COLUMNS:
                return True
    return False


@event.listens_for(Session, "before_flush")
def _note_page_write(session, flush_context, instances) -> None:
    if _changes_pages(session):
        session.info["seo_pages_changed"] = True


@event.listens_for(Session, "after_commit")
def _drop_pages_after_commit(session) -> None:
    if session.info.pop("seo_pages_changed", False):
        clear_cache()


@event.listens_for(Session, "after_rollback")
def _forget_rolled_back_write(session) -> None:
    session.info.pop("seo_pages_changed", None)
