"""Shared social-domain queries and serialization helpers."""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import math
import re
import stat
import time
import uuid
from contextlib import nullcontext
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy import and_, event, func, inspect, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Bundle, Session, joinedload, selectinload

from server import metrics
from server.media_store import public_url
from .auth import avatar_url, public_user
from .counts import stepped
from .models import (
    Comment,
    CommentLike,
    EngagementEvent,
    Follow,
    Post,
    PostLike,
    PostSave,
    PostSlide,
    PostTag,
    Tag,
    User,
    utcnow,
)


logger = logging.getLogger(__name__)

# Image posts hold this long in the player unless the post sets dwell_ms.
IMAGE_POST_DWELL_MS = 15_000
# A multi-image post carries at most this many images (cover included).
MAX_POST_IMAGES = 10
# Who can see a post: everyone, or only its owner.
POST_VISIBILITIES = ("public", "private")
POST_PROJECTIONS = ("flat", "equirect180", "equirect360")


def normalize_media_path(value: str) -> str:
    return str(value or "").strip().replace(chr(92), "/")


def tag_slug(value: str) -> str:
    cleaned = str(value or "").casefold().lstrip("#")
    return re.sub(r"[^\w]+|_+", "-", cleaned, flags=re.UNICODE).strip("-")[:60]


def username_from_label(label: str) -> str:
    value = re.sub(r"[^a-z0-9_]+", "_", str(label or "").strip().casefold()).strip("_")
    if len(value) < 3:
        value = f"demo_{value or 'user'}"
    return value[:30]


def unique_demo_username(db: Session, label: str) -> str:
    base = username_from_label(label)
    candidate = base
    index = 2
    while db.query(User.id).filter(User.username_norm == candidate).first():
        suffix = f"_{index}"
        candidate = base[: 30 - len(suffix)] + suffix
        index += 1
    return candidate


def ensure_demo_user(db: Session, label: str, avatar_color: str = "#FF3B1F") -> User:
    display_name = str(label or "ECHO Archive").strip()[:60] or "ECHO Archive"
    preferred = username_from_label(display_name)
    existing = db.query(User).filter(User.username_norm == preferred).first()
    if existing and existing.account_type in {"demo", "system"}:
        return existing
    username = unique_demo_username(db, display_name)
    user = User(
        id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"echo-demo-user:{username}")),
        username=username,
        username_norm=username,
        display_name=display_name,
        avatar_color=(avatar_color or "#FF3B1F")[:16],
        account_type="system" if username == "echo_archive" else "demo",
        status="active",
    )
    db.add(user)
    db.flush()
    return user


def sync_post_tags(db: Session, post: Post, values: list[str]) -> None:
    normalized: list[tuple[str, str]] = []
    seen: set[str] = set()
    for raw in values[:5]:
        slug = tag_slug(raw)
        if not slug or slug in seen:
            continue
        seen.add(slug)
        normalized.append((slug, str(raw).strip().lstrip("#").casefold()[:60] or slug))

    post.tags.clear()
    db.flush()
    for slug, name in normalized:
        tag = db.query(Tag).filter(Tag.slug == slug).first()
        if not tag:
            tag = Tag(slug=slug, name=name)
            db.add(tag)
            db.flush()
        elif tag.blocked_at is not None:
            continue
        post.tags.append(PostTag(tag_id=tag.id))


def parse_datetime(value, fallback: datetime | None = None) -> datetime:
    if isinstance(value, datetime):
        return value
    if value:
        try:
            parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed
        except (TypeError, ValueError):
            pass
    return fallback or utcnow()


def get_post_by_reference(
    db: Session,
    *,
    post_id: str | None = None,
    media_path: str | None = None,
    include_deleted: bool = False,
) -> Post | None:
    query = db.query(Post).options(joinedload(Post.owner), selectinload(Post.tags).selectinload(PostTag.tag))
    if post_id:
        query = query.filter(Post.id == post_id)
    elif media_path:
        query = query.filter(Post.media_path == normalize_media_path(media_path))
    else:
        return None
    if not include_deleted:
        query = query.filter(Post.deleted_at.is_(None), Post.status == "published")
    return query.first()


def post_tags(post: Post) -> list[str]:
    return [link.tag.name for link in post.tags if link.tag and link.tag.blocked_at is None]


def serialize_creator(user: User, viewer_id: str | None, following_ids: set[str] | None = None) -> dict:
    following = bool(following_ids and user.id in following_ids)
    return public_user(user, viewer_id=viewer_id, is_following=following)


# Comments in one page, by default and at most. The player feed embeds a first page.
COMMENTS_PAGE = 30
COMMENTS_PAGE_MAX = 100


def comments_cursor(comment: dict) -> str:
    """The GET /api/posts/{id}/comments cursor for the comments after this serialized one."""
    payload = json.dumps({"created_at": comment["created_at"], "id": comment["id"]}, separators=(",", ":"))
    return base64.urlsafe_b64encode(payload.encode("utf-8")).decode("ascii").rstrip("=")


def visible_comments(query, hidden_ids: set[str]):
    """*query* over Comment, narrowed to what a viewer with these blocked_user_ids may see.

    The comments list and every comment number use it, so they agree. A reply is one comment
    like any other, whatever became of the one it answers.
    """
    query = query.join(User, User.id == Comment.author_id).join(Post, Post.id == Comment.post_id).filter(
        Comment.deleted_at.is_(None), User.status == "active", Post.comments_enabled.is_(True),
    )
    return query.filter(Comment.author_id.notin_(hidden_ids)) if hidden_ids else query


def comment_counts(db: Session, post_ids: list[str], hidden_ids: set[str]) -> dict[str, int]:
    """Visible comments by post id, in one query. A post with none is left out."""
    if not post_ids:
        return {}
    return dict(
        visible_comments(db.query(Comment.post_id, func.count(Comment.id)), hidden_ids)
        .filter(Comment.post_id.in_(post_ids))
        .group_by(Comment.post_id)
        .all()
    )


def serialize_comment(
    comment: Comment,
    viewer_id: str | None = None,
    liked_ids: set[str] | None = None,
) -> dict:
    post = getattr(comment, "post", None)
    return _comment_fields(
        comment, comment.author, post.media_path if post else None, viewer_id, liked_ids, post.owner_id if post else None,
    )


