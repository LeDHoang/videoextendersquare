"""Relational model for ECHO accounts, media posts, and engagement."""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    JSON,
    String,
    Text,
    UniqueConstraint,
    event,
    false,
    true,
)
from sqlalchemy.orm import relationship

from .database import Base


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def uuid4_string() -> str:
    return str(uuid.uuid4())


class User(Base):
    __tablename__ = "users"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    email = Column(String(320), nullable=True)
    email_norm = Column(String(320), nullable=True, unique=True, index=True)
    username = Column(String(30), nullable=False)
    username_norm = Column(String(30), nullable=False, unique=True, index=True)
    password_hash = Column(String(255), nullable=True)
    display_name = Column(String(60), nullable=False, default="")
    bio = Column(String(150), nullable=False, default="")
    website = Column(String(300), nullable=False, default="")
    avatar_path = Column(String(500), nullable=True)
    avatar_color = Column(String(16), nullable=False, default="#FF3B1F")
    account_type = Column(String(16), nullable=False, default="real", index=True)
    role = Column(String(16), nullable=False, default="user", index=True)
    status = Column(String(16), nullable=False, default="active", index=True)
    post_count = Column(Integer, nullable=False, default=0)
    follower_count = Column(Integer, nullable=False, default=0)
    following_count = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)
    last_seen_at = Column(DateTime(timezone=True), nullable=True)
    # Terms of Service version agreed to at signup (server.routers.social.TERMS_VERSION); NULL for
    # accounts created before acceptance was recorded, or not through /api/auth/register.
    terms_version = Column(String(32), nullable=True)
    terms_accepted_at = Column(DateTime(timezone=True), nullable=True)
    # One of social.AGE_BANDS; NULL when sign-up did not ask. Only for rules about minors: never for
    # recommendations, statistics or logs (the app stores forbid any other use of their age signal).
    age_band = Column(String(8), nullable=True)
    # When the person confirmed they are 13 or older; NULL until they do. No birth date is kept.
    age_confirmed_at = Column(DateTime(timezone=True), nullable=True)


