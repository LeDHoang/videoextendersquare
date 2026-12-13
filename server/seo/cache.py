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
# Columns whose change can take an item off the site; only these (or a delete) drop the
# sitemaps at once. Other edits and new items reach the sitemaps within SITEMAP_CACHE_TTL.
TAKEDOWN_COLUMNS = frozenset({"status", "visibility", "deleted_at", "blocked_at"})
QUIET_COLUMNS = frozenset({
    "view_count", "legacy_view_count", "like_count", "comment_count", "save_count",
    "follower_count", "following_count", "post_count", "last_seen_at", "dwell_ms",
})

T = TypeVar("T")
# New stores on clear, never emptied ones: a build that started before a clear
# finishes into the store it holds, which nobody reads any more.
_stores: dict[str, dict] = {"pages": {}, "sitemaps": {}}


def clear_cache(sitemaps: bool = True) -> None:
    _stores["pages"] = {}
    if sitemaps:
        _stores["sitemaps"] = {}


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


def _changes(session: Session) -> tuple[bool, bool]:
    """(pages changed, sitemaps changed) by the rows this flush writes."""
    pages = sitemaps = False
    for row in session.deleted:
        if isinstance(row, _WATCHED_MODELS):
            return True, True
    for row in session.new:
        if isinstance(row, _WATCHED_MODELS):
            pages = True
    for row in session.dirty:
        if isinstance(row, _WATCHED_MODELS):
            changed = {attr.key for attr in inspect(row).attrs if attr.history.has_changes()}
            pages = pages or bool(changed - QUIET_COLUMNS)
            sitemaps = sitemaps or bool(changed & TAKEDOWN_COLUMNS)
    return pages, sitemaps


def _mark(session, pages: bool, sitemaps: bool) -> None:
    if pages:
        session.info["seo_pages_changed"] = True
    if sitemaps:
        session.info["seo_sitemaps_changed"] = True


@event.listens_for(Session, "before_flush")
def _note_page_write(session, flush_context, instances) -> None:
    _mark(session, *_changes(session))


@event.listens_for(Session, "do_orm_execute")
def _note_bulk_write(state) -> None:
    # query(...).update() / .delete() skip the flush; treat them as takedowns (erase_account uses them).
    if (state.is_update or state.is_delete) and state.bind_mapper is not None:
        if issubclass(state.bind_mapper.class_, _WATCHED_MODELS):
            _mark(state.session, True, True)


@event.listens_for(Session, "after_commit")
def _drop_pages_after_commit(session) -> None:
    sitemaps = session.info.pop("seo_sitemaps_changed", False)
    if session.info.pop("seo_pages_changed", False) or sitemaps:
        clear_cache(sitemaps=sitemaps)


@event.listens_for(Session, "after_rollback")
def _forget_rolled_back_write(session) -> None:
    session.info.pop("seo_pages_changed", None)
    session.info.pop("seo_sitemaps_changed", None)