def can_delete_comment(viewer_id: str | None, author_id: str, post_owner_id: str | None) -> bool:
    """A comment's author may delete it, and so may the creator of the post it is on."""
    return viewer_id is not None and viewer_id in (author_id, post_owner_id)


def _comment_fields(
    comment,
    author,
    video_path: str | None,
    viewer_id: str | None = None,
    liked_ids: set[str] | None = None,
    post_owner_id: str | None = None,
) -> dict:
    """serialize_comment for any objects with the comment's and author's columns as attributes."""
    timestamp = None if comment.timestamp_ms is None else round(comment.timestamp_ms / 1000, 2)
    return {
        "id": comment.id,
        "post_id": comment.post_id,
        "parent_id": comment.parent_id,
        "video_path": video_path,
        "timestamp": timestamp,
        "author_id": author.id,
        "author_name": author.username,
        "author_display_name": author.display_name,
        "author_avatar": (author.display_name or author.username or "?")[:1].upper(),
        "author_avatar_url": avatar_url(author),
        "avatar_color": author.avatar_color,
        "text": comment.text,
        "likes": comment.like_count,
        "liked_by_me": bool(liked_ids and comment.id in liked_ids),
        "can_delete": can_delete_comment(viewer_id, comment.author_id, post_owner_id),
        "created_at": comment.created_at.isoformat() if comment.created_at else None,
    }


def _session_scope(db: Session | None):
    """The caller's session when given, else a short-lived one of our own.

    Routes pass their request ``db`` so one request holds at most one pooled
    connection; a helper that opens a second session while the request
    session holds the first is a hold-and-wait that deadlocks a busy pool.
    """
    if db is not None:
        return nullcontext(db)
    from .database import SessionLocal

    return SessionLocal()


# Viewer-independent reel records by media path (None: no published post),
# one store with comments and one without. Building them is most of the cost
# of every reel list route, so they are kept for _REEL_RECORDS_TTL and dropped
# as soon as a commit changes something they show.
_REEL_RECORDS_TTL = 10.0
_reel_records_cache: dict = {"at": 0.0, True: {}, False: {}}
_REEL_RECORD_MODELS = (Post, Comment, User, Tag, PostTag, PostSlide)
# Written on every view or request. They never drop the cache, so a view count
# can be up to _REEL_RECORDS_TTL old.
_REEL_RECORD_QUIET_COLUMNS = {"view_count", "last_seen_at"}


def invalidate_reel_records() -> None:
    # New stores, not cleared ones: a lookup that started before this call
    # finishes into the store it holds, which nobody reads any more.
    _reel_records_cache.update({"at": time.monotonic(), True: {}, False: {}})


def _changes_reel_records(session: Session) -> bool:
    for row in (*session.new, *session.deleted):
        if isinstance(row, _REEL_RECORD_MODELS):
            return True
    for row in session.dirty:
        if isinstance(row, _REEL_RECORD_MODELS):
            changed = {attr.key for attr in inspect(row).attrs if attr.history.has_changes()}
            if changed - _REEL_RECORD_QUIET_COLUMNS:
                return True
    return False


@event.listens_for(Session, "before_flush")
def _note_reel_record_write(session, flush_context, instances) -> None:
    if _changes_reel_records(session):
        session.info["reel_records_changed"] = True
        # Now too, so this session reads its own write back before it commits.
        invalidate_reel_records()


@event.listens_for(Session, "after_commit")
@event.listens_for(Session, "after_rollback")
def _drop_reel_records_after_write(session) -> None:
    if session.info.pop("reel_records_changed", False):
        invalidate_reel_records()


def reel_records(
    paths: list[str],
    viewer_id: str | None = None,
    include_comments: bool = True,
    db: Session | None = None,
) -> dict[str, dict]:
    """Published posts of ``paths`` as player records, keyed by media path.

    Without a viewer the records are the cached ones themselves: read them,
    never change them.
    """
    if not paths:
        return {}
    normalized = [normalize_media_path(path) for path in paths]
    with _session_scope(db) as db:
        records = _anonymous_reel_records(db, normalized, include_comments)
        if not viewer_id:
            return records
        return _reel_records_for_viewer(db, records, viewer_id, include_comments)


def reel_records_version(include_comments: bool = True) -> dict:
    """The current store of cached records. A different object means the records may have changed."""
    if time.monotonic() - _reel_records_cache["at"] > _REEL_RECORDS_TTL:
        invalidate_reel_records()
    return _reel_records_cache[include_comments]


def _anonymous_reel_records(db: Session, normalized: list[str], include_comments: bool) -> dict[str, dict]:
    store = reel_records_version(include_comments)
    missing = [path for path in dict.fromkeys(normalized) if path not in store]
    if missing:
        loaded = _load_reel_records(db, missing, include_comments)
        for path in missing:
            store[path] = loaded.get(path)
    return {path: store[path] for path in normalized if store[path] is not None}


# The columns the records show, loaded as plain rows: hydrating entities cost
# more than the queries themselves, and the entities carried every user column.
_RECORD_POST = Bundle(
    "post",
    Post.id,
    Post.media_path,
    Post.media_type,
    Post.title,
    Post.caption,
    Post.location,
    Post.source,
    Post.created_at,
    Post.like_count,
    Post.view_count,
    Post.comments_enabled,
    Post.save_count,
    Post.duration_ms,
    Post.width,
    Post.height,
    Post.dwell_ms,
    Post.stereo_layout,
    Post.stereo_half,
    Post.geometry,
    Post.projection,
    Post.media_files,
)
# What public_user and avatar_url read.
_RECORD_CREATOR = Bundle(
    "owner",
    User.id,
    User.username,
    User.display_name,
    User.bio,
    User.website,
    User.avatar_path,
    User.avatar_color,
    User.account_type,
    User.post_count,
    User.follower_count,
    User.following_count,
    User.created_at,
)
_RECORD_COMMENT = Bundle(
    "comment",
    Comment.id,
    Comment.post_id,
    Comment.author_id,
    Comment.parent_id,
    Comment.text,
    Comment.timestamp_ms,
    Comment.like_count,
    Comment.created_at,
)