class AuthSession(Base):
    __tablename__ = "auth_sessions"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    token_hash = Column(String(64), nullable=False, unique=True, index=True)
    csrf_hash = Column(String(64), nullable=False)
    user_agent = Column(String(300), nullable=False, default="")
    ip_hash = Column(String(64), nullable=False, default="")
    # token_hash of the sx_device cookie at sign-in; device-wide quotas key on it.
    device_hash = Column(String(64), nullable=True, index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    last_used_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    expires_at = Column(DateTime(timezone=True), nullable=False, index=True)
    revoked_at = Column(DateTime(timezone=True), nullable=True)

    user = relationship("User")


class PasswordResetToken(Base):
    __tablename__ = "password_reset_tokens"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    token_hash = Column(String(64), nullable=False, unique=True, index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    expires_at = Column(DateTime(timezone=True), nullable=False, index=True)
    used_at = Column(DateTime(timezone=True), nullable=True)


class EmailVerificationToken(Base):
    """One-time link that turns a ``pending`` user into an ``active`` one."""

    __tablename__ = "email_verification_tokens"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    token_hash = Column(String(64), nullable=False, unique=True, index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    expires_at = Column(DateTime(timezone=True), nullable=False, index=True)
    used_at = Column(DateTime(timezone=True), nullable=True)


class EmailChangeRequest(Base):
    """A new address waiting for the link sent to it. The row is deleted when it is
    used, replaced, cancelled or lapsed: the address may be somebody else's."""

    __tablename__ = "email_change_requests"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    new_email = Column(String(320), nullable=False)
    token_hash = Column(String(64), nullable=False, unique=True, index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    expires_at = Column(DateTime(timezone=True), nullable=False, index=True)


class RateLimitEvent(Base):
    __tablename__ = "rate_limit_events"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    key_hash = Column(String(64), nullable=False, index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)

    __table_args__ = (Index("ix_rate_limit_key_created", "key_hash", "created_at"),)


class Post(Base):
    __tablename__ = "posts"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    owner_id = Column(String(36), ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    media_path = Column(String(1000), nullable=False, unique=True, index=True)
    media_type = Column(String(16), nullable=False, index=True)
    title = Column(String(100), nullable=False, default="")
    caption = Column(Text, nullable=False, default="")
    location = Column(JSON, nullable=False, default=dict)
    source = Column(String(32), nullable=False, default="upload")
    status = Column(String(16), nullable=False, default="published", index=True)
    visibility = Column(String(16), nullable=False, default="public", server_default="public")
    # Off: nobody can comment, and the comments already there are kept but hidden from everyone.
    comments_enabled = Column(Boolean, nullable=False, default=True, server_default=true())
    legacy_like_count = Column(Integer, nullable=False, default=0)
    legacy_view_count = Column(Integer, nullable=False, default=0)
    like_count = Column(Integer, nullable=False, default=0)
    comment_count = Column(Integer, nullable=False, default=0)
    save_count = Column(Integer, nullable=False, default=0)
    view_count = Column(Integer, nullable=False, default=0)
    # Probed from the media file when the post is created; NULL when unknown
    # (file missing/unreadable, or a row that predates the probe).
    duration_ms = Column(Integer, nullable=True)
    width = Column(Integer, nullable=True)
    height = Column(Integer, nullable=True)
    # How long an image post stays on screen in the player; NULL means the
    # default (IMAGE_POST_DWELL_MS). Unused for video posts.
    dwell_ms = Column(Integer, nullable=True)
    # Stereoscopic layout of the original file: "mono", "sbs" (full
    # side-by-side, left eye left) or "tb" (full top-bottom, left eye top).
    # Stereo posts keep the original at media_path (the VR source) and a
    # left-eye <stem>-mono sibling for every 2D surface.
    stereo_layout = Column(String(16), nullable=False, default="mono", server_default="mono")
    # Flat SBS / TB only: True when the eyes are squeezed to half (half-SBS /
    # half-TB), False when full width, None to follow the frame (16:9 and 9:16
    # are half-width). pipeline/utils.py eye_aspect reads it.
    stereo_half = Column(Boolean, nullable=True)
    # Projection of the original video: "flat", "equirect180" (half
    # equirectangular, a VR180 hemisphere) or "equirect360" (full sphere).
    # The VR player maps non-flat videos onto a sphere around the viewer.
    projection = Column(String(16), nullable=False, default="flat", server_default="flat")
    # Every stored file of the post (cover, slides and their derived
    # siblings): {output-relative path: {"bytes", and for a video original
    # and its -preview.mp4 "codec", "width", "height"}}. Request-time code
    # reads this instead of the disk (docs/storage-design.md). NULL means
    # not recorded yet; readers then fall back to the local files.
    media_files = Column(JSON, nullable=True)
    # Geometry labels the player draws from (server/social/geometry.py):
    # {"eye_order", "pixel_aspect", "tilt": {"pitch", "roll"}, "lens": {...}},
    # any subset. NULL means no labels: the player keeps today's geometry.
    geometry = Column(JSON, nullable=True)
    # The media worker's copies of a video post (server/media_worker.py):
    # "pending" (to build), "ready" or "failed"; NULL for images and for
    # posts the worker does not own. claimed_at is the worker's lease.
    copies_state = Column(String(16), nullable=True, index=True)
    copies_attempts = Column(Integer, nullable=False, default=0, server_default="0")
    copies_claimed_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)
    deleted_at = Column(DateTime(timezone=True), nullable=True, index=True)
    # When a deleted post's files were deleted for good (server/file_deletions.py).
    media_purged_at = Column(DateTime(timezone=True), nullable=True)

    owner = relationship("User")
    tags = relationship("PostTag", cascade="all, delete-orphan")
    # Extra images of a multi-image post, after the cover (media_path).
    slides = relationship(
        "PostSlide",
        cascade="all, delete-orphan",
        order_by="PostSlide.position",
    )

    __table_args__ = (
        Index("ix_posts_owner_created", "owner_id", "created_at", "id"),
        Index("ix_posts_status_created", "status", "created_at", "id"),
    )


class PostSlide(Base):
    """One extra image of a multi-image post.

    The cover image stays on posts.media_path (slide 0); rows here are slides
    1..N-1 in order. Only image posts have slides; a file belongs to one post.
    """

    __tablename__ = "post_slides"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=False, index=True)
    position = Column(Integer, nullable=False)
    media_path = Column(String(1000), nullable=False, unique=True, index=True)
    width = Column(Integer, nullable=True)
    height = Column(Integer, nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("post_id", "position", name="uq_post_slide_position"),
        CheckConstraint("position >= 1", name="ck_post_slide_position_positive"),
    )


class Tag(Base):
    __tablename__ = "tags"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    name = Column(String(60), nullable=False)
    slug = Column(String(60), nullable=False, unique=True, index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    # Set by staff: a blocked tag is hidden from posts, packs, search and its
    # own page, and new posts cannot use it. Clearing it brings the tag back.
    blocked_at = Column(DateTime(timezone=True), nullable=True)


class PostTag(Base):
    __tablename__ = "post_tags"

    post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), primary_key=True)
    tag_id = Column(String(36), ForeignKey("tags.id", ondelete="CASCADE"), primary_key=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    tag = relationship("Tag")


class ReelPack(Base):
    __tablename__ = "reel_packs"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    owner_id = Column(String(36), ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    title = Column(String(80), nullable=False)
    description = Column(String(500), nullable=False, default="")
    status = Column(String(16), nullable=False, default="draft", index=True)
    visibility = Column(String(16), nullable=False, default="public", index=True)
    cover_post_id = Column(String(36), ForeignKey("posts.id", ondelete="SET NULL"), nullable=True)
    location = Column(JSON, nullable=False, default=dict)
    save_count = Column(Integer, nullable=False, default=0)
    like_count = Column(Integer, nullable=False, default=0)
    view_count = Column(Integer, nullable=False, default=0)
    revision = Column(Integer, nullable=False, default=1)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)
    deleted_at = Column(DateTime(timezone=True), nullable=True, index=True)

    owner = relationship("User")
    cover_post = relationship("Post", foreign_keys=[cover_post_id])
    items = relationship(
        "ReelPackItem",
        cascade="all, delete-orphan",
        back_populates="pack",
        order_by="ReelPackItem.position",
    )
    tags = relationship("ReelPackTag", cascade="all, delete-orphan", back_populates="pack")

    __table_args__ = (
        Index("ix_reel_packs_owner_updated", "owner_id", "updated_at", "id"),
        Index("ix_reel_packs_discovery", "status", "visibility", "updated_at", "id"),
    )


class ReelPackItem(Base):
    __tablename__ = "reel_pack_items"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    pack_id = Column(String(36), ForeignKey("reel_packs.id", ondelete="CASCADE"), nullable=False, index=True)
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="SET NULL"), nullable=True, index=True)
    position = Column(Integer, nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)

    pack = relationship("ReelPack", back_populates="items")
    post = relationship("Post")

    __table_args__ = (
        UniqueConstraint("pack_id", "post_id", name="uq_reel_pack_item_post"),
        UniqueConstraint("pack_id", "position", name="uq_reel_pack_item_position"),
        CheckConstraint("position >= 0", name="ck_reel_pack_item_position_nonnegative"),
    )


class ReelPackTag(Base):
    __tablename__ = "reel_pack_tags"

    pack_id = Column(String(36), ForeignKey("reel_packs.id", ondelete="CASCADE"), primary_key=True)
    tag_id = Column(String(36), ForeignKey("tags.id", ondelete="CASCADE"), primary_key=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    pack = relationship("ReelPack", back_populates="tags")
    tag = relationship("Tag")


class ReelPackSave(Base):
    __tablename__ = "reel_pack_saves"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    pack_id = Column(String(36), ForeignKey("reel_packs.id", ondelete="CASCADE"), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("user_id", "pack_id", name="uq_reel_pack_save_user_pack"),
        Index("ix_reel_pack_saves_user", "user_id", "created_at"),
    )


class ReelPackLike(Base):
    __tablename__ = "reel_pack_likes"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    pack_id = Column(String(36), ForeignKey("reel_packs.id", ondelete="CASCADE"), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("user_id", "pack_id", name="uq_reel_pack_like_user_pack"),
        Index("ix_reel_pack_likes_pack", "pack_id", "created_at"),
    )


class ReelPackView(Base):
    __tablename__ = "reel_pack_views"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    pack_id = Column(String(36), ForeignKey("reel_packs.id", ondelete="CASCADE"), nullable=False)
    viewer_key = Column(String(80), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)

    __table_args__ = (
        Index("ix_reel_pack_views_pack_viewer", "pack_id", "viewer_key", "created_at"),
    )


class ReelPackProgress(Base):
    __tablename__ = "reel_pack_progress"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    pack_id = Column(String(36), ForeignKey("reel_packs.id", ondelete="CASCADE"), nullable=False)
    current_item_id = Column(
        String(36),
        ForeignKey("reel_pack_items.id", ondelete="SET NULL"),
        nullable=True,
    )
    position_ms = Column(Integer, nullable=False, default=0)
    phase = Column(String(16), nullable=False, default="intro")
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)

    current_item = relationship("ReelPackItem")

    __table_args__ = (
        UniqueConstraint("user_id", "pack_id", name="uq_reel_pack_progress_user_pack"),
        Index("ix_reel_pack_progress_user_updated", "user_id", "updated_at"),
        CheckConstraint("position_ms >= 0", name="ck_reel_pack_progress_position_nonnegative"),
    )


class PostLike(Base):
    __tablename__ = "post_likes"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("user_id", "post_id", name="uq_post_like_user_post"),
        Index("ix_post_likes_post", "post_id", "created_at"),
    )