def _load_reel_records(db: Session, normalized: list[str], include_comments: bool) -> dict[str, dict]:
    rows = (
        db.query(_RECORD_POST, _RECORD_CREATOR)
        .join(User, User.id == Post.owner_id)
        .filter(
            Post.media_path.in_(normalized),
            Post.status == "published",
            Post.deleted_at.is_(None),
            User.status == "active",
        )
        .all()
    )
    post_ids = [row.post.id for row in rows]
    media_paths = {row.post.id: row.post.media_path for row in rows}
    tags_by_post: dict[str, list[str]] = {}
    slides_by_post: dict[str, list] = {}
    comments_by_post: dict[str, list[dict]] = {}
    if post_ids:
        # The statement selectinload sent, so each post's tags keep the order the database returns.
        links = (
            db.query(PostTag.post_id, PostTag.tag_id, PostTag.created_at)
            .filter(PostTag.post_id.in_(post_ids))
            .all()
        )
        names: dict[str, str] = {}
        if links:
            tag_ids = list(dict.fromkeys(link.tag_id for link in links))
            names = dict(db.query(Tag.id, Tag.name).filter(Tag.id.in_(tag_ids), Tag.blocked_at.is_(None)).all())
        for link in links:
            if link.tag_id in names:
                tags_by_post.setdefault(link.post_id, []).append(names[link.tag_id])
        slides = (
            db.query(PostSlide.post_id, PostSlide.media_path, PostSlide.width, PostSlide.height)
            .filter(PostSlide.post_id.in_(post_ids))
            .order_by(PostSlide.position)
            .all()
        )
        for slide in slides:
            slides_by_post.setdefault(slide.post_id, []).append(slide)
    if include_comments and post_ids:
        comments = (
            visible_comments(db.query(_RECORD_COMMENT, _RECORD_CREATOR), set())
            .filter(Comment.post_id.in_(post_ids))
            .order_by(Comment.created_at.asc(), Comment.id.asc())
            .all()
        )
        for comment, author in comments:
            comments_by_post.setdefault(comment.post_id, []).append(
                _comment_fields(comment, author, media_paths[comment.post_id])
            )

    records: dict[str, dict] = {}
    for post, owner in rows:
        records[post.media_path] = {
            "post_id": post.id,
            "title": post.title,
            "caption": post.caption,
            "tags": tags_by_post.get(post.id, []),
            "location": post.location or {},
            "source": post.source,
            "created_at": post.created_at.isoformat() if post.created_at else "",
            "likes": post.like_count,
            "views": post.view_count,
            "comments_enabled": post.comments_enabled,
            "saves": post.save_count,
            "duration_ms": post.duration_ms,
            "width": post.width,
            "height": post.height,
            "aspect": post_aspect(post.width, post.height, post.stereo_layout, post.projection, post.stereo_half),
            "stereo_layout": post.stereo_layout or "mono",
            "stereo_half": post.stereo_half,
            "geometry": post.geometry,
            "projection": post.projection or "flat",
            "media_files": post.media_files,
            **post_image_fields(post, slides_by_post.get(post.id, [])),
            "author_name": owner.username,
            "author_avatar": (owner.display_name or owner.username or "?")[:1].upper(),
            "author_avatar_url": avatar_url(owner),
            "creator": serialize_creator(owner, None),
            "viewer_state": {
                "liked": False,
                "saved": False,
                "following_creator": False,
                "can_edit": False,
            },
            "liked_by_me": False,
            "saved_by_me": False,
            "comments": comments_by_post.get(post.id, []),
        }
    return records


def _reel_records_for_viewer(
    db: Session,
    anonymous: dict[str, dict],
    viewer_id: str,
    include_comments: bool,
) -> dict[str, dict]:
    """Copies of the anonymous records with this viewer's state, minus what the viewer's blocks hide."""
    from .safety import blocked_user_ids

    hidden_ids = blocked_user_ids(db, viewer_id)
    shown = {
        path: record for path, record in anonymous.items() if record["creator"]["id"] not in hidden_ids
    }
    post_ids = [record["post_id"] for record in shown.values()]
    liked_posts: set[str] = set()
    saved_posts: set[str] = set()
    following_ids: set[str] = set()
    liked_comments: set[str] = set()
    if post_ids:
        liked_posts = {
            row[0]
            for row in db.query(PostLike.post_id)
            .filter(PostLike.user_id == viewer_id, PostLike.post_id.in_(post_ids))
            .all()
        }
        saved_posts = {
            row[0]
            for row in db.query(PostSave.post_id)
            .filter(PostSave.user_id == viewer_id, PostSave.post_id.in_(post_ids))
            .all()
        }
        owner_ids = {record["creator"]["id"] for record in shown.values()}
        following_ids = {
            row[0]
            for row in db.query(Follow.followee_id)
            .filter(Follow.follower_id == viewer_id, Follow.followee_id.in_(owner_ids))
            .all()
        }
    comments_by_path = {
        path: [comment for comment in record["comments"] if comment["author_id"] not in hidden_ids]
        for path, record in shown.items()
    }
    comment_ids = [comment["id"] for comments in comments_by_path.values() for comment in comments]
    if include_comments and comment_ids:
        liked_comments = {
            row[0]
            for row in db.query(CommentLike.comment_id)
            .filter(CommentLike.user_id == viewer_id, CommentLike.comment_id.in_(comment_ids))
            .all()
        }

    records: dict[str, dict] = {}
    for path, record in shown.items():
        owner_id = record["creator"]["id"]
        liked = record["post_id"] in liked_posts
        saved = record["post_id"] in saved_posts
        following = owner_id in following_ids
        records[path] = {
            **record,
            "creator": {**record["creator"], "is_me": viewer_id == owner_id, "is_following": following},
            "viewer_state": {
                "liked": liked,
                "saved": saved,
                "following_creator": following,
                "can_edit": viewer_id == owner_id,
            },
            "liked_by_me": liked,
            "saved_by_me": saved,
            "comments": [
                {
                    **comment,
                    "liked_by_me": comment["id"] in liked_comments,
                    "can_delete": can_delete_comment(viewer_id, comment["author_id"], owner_id),
                }
                for comment in comments_by_path[path]
            ],
        }
    return records


def metadata_for_paths(paths: list[str], db: Session | None = None) -> dict[str, dict]:
    records = reel_records(paths, include_comments=False, db=db)
    return {
        path: {
            "post_id": row["post_id"],
            "title": row["title"],
            "caption": row["caption"],
            "tags": row["tags"],
            "location": row["location"],
            "author_name": row["author_name"],
            "source": row["source"],
            "created_at": row["created_at"],
            "likes": row["likes"],
            "views": row["views"],
            "liked_by_me": False,
        }
        for path, row in records.items()
    }


def post_media_files(posts) -> list[Path]:
    """Every local file (originals and generated siblings) of *posts*.

    The paths exist or not: a dropped copy lives on in R2 only.
    """
    from server import media as media_service

    files: list[Path] = []
    for post in posts:
        for rel in [post.media_path, *(slide.media_path for slide in post.slides)]:
            if rel:
                files.extend(media_service.derived_files(Path("output") / rel))
    return files


def _output_url(path: Path) -> str | None:
    try:
        return public_url(path.resolve().relative_to(Path('output').resolve()).as_posix())
    except (OSError, ValueError):
        return None


def stereo_half_for(half: bool | None, layout: str | None, projection: str | None) -> bool | None:
    """The half / full call a post keeps: only a flat SBS / TB post has one."""
    return half if layout in ("sbs", "tb") and (projection or "flat") == "flat" else None


def post_aspect(
    width, height, layout: str | None = "mono", projection: str | None = "flat", half: bool | None = None
) -> float:
    """Shown width/height of one eye of a post's first slide; 1 when dims are unknown.

    The single aspect every surface reads (docs/multi-format.md): grids,
    the 2D player and the VR screen size themselves from it. It is
    eye_aspect: a half-width flat SBS/TB keeps its frame's aspect, a stereo
    360° eye is 2:1 and a stereo 180° eye 1:1, matching the 2D left eye.
    """
    from pipeline.utils import eye_aspect

    return round(eye_aspect(width, height, layout or "mono", projection or "flat", half), 4)


def stereo_fields(media_path: str, layout: str | None, files: dict | None = None) -> dict:
    """Playback fields for a post's stereo layout (docs/stereo-3d-reels.md).

    Mono posts get {"stereo_layout": "mono", "stereo_url": None}. Stereo posts
    also get "url" pointing at the left-eye <stem>-mono rendition every 2D
    surface plays, "stereo_url" at the full stereo file (or its H.264 proxy)
    the VR player samples per eye, and "stereo_crop" when no rendition exists
    yet so 2D shows the raw file cropped to the left eye instead. *files* is
    the post's media record (posts.media_files); without it the disk is read.
    A mono post with a spatial version (<stem>-depth, colour | nearness grey)
    also gets "depth_url", which only the VR player loads; else it is None.
    """
    from server import media as media_service

    layout = layout if layout in media_service.STEREO_LAYOUTS else "mono"
    if layout == "mono":
        depth = media_service.depth_sibling_path(str(Path("output") / media_path))
        depth_url = _output_url(depth) if media_service.has_media_file(depth, files) else None
        return {"stereo_layout": "mono", "stereo_url": None, "stereo_crop": False, "depth_url": depth_url}
    source = Path("output") / media_path
    mono, stereo = media_service.stereo_paths(str(source), files)
    raw_url = public_url(media_path)
    mono_url = _output_url(mono) if mono else None
    return {
        "stereo_layout": layout,
        "url": mono_url or raw_url,
        "stereo_url": _output_url(stereo) or raw_url,
        "stereo_crop": mono_url is None,
        "depth_url": None,
    }


def _image_entry(
    media_path: str,
    width: int | None,
    height: int | None,
    layout: str = "mono",
    files: dict | None = None,
    projection: str | None = "flat",
    half: bool | None = None,
) -> dict:
    """One image of an image post as the player needs it.

    For stereo images "url"/"poster_url" are the left-eye rendition and its
    poster, and "stereo_url" is the full stereo still. "poster_url" is the
    WebP tile when one exists, "display_url" the 2D WebP and "vr_url" the VR
    WebP (media.IMAGE_RENDITIONS); each falls back to the next larger file
    that exists, ending at "url".
    """
    from server import media as media_service

    stereo = stereo_fields(media_path, layout, files)
    url = stereo.get("url") or public_url(media_path)
    poster_url = url
    renditions: dict[str, str] = {}
    try:
        source = Path("output") / media_path
        if stereo["stereo_layout"] != "mono" and not stereo["stereo_crop"]:
            source = media_service.mono_sibling_path(str(source))

        def sibling_url(sibling: Path) -> str | None:
            if files is not None:
                # The record only holds siblings that were fresh when recorded.
                return _output_url(sibling) if media_service.has_media_file(sibling, files) else None
            try:
                sibling_stat = sibling.stat()  # one stat; a missing sibling raises and keeps the fallback
                if stat.S_ISREG(sibling_stat.st_mode) and sibling_stat.st_size > 0 and sibling_stat.st_mtime >= source.stat().st_mtime:
                    return _output_url(sibling)
            except OSError:
                pass
            return None

        # A stereo still without its left eye yet has no 2D renditions.
        cropping = stereo["stereo_layout"] != "mono" and stereo["stereo_crop"]
        for name in () if cropping else media_service.IMAGE_RENDITIONS:
            found = sibling_url(media_service.image_rendition_path(str(source), name))
            if found:
                renditions[name] = found
        poster_url = renditions.get("tile") or sibling_url(Path(media_service.explore_poster_path(str(source)))) or poster_url
    except (OSError, ValueError):
        pass
    display_url = renditions.get("2d") or url
    return {
        "path": media_path,
        "url": url,
        "poster_url": poster_url,
        "display_url": display_url,
        "vr_url": renditions.get("vr") or display_url,
        "width": width,
        "height": height,
        "aspect": post_aspect(width, height, stereo["stereo_layout"], projection, half),
        "stereo_layout": stereo["stereo_layout"],
        "stereo_url": stereo["stereo_url"],
        "stereo_crop": stereo["stereo_crop"],
        "depth_url": stereo["depth_url"],
    }