class PostSave(Base):
    __tablename__ = "post_saves"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("user_id", "post_id", name="uq_post_save_user_post"),
        Index("ix_post_saves_user", "user_id", "created_at"),
    )


class Follow(Base):
    __tablename__ = "follows"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    follower_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    followee_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("follower_id", "followee_id", name="uq_follow_pair"),
        Index("ix_follows_followee", "followee_id", "created_at"),
        Index("ix_follows_follower", "follower_id", "created_at"),
    )


class UserBlock(Base):
    __tablename__ = "user_blocks"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    blocker_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    blocked_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("blocker_id", "blocked_id", name="uq_user_block_pair"),
        Index("ix_user_blocks_blocker", "blocker_id", "created_at"),
        Index("ix_user_blocks_blocked", "blocked_id", "created_at"),
    )


class Comment(Base):
    __tablename__ = "comments"

    id = Column(String(64), primary_key=True, default=uuid4_string)
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=False, index=True)
    author_id = Column(String(36), ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    # Top-level comment this one replies to; replies never nest deeper.
    parent_id = Column(String(64), ForeignKey("comments.id", ondelete="CASCADE"), nullable=True, index=True)
    text = Column(String(500), nullable=False)
    timestamp_ms = Column(Integer, nullable=True)
    legacy_like_count = Column(Integer, nullable=False, default=0)
    like_count = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    deleted_at = Column(DateTime(timezone=True), nullable=True)
    # The author or the post's creator; a staff removal is in staff_actions instead.
    deleted_by_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    author = relationship("User", foreign_keys=[author_id])
    post = relationship("Post")

    __table_args__ = (Index("ix_comments_post_created", "post_id", "created_at", "id"),)


class CommentLike(Base):
    __tablename__ = "comment_likes"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    comment_id = Column(String(64), ForeignKey("comments.id", ondelete="CASCADE"), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (UniqueConstraint("user_id", "comment_id", name="uq_comment_like_user_comment"),)


class ViewDedup(Base):
    __tablename__ = "view_dedup"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=False)
    viewer_key = Column(String(80), nullable=False)
    window_date = Column(String(10), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("post_id", "viewer_key", "window_date", name="uq_view_window"),
        Index("ix_view_dedup_created", "created_at"),
    )


class EngagementEvent(Base):
    __tablename__ = "engagement_events"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    client_event_id = Column(String(64), nullable=True, unique=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    anonymous_id = Column(String(64), nullable=True, index=True)
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="SET NULL"), nullable=True, index=True)
    pack_id = Column(String(36), ForeignKey("reel_packs.id", ondelete="SET NULL"), nullable=True, index=True)
    recommendation_impression_id = Column(
        String(36),
        ForeignKey("recommendation_impressions.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    recommendation_request_id = Column(
        String(36),
        ForeignKey("recommendation_requests.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    recommendation_session_id = Column(
        String(36),
        ForeignKey("recommendation_sessions.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )
    event_type = Column(String(40), nullable=False, index=True)
    source = Column(String(40), nullable=False, default="unknown", index=True)
    watch_ms = Column(Integer, nullable=True)
    foreground_ms = Column(Integer, nullable=True)
    duration_ms = Column(Integer, nullable=True)
    watch_ratio = Column(Float, nullable=True)
    position_ms = Column(Integer, nullable=True)
    completed = Column(Boolean, nullable=False, default=False)
    navigation_reason = Column(String(32), nullable=True)
    playback_quality = Column(JSON, nullable=False, default=dict)
    client_occurred_at = Column(DateTime(timezone=True), nullable=True)
    schema_version = Column(Integer, nullable=False, default=2)
    context = Column(JSON, nullable=False, default=dict)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)

    __table_args__ = (
        Index("ix_engagement_actor_created", "user_id", "anonymous_id", "created_at"),
        Index("ix_engagement_post_type_created", "post_id", "event_type", "created_at"),
        Index("ix_engagement_pack_type_created", "pack_id", "event_type", "created_at"),
    )


class RecommendationSession(Base):
    __tablename__ = "recommendation_sessions"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    actor_key = Column(String(80), nullable=False, index=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    anonymous_id = Column(String(64), nullable=True, index=True)
    surface = Column(String(32), nullable=False, index=True)
    seed_post_id = Column(String(36), ForeignKey("posts.id", ondelete="SET NULL"), nullable=True)
    filter_hash = Column(String(64), nullable=False, index=True)
    filters = Column(JSON, nullable=False, default=dict)
    algorithm_version = Column(String(64), nullable=False)
    experiment_id = Column(String(64), nullable=True)
    variant = Column(String(32), nullable=True)
    status = Column(String(16), nullable=False, default="active", index=True)
    restart_reason = Column(String(64), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    last_accessed_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    expires_at = Column(DateTime(timezone=True), nullable=False, index=True)

    __table_args__ = (
        Index("ix_recommendation_sessions_actor_surface", "actor_key", "surface", "last_accessed_at"),
    )


class RecommendationRequest(Base):
    __tablename__ = "recommendation_requests"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    session_id = Column(
        String(36),
        ForeignKey("recommendation_sessions.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    page_index = Column(Integer, nullable=False)
    requested_count = Column(Integer, nullable=False)
    returned_count = Column(Integer, nullable=False, default=0)
    candidate_count = Column(Integer, nullable=False, default=0)
    latency_ms = Column(Integer, nullable=False, default=0)
    fallback_reason = Column(String(64), nullable=True)
    diagnostics = Column(JSON, nullable=False, default=dict)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("session_id", "page_index", name="uq_recommendation_request_session_page"),
    )


class RecommendationImpression(Base):
    __tablename__ = "recommendation_impressions"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    request_id = Column(
        String(36),
        ForeignKey("recommendation_requests.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    session_id = Column(
        String(36),
        ForeignKey("recommendation_sessions.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="SET NULL"), nullable=True, index=True)
    creator_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    position = Column(Integer, nullable=False)
    primary_source = Column(String(40), nullable=False)
    source_rank = Column(Integer, nullable=True)
    retrieval_score = Column(Float, nullable=False, default=0.0)
    final_score = Column(Float, nullable=False, default=0.0)
    reason_key = Column(String(64), nullable=False, default="popular_now")
    provenance = Column(JSON, nullable=False, default=dict)
    delivered_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    first_visible_at = Column(DateTime(timezone=True), nullable=True, index=True)

    __table_args__ = (
        CheckConstraint(
            "(post_id IS NOT NULL AND creator_id IS NULL) OR "
            "(post_id IS NULL AND creator_id IS NOT NULL)",
            name="ck_recommendation_impression_one_target",
        ),
        UniqueConstraint("session_id", "position", name="uq_recommendation_impression_session_position"),
        UniqueConstraint("session_id", "post_id", name="uq_recommendation_impression_session_post"),
        UniqueConstraint("session_id", "creator_id", name="uq_recommendation_impression_session_creator"),
    )


class RecommendationDismissal(Base):
    __tablename__ = "recommendation_dismissals"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    actor_key = Column(String(80), nullable=False, index=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True)
    anonymous_id = Column(String(64), nullable=True, index=True)
    target_type = Column(String(16), nullable=False, index=True)
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=True, index=True)
    creator_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True)
    reason = Column(String(32), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    expires_at = Column(DateTime(timezone=True), nullable=True, index=True)

    __table_args__ = (
        CheckConstraint(
            "(target_type = 'post' AND post_id IS NOT NULL AND creator_id IS NULL) OR "
            "(target_type = 'creator' AND post_id IS NULL AND creator_id IS NOT NULL)",
            name="ck_recommendation_dismissal_target",
        ),
        Index("ix_recommendation_dismissal_actor_target", "actor_key", "target_type", "post_id", "creator_id"),
        # Partial: plain UNIQUE would ignore NULLs, so concurrent double
        # feedback could still duplicate rows (and double-count negatives).
        Index(
            "uq_recommendation_dismissal_actor_post",
            "actor_key",
            "post_id",
            unique=True,
            sqlite_where=(target_type == "post"),
            postgresql_where=(target_type == "post"),
        ),
        Index(
            "uq_recommendation_dismissal_actor_creator",
            "actor_key",
            "creator_id",
            unique=True,
            sqlite_where=(target_type == "creator"),
            postgresql_where=(target_type == "creator"),
        ),
    )


class ActorItemAffinity(Base):
    __tablename__ = "actor_item_affinities"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    actor_key = Column(String(80), nullable=False)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True)
    anonymous_id = Column(String(64), nullable=True, index=True)
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=False, index=True)
    score = Column(Float, nullable=False, default=0.0)
    positive_count = Column(Integer, nullable=False, default=0)
    negative_count = Column(Integer, nullable=False, default=0)
    qualified_watches = Column(Integer, nullable=False, default=0)
    total_watch_ms = Column(Integer, nullable=False, default=0)
    last_event_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("actor_key", "post_id", name="uq_actor_item_affinity"),
        Index("ix_actor_item_affinity_actor_score", "actor_key", "score"),
    )


class ActorCreatorAffinity(Base):
    __tablename__ = "actor_creator_affinities"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    actor_key = Column(String(80), nullable=False)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True)
    anonymous_id = Column(String(64), nullable=True, index=True)
    creator_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    score = Column(Float, nullable=False, default=0.0)
    positive_count = Column(Integer, nullable=False, default=0)
    negative_count = Column(Integer, nullable=False, default=0)
    last_event_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("actor_key", "creator_id", name="uq_actor_creator_affinity"),
        Index("ix_actor_creator_affinity_actor_score", "actor_key", "score"),
    )


class ActorTagAffinity(Base):
    __tablename__ = "actor_tag_affinities"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    actor_key = Column(String(80), nullable=False)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True)
    anonymous_id = Column(String(64), nullable=True, index=True)
    tag_id = Column(String(36), ForeignKey("tags.id", ondelete="CASCADE"), nullable=False, index=True)
    score = Column(Float, nullable=False, default=0.0)
    positive_count = Column(Integer, nullable=False, default=0)
    negative_count = Column(Integer, nullable=False, default=0)
    last_event_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("actor_key", "tag_id", name="uq_actor_tag_affinity"),
        Index("ix_actor_tag_affinity_actor_score", "actor_key", "score"),
    )


class PostRecommendationStats(Base):
    __tablename__ = "post_recommendation_stats"

    post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), primary_key=True)
    impressions = Column(Integer, nullable=False, default=0)
    qualified_views = Column(Integer, nullable=False, default=0)
    completions = Column(Integer, nullable=False, default=0)
    skips = Column(Integer, nullable=False, default=0)
    # Skips under 1.5s that were not navigation (filter change, unload, ...).
    fast_skips = Column(Integer, nullable=False, default=0, server_default="0")
    likes = Column(Integer, nullable=False, default=0)
    saves = Column(Integer, nullable=False, default=0)
    shares = Column(Integer, nullable=False, default=0)
    negative_feedback = Column(Integer, nullable=False, default=0)
    total_watch_ms = Column(Integer, nullable=False, default=0)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)