def post_image_fields(post: Post, slides: list | None = None) -> dict:
    """Slideshow fields for an image post: every image in order and the dwell.

    Video posts get an empty image list so callers can branch on media_type.
    Every slide of a stereo post shares the post's stereo layout. *slides*
    stands in for post.slides when *post* is a plain row.
    """
    if post.media_type != "image":
        return {"images": [], "dwell_ms": None}
    layout = post.stereo_layout or "mono"
    files = post.media_files
    half = getattr(post, "stereo_half", None)
    images = [_image_entry(post.media_path, post.width, post.height, layout, files, post.projection, half)]
    slides = post.slides if slides is None else slides
    images.extend(
        _image_entry(slide.media_path, slide.width, slide.height, layout, files, post.projection, half) for slide in slides
    )
    return {"images": images, "dwell_ms": int(post.dwell_ms or IMAGE_POST_DWELL_MS)}


def slide_media_paths(db: Session | None = None) -> set[str]:
    """Media paths that are extra slides of some post (never their own tile)."""
    if db is not None:
        return {row[0] for row in db.query(PostSlide.media_path).all()}
    from .database import SessionLocal

    with SessionLocal() as session:
        return {row[0] for row in session.query(PostSlide.media_path).all()}


def published_media_paths(db: Session | None = None) -> set[str]:
    """Primary media paths of every post row (status filtering is per viewer)."""
    if db is not None:
        return {row[0] for row in db.query(Post.media_path).all()}
    from .database import SessionLocal

    with SessionLocal() as session:
        return {row[0] for row in session.query(Post.media_path).all()}


def post_media_items(db: Session | None = None) -> list[dict]:
    """Feed items (the scan_output_media shape) of every post row, newest first.

    Built from each post's media record, so nothing is read from disk. Rows
    without a record (posts.media_files NULL) are listed only while their
    original is on this disk, as the output/ scan did. A recorded item's
    mtime is the post's creation time.
    """
    from server import media as media_service

    if db is None:
        from .database import SessionLocal

        with SessionLocal() as session:
            return post_media_items(session)
    items = []
    columns = (Post.media_path, Post.media_type, Post.media_files, Post.created_at)
    for rel, media_type, files, created_at in db.query(*columns).all():
        path = Path("output") / rel
        if files is not None:
            if rel not in files:
                continue
            size = files[rel].get("bytes")
            created = created_at if created_at.tzinfo else created_at.replace(tzinfo=timezone.utc)
            mtime = created.timestamp()
        else:
            try:
                st = path.stat()
            except OSError:
                continue
            size, mtime = st.st_size, st.st_mtime
        items.append({
            "path": str(path.resolve()),
            "rel_path": rel,
            "filename": path.name,
            "folder": path.parent.as_posix() if path.parent != Path(".") else "root",
            "size_bytes": size,
            "size_human": media_service.human_bytes(size),
            "mtime": mtime,
            "media_type": media_type,
        })
    items.sort(key=lambda item: item["mtime"], reverse=True)
    return items


def _probe_size(media_path: str) -> tuple[int | None, int | None]:
    from server import media as media_service

    path = Path("output") / media_path
    try:
        if not path.is_file():
            return None, None
    except OSError:
        return None, None
    info = media_service.probe_media_info(str(path)) or {}
    return info.get("width"), info.get("height")


def sync_post_slides(db: Session, post: Post, slide_paths: list[str]) -> None:
    """Replace an image post's extra slides (images after the cover), in order.

    Raises ValueError for a video post with slides, too many images, a
    duplicate, or a file that already belongs to another post.
    """
    normalized = [normalize_media_path(path) for path in slide_paths]
    if normalized and post.media_type != "image":
        raise ValueError("Only image posts can have more than one media file.")
    if len(normalized) + 1 > MAX_POST_IMAGES:
        raise ValueError(f"An image post holds at most {MAX_POST_IMAGES} images.")
    if len(set(normalized)) != len(normalized) or post.media_path in normalized:
        raise ValueError("An image post cannot repeat the same image.")
    if normalized:
        taken_by_post = db.query(Post.id).filter(Post.media_path.in_(normalized)).first()
        taken_by_slide = (
            db.query(PostSlide.post_id)
            .filter(PostSlide.media_path.in_(normalized), PostSlide.post_id != post.id)
            .first()
        )
        if taken_by_post or taken_by_slide:
            raise ValueError("An image already belongs to another post.")
    post.slides.clear()
    db.flush()
    for position, media_path in enumerate(normalized, start=1):
        width, height = _probe_size(media_path)
        post.slides.append(PostSlide(position=position, media_path=media_path, width=width, height=height))
    db.flush()


def record_media_files(post: Post, *, reset: bool = False) -> None:
    """Record the post's local files (cover, slides, derived siblings) in post.media_files.

    Merges into the existing record, so a file whose local copy is gone (it
    lives on in R2) stays recorded. *reset* starts over for a new or
    replaced original, but only when that original is on disk.
    """
    from server import media as media_service

    found: dict[str, dict] = {}
    for rel in [post.media_path, *(slide.media_path for slide in post.slides)]:
        found.update(media_service.local_media_files(Path("output") / rel))
    if reset and post.media_path in found:
        post.media_files = found
    elif found:
        post.media_files = {**(post.media_files or {}), **found}


def rerecord_media_files(db: Session, media_paths) -> None:
    """Merge newly built siblings into the record of the posts whose cover is in *media_paths*.

    Locks and re-reads the rows (Postgres) so two builders of one post cannot
    drop each other's entries. The caller commits.
    """
    paths = sorted({normalize_media_path(path) for path in media_paths if path})
    if not paths:
        return
    for post in db.query(Post).filter(Post.media_path.in_(paths)).with_for_update().populate_existing().all():
        record_media_files(post)


def apply_media_info(post: Post) -> None:
    """Fill duration/size from the media file, keeping old values if the probe fails."""
    from server import media as media_service

    path = Path("output") / post.media_path
    try:
        if not path.is_file():
            return
    except OSError:
        return
    info = media_service.probe_media_info(str(path))
    if not info:
        return
    post.width = info["width"]
    post.height = info["height"]
    # Stills have no meaningful runtime (ffprobe reports a 40ms placeholder for some).
    post.duration_ms = info["duration_ms"] if post.media_type == "video" else None