class PostRecommendationDailyStats(Base):
    """Per-post engagement for one UTC day; trending reads the last week."""

    __tablename__ = "post_recommendation_daily_stats"

    post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), primary_key=True)
    day = Column(Date, primary_key=True, index=True)
    impressions = Column(Integer, nullable=False, default=0)
    qualified_views = Column(Integer, nullable=False, default=0)
    completions = Column(Integer, nullable=False, default=0)
    likes = Column(Integer, nullable=False, default=0)
    saves = Column(Integer, nullable=False, default=0)
    shares = Column(Integer, nullable=False, default=0)


class CoWatchPair(Base):
    __tablename__ = "co_watch_pairs"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    actor_key = Column(String(80), nullable=False, index=True)
    left_post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=False, index=True)
    right_post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=False, index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    last_seen_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        CheckConstraint("left_post_id < right_post_id", name="ck_co_watch_pair_order"),
        UniqueConstraint("actor_key", "left_post_id", "right_post_id", name="uq_co_watch_actor_pair"),
    )


class ItemSimilarity(Base):
    __tablename__ = "item_similarities"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    source_post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=False, index=True)
    target_post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=False, index=True)
    method = Column(String(24), nullable=False, default="co_watch")
    model_version = Column(String(32), nullable=False, default="co-watch-v1")
    score = Column(Float, nullable=False, default=0.0)
    support = Column(Integer, nullable=False, default=0)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)

    __table_args__ = (
        CheckConstraint("source_post_id != target_post_id", name="ck_item_similarity_distinct"),
        UniqueConstraint(
            "source_post_id",
            "target_post_id",
            "method",
            "model_version",
            name="uq_item_similarity_version",
        ),
        Index("ix_item_similarity_source_score", "source_post_id", "score"),
    )