# Files that could not be probed in this process, keyed by (post id, mtime, size),
# so a corrupt file is not re-probed on every housekeeping pass. A replaced file
# gets a new key and is tried again.
_media_probe_failed: set[tuple[str, int, int]] = set()


def backfill_media_info(session_factory=None, limit: int | None = 500) -> int:
    """Retroactively fill duration/size for posts whose media is now on disk.

    Looks for posts missing their size (or, for video, their runtime) whose file
    exists under ./output, probes them, and stores the result. Files that are
    not there are skipped without being remembered, so media that shows up later
    (a restored volume, a synced folder) is picked up on the next pass. Returns
    how many posts were updated. Safe to run repeatedly and from several workers.
    """
    if session_factory is None:
        from .database import SessionLocal as session_factory

    updated = 0
    with session_factory() as db:
        candidates = (
            db.query(Post.id, Post.media_path)
            .filter(or_(Post.width.is_(None), and_(Post.media_type == "video", Post.duration_ms.is_(None))))
            .order_by(Post.created_at.desc())
            .all()
        )
        pending = 0
        for post_id, media_path in candidates:
            if limit is not None and updated >= limit:
                break
            path = Path("output") / media_path
            try:
                stat = path.stat()
            except OSError:
                continue
            key = (post_id, stat.st_mtime_ns, stat.st_size)
            if key in _media_probe_failed:
                continue
            post = db.get(Post, post_id)
            if post is None:
                continue
            apply_media_info(post)
            if post.width is None and post.duration_ms is None:
                _media_probe_failed.add(key)
                continue
            updated += 1
            pending += 1
            if pending >= 25:
                db.commit()
                pending = 0
        db.commit()
    return updated


def create_or_update_post(
    db: Session,
    *,
    media_path: str,
    media_type: str,
    owner: User,
    title: str = "",
    caption: str = "",
    tags: list[str] | None = None,
    location: dict | None = None,
    source: str = "upload",
    created_at: datetime | None = None,
    legacy_likes: int = 0,
    legacy_views: int = 0,
    stable_legacy_id: bool = False,
    slide_paths: list[str] | None = None,
    stereo_layout: str | None = None,
    stereo_half: bool | None = None,
    visibility: str | None = None,
    projection: str | None = None,
) -> Post:
    if visibility is not None and visibility not in POST_VISIBILITIES:
        raise ValueError(f"Unknown post visibility: {visibility!r}")
    if projection is not None and projection not in POST_PROJECTIONS:
        raise ValueError(f"Unknown post projection: {projection!r}")
    normalized_path = normalize_media_path(media_path)
    post = db.query(Post).filter(Post.media_path == normalized_path).first()
    created = created_at or utcnow()
    if not post:
        post = Post(
            id=(
                str(uuid.uuid5(uuid.NAMESPACE_URL, f"echo-legacy-post:{normalized_path}"))
                if stable_legacy_id
                else str(uuid.uuid4())
            ),
            owner_id=owner.id,
            media_path=normalized_path,
            media_type=media_type if media_type in {"image", "video"} else "video",
            created_at=created,
        )
        db.add(post)
        owner.post_count = stepped(User.post_count, 1)
    post.owner_id = owner.id
    post.media_type = media_type if media_type in {"image", "video"} else "video"
    post.title = str(title or "")[:100]
    post.caption = str(caption or "")[:2200]
    post.location = dict(location or {})
    post.source = str(source or "upload")[:32]
    post.status = "published"
    post.deleted_at = None
    if visibility is not None:
        post.visibility = visibility
    if stereo_layout is not None:
        post.stereo_layout = stereo_layout if stereo_layout in {"mono", "sbs", "tb"} else "mono"
    elif not post.stereo_layout:
        post.stereo_layout = "mono"
    if projection is not None:
        post.projection = projection
    elif not post.projection:
        post.projection = "flat"
    if stereo_layout is not None:
        # The half / full call travels with the layout it describes.
        post.stereo_half = stereo_half_for(stereo_half, post.stereo_layout, post.projection)
    apply_media_info(post)
    post.legacy_like_count = max(0, int(legacy_likes or 0))
    post.legacy_view_count = max(0, int(legacy_views or 0))
    real_likes = db.query(PostLike).filter(PostLike.post_id == post.id).count() if post.id else 0
    post.like_count = post.legacy_like_count + real_likes
    post.view_count = max(post.view_count or 0, post.legacy_view_count)
    db.flush()
    sync_post_tags(db, post, list(tags or []))
    if slide_paths is not None or post.media_type != "image":
        sync_post_slides(db, post, list(slide_paths or []))
    record_media_files(post, reset=True)
    db.flush()
    return post


def shared_preview_urls(post: Post) -> dict:
    """Lightweight preview/poster URLs for inline playback (chat embeds, etc.).

    Falls back to the full media URL when no transcoded preview exists yet.
    """
    from server import media as media_service

    url = public_url(post.media_path)
    files = post.media_files
    stereo = stereo_fields(post.media_path, post.stereo_layout, files)
    if post.media_type == "image":
        # The WebP tile when one exists, else the poster or the full image.
        cover = _image_entry(post.media_path, post.width, post.height, stereo["stereo_layout"], files)
        return {"preview_url": cover["poster_url"], "poster_url": cover["poster_url"]}
    try:
        source = Path("output") / post.media_path
        if stereo["stereo_layout"] != "mono" and not stereo["stereo_crop"]:
            # Grid assets of a stereo video come from its left-eye rendition.
            source = media_service.mono_sibling_path(str(source))
            url = stereo["url"]
        root = Path("output").resolve()

        def sibling_url(path: Path) -> str | None:
            try:
                if media_service.has_media_file(path, files):
                    return public_url(path.resolve().relative_to(root).as_posix())
            except (OSError, ValueError):
                return None
            return None

        preview = sibling_url(media_service.explore_preview_path(str(source)))
        poster = sibling_url(media_service.explore_poster_path(str(source)))
    except Exception:
        preview = None
        poster = None
    return {"preview_url": preview or url, "poster_url": poster}