class Report(Base):
    __tablename__ = "reports"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    reporter_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    target_type = Column(String(16), nullable=False, index=True)
    target_id = Column(String(64), nullable=False, index=True)
    reason = Column(String(32), nullable=False, index=True)
    details = Column(String(500), nullable=False, default="")
    status = Column(String(16), nullable=False, default="open", index=True)
    moderator_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    resolution = Column(String(500), nullable=False, default="")
    evidence_ciphertext = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    reviewed_at = Column(DateTime(timezone=True), nullable=True)
    # A moderator's claim tells others they are working on it; it lapses after
    # server.routers.account_safety.CLAIM_TTL so an abandoned report is not stuck.
    claimed_by_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    claimed_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (Index("ix_reports_status_created", "status", "created_at"),)


class StaffAction(Base):
    """Append-only audit row for every action a moderator or admin takes."""

    __tablename__ = "staff_actions"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    actor_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    action = Column(String(40), nullable=False, index=True)
    target_type = Column(String(16), nullable=False)
    target_id = Column(String(64), nullable=False)
    report_id = Column(String(36), ForeignKey("reports.id", ondelete="SET NULL"), nullable=True, index=True)
    reason = Column(String(500), nullable=False, default="")
    details = Column(JSON, nullable=False, default=dict)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)

    __table_args__ = (Index("ix_staff_actions_target", "target_type", "target_id"),)


@event.listens_for(StaffAction, "before_update")
def _staff_action_no_update(_mapper, _connection, _target):
    raise ValueError("Staff actions are immutable")


@event.listens_for(StaffAction, "before_delete")
def _staff_action_no_delete(_mapper, _connection, _target):
    raise ValueError("Staff actions are immutable")


class SupportRequest(Base):
    """A support inbox entry, fileable signed out (suspended users cannot sign in)."""

    __tablename__ = "support_requests"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    category = Column(String(24), nullable=False, index=True)
    status = Column(String(16), nullable=False, default="open", index=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    email = Column(String(320), nullable=True)
    subject = Column(String(120), nullable=False, default="")
    body = Column(String(4000), nullable=False, default="")
    link = Column(String(500), nullable=False, default="")
    report_id = Column(String(36), ForeignKey("reports.id", ondelete="SET NULL"), nullable=True)
    # HMAC of the client IP with the security secret; the raw IP is never stored.
    ip_hash = Column(String(64), nullable=True, index=True)
    moderator_note = Column(String(1000), nullable=False, default="")
    handled_by_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)

    __table_args__ = (Index("ix_support_requests_status_created", "status", "created_at"),)


class SupportReply(Base):
    """A staff answer to a support request, shown to a signed-in requester and emailed."""

    __tablename__ = "support_replies"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    request_id = Column(String(36), ForeignKey("support_requests.id", ondelete="CASCADE"), nullable=False, index=True)
    author_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    body = Column(String(4000), nullable=False)
    # none (no address), off (SMTP not configured), queued, sent or failed.
    email_status = Column(String(16), nullable=False, default="none")
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)