def viewer_post_state(
    db: Session, viewer_id: str | None, posts: list[Post], hidden_ids: set[str] | None = None,
) -> tuple[set[str], set[str], set[str], dict[str, int]]:
    """Liked post ids, saved post ids, followed owner ids and comment counts for a page of posts.

    A fixed number of queries for the whole page, so a list endpoint does not
    run some per card. *hidden_ids*: the viewer's blocked_user_ids, when known.
    """
    from .safety import blocked_user_ids

    post_ids = [post.id for post in posts]
    owner_ids = {post.owner_id for post in posts}
    if not post_ids:
        return set(), set(), set(), {}
    counts = comment_counts(db, post_ids, blocked_user_ids(db, viewer_id) if hidden_ids is None else hidden_ids)
    if not viewer_id:
        return set(), set(), set(), counts
    liked = {
        row[0]
        for row in db.query(PostLike.post_id)
        .filter(PostLike.user_id == viewer_id, PostLike.post_id.in_(post_ids))
        .all()
    }
    saved = {
        row[0]
        for row in db.query(PostSave.post_id)
        .filter(PostSave.user_id == viewer_id, PostSave.post_id.in_(post_ids))
        .all()
    }
    following = {
        row[0]
        for row in db.query(Follow.followee_id)
        .filter(Follow.follower_id == viewer_id, Follow.followee_id.in_(owner_ids))
        .all()
    }
    return liked, saved, following, counts


def post_card(
    post: Post,
    db: Session,
    viewer_id: str | None = None,
    state: tuple[set[str], set[str], set[str], dict[str, int]] | None = None,
) -> dict:
    """*state*: viewer_post_state of the whole page; without it, one card's worth is read here."""
    liked_ids, saved_ids, following_ids, counts = state if state is not None else viewer_post_state(db, viewer_id, [post])
    liked = post.id in liked_ids
    saved = post.id in saved_ids
    following = post.owner_id in following_ids
    creator = public_user(post.owner, viewer_id=viewer_id, is_following=following)
    card = {
        "id": post.id,
        "post_id": post.id,
        "path": post.media_path,
        "media_type": post.media_type,
        "url": public_url(post.media_path),
        "title": post.title,
        "caption": post.caption,
        "tags": post_tags(post),
        "location": post.location or {},
        "source": post.source,
        "visibility": post.visibility or "public",
        "likes": post.like_count,
        "views": post.view_count,
        "comments_count": counts.get(post.id, 0),
        "comments_enabled": post.comments_enabled,
        "saves": post.save_count,
        "duration_ms": post.duration_ms,
        "width": post.width,
        "height": post.height,
        "aspect": post_aspect(post.width, post.height, post.stereo_layout, post.projection, post.stereo_half),
        "stereo_half": post.stereo_half,
        "geometry": post.geometry,
        **post_image_fields(post),
        "author_name": post.owner.username,
        "creator": creator,
        "liked_by_me": liked,
        "saved_by_me": saved,
        "viewer_state": {
            "liked": liked,
            "saved": saved,
            "following_creator": following,
            "can_edit": viewer_id == post.owner_id,
        },
        "created_at": post.created_at.isoformat() if post.created_at else None,
    }
    card.update(stereo_fields(post.media_path, post.stereo_layout, post.media_files))
    card["projection"] = post.projection or "flat"
    card.update(shared_preview_urls(post))
    return card


# A dual-fisheye post before it is published: converting, or its conversion
# failed. Only its owner sees it (owner_pending_post).
PENDING_POST_STATUSES = ("processing", "failed")


def owner_pending_post(db: Session, post_id: str, viewer_id: str | None) -> Post | None:
    """*viewer_id*'s own post that is not published yet, if *post_id* is one."""
    if not viewer_id:
        return None
    return db.query(Post).filter(
        Post.id == post_id,
        Post.owner_id == viewer_id,
        Post.status.in_(PENDING_POST_STATUSES),
        Post.deleted_at.is_(None),
    ).first()


def pending_post_card(card: dict, post: Post) -> dict:
    """*card* of an unpublished post with its media URLs nulled: no file is stored under them yet."""
    card = {key: None if key == "url" or key.endswith("_url") else value for key, value in card.items()}
    card["status"] = post.status
    card["processing"] = post.status == "processing"
    return card