class PushToken(Base):
    """A phone that gets push notifications (server/social/push.py), for as long as its sign-in lives."""

    __tablename__ = "push_tokens"

    token = Column(String(200), primary_key=True)
    session_id = Column(
        String(36), ForeignKey("auth_sessions.id", ondelete="CASCADE"), nullable=False, unique=True, index=True
    )
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)


class Notice(Base):
    """A message from ECHO to one account: a staff decision, a report outcome or a support reply.

    The texts come from server.social.notice_texts; staff notes never go in them.
    """

    __tablename__ = "notices"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    kind = Column(String(32), nullable=False)
    title = Column(String(200), nullable=False)
    body = Column(Text, nullable=False)
    link = Column(String(500), nullable=False, default="")
    # none (no address or not emailed), off (SMTP not configured), queued, sent or failed.
    email_status = Column(String(16), nullable=False, default="none")
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    read_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (Index("ix_notices_user_created", "user_id", "created_at"),)


class DataMigration(Base):
    __tablename__ = "data_migrations"

    key = Column(String(100), primary_key=True)
    details = Column(JSON, nullable=False, default=dict)
    completed_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)


class AppSetting(Base):
    __tablename__ = "app_settings"

    key = Column(String(100), primary_key=True)
    value = Column(JSON, nullable=False)
    updated_by = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)


class UploadTrace(Base):
    """Searchable summary of one upload trace; the full events live in the R2 log bucket.

    Written by ``server.upload_log`` on every event. ``user_id`` has no foreign key:
    the log outlives a deleted account.
    """

    __tablename__ = "upload_traces"

    id = Column(String(64), primary_key=True)  # the trace id (stage id)
    user_id = Column(String(36), nullable=True, index=True)
    kind = Column(String(8), nullable=True)
    filename = Column(String(255), nullable=True)
    status = Column(String(24), nullable=False, default="staged")
    job_id = Column(String(64), nullable=True, index=True)
    post_id = Column(String(36), nullable=True, index=True)
    size_bytes = Column(BigInteger, nullable=True)
    process_ms = Column(Integer, nullable=True)
    cost = Column(Float, nullable=True)
    error = Column(String(500), nullable=True)
    event_count = Column(Integer, nullable=False, default=0)
    file_count = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (Index("ix_upload_traces_status_created", "status", "created_at"),)


class FileDeletion(Base):
    """A stored file (or everything stored for one row) that must go; see ``server.file_deletions``.

    A row leaves the table once its files are gone, so what is listed here is
    still to do. ``user_id`` has no foreign key: the row outlives the account.
    """

    __tablename__ = "file_deletions"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    kind = Column(String(12), nullable=False)  # post | trace | render | gpu | incoming | avatar
    target = Column(String(500), nullable=False)  # the row's id, or the exact key for incoming and avatar
    user_id = Column(String(36), nullable=True, index=True)
    reason = Column(String(12), nullable=False)  # account | purge | retention | unclaimed
    status = Column(String(12), nullable=False, default="pending")  # pending | failed | held
    attempts = Column(Integer, nullable=False, default=0)  # failed tries
    last_error = Column(String(300), nullable=True)  # why it failed or is held
    not_before = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)

    __table_args__ = (UniqueConstraint("kind", "target", name="uq_file_deletion_target"),)


class UserRender(Base):
    """One job result of a user (made square, MAKE 3D, spatial): what the Upload page lists as their media.

    Written by ``server.render_index``. The files live in the job dir and, once ``kept``,
    in the public R2 bucket under ``jobs/<hash>/`` for 30 days. ``user_id`` has no foreign
    key, like ``upload_traces``.
    """

    __tablename__ = "user_renders"

    id = Column(String(64), primary_key=True)  # the job id
    user_id = Column(String(36), nullable=False, index=True)
    kind = Column(String(8), nullable=False)
    role = Column(String(8), nullable=False, default="square")  # square | 3d | spatial
    # What the job was made from: a staged upload, or (3d / spatial of a render) another job.
    source_stage_id = Column(String(64), nullable=True)
    source_job_id = Column(String(64), nullable=True)
    filename = Column(String(255), nullable=True)
    status = Column(String(12), nullable=False, default="working")  # working | ready | failed | cancelled
    kept = Column(Boolean, nullable=False, default=False)
    file_name = Column(String(80), nullable=True)
    preview_name = Column(String(80), nullable=True)
    thumb_name = Column(String(80), nullable=True)
    post_id = Column(String(36), nullable=True)
    # The 3D layout an upscaled 3D upload keeps ("sbs" / "tb"); None for 2D results.
    stereo_layout = Column(String(8), nullable=True)
    # The projection an upscaled 180° / 360° upload keeps; None is flat.
    projection = Column(String(16), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    finished_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (Index("ix_user_renders_user_created", "user_id", "created_at"),)


class Conversation(Base):
    __tablename__ = "conversations"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    kind = Column(String(16), nullable=False, default="direct", index=True)
    direct_key = Column(String(80), nullable=False, unique=True, index=True)
    requester_id = Column(String(36), ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    state = Column(String(16), nullable=False, default="pending", index=True)
    latest_message_id = Column(String(36), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    accepted_at = Column(DateTime(timezone=True), nullable=True)
    declined_at = Column(DateTime(timezone=True), nullable=True)

    members = relationship("ConversationMember", cascade="all, delete-orphan", back_populates="conversation")
    messages = relationship("DirectMessage", cascade="all, delete-orphan", back_populates="conversation")
    requester = relationship("User")


class ConversationMember(Base):
    __tablename__ = "conversation_members"

    conversation_id = Column(
        String(36),
        ForeignKey("conversations.id", ondelete="CASCADE"),
        primary_key=True,
    )
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    joined_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    last_read_at = Column(DateTime(timezone=True), nullable=True)
    last_read_message_id = Column(String(36), nullable=True)

    conversation = relationship("Conversation", back_populates="members")
    user = relationship("User")

    __table_args__ = (Index("ix_conversation_members_user", "user_id", "conversation_id"),)


class DirectMessage(Base):
    __tablename__ = "direct_messages"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    conversation_id = Column(
        String(36),
        ForeignKey("conversations.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    sender_id = Column(String(36), ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    kind = Column(String(16), nullable=False, default="text", index=True)
    payload_ciphertext = Column(Text, nullable=False, default="")
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="SET NULL"), nullable=True, index=True)
    pack_id = Column(String(36), ForeignKey("reel_packs.id", ondelete="SET NULL"), nullable=True, index=True)
    client_id = Column(String(64), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)
    deleted_at = Column(DateTime(timezone=True), nullable=True, index=True)

    conversation = relationship("Conversation", back_populates="messages")
    sender = relationship("User")
    post = relationship("Post")
    pack = relationship("ReelPack")

    __table_args__ = (
        UniqueConstraint("sender_id", "client_id", name="uq_direct_message_sender_client"),
        CheckConstraint(
            "NOT (post_id IS NOT NULL AND pack_id IS NOT NULL)",
            name="ck_direct_message_single_attachment",
        ),
        Index("ix_direct_messages_conversation_created", "conversation_id", "created_at", "id"),
    )


class MessageEvent(Base):
    __tablename__ = "message_events"

    id = Column(Integer, primary_key=True, autoincrement=True)
    recipient_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    conversation_id = Column(
        String(36),
        ForeignKey("conversations.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    message_id = Column(String(36), ForeignKey("direct_messages.id", ondelete="SET NULL"), nullable=True)
    event_type = Column(String(32), nullable=False, index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)

    __table_args__ = (Index("ix_message_events_recipient_id_id", "recipient_id", "id"),)


class CreditAccount(Base):
    __tablename__ = "credit_accounts"

    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    available_balance = Column(Integer, nullable=False, default=0)
    reserved_balance = Column(Integer, nullable=False, default=0)
    lifetime_purchased = Column(Integer, nullable=False, default=0)
    lifetime_earned = Column(Integer, nullable=False, default=0)
    lifetime_spent = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)

    __table_args__ = (
        CheckConstraint("reserved_balance >= 0", name="ck_credit_account_reserved_nonnegative"),
    )


class CreditLedgerEntry(Base):
    __tablename__ = "credit_ledger_entries"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    entry_type = Column(String(32), nullable=False, index=True)
    source = Column(String(32), nullable=False, index=True)
    delta_available = Column(Integer, nullable=False, default=0)
    delta_reserved = Column(Integer, nullable=False, default=0)
    balance_available = Column(Integer, nullable=False)
    balance_reserved = Column(Integer, nullable=False)
    reference_type = Column(String(32), nullable=True, index=True)
    reference_id = Column(String(128), nullable=True, index=True)
    idempotency_key = Column(String(160), nullable=False, index=True)
    details = Column(JSON, nullable=False, default=dict)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, index=True)

    __table_args__ = (
        CheckConstraint(
            "delta_available != 0 OR delta_reserved != 0",
            name="ck_credit_ledger_nonzero_delta",
        ),
        UniqueConstraint("idempotency_key", name="uq_credit_ledger_entries_idempotency_key"),
    )


@event.listens_for(CreditLedgerEntry, "before_update")
def _credit_ledger_no_update(_mapper, _connection, _target):
    raise ValueError("Credit ledger entries are immutable")


@event.listens_for(CreditLedgerEntry, "before_delete")
def _credit_ledger_no_delete(_mapper, _connection, _target):
    raise ValueError("Credit ledger entries are immutable")


class BillingQuote(Base):
    __tablename__ = "billing_quotes"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    kind = Column(String(16), nullable=False, index=True)
    stage_id = Column(String(64), nullable=False, index=True)
    parameter_hash = Column(String(64), nullable=False)
    parameters = Column(JSON, nullable=False)
    pricing_snapshot = Column(JSON, nullable=False)
    provider_cost_microusd = Column(Integer, nullable=False)
    credits = Column(Integer, nullable=False)
    stage_fingerprint = Column(JSON, nullable=True)
    status = Column(String(16), nullable=False, default="active", index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    expires_at = Column(DateTime(timezone=True), nullable=False, index=True)
    consumed_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        CheckConstraint("provider_cost_microusd >= 0", name="ck_billing_quote_cost_nonnegative"),
        CheckConstraint("credits >= 0", name="ck_billing_quote_credits_nonnegative"),
        Index("ix_billing_quotes_user_status_expiry", "user_id", "status", "expires_at"),
    )


class CloudGenerationBilling(Base):
    __tablename__ = "cloud_generation_billings"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    job_id = Column(String(32), nullable=False, index=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    quote_id = Column(String(36), ForeignKey("billing_quotes.id", ondelete="RESTRICT"), nullable=True, unique=True)
    kind = Column(String(16), nullable=False, index=True)
    payment_source = Column(String(16), nullable=False, index=True)
    status = Column(String(24), nullable=False, default="reserved", index=True)
    reserved_credits = Column(Integer, nullable=False, default=0)
    captured_credits = Column(Integer, nullable=False, default=0)
    released_credits = Column(Integer, nullable=False, default=0)
    error_code = Column(String(64), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)
    completed_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        CheckConstraint("reserved_credits >= 0", name="ck_cloud_billing_reserved_nonnegative"),
        CheckConstraint("captured_credits >= 0", name="ck_cloud_billing_captured_nonnegative"),
        CheckConstraint("released_credits >= 0", name="ck_cloud_billing_released_nonnegative"),
        Index("ix_cloud_generation_user_created", "user_id", "created_at"),
        UniqueConstraint("job_id", name="uq_cloud_generation_billings_job_id"),
    )


class CloudGenerationStage(Base):
    __tablename__ = "cloud_generation_stages"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    billing_id = Column(
        String(36), ForeignKey("cloud_generation_billings.id", ondelete="CASCADE"), nullable=False, index=True
    )
    stage_name = Column(String(24), nullable=False)
    sequence = Column(Integer, nullable=False)
    model_id = Column(String(200), nullable=False)
    status = Column(String(24), nullable=False, default="reserved", index=True)
    provider_cost_microusd = Column(Integer, nullable=False)
    reserved_credits = Column(Integer, nullable=False)
    captured_credits = Column(Integer, nullable=False, default=0)
    released_credits = Column(Integer, nullable=False, default=0)
    fal_request_id = Column(String(160), nullable=True, index=True)
    provider = Column(String(16), nullable=False, default="fal", server_default="fal")
    submitted_at = Column(DateTime(timezone=True), nullable=True)
    settled_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)

    __table_args__ = (
        UniqueConstraint("billing_id", "sequence", name="uq_cloud_stage_billing_sequence"),
        CheckConstraint("reserved_credits >= 0", name="ck_cloud_stage_reserved_nonnegative"),
        CheckConstraint("captured_credits >= 0", name="ck_cloud_stage_captured_nonnegative"),
        CheckConstraint("released_credits >= 0", name="ck_cloud_stage_released_nonnegative"),
        UniqueConstraint("fal_request_id", name="uq_cloud_generation_stages_fal_request_id"),
    )


class ExtendPlusJob(Base):
    __tablename__ = "extend_plus_jobs"

    id = Column(String(32), primary_key=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    status = Column(String(16), nullable=False, index=True)
    phase = Column(String(32), nullable=True)
    progress = Column(Float, nullable=False, default=0, server_default="0")
    backend = Column(String(24), nullable=True)
    remote_id = Column(String(160), nullable=True, index=True)
    attempts = Column(Integer, nullable=False, default=0, server_default="0")
    claimed_at = Column(DateTime(timezone=True), nullable=True)
    heartbeat_at = Column(DateTime(timezone=True), nullable=True)
    last_polled_at = Column(DateTime(timezone=True), nullable=True)
    expires_at = Column(DateTime(timezone=True), nullable=True)
    queued_deadline_at = Column(DateTime(timezone=True), nullable=True)
    run_deadline_at = Column(DateTime(timezone=True), nullable=True)
    cancel_requested = Column(Boolean, nullable=False, default=False, server_default=false())
    params = Column(JSON, nullable=True)
    source_rel = Column(String(255), nullable=True)
    source_key = Column(String(255), nullable=True)
    result_prefix = Column(String(255), nullable=True)
    result = Column(JSON, nullable=True)
    gpu_seconds = Column(Float, nullable=True)
    provider_cost_microusd = Column(Integer, nullable=True)
    error_code = Column(String(40), nullable=True)
    error_detail = Column(String(500), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)
    started_at = Column(DateTime(timezone=True), nullable=True)
    finished_at = Column(DateTime(timezone=True), nullable=True)


class StripePurchase(Base):
    __tablename__ = "stripe_purchases"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    pack_id = Column(String(32), nullable=False)
    stripe_price_id = Column(String(128), nullable=False)
    checkout_session_id = Column(String(128), nullable=False, index=True)
    payment_intent_id = Column(String(128), nullable=True, index=True)
    amount_total_cents = Column(Integer, nullable=False)
    currency = Column(String(3), nullable=False, default="usd")
    credits = Column(Integer, nullable=False)
    amount_refunded_cents = Column(Integer, nullable=False, default=0)
    credits_revoked = Column(Integer, nullable=False, default=0)
    status = Column(String(24), nullable=False, default="created", index=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    fulfilled_at = Column(DateTime(timezone=True), nullable=True)
    reversed_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        UniqueConstraint("checkout_session_id", name="uq_stripe_purchases_checkout_session_id"),
        UniqueConstraint("payment_intent_id", name="uq_stripe_purchases_payment_intent_id"),
    )


class StripeEvent(Base):
    __tablename__ = "stripe_events"

    event_id = Column(String(128), primary_key=True)
    event_type = Column(String(80), nullable=False, index=True)
    payload_hash = Column(String(64), nullable=False)
    status = Column(String(24), nullable=False, default="processing", index=True)
    error = Column(String(500), nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    processed_at = Column(DateTime(timezone=True), nullable=True)


class FalCredential(Base):
    __tablename__ = "fal_credentials"

    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    ciphertext = Column(Text, nullable=False)
    key_hint = Column(String(16), nullable=False, default="")
    key_version = Column(Integer, nullable=False, default=1)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, onupdate=utcnow)


class ReelRewardClaim(Base):
    __tablename__ = "reel_reward_claims"

    id = Column(String(36), primary_key=True, default=uuid4_string)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    post_id = Column(String(36), ForeignKey("posts.id", ondelete="CASCADE"), nullable=False, index=True)
    impression_id = Column(
        String(36), ForeignKey("recommendation_impressions.id", ondelete="SET NULL"), nullable=True, index=True
    )
    utc_date = Column(String(10), nullable=False, index=True)
    ip_hash = Column(String(64), nullable=False, index=True)
    media_type = Column(String(16), nullable=False)
    foreground_ms = Column(Integer, nullable=False)
    duration_ms = Column(Integer, nullable=True)
    awarded_credit = Column(Boolean, nullable=False, default=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)

    __table_args__ = (
        UniqueConstraint("user_id", "post_id", "utc_date", name="uq_reel_reward_user_post_day"),
        Index("ix_reel_reward_user_day", "user_id", "utc_date", "created_at"),
        Index("ix_reel_reward_ip_day", "ip_hash", "utc_date", "created_at"),
    )


class ProcessMetrics(Base):
    """Each reader process's request window, for the writer's alert watchdog and
    /admin Overview (server/metrics.py). One row per process, replaced every
    FLUSH_S (15 s); never per request."""

    __tablename__ = "process_metrics"

    process_key = Column(String(120), primary_key=True)
    role = Column(String(16), nullable=False)
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow)
    payload = Column(JSON, nullable=False)