def encode_cursor(post: Post) -> str:
    raw = json.dumps(
        {"created_at": post.created_at.isoformat(), "id": post.id},
        separators=(",", ":"),
    ).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_cursor(value: str | None) -> tuple[datetime, str] | None:
    if not value:
        return None
    try:
        padded = value + "=" * (-len(value) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
        return parse_datetime(data["created_at"]), str(data["id"])
    except Exception:
        return None


def apply_cursor(query, cursor: str | None):
    decoded = decode_cursor(cursor)
    if not decoded:
        return query
    created_at, post_id = decoded
    return query.filter(
        or_(
            Post.created_at < created_at,
            and_(Post.created_at == created_at, Post.id < post_id),
        )
    )


MAX_UNKNOWN_DURATION_MS = 30 * 60 * 1000
PLAYBACK_LOOP_FACTOR = 4
EVENT_DICT_MAX_BYTES = 2048
EVENT_DICT_MAX_KEYS = 16


def event_dict_is_valid(value: dict | None) -> bool:
    """Context/playback_quality dicts: <=16 keys, scalar values, <=2 KB serialized."""
    if not value:
        return True
    if len(value) > EVENT_DICT_MAX_KEYS:
        return False
    for key, item in value.items():
        if not isinstance(key, str):
            return False
        if item is not None and not isinstance(item, (str, int, float, bool)):
            return False
        if isinstance(item, float) and not math.isfinite(item):
            return False
    try:
        return len(json.dumps(value, ensure_ascii=False).encode("utf-8")) <= EVENT_DICT_MAX_BYTES
    except (TypeError, ValueError):
        return False


def clamp_playback(
    db: Session,
    post_id: str | None,
    *,
    watch_ms: int | None = None,
    foreground_ms: int | None = None,
    duration_ms: int | None = None,
    position_ms: int | None = None,
) -> dict:
    """Bound client-reported playback numbers by the server's known duration.

    The server duration wins over the client's; with none known, durations are
    capped at 30 minutes. Watch/foreground/position may exceed one pass by up
    to 4x to allow loops.
    """
    server_duration = None
    if post_id:
        row = db.query(Post.duration_ms).filter(Post.id == post_id).first()
        if row and row[0] and int(row[0]) > 0:
            server_duration = int(row[0])
    if server_duration:
        duration = server_duration
        ceiling = server_duration * PLAYBACK_LOOP_FACTOR
    else:
        duration = min(max(0, int(duration_ms)), MAX_UNKNOWN_DURATION_MS) if duration_ms is not None else None
        ceiling = MAX_UNKNOWN_DURATION_MS

    def bound(value):
        return None if value is None else max(0, min(int(value), ceiling))

    return {
        "watch_ms": bound(watch_ms),
        "foreground_ms": bound(foreground_ms),
        "duration_ms": duration,
        "position_ms": bound(position_ms),
        "server_duration": server_duration is not None,
    }


def record_event(
    db: Session,
    *,
    event_type: str,
    post_id: str | None = None,
    pack_id: str | None = None,
    user_id: str | None = None,
    anonymous_id: str | None = None,
    source: str = "unknown",
    watch_ms: int | None = None,
    foreground_ms: int | None = None,
    duration_ms: int | None = None,
    watch_ratio: float | None = None,
    position_ms: int | None = None,
    completed: bool = False,
    navigation_reason: str | None = None,
    playback_quality: dict | None = None,
    client_occurred_at: datetime | None = None,
    recommendation_impression_id: str | None = None,
    context: dict | None = None,
    client_event_id: str | None = None,
) -> EngagementEvent | None:
    event_type = str(event_type or "").strip().casefold()
    if not event_type:
        return None
    if client_event_id:
        existing = db.query(EngagementEvent.id).filter(EngagementEvent.client_event_id == client_event_id[:64]).first()
        if existing:
            return None
    recommendation_request_id = None
    recommendation_session_id = None
    if recommendation_impression_id:
        from .recommendations.events import RecommendationAttributionError, resolve_attribution

        try:
            impression, duplicate = resolve_attribution(
                db,
                impression_id=recommendation_impression_id,
                user_id=user_id,
                anonymous_id=anonymous_id,
                post_id=post_id,
                event_type=event_type,
                context=dict(context or {}),
            )
        except RecommendationAttributionError as exc:
            metrics.incr("rec_attribution_failed")
            # Fail open: attribution is enrichment, never a reason to reject
            # the underlying action (like/follow/feedback). Record the event
            # unattributed so engagement is never lost to a stale client id.
            logger.warning(
                "recommendation attribution failed open: impression=%s event=%s error=%s",
                str(recommendation_impression_id)[:8],
                event_type,
                exc,
            )
            recommendation_impression_id = None
        else:
            if duplicate:
                return None
            recommendation_impression_id = impression.id
            recommendation_request_id = impression.request_id
            recommendation_session_id = impression.session_id
    clamped = clamp_playback(
        db,
        post_id,
        watch_ms=watch_ms,
        foreground_ms=foreground_ms,
        duration_ms=duration_ms,
        position_ms=position_ms,
    )
    bounded_duration = clamped["duration_ms"]
    bounded_watch = clamped["watch_ms"]
    foreground_ms = clamped["foreground_ms"]
    position_ms = clamped["position_ms"]
    if clamped["server_duration"] and bounded_duration and bounded_watch is not None:
        # The client's ratio is untrusted when the server knows the duration.
        watch_ratio = bounded_watch / bounded_duration
    elif watch_ratio is None and bounded_duration and bounded_watch is not None:
        watch_ratio = bounded_watch / bounded_duration
    bounded_ratio = max(0.0, min(4.0, float(watch_ratio))) if watch_ratio is not None else None
    row = EngagementEvent(
        client_event_id=client_event_id[:64] if client_event_id else None,
        user_id=user_id,
        anonymous_id=anonymous_id,
        post_id=post_id,
        pack_id=pack_id,
        recommendation_impression_id=recommendation_impression_id,
        recommendation_request_id=recommendation_request_id,
        recommendation_session_id=recommendation_session_id,
        event_type=event_type[:40],
        source=str(source or "unknown")[:40],
        watch_ms=bounded_watch,
        foreground_ms=foreground_ms if foreground_ms is not None else bounded_watch,
        duration_ms=bounded_duration,
        watch_ratio=bounded_ratio,
        position_ms=position_ms,
        completed=bool(completed),
        navigation_reason=str(navigation_reason or "")[:32] or None,
        playback_quality=dict(playback_quality or {}),
        client_occurred_at=client_occurred_at,
        schema_version=2,
        context=dict(context or {}),
    )
    try:
        with db.begin_nested():
            db.add(row)
    except IntegrityError:
        if client_event_id and db.query(EngagementEvent.id).filter_by(client_event_id=row.client_event_id).first():
            return None  # the same event, sent twice at once
        raise
    from .recommendations.events import update_aggregates

    update_aggregates(db, row)
    return row


def viewer_key(user_id: str | None, anonymous_hash: str) -> str:
    if user_id:
        return f"u:{user_id}"
    return "a:" + hashlib.sha256(anonymous_hash.encode("utf-8")).hexdigest()[:48]


def scoped_media_paths(
    *,
    viewer_id: str | None = None,
    feed: str | None = None,
    author: str | None = None,
    db: Session | None = None,
) -> list[str] | None:
    """Return an ordered media-path allowlist for a creator or Following feed."""
    if not feed and not author:
        return None
    with _session_scope(db) as db:
        query = db.query(Post).join(User, User.id == Post.owner_id).filter(
            Post.status == "published",
            Post.deleted_at.is_(None),
            User.status == "active",
        )
        if author:
            query = query.filter(User.username_norm == str(author).strip().casefold())
        # Private rows only on the owner's own creator feed.
        if author and viewer_id:
            query = query.filter(or_(
                Post.visibility == "public",
                and_(Post.visibility == "private", Post.owner_id == viewer_id),
            ))
        else:
            query = query.filter(Post.visibility == "public")
        if feed == "following":
            if not viewer_id:
                return []
            followed = db.query(Follow.followee_id).filter(Follow.follower_id == viewer_id)
            query = query.filter(or_(Post.owner_id == viewer_id, Post.owner_id.in_(followed)))
        elif feed and feed != "discover":
            return []
        return [row[0] for row in query.with_entities(Post.media_path).order_by(Post.created_at.desc(), Post.id.desc()).all()]
