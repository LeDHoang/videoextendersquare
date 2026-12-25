"""Accounts, profiles, feeds, post interactions, search, and event APIs."""

from __future__ import annotations

import base64
import io
import json
import logging
import math
import os
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import JSONResponse
from PIL import Image, ImageOps
from pydantic import BaseModel, ConfigDict, EmailStr, Field, StrictBool, model_validator
from sqlalchemy import and_, func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload, selectinload

from server import settings, word_filter
from server.settings import env_int
from server.billing.service import flag_enabled, grant_credits
from server import media_store
from server.media_store import public_url
from server.read_limit import HEAVY_READ
from server import media as media_service
from server.social.auth import (
    AuthContext,
    aware,
    cancel_email_change,
    clear_auth_cookies,
    create_auth_session,
    device_cookie,
    ensure_anonymous_cookie,
    get_optional_auth,
    hash_password,
    normalize_email,
    normalize_username,
    private_user,
    public_user,
    rate_limiter,
    request_identity,
    require_auth,
    require_auth_csrf,
    set_auth_cookies,
    set_device_cookie,
    token_hash,
    validate_origin,
    validate_csrf,
    validate_password,
    validate_username,
    verify_password,
)
from server.social.database import get_db
from server.social.geometry import GeometryError, check_geometry, normalize_geometry
from server.social.notices import unread_count as unread_notices
from server.social.email import (
    send_account_exists_email,
    send_password_changed_email,
    send_verification_email,
    verification_ttl_minutes,
)
from server.social.models import (
    AuthSession,
    Comment,
    CommentLike,
    EmailVerificationToken,
    Follow,
    Post,
    PostLike,
    PostSave,
    PushToken,
    ReelPackView,
    User,
    UserBlock,
    ViewDedup,
    utcnow,
)
from server.social.safety import blocked_user_ids, users_blocked
from server.social.turnstile import verify_turnstile
from server.social.services import (
    COMMENTS_PAGE,
    COMMENTS_PAGE_MAX,
    apply_cursor,
    can_delete_comment,
    clamp_playback,
    comments_cursor,
    create_or_update_post,
    encode_cursor,
    event_dict_is_valid,
    get_post_by_reference,
    invalidate_reel_records,
    PENDING_POST_STATUSES,
    owner_pending_post,
    pending_post_card,
    post_card,
    record_event,
    serialize_comment,
    stereo_half_for,
    sync_post_tags,
    tag_slug,
    viewer_post_state,
    visible_comments,
)

logger = logging.getLogger(__name__)
router = APIRouter(tags=["social"])
AVATAR_DIR = Path("data/avatars")
MAX_AVATAR_BYTES = 5 * 1024 * 1024
PACK_VIEW_WINDOW_MINUTES = 10
REGISTRATION_ENABLED = os.environ.get("SX_REGISTRATION_ENABLED", "1").lower() not in {"0", "false", "no"}
# Version of the Terms of Service / Privacy Policy a new account agrees to. Bump it together with the
# effective date on web/src/pages/TermsPage.jsx and PrivacyPage.jsx so each user row shows what they accepted.
TERMS_VERSION = "2026-10-20"
AGE_NOT_CONFIRMED = "You must confirm that you are 13 or older."


def registration_enabled() -> bool:
    """Runtime read of the invite-only flag (module constant is import-time)."""
    return os.environ.get("SX_REGISTRATION_ENABLED", "1").lower() not in {"0", "false", "no"}


def registration_allowlist() -> set[str]:
    """Explicit invite allowlist: comma-separated emails, casefolded."""
    return {
        normalize_email(value)
        for value in os.environ.get("SX_REGISTRATION_ALLOWLIST", "").split(",")
        if value.strip()
    }


def is_registration_allowlisted(email_norm: str) -> bool:
    try:
        return bool(email_norm) and normalize_email(str(email_norm)) in registration_allowlist()
    except Exception:
        return False


_DUMMY_PASSWORD_HASH: str | None = None


def _verify_dummy_password(password: str) -> None:
    """Run an argon2 verification so unknown-user logins cost the same time.

    Prevents account-enumeration via response timing: without this, unknown
    identifiers short-circuit before the argon2 delay while known users pay
    it. The result is always discarded; the caller still returns the generic
    INVALID_CREDENTIALS error.
    """
    global _DUMMY_PASSWORD_HASH
    if _DUMMY_PASSWORD_HASH is None:
        _DUMMY_PASSWORD_HASH = hash_password("dummy-timing-alignment-password")
    try:
        verify_password(_DUMMY_PASSWORD_HASH, password or "")
    except Exception:
        pass


def configured_role(email: str) -> str:
    """Role the env lists give this email. Usernames are not matched: anyone can
    register a free one, while an email is proven by the sign-up link."""
    email = email.casefold()
    admins = {
        value.strip().casefold()
        for value in os.environ.get("SX_ADMIN_USERS", "").split(",")
        if value.strip()
    }
    moderators = {
        value.strip().casefold()
        for value in os.environ.get("SX_MODERATOR_USERS", "").split(",")
        if value.strip()
    }
    return "admin" if email in admins else "moderator" if email in moderators else "user"


ROLE_RANKS = {"user": 0, "moderator": 1, "admin": 2}


def role_rank(role: str | None) -> int:
    return ROLE_RANKS.get(role or "user", 0)


def bootstrap_role(user: User) -> None:
    """Raise a user to the role SX_ADMIN_USERS / SX_MODERATOR_USERS give them; never lower it.

    The env lists only bootstrap staff. Roles granted or removed in the admin
    console live in the database and survive the next sign-in.
    """
    assigned_role = configured_role(user.email or "")
    if role_rank(assigned_role) > role_rank(user.role):
        user.role = assigned_role


def error(status: int, code: str, message: str, field: str | None = None):
    detail = {"code": code, "message": message}
    if field:
        detail["field"] = field
    raise HTTPException(status_code=status, detail=detail)


def auth_user_id(context) -> str | None:
    return context.user.id if isinstance(context, AuthContext) else None


def encode_relationship_cursor(row: Follow) -> str:
    payload = json.dumps(
        {"created_at": row.created_at.isoformat(), "id": row.id},
        separators=(",", ":"),
    ).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def decode_relationship_cursor(value: str | None) -> tuple[datetime, str] | None:
    if not value:
        return None
    try:
        padded = value + "=" * (-len(value) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
        created_at = datetime.fromisoformat(str(data["created_at"]).replace("Z", "+00:00"))
        if created_at.tzinfo is None:
            created_at = created_at.replace(tzinfo=timezone.utc)
        return created_at, str(data["id"])
    except (KeyError, TypeError, ValueError):
        return None


def relationship_page(
    db: Session,
    *,
    user: User,
    kind: str,
    viewer_id: str | None,
    cursor: str | None,
    limit: int,
) -> dict:
    if kind == "followers":
        query = db.query(Follow, User).join(User, Follow.follower_id == User.id).filter(
            Follow.followee_id == user.id,
            User.status == "active",
        )
    else:
        query = db.query(Follow, User).join(User, Follow.followee_id == User.id).filter(
            Follow.follower_id == user.id,
            User.status == "active",
        )
    decoded = decode_relationship_cursor(cursor)
    hidden_ids = blocked_user_ids(db, viewer_id)
    if hidden_ids:
        query = query.filter(~User.id.in_(hidden_ids))
    if decoded:
        created_at, relationship_id = decoded
        query = query.filter(
            or_(
                Follow.created_at < created_at,
                and_(Follow.created_at == created_at, Follow.id < relationship_id),
            )
        )
    bounded = max(1, min(int(limit), 50))
    rows = query.order_by(Follow.created_at.desc(), Follow.id.desc()).limit(bounded + 1).all()
    has_more = len(rows) > bounded
    rows = rows[:bounded]
    users = [row[1] for row in rows]
    following_ids: set[str] = set()
    if viewer_id and users:
        ids = [candidate.id for candidate in users]
        following_ids = {
            value[0]
            for value in db.query(Follow.followee_id)
            .filter(Follow.follower_id == viewer_id, Follow.followee_id.in_(ids))
            .all()
        }
    return {
        "users": [public_user(candidate, viewer_id, candidate.id in following_ids) for candidate in users],
        "next_cursor": encode_relationship_cursor(rows[-1][0]) if has_more and rows else None,
    }


def get_target_user(db: Session, username: str) -> User:
    user = db.query(User).filter(
        User.username_norm == normalize_username(username),
        User.status == "active",
    ).first()
    if not user:
        error(404, "USER_NOT_FOUND", "Profile not found.")
    return user


def get_target_post(db: Session, post_id: str) -> Post:
    post = get_post_by_reference(db, post_id=post_id)
    if not post:
        error(404, "POST_NOT_FOUND", "Post not found.")
    return post


def relationship_state(db: Session, viewer_id: str | None, target_id: str) -> bool:
    if not viewer_id or viewer_id == target_id:
        return False
    return db.query(Follow.id).filter(
        Follow.follower_id == viewer_id,
        Follow.followee_id == target_id,
    ).first() is not None



def ensure_post_interaction_allowed(db: Session, viewer_id: str | None, post: Post) -> None:
    if post.owner.status != "active" or users_blocked(db, viewer_id, post.owner_id):
        error(404, "POST_NOT_FOUND", "Post not found.")


def get_visible_post(db: Session, post_id: str, viewer_id: str | None) -> Post:
    post = get_target_post(db, post_id)
    ensure_post_interaction_allowed(db, viewer_id, post)
    return post


def get_visible_comment(db: Session, comment_id: str, viewer_id: str | None) -> Comment:
    comment = db.query(Comment).options(joinedload(Comment.author), joinedload(Comment.post)).filter(
        Comment.id == comment_id,
        Comment.deleted_at.is_(None),
    ).first()
    if not comment:
        error(404, "COMMENT_NOT_FOUND", "Comment not found.")
    post = get_visible_post(db, comment.post_id, viewer_id)
    if not post.comments_enabled or comment.author.status != "active" or users_blocked(db, viewer_id, comment.author_id):
        error(404, "COMMENT_NOT_FOUND", "Comment not found.")
    return comment

def media_card(
    post: Post,
    db: Session,
    viewer_id: str | None = None,
    state: tuple[set[str], set[str], set[str], dict[str, int]] | None = None,
) -> dict:

    card = post_card(post, db, viewer_id, state)
    files = post.media_files
    source = Path("output") / post.media_path
    card["filename"] = source.name
    card["folder"] = source.parent.name if source.parent != Path("output") else "root"
    try:
        if files is not None:
            card["size"] = media_service.human_bytes(files[post.media_path]["bytes"])
        else:
            card["size"] = media_service.human_bytes(source.stat().st_size)
    except (OSError, AttributeError, KeyError):
        card["size"] = ""
    stereo = (post.stereo_layout or "mono") != "mono"
    if post.media_type == "image":
        # The tile from post_card: the WebP tile, else the poster (a 3D
        # still's left-eye one), else the full image.
        card["poster_url"] = card.get("poster_url") or card["url"]
        card["preview_url"] = card["poster_url"]
        card["codec"] = "IMG"
        return card
    # Grid assets of a 3D video come from its left-eye rendition.
    grid_source = source
    if stereo and not card.get("stereo_crop"):
        grid_source = media_service.mono_sibling_path(str(source))

    def sibling_url(path: Path) -> str | None:
        try:
            if media_service.has_media_file(path, files):
                rel = path.resolve().relative_to(Path("output").resolve()).as_posix()
                return public_url(rel)
        except (OSError, ValueError):
            return None
        return None

    card["preview_url"] = sibling_url(media_service.explore_preview_path(str(grid_source)))
    card["poster_url"] = sibling_url(media_service.explore_poster_path(str(grid_source)))
    try:
        card["codec"] = media_service.video_codec(str(source), files).upper()
    except Exception:
        card["codec"] = ""
    return card


def post_query(db: Session, *, include_private_of: str | None = None):
    """Published posts that may be listed: public ones, plus the private posts
    of ``include_private_of`` (the owner looking at their own posts)."""
    from server.social.models import PostTag

    listed = Post.visibility == "public"
    if include_private_of:
        listed = or_(listed, and_(Post.visibility == "private", Post.owner_id == include_private_of))
    return db.query(Post).options(
        joinedload(Post.owner),
        selectinload(Post.tags).selectinload(PostTag.tag),
        selectinload(Post.slides),
    ).filter(Post.status == "published", Post.deleted_at.is_(None), listed)


class RegisterRequest(BaseModel):
    email: EmailStr
    username: str
    password: str
    display_name: str = ""
    # Strict so only a real JSON true counts as consent ("yes"/1 are rejected).
    accept_terms: StrictBool = False
    confirm_age: StrictBool = False
    # Cloudflare Turnstile response; checked only when SX_TURNSTILE_SECRET is set.
    turnstile_token: str | None = None
    # Honeypot: hidden in the SPA, so a non-empty value means a bot.
    website: str = ""
    # The phone app asks for these; the web form does not yet. Only the age band is stored.
    birth_year: int | None = Field(None, ge=1900, le=9999)
    birth_month: int | None = Field(None, ge=1, le=12)
    # What the app store says about the person, when it says something.
    age_band: Literal["13-15", "16-17", "18+"] | None = None


class VerifyEmailRequest(BaseModel):
    token: str
    # Only say whose link it is, and leave it unused: the phone app asks before it signs in to an
    # account that was not made on that phone.
    peek: bool = False


class ResendVerificationRequest(BaseModel):
    email: EmailStr
    turnstile_token: str | None = None


class LoginRequest(BaseModel):
    identifier: str
    password: str
    turnstile_token: str | None = None


class PasswordChangeRequest(BaseModel):
    current_password: str
    new_password: str


class TermsAcceptRequest(BaseModel):
    # The version the notice named, so a text that changed meanwhile is not accepted unseen.
    version: str
    accept_terms: StrictBool = False
    confirm_age: StrictBool = False


class ProfileUpdateRequest(BaseModel):
    display_name: str | None = None
    bio: str | None = None
    website: str | None = None


class LensLabel(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["fisheye", "eac"]
    fov: float | None = Field(None, ge=180, le=230)
    circle: float | None = Field(None, ge=0.5, le=1.2)
    arrangement: Literal["sbs", "tb", "mono", "360"] | None = None
    top: bool = False

    @model_validator(mode="after")
    def _fisheye_needs_arrangement(self):
        if self.kind == "fisheye" and self.arrangement is None:
            raise ValueError("A fisheye lens needs an arrangement.")
        return self


class TiltLabel(BaseModel):
    model_config = ConfigDict(extra="forbid")

    pitch: float = Field(0, ge=-90, le=90)
    roll: float = Field(0, ge=-180, le=180)


class GeometryLabels(BaseModel):
    model_config = ConfigDict(extra="forbid")

    eye_order: Literal["lr", "rl"] = "lr"
    pixel_aspect: float = Field(1, ge=0.25, le=4)
    tilt: TiltLabel | None = None
    lens: LensLabel | None = None


class PostUpdateRequest(BaseModel):
    title: str | None = None
    caption: str | None = None
    tags: list[str] | None = None
    location: dict | None = None
    visibility: Literal["public", "private"] | None = None
    comments_enabled: bool | None = None
    projection: Literal["flat", "equirect180", "equirect360"] | None = None
    stereo_layout: Literal["mono", "sbs", "tb"] | None = None
    # A flat SBS / TB post's eyes: squeezed to half width, full width, or
    # "auto" to follow the frame (16:9 / 9:16 are half). None keeps it.
    stereo_half: Literal["auto", "half", "full"] | None = None
    # Geometry labels for the player. Present replaces the stored labels
    # whole; {} resets them to neutral. None keeps them.
    geometry: GeometryLabels | None = None


class CommentRequest(BaseModel):
    text: str
    timestamp: float | None = None
    parent_id: str | None = None


class ViewRequest(BaseModel):
    watch_ms: int = Field(default=0, ge=0)
    foreground_ms: int | None = Field(default=None, ge=0)
    duration_ms: int | None = Field(default=None, ge=0)
    watch_ratio: float | None = None
    position_ms: int | None = Field(default=None, ge=0)
    completed: bool = False
    navigation_reason: str | None = None
    playback_quality: dict = Field(default_factory=dict)
    client_occurred_at: datetime | None = None
    recommendation_impression_id: str | None = None
    pack_id: str | None = None
    source: str = "reels"
    client_event_id: str | None = None
    context: dict = Field(default_factory=dict)


class EventRequest(BaseModel):
    event_type: str
    post_id: str | None = None
    pack_id: str | None = None
    watch_ms: int | None = Field(default=None, ge=0)
    foreground_ms: int | None = Field(default=None, ge=0)
    duration_ms: int | None = Field(default=None, ge=0)
    watch_ratio: float | None = None
    position_ms: int | None = Field(default=None, ge=0)
    completed: bool = False
    navigation_reason: str | None = None
    playback_quality: dict = Field(default_factory=dict)
    client_occurred_at: datetime | None = None
    recommendation_impression_id: str | None = None
    source: str = "unknown"
    client_event_id: str | None = None
    context: dict = Field(default_factory=dict)


class RecommendationFeedbackRequest(BaseModel):
    action: str
    post_id: str | None = None
    creator_id: str | None = None
    recommendation_impression_id: str | None = None
    client_event_id: str | None = None


AGE_BANDS = ("13-15", "16-17", "18+")


def signup_age_band(req: RegisterRequest) -> str | None:
    """The lower of the typed age and the store's; None when neither was sent. Refuses anyone under 13."""
    bands = [req.age_band] if req.age_band else []
    if req.birth_year is not None:
        now = utcnow()
        # The day is not asked, so the birthday counts from the month after it.
        age = now.year - req.birth_year - (now.month <= (req.birth_month or 12))
        if age < 13:
            error(403, "UNDER_AGE", "You can't create an account.", "birth_year")
        bands.append(AGE_BANDS[(age >= 16) + (age >= 18)])
    return min(bands, key=AGE_BANDS.index, default=None)


def _issue_verification_token(db: Session, user: User) -> str:
    """Retire older links for ``user`` and store a fresh one; returns the raw token."""
    now = utcnow()
    db.query(EmailVerificationToken).filter(
        EmailVerificationToken.user_id == user.id,
        EmailVerificationToken.used_at.is_(None),
    ).update({EmailVerificationToken.used_at: now}, synchronize_session=False)
    raw_token = secrets.token_urlsafe(40)
    db.add(
        EmailVerificationToken(
            user_id=user.id,
            token_hash=token_hash(raw_token),
            expires_at=now + timedelta(minutes=verification_ttl_minutes()),
        )
    )
    db.commit()
    return raw_token


def _deliver_verification_email(recipient: str, raw_token: str) -> None:
    try:
        send_verification_email(recipient, raw_token)
    except Exception:
        logger.exception("Verification email delivery failed")


def _expose_verification_token() -> bool:
    return os.environ.get("SX_PASSWORD_RESET_EXPOSE_TOKEN", "0").lower() in {"1", "true", "yes"}


def _verification_accepted(raw_token: str | None = None) -> JSONResponse:
    payload = {"verification_sent": True}
    if raw_token and _expose_verification_token():
        payload["debug_token"] = raw_token
    return JSONResponse(payload, status_code=202)


REGISTER_EXISTING_EMAILS_PER_DAY = 3


def _deliver_account_exists_email(recipient: str) -> None:
    try:
        send_account_exists_email(recipient)
    except Exception:
        logger.exception("Account-exists email delivery failed")


def _notify_existing_owner(db: Session, existing: User, background_tasks: BackgroundTasks) -> None:
    """Sign-up named an address that already has an account. The response stays the
    same as for a new address; the owner hears about it by email instead. The cap is
    silent, so it cannot be used to tell the two cases apart either."""
    key = f"register-existing:{existing.email_norm}"
    if rate_limiter.count(key, 24 * 60 * 60) >= REGISTER_EXISTING_EMAILS_PER_DAY:
        return
    rate_limiter.record(key, 24 * 60 * 60)
    if existing.account_type != "real":
        return
    recipient = existing.email or existing.email_norm
    if existing.status == "pending":
        # The owner never confirmed: a new link is the useful answer.
        background_tasks.add_task(_deliver_verification_email, recipient, _issue_verification_token(db, existing))
    else:
        background_tasks.add_task(_deliver_account_exists_email, recipient)


def _signup_accepted(raw_token: str | None, device_raw: str, device_minted: bool) -> JSONResponse:
    response = _verification_accepted(raw_token)
    if device_minted:
        set_device_cookie(response, device_raw)
    return response


def drop_pending_user(db: Session, user: User) -> None:
    """Delete a sign-up nobody confirmed, with its links (the caller commits)."""
    db.query(EmailVerificationToken).filter(
        EmailVerificationToken.user_id == user.id,
    ).delete(synchronize_session=False)
    db.delete(user)


def _clear_expired_pending(db: Session, email: str, username: str) -> None:
    """Drop pending users holding this email/username whose verification lapsed."""
    rows = db.query(User).filter(
        User.status == "pending",
        or_(User.email_norm == email, User.username_norm == username),
    ).all()
    now = utcnow()
    for row in rows:
        latest = db.query(func.max(EmailVerificationToken.expires_at)).filter(
            EmailVerificationToken.user_id == row.id,
        ).scalar()
        if latest is not None and aware(latest) > now:
            continue
        drop_pending_user(db, row)
    db.commit()


@router.post("/api/auth/register", status_code=202)
def register(
    req: RegisterRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
):
    validate_origin(request)
    if req.website.strip():
        # Honeypot: only bots fill the hidden field. Look like success, create nothing.
        return _verification_accepted()
    email_for_gate = normalize_email(str(req.email))
    is_open = REGISTRATION_ENABLED and registration_enabled()
    if not is_open and not is_registration_allowlisted(email_for_gate):
        error(403, "REGISTRATION_DISABLED", "New account registration is disabled.")
    rate_limiter.check(db, f"register-ip:{request_identity(request)}", 5, 60 * 60)
    # One browser cannot farm accounts by rotating emails: the signed device cookie
    # survives across signups (clearing it still leaves the IP limit above).
    device_raw, device_minted = device_cookie(request)
    device_hash = token_hash(device_raw)
    rate_limiter.check(db, f"register-device:{device_hash}", env_int("SX_REGISTER_DEVICE_HOURLY", 3, minimum=1), 60 * 60)
    rate_limiter.check(db, f"register-device-day:{device_hash}", env_int("SX_REGISTER_DEVICE_DAILY", 5, minimum=1), 24 * 60 * 60)
    if req.accept_terms is not True:
        error(400, "TERMS_NOT_ACCEPTED", "You must agree to the Terms of Service and Privacy Policy.", "accept_terms")
    age_band = signup_age_band(req)
    # An age of 13 or more, from the app, says the same as the box on the website.
    if age_band is None and req.confirm_age is not True:
        error(400, "AGE_NOT_CONFIRMED", AGE_NOT_CONFIRMED, "confirm_age")
    verify_turnstile(req.turnstile_token, request_identity(request), "signup")
    email = normalize_email(str(req.email))
    username = validate_username(req.username)
    password = validate_password(req.password)
    display_name = (req.display_name.strip() or username)[:60]
    word_filter.check("username", username)
    word_filter.check("display_name", display_name)
    rate_limiter.check(db, f"register-account:{email}:{username}", 3, 60 * 60)
    _clear_expired_pending(db, email, username)
    # Usernames are public, so a taken one may say so. A taken email may not: that
    # answer is the same 202 as a new sign-up, after the same password hash.
    if db.query(User.id).filter(User.username_norm == username).first():
        error(409, "USERNAME_TAKEN", "This username is already taken.", "username")
    password_hash = hash_password(password)
    existing = db.query(User).filter(User.email_norm == email).first()
    if existing:
        _notify_existing_owner(db, existing, background_tasks)
        return _signup_accepted(None, device_raw, device_minted)
    user = User(
        email=email,
        email_norm=email,
        username=username,
        username_norm=username,
        password_hash=password_hash,
        display_name=display_name,
        account_type="real",
        role=configured_role(email),
        status="pending",
        terms_version=TERMS_VERSION,
        terms_accepted_at=utcnow(),
        age_band=age_band,
        age_confirmed_at=utcnow(),
    )
    db.add(user)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        if db.query(User.id).filter(User.username_norm == username).first():
            error(409, "USERNAME_TAKEN", "This username is already taken.", "username")
        existing = db.query(User).filter(User.email_norm == email).first()
        if existing:
            _notify_existing_owner(db, existing, background_tasks)
            return _signup_accepted(None, device_raw, device_minted)
        error(409, "ACCOUNT_CONFLICT", "The account details are already in use.")
    db.refresh(user)
    raw_token = _issue_verification_token(db, user)
    background_tasks.add_task(_deliver_verification_email, email, raw_token)
    return _signup_accepted(raw_token, device_raw, device_minted)


@router.post("/api/auth/verify-email")
def verify_email(req: VerifyEmailRequest, request: Request, db: Session = Depends(get_db)):
    validate_origin(request)
    rate_limiter.check(db, f"verify-email:{request_identity(request)}", 12, 15 * 60)
    row = db.query(EmailVerificationToken).filter(
        EmailVerificationToken.token_hash == token_hash(str(req.token or "").strip()),
        EmailVerificationToken.used_at.is_(None),
        EmailVerificationToken.expires_at > utcnow(),
    ).first()
    user = db.get(User, row.user_id) if row else None
    if not row or not user or user.status != "pending" or user.account_type != "real":
        error(400, "INVALID_VERIFICATION_TOKEN", "This verification link is invalid or expired.")
    if req.peek:
        return {"username": user.username}
    now = utcnow()
    user.status = "active"
    bootstrap_role(user)
    db.query(EmailVerificationToken).filter(
        EmailVerificationToken.user_id == user.id,
        EmailVerificationToken.used_at.is_(None),
    ).update({EmailVerificationToken.used_at: now}, synchronize_session=False)
    starter = env_int("SX_STARTER_CREDITS", 0, minimum=0)
    if starter and flag_enabled("SX_CREDITS_ENABLED"):
        # Idempotent per user: the key blocks a second grant on any path.
        grant_credits(db, user.id, starter, source="earned", idempotency_key=f"starter:{user.id}", details={"reason": "starter"})
    db.commit()
    db.refresh(user)
    device_raw, device_minted = device_cookie(request)
    _session, session_token, csrf_token = create_auth_session(db, user, request, token_hash(device_raw))
    response = JSONResponse({"user": account_user(db, user)})
    set_auth_cookies(response, session_token, csrf_token)
    if device_minted:
        set_device_cookie(response, device_raw)
    return response


@router.post("/api/auth/resend-verification", status_code=202)
def resend_verification(
    req: ResendVerificationRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
):
    validate_origin(request)
    email = normalize_email(str(req.email))
    rate_limiter.check(db, f"resend-verification-ip:{request_identity(request)}", 8, 60 * 60)
    # After the IP limit (no free siteverify calls), before the per-account one
    # (tokenless bots cannot use up someone else's quota).
    # "login" too: the sign-in page's "Resend the link" reuses that page's widget.
    verify_turnstile(req.turnstile_token, request_identity(request), "resend", "login")
    rate_limiter.check(db, f"resend-verification-account:{email}", 3, 60 * 60)
    user = db.query(User).filter(
        User.email_norm == email,
        User.status == "pending",
        User.account_type == "real",
    ).first()
    if not user:
        return _verification_accepted()
    raw_token = _issue_verification_token(db, user)
    background_tasks.add_task(_deliver_verification_email, user.email or email, raw_token)
    return _verification_accepted(raw_token)


LOGIN_FAILURES_BEFORE_BOT_CHECK = 5
LOGIN_FAILURE_WINDOW_SECONDS = 15 * 60
LOGIN_ACCOUNT_LIMIT_ALL_IPS = 50


@router.post("/api/auth/login")
def login(req: LoginRequest, request: Request, db: Session = Depends(get_db)):
    validate_origin(request)
    identity = request_identity(request)
    if settings.login_rate_limit_enabled():
        rate_limiter.check(db, f"login-ip:{identity}", 20, 15 * 60)
    identifier = str(req.identifier or "").strip().casefold()
    # The bot check starts after LOGIN_FAILURES_BEFORE_BOT_CHECK wrong passwords on this
    # account or from this IP. Unknown accounts count too, so it is no probing oracle.
    failure_keys = (f"login-fail-account:{identifier}", f"login-fail-ip:{identity}")
    if any(rate_limiter.count(key, LOGIN_FAILURE_WINDOW_SECONDS) >= LOGIN_FAILURES_BEFORE_BOT_CHECK for key in failure_keys):
        # Before the per-account limit, so tokenless bots cannot lock someone out.
        verify_turnstile(req.turnstile_token, identity, "login")
    if settings.login_rate_limit_enabled():
        # Per account and IP, so one address cannot lock the owner out. The looser
        # account-wide limit still caps guessing spread over many IPs. Pair first:
        # a request it refuses never counts toward the account-wide one.
        rate_limiter.check(db, f"login-account-ip:{identifier}:{identity}", 10, 15 * 60)
        rate_limiter.check(db, f"login-account:{identifier}", LOGIN_ACCOUNT_LIMIT_ALL_IPS, 15 * 60)
    user = db.query(User).filter(
        User.status.in_(("active", "suspended")),
        User.account_type == "real",
        or_(User.email_norm == identifier, User.username_norm == identifier),
    ).first()
    if not user or not verify_password(user.password_hash, req.password):
        if not user:
            _verify_dummy_password(req.password)
        for key in failure_keys:
            rate_limiter.record(key, LOGIN_FAILURE_WINDOW_SECONDS)
        error(401, "INVALID_CREDENTIALS", "Email/username or password is incorrect.")
    # Only after the right password, so the status is not an account-probing oracle.
    if user.status == "suspended":
        error(403, "ACCOUNT_SUSPENDED", "This account is suspended. You can appeal on the Support page.")
    bootstrap_role(user)
    device_raw, device_minted = device_cookie(request)
    _session, session_token, csrf_token = create_auth_session(db, user, request, token_hash(device_raw))
    response = JSONResponse({"user": account_user(db, user)})
    set_auth_cookies(response, session_token, csrf_token)
    if device_minted:
        set_device_cookie(response, device_raw)
    return response


@router.post("/api/auth/logout")
def logout(
    response: Response,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    context.session.revoked_at = utcnow()
    db.query(PushToken).filter(PushToken.session_id == context.session.id).delete(synchronize_session=False)
    db.commit()
    clear_auth_cookies(response)
    return {"ok": True}


def terms_notice(user: User) -> dict | None:
    """What the person still has to accept or confirm, else None. The app asks in a
    banner; no route refuses anything over it. Probe accounts are not people."""
    accept_terms = (user.terms_version or "") < TERMS_VERSION  # versions are ISO dates
    confirm_age = user.age_confirmed_at is None
    if user.account_type != "real" or not (accept_terms or confirm_age):
        return None
    return {"version": TERMS_VERSION, "accept_terms": accept_terms, "confirm_age": confirm_age}


def account_user(db: Session, user: User) -> dict:
    """The signed-in person's own record, with what the app shows banners for:
    unread staff notices, and Terms to accept or an age to confirm."""
    return {**private_user(user), "unread_notices": unread_notices(db, user.id), "terms_notice": terms_notice(user)}


@router.get("/api/auth/me")
def me(context: AuthContext | None = Depends(get_optional_auth), db: Session = Depends(get_db)):
    if not isinstance(context, AuthContext):
        return {"user": None}
    return {"user": account_user(db, context.user)}


@router.patch("/api/auth/password")
def change_password(
    req: PasswordChangeRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    # Before the password check, so wrong guesses count.
    rate_limiter.check(db, f"password-change:{context.user.id}", 5, 60 * 60)
    if not verify_password(context.user.password_hash, req.current_password):
        error(400, "INVALID_PASSWORD", "Current password is incorrect.", "current_password")
    new_password = validate_password(req.new_password)
    context.user.password_hash = hash_password(new_password)
    db.query(AuthSession).filter(
        AuthSession.user_id == context.user.id,
        AuthSession.id != context.session.id,
        AuthSession.revoked_at.is_(None),
    ).update({AuthSession.revoked_at: utcnow()}, synchronize_session=False)
    cancel_email_change(db, context.user.id)
    db.commit()
    if context.user.email:
        background_tasks.add_task(send_password_changed_email, context.user.email)
    return {"ok": True}


@router.post("/api/users/me/terms")
def accept_terms(
    req: TermsAcceptRequest,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    """Store what the Terms notice asked for: the current version, the age confirmation or both."""
    user = context.user
    due = terms_notice(user) or {}
    if req.version != TERMS_VERSION:
        error(409, "TERMS_CHANGED", "The Terms changed again. Reload the page to read the current ones.")
    if due.get("accept_terms") and not req.accept_terms:
        error(400, "TERMS_NOT_ACCEPTED", "You must agree to the Terms of Service and Privacy Policy.", "accept_terms")
    if due.get("confirm_age") and not req.confirm_age:
        error(400, "AGE_NOT_CONFIRMED", AGE_NOT_CONFIRMED, "confirm_age")
    if due.get("accept_terms"):
        user.terms_version = TERMS_VERSION
        user.terms_accepted_at = utcnow()
    if due.get("confirm_age"):
        user.age_confirmed_at = utcnow()
    db.commit()
    return {"user": account_user(db, user)}


PROFILE_POST_SORTS = {"newest", "views", "likes"}


def profile_stats(db: Session, owner_id: str) -> dict:
    """Public aggregates for a profile header: total likes received.
    Counts only published, non-deleted, public posts."""
    published = and_(
        Post.owner_id == owner_id,
        Post.status == "published",
        Post.deleted_at.is_(None),
        Post.visibility == "public",
    )
    like_total = db.query(func.coalesce(func.sum(Post.like_count), 0)).filter(published).scalar()
    return {
        "like_count": int(like_total or 0),
    }


@router.get("/api/users/{username}")
def get_profile(
    username: str,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    user = get_target_user(db, username)
    viewer_id = auth_user_id(context)
    if users_blocked(db, viewer_id, user.id):
        error(404, "USER_NOT_FOUND", "Profile not found.")
    payload = public_user(
        user,
        viewer_id=viewer_id,
        is_following=relationship_state(db, viewer_id, user.id),
    )
    payload["is_blocked_by_me"] = bool(
        viewer_id
        and db.query(UserBlock.id).filter(
            UserBlock.blocker_id == viewer_id,
            UserBlock.blocked_id == user.id,
        ).first()
    )
    payload.update(profile_stats(db, user.id))
    return {"user": payload}


def normalize_website(value: str) -> str:
    """Accept "test.com", "www.test.com/me" or a full http(s) URL; always store
    an https:// (or the given http://) URL. Other schemes, hostless values and
    malformed ports are rejected so the profile link can never be javascript:/data:."""
    website = str(value or "").strip()
    if not website:
        return ""
    has_scheme = "://" in website
    candidate = website if has_scheme else "https://" + website
    try:
        parsed = urlsplit(candidate)
        hostname = parsed.hostname or ""
        parsed.port  # raises ValueError on a malformed port
    except ValueError:
        hostname, parsed = "", None
    valid = (
        parsed is not None
        and parsed.scheme in {"http", "https"}
        and "." in hostname
        and not hostname.startswith(".")
        and not hostname.endswith(".")
        and not any(ch.isspace() for ch in candidate)
    )
    if not valid:
        error(
            422,
            "INVALID_WEBSITE",
            "Enter a valid website such as example.com or https://example.com.",
            "website",
        )
    return candidate[:300]


@router.patch("/api/users/me")
def update_profile(
    req: ProfileUpdateRequest,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    user = context.user
    if req.display_name is not None:
        name = req.display_name.strip()
        if not name:
            error(422, "INVALID_DISPLAY_NAME", "Display name cannot be empty.", "display_name")
        word_filter.check_changed("display_name", name[:60], user.display_name)
        user.display_name = name[:60]
    if req.bio is not None:
        bio = req.bio.strip()[:150]
        word_filter.check_changed("bio", bio, user.bio)
        user.bio = bio
    if req.website is not None:
        website = normalize_website(req.website)
        word_filter.check_changed("website", website, user.website)
        user.website = website
    db.commit()
    db.refresh(user)
    return {"user": account_user(db, user)}


@router.post("/api/users/me/avatar")
async def upload_avatar(
    file: UploadFile = File(...),
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    raw = await file.read(MAX_AVATAR_BYTES + 1)
    if len(raw) > MAX_AVATAR_BYTES:
        error(413, "AVATAR_TOO_LARGE", "Avatar must be 5 MB or smaller.")
    try:
        image = Image.open(io.BytesIO(raw))
    except Exception:
        error(422, "INVALID_AVATAR", "Avatar must be a valid PNG, JPEG, or WebP image.")
    if image.width * image.height > 25_000_000:
        error(413, "AVATAR_DIMENSIONS_TOO_LARGE", "Avatar dimensions are too large.")
    try:
        image.load()
    except Exception:
        error(422, "INVALID_AVATAR", "Avatar must be a valid PNG, JPEG, or WebP image.")
    if image.format not in {"PNG", "JPEG", "WEBP"}:
        error(422, "INVALID_AVATAR", "Avatar must be a PNG, JPEG, or WebP image.")
    image = ImageOps.exif_transpose(image).convert("RGB")
    image = ImageOps.fit(image, (512, 512), method=Image.Resampling.LANCZOS)

    user_dir = AVATAR_DIR / context.user.id
    user_dir.mkdir(parents=True, exist_ok=True)
    filename = f"{uuid.uuid4().hex}.webp"
    destination = user_dir / filename
    image.save(destination, "WEBP", quality=88, method=6)

    old_path = context.user.avatar_path
    context.user.avatar_path = f"{context.user.id}/{filename}"
    db.commit()
    if old_path:
        try:
            (AVATAR_DIR / old_path).unlink(missing_ok=True)
        except OSError:
            pass
    return {"user": account_user(db, context.user)}


@router.delete("/api/users/me/avatar")
def delete_avatar(
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    old_path = context.user.avatar_path
    context.user.avatar_path = None
    db.commit()
    if old_path:
        try:
            (AVATAR_DIR / old_path).unlink(missing_ok=True)
        except OSError:
            pass
    return {"user": account_user(db, context.user)}


@router.get("/api/users/{username}/posts")
def get_profile_posts(
    username: str,
    media: str = "all",
    sort: str = "newest",
    cursor: str | None = None,
    limit: int = 24,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    user = get_target_user(db, username)
    viewer_id = auth_user_id(context)
    if users_blocked(db, viewer_id, user.id):
        error(404, "USER_NOT_FOUND", "Profile not found.")
    limit = max(1, min(int(limit), 50))
    sort = sort if sort in PROFILE_POST_SORTS else "newest"
    query = post_query(db, include_private_of=viewer_id if viewer_id == user.id else None).filter(Post.owner_id == user.id)
    if media in {"video", "image"}:
        query = query.filter(Post.media_type == media)
    if sort == "newest":
        query = apply_cursor(query, cursor).order_by(Post.created_at.desc(), Post.id.desc())
        rows = query.limit(limit + 1).all()
        has_more = len(rows) > limit
        rows = rows[:limit]
        next_cursor = encode_cursor(rows[-1]) if has_more and rows else None
    else:
        # Count-ranked orders have no stable keyset, so page by offset ("o:<n>").
        offset = 0
        if cursor and cursor.startswith("o:") and cursor[2:].isdigit():
            offset = int(cursor[2:])
        metric = Post.view_count if sort == "views" else Post.like_count
        query = query.order_by(metric.desc(), Post.created_at.desc(), Post.id.desc())
        rows = query.offset(offset).limit(limit + 1).all()
        has_more = len(rows) > limit
        rows = rows[:limit]
        next_cursor = f"o:{offset + limit}" if has_more else None
    # The owner's own dual-fisheye posts not published yet (converting, or
    # failed), on the first page only: nobody else sees them.
    pending = []
    if viewer_id == user.id and not cursor and media in {"all", "video"}:
        pending = db.query(Post).filter(
            Post.owner_id == user.id,
            Post.status.in_(PENDING_POST_STATUSES),
            Post.deleted_at.is_(None),
        ).order_by(Post.created_at.desc()).limit(limit).all()
    state = viewer_post_state(db, viewer_id, [*rows, *pending])
    return {
        "items": [media_card(post, db, viewer_id, state) for post in rows],
        "next_cursor": next_cursor,
        "pending": [pending_post_card(post_card(post, db, viewer_id, state), post) for post in pending],
    }


@router.get("/api/users/{username}/followers")
def followers(
    username: str,
    cursor: str | None = None,
    limit: int = 24,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    user = get_target_user(db, username)
    viewer_id = auth_user_id(context)
    if users_blocked(db, viewer_id, user.id):
        error(404, "USER_NOT_FOUND", "Profile not found.")
    return relationship_page(
        db,
        user=user,
        kind="followers",
        viewer_id=viewer_id,
        cursor=cursor,
        limit=limit,
    )


@router.get("/api/users/{username}/following")
def following(
    username: str,
    cursor: str | None = None,
    limit: int = 24,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    user = get_target_user(db, username)
    viewer_id = auth_user_id(context)
    if users_blocked(db, viewer_id, user.id):
        error(404, "USER_NOT_FOUND", "Profile not found.")
    return relationship_page(
        db,
        user=user,
        kind="following",
        viewer_id=viewer_id,
        cursor=cursor,
        limit=limit,
    )


@router.put("/api/users/{username}/follow")
def follow_user(
    username: str,
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    rate_limiter.check(db, f"follow:{context.user.id}", 120, 60)
    target = get_target_user(db, username)
    if target.id == context.user.id:
        error(422, "SELF_FOLLOW", "You cannot follow yourself.")
    if users_blocked(db, context.user.id, target.id):
        error(403, "BLOCKED_RELATIONSHIP", "Following is unavailable for this profile.")
    existing = db.query(Follow).filter(
        Follow.follower_id == context.user.id,
        Follow.followee_id == target.id,
    ).first()
    if not existing:
        db.add(Follow(follower_id=context.user.id, followee_id=target.id))
        context.user.following_count = max(0, int(context.user.following_count or 0) + 1)
        target.follower_count = max(0, int(target.follower_count or 0) + 1)
        recommendation_impression_id = request.headers.get("x-recommendation-impression-id")
        event_post_id = None
        if recommendation_impression_id:
            from server.social.models import RecommendationImpression

            impression = db.get(RecommendationImpression, recommendation_impression_id)
            event_post_id = impression.post_id if impression else None
        try:
            record_event(
                db,
                event_type="follow",
                post_id=event_post_id,
                user_id=context.user.id,
                source="recommendation" if recommendation_impression_id else "profile",
                recommendation_impression_id=recommendation_impression_id,
                context={"target_user_id": target.id},
            )
            db.commit()
        except IntegrityError:
            db.rollback()
    db.refresh(target)
    return {"following": True, "follower_count": target.follower_count}


@router.delete("/api/users/{username}/follow")
def unfollow_user(
    username: str,
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    target = get_target_user(db, username)
    row = db.query(Follow).filter(
        Follow.follower_id == context.user.id,
        Follow.followee_id == target.id,
    ).first()
    if row:
        db.delete(row)
        context.user.following_count = max(0, int(context.user.following_count or 0) - 1)
        target.follower_count = max(0, int(target.follower_count or 0) - 1)
        recommendation_impression_id = request.headers.get("x-recommendation-impression-id")
        record_event(
            db,
            event_type="unfollow",
            user_id=context.user.id,
            source="recommendation" if recommendation_impression_id else "profile",
            recommendation_impression_id=recommendation_impression_id,
            context={"target_user_id": target.id},
        )
        db.commit()
    return {"following": False, "follower_count": target.follower_count}


@router.get("/api/users/me/saved")
def saved_posts(
    cursor: str | None = None,
    limit: int = 24,
    context: AuthContext = Depends(require_auth),
    db: Session = Depends(get_db),
):
    limit = max(1, min(int(limit), 50))
    hidden_ids = blocked_user_ids(db, context.user.id)
    query = post_query(db).join(PostSave, PostSave.post_id == Post.id).join(
        User, User.id == Post.owner_id
    ).filter(PostSave.user_id == context.user.id, User.status == "active")
    if hidden_ids:
        query = query.filter(~Post.owner_id.in_(hidden_ids))
    query = apply_cursor(query, cursor).order_by(Post.created_at.desc(), Post.id.desc())
    rows = query.limit(limit + 1).all()
    has_more = len(rows) > limit
    rows = rows[:limit]
    state = viewer_post_state(db, context.user.id, rows, hidden_ids)
    return {
        "items": [media_card(post, db, context.user.id, state) for post in rows],
        "next_cursor": encode_cursor(rows[-1]) if has_more and rows else None,
    }


@router.get("/api/posts/{post_id}")
def get_post(
    post_id: str,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    viewer_id = auth_user_id(context)
    pending = owner_pending_post(db, post_id, viewer_id)
    if pending is not None:
        # The owner sees a dual-fisheye post while it converts, or after it failed.
        return {"post": pending_post_card(post_card(pending, db, viewer_id), pending)}
    post = get_visible_post(db, post_id, viewer_id)
    return {"post": media_card(post, db, viewer_id)}


@router.get("/api/posts/{post_id}/share")
def get_post_share(
    post_id: str,
    request: Request,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    viewer_id = auth_user_id(context)
    post = get_visible_post(db, post_id, viewer_id)
    configured = os.environ.get("SX_PUBLIC_URL", "").strip().rstrip("/")
    public_root = configured or str(request.base_url).rstrip("/")
    canonical_url = f"{public_root}/reels/{post.id}"
    title = post.title.strip() or "Watch this reel on ECHO"
    return {
        "post_id": post.id,
        "canonical_url": canonical_url,
        "title": title,
        "share_text": f"{title} — ECHO",
    }


@router.patch("/api/posts/{post_id}")
def update_post(
    post_id: str,
    req: PostUpdateRequest,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    pending = owner_pending_post(db, post_id, context.user.id)
    post = pending or get_target_post(db, post_id)
    if post.owner_id != context.user.id:
        error(403, "FORBIDDEN", "Only the post owner can edit this post.")
    if pending is not None and (
        (req.projection or post.projection, req.stereo_layout or post.stereo_layout)
        != (post.projection, post.stereo_layout)
    ):
        # The media worker is building copies of the view posted.
        error(409, "POST_NOT_PUBLISHED", "This video keeps its view until it is ready.")
    if pending is not None and req.geometry is not None:
        error(409, "POST_NOT_PUBLISHED", "A post takes geometry labels once it is published.")
    projection = req.projection or post.projection
    layout = req.stereo_layout or post.stereo_layout
    geometry = (
        normalize_geometry(req.geometry.model_dump(exclude_none=True))
        if req.geometry is not None
        else post.geometry
    )
    # Only new labels or a view edit can break them: a caption edit never
    # fails on the stored labels.
    if (
        req.geometry is not None
        or (projection, layout) != (post.projection, post.stereo_layout)
        or req.stereo_half is not None
    ):
        try:
            check_geometry(geometry, projection, layout)
        except GeometryError as exc:
            error(422, exc.code, exc.message)
    if req.title is not None:
        title = req.title.strip()[:100]
        word_filter.check_changed("title", title, post.title)
        post.title = title
    if req.caption is not None:
        caption = req.caption.strip()[:2200]
        word_filter.check_changed("caption", caption, post.caption)
        post.caption = caption
    if req.location is not None:
        word_filter.check_location(req.location, post.location)
        post.location = dict(req.location)
    if req.tags is not None:
        kept = {link.tag.slug for link in post.tags}
        word_filter.check("tags", *(tag for tag in req.tags if tag_slug(tag) not in kept))
        sync_post_tags(db, post, req.tags)
    visibility_changed = req.visibility is not None and req.visibility != post.visibility
    if visibility_changed:
        post.visibility = req.visibility
    if req.comments_enabled is not None:
        post.comments_enabled = req.comments_enabled
    geometry_changed = geometry != post.geometry
    if geometry_changed:
        post.geometry = geometry
    asked_half = post.stereo_half if req.stereo_half is None else {"auto": None, "half": True, "full": False}[req.stereo_half]
    half = stereo_half_for(asked_half, layout, projection)
    view_changed = (projection, layout, half) != (post.projection, post.stereo_layout, post.stereo_half)
    if view_changed:
        from server.routers import uploads

        # The same rules as publish, checked against the stored frame sizes.
        uploads.check_projection_kind(projection, post.media_type)
        for width, height in [(post.width, post.height), *((slide.width, slide.height) for slide in post.slides)]:
            uploads.check_stereo_frame(layout, projection, width, height)
        layout_changed = layout != post.stereo_layout
        post.projection, post.stereo_layout, post.stereo_half = projection, layout, half
    db.commit()
    if visibility_changed or view_changed or geometry_changed:
        invalidate_reel_records()
    if view_changed and (layout_changed or layout != "mono") and post.media_type == "video":
        # A new layout needs new copies (the 2D copy is one eye); the media
        # worker makes them, and the post keeps its old ones meanwhile.
        post.copies_state, post.copies_attempts, post.copies_claimed_at = "pending", 0, None
        if layout_changed:
            # Except the 2D copy, which shows the old layout's eye (or both
            # eyes): until the new one lands, 2D crops the original.
            stale = media_service.mono_sibling_path(str(Path("output") / post.media_path))
            if post.media_files is not None:
                post.media_files = {rel: info for rel, info in post.media_files.items() if rel != media_store.rel_path(stale)}
            stale.unlink(missing_ok=True)
        db.commit()
    elif view_changed and (layout_changed or layout != "mono") and post.media_type == "image":
        # Stills are a fast PIL crop: rebuild the 2D view before answering.
        uploads.rebuild_image_views(db, post)
        db.commit()
    db.refresh(post)
    if pending is not None:
        return {"post": pending_post_card(post_card(post, db, context.user.id), post)}
    return {"post": media_card(post, db, context.user.id)}


@router.delete("/api/posts/{post_id}")
def delete_post(
    post_id: str,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    pending = owner_pending_post(db, post_id, context.user.id)
    post = pending or get_target_post(db, post_id)
    if post.owner_id != context.user.id:
        error(403, "FORBIDDEN", "Only the post owner can delete this post.")
    post.status = "deleted"
    post.deleted_at = utcnow()
    if pending is None:
        # An unpublished post was never in the count.
        context.user.post_count = max(0, int(context.user.post_count or 0) - 1)
    record_event(db, event_type="delete_post", post_id=post.id, user_id=context.user.id, source="profile")
    db.commit()
    return {"ok": True}


def set_post_like(
    db: Session,
    post: Post,
    user_id: str,
    enabled: bool,
    recommendation_impression_id: str | None = None,
) -> dict:
    row = db.query(PostLike).filter(PostLike.user_id == user_id, PostLike.post_id == post.id).first()
    if enabled and not row:
        db.add(PostLike(user_id=user_id, post_id=post.id))
        post.like_count = max(post.legacy_like_count, int(post.like_count or 0) + 1)
        record_event(
            db,
            event_type="like",
            post_id=post.id,
            user_id=user_id,
            source="reels",
            recommendation_impression_id=recommendation_impression_id,
        )
    elif not enabled and row:
        db.delete(row)
        post.like_count = max(post.legacy_like_count, int(post.like_count or 0) - 1)
        record_event(
            db,
            event_type="unlike",
            post_id=post.id,
            user_id=user_id,
            source="reels",
            recommendation_impression_id=recommendation_impression_id,
        )
    db.commit()
    return {"post_id": post.id, "likes": post.like_count, "liked": enabled, "liked_by_me": enabled}


@router.put("/api/posts/{post_id}/like")
def like_post(post_id: str, request: Request, context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db)):
    rate_limiter.check(db, f"like:{context.user.id}", 300, 60)
    return set_post_like(
        db,
        get_visible_post(db, post_id, context.user.id),
        context.user.id,
        True,
        request.headers.get("x-recommendation-impression-id"),
    )


@router.delete("/api/posts/{post_id}/like")
def unlike_post(post_id: str, request: Request, context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db)):
    return set_post_like(
        db,
        get_visible_post(db, post_id, context.user.id),
        context.user.id,
        False,
        request.headers.get("x-recommendation-impression-id"),
    )


def set_post_save(
    db: Session,
    post: Post,
    user_id: str,
    enabled: bool,
    recommendation_impression_id: str | None = None,
) -> dict:
    row = db.query(PostSave).filter(PostSave.user_id == user_id, PostSave.post_id == post.id).first()
    if enabled and not row:
        db.add(PostSave(user_id=user_id, post_id=post.id))
        post.save_count = max(0, int(post.save_count or 0) + 1)
        record_event(
            db,
            event_type="save",
            post_id=post.id,
            user_id=user_id,
            source="reels",
            recommendation_impression_id=recommendation_impression_id,
        )
    elif not enabled and row:
        db.delete(row)
        post.save_count = max(0, int(post.save_count or 0) - 1)
        record_event(
            db,
            event_type="unsave",
            post_id=post.id,
            user_id=user_id,
            source="reels",
            recommendation_impression_id=recommendation_impression_id,
        )
    db.commit()
    return {"post_id": post.id, "saves": post.save_count, "saved": enabled, "saved_by_me": enabled}


@router.put("/api/posts/{post_id}/save")
def save_post(post_id: str, request: Request, context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db)):
    return set_post_save(
        db,
        get_visible_post(db, post_id, context.user.id),
        context.user.id,
        True,
        request.headers.get("x-recommendation-impression-id"),
    )


@router.delete("/api/posts/{post_id}/save")
def unsave_post(post_id: str, request: Request, context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db)):
    return set_post_save(
        db,
        get_visible_post(db, post_id, context.user.id),
        context.user.id,
        False,
        request.headers.get("x-recommendation-impression-id"),
    )


@router.get("/api/posts/{post_id}/comments")
def list_comments(
    post_id: str,
    cursor: str | None = None,
    limit: int = COMMENTS_PAGE,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    """One page of the comments the viewer may see, oldest first, so a reply never comes before its thread."""
    viewer_id = auth_user_id(context)
    post = get_visible_post(db, post_id, viewer_id)
    after = decode_relationship_cursor(cursor)
    if cursor and not after:
        error(422, "INVALID_CURSOR", "This comment list cursor is not valid.", "cursor")
    limit = max(1, min(limit, COMMENTS_PAGE_MAX))
    query = visible_comments(
        db.query(Comment).options(joinedload(Comment.author), joinedload(Comment.post)),
        blocked_user_ids(db, viewer_id),
    ).filter(Comment.post_id == post.id)
    if after:
        query = query.filter(or_(
            Comment.created_at > after[0],
            and_(Comment.created_at == after[0], Comment.id > after[1]),
        ))
    rows = query.order_by(Comment.created_at.asc(), Comment.id.asc()).limit(limit + 1).all()
    more = len(rows) > limit
    rows = rows[:limit]
    liked_ids = set()
    if viewer_id and rows:
        ids = [row.id for row in rows]
        liked_ids = {
            value[0]
            for value in db.query(CommentLike.comment_id)
            .filter(CommentLike.user_id == viewer_id, CommentLike.comment_id.in_(ids))
            .all()
        }
    comments = [serialize_comment(row, viewer_id, liked_ids) for row in rows]
    return {
        "post_id": post.id,
        "comments": comments,
        "next_cursor": comments_cursor(comments[-1]) if more else None,
        "comments_enabled": post.comments_enabled,
    }


@router.post("/api/posts/{post_id}/comments")
def create_post_comment(
    post_id: str,
    req: CommentRequest,
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    rate_limiter.check(db, f"comment:{context.user.id}", 20, 60)
    post = get_visible_post(db, post_id, context.user.id)
    if not post.comments_enabled:
        # Not 403: the player takes that for a lost session and opens sign-in.
        error(409, "COMMENTS_OFF", "Comments are off for this post.")
    text = req.text.strip()
    if not text:
        error(422, "EMPTY_COMMENT", "Comment text cannot be empty.", "text")
    if len(text) > 500:
        error(422, "COMMENT_TOO_LONG", "Comments are limited to 500 characters.", "text")
    word_filter.check("text", text)
    parent_id = None
    if req.parent_id:
        parent = get_visible_comment(db, req.parent_id, context.user.id)
        if parent.post_id != post.id:
            error(422, "INVALID_PARENT_COMMENT", "Replies must be on the same post.", "parent_id")
        # One level of threading: a reply to a reply joins the top-level thread.
        # Once that top-level comment is deleted (deletes are final), its replies
        # stand top-level, so a reply to one threads under it instead.
        root_deleted = parent.parent_id is not None and db.query(Comment.id).filter(
            Comment.id == parent.parent_id, Comment.deleted_at.is_(None)
        ).first() is None
        parent_id = parent.id if root_deleted else (parent.parent_id or parent.id)
    timestamp_ms = None
    # Replies are general: they never pop up on the video timeline.
    if req.timestamp is not None and parent_id is None:
        timestamp_ms = max(0, min(round(float(req.timestamp) * 1000), 24 * 60 * 60 * 1000))
    comment = Comment(
        post_id=post.id,
        author_id=context.user.id,
        parent_id=parent_id,
        text=text,
        timestamp_ms=timestamp_ms,
    )
    db.add(comment)
    post.comment_count = max(0, int(post.comment_count or 0) + 1)
    record_event(
        db,
        event_type="comment",
        post_id=post.id,
        user_id=context.user.id,
        source="reels",
        recommendation_impression_id=request.headers.get("x-recommendation-impression-id"),
    )
    db.commit()
    db.refresh(comment)
    comment.author = context.user
    comment.post = post
    return serialize_comment(comment, context.user.id, set())


@router.delete("/api/comments/{comment_id}")
def delete_social_comment(
    comment_id: str,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    comment = db.query(Comment).filter(Comment.id == comment_id, Comment.deleted_at.is_(None)).first()
    if not comment:
        error(404, "COMMENT_NOT_FOUND", "Comment not found.")
    post = db.get(Post, comment.post_id)
    if not can_delete_comment(context.user.id, comment.author_id, post.owner_id if post else None):
        error(403, "FORBIDDEN", "Only the comment's author or the post's creator can delete this comment.")
    comment.deleted_at = utcnow()
    comment.deleted_by_id = context.user.id
    if post:
        post.comment_count = max(0, int(post.comment_count or 0) - 1)
    record_event(db, event_type="delete_comment", post_id=comment.post_id, user_id=context.user.id, source="reels")
    db.commit()
    return {"ok": True}


def set_comment_like(db: Session, comment: Comment, user_id: str, enabled: bool) -> dict:
    row = db.query(CommentLike).filter(CommentLike.user_id == user_id, CommentLike.comment_id == comment.id).first()
    if enabled and not row:
        db.add(CommentLike(user_id=user_id, comment_id=comment.id))
        comment.like_count = max(comment.legacy_like_count, int(comment.like_count or 0) + 1)
        record_event(db, event_type="comment_like", post_id=comment.post_id, user_id=user_id, source="reels", context={"comment_id": comment.id})
    elif not enabled and row:
        db.delete(row)
        comment.like_count = max(comment.legacy_like_count, int(comment.like_count or 0) - 1)
        record_event(db, event_type="comment_unlike", post_id=comment.post_id, user_id=user_id, source="reels", context={"comment_id": comment.id})
    db.commit()
    return {"id": comment.id, "likes": comment.like_count, "liked": enabled}


@router.put("/api/comments/{comment_id}/like")
def like_social_comment(comment_id: str, context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db)):
    return set_comment_like(db, get_visible_comment(db, comment_id, context.user.id), context.user.id, True)


@router.delete("/api/comments/{comment_id}/like")
def unlike_social_comment(comment_id: str, context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db)):
    return set_comment_like(db, get_visible_comment(db, comment_id, context.user.id), context.user.id, False)


def event_rpm() -> int:
    try:
        return max(1, int(os.environ.get("SX_EVENT_RPM", "120")))
    except ValueError:
        return 120


def check_event_rate_limits(db: Session, request: Request, viewer_id: str | None, anonymous_hash: str) -> None:
    """Per-actor (SX_EVENT_RPM/min) and per-IP (5x that) limits for view/event writes."""
    rpm = event_rpm()
    actor = f"u:{viewer_id}" if viewer_id else f"a:{anonymous_hash[:48]}"
    rate_limiter.check(db, f"events-actor:{actor}", rpm, 60)
    rate_limiter.check(db, f"events-ip:{request_identity(request)}", rpm * 5, 60)


def validate_event_dicts(req) -> None:
    # Checked here rather than with Field(ge=0): pydantic's NaN/inf error echoes the
    # input back, which the JSON error response cannot encode (a 500).
    if req.watch_ratio is not None and not (math.isfinite(req.watch_ratio) and req.watch_ratio >= 0):
        error(422, "INVALID_EVENT", "watch_ratio must be a non-negative finite number.", "watch_ratio")
    if not event_dict_is_valid(req.context) or not event_dict_is_valid(req.playback_quality):
        error(
            422,
            "EVENT_CONTEXT_TOO_LARGE",
            "Event context must be at most 2 KB and 16 keys with scalar values.",
            "context",
        )


@router.post("/api/posts/{post_id}/view")
def record_view(
    post_id: str,
    req: ViewRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    validate_origin(request)
    viewer_id = auth_user_id(context)
    anonymous_hash = ensure_anonymous_cookie(request, response)
    check_event_rate_limits(db, request, viewer_id, anonymous_hash)
    validate_event_dicts(req)
    post = get_visible_post(db, post_id, viewer_id)
    pack = None
    if req.pack_id:
        from server.routers.packs import get_pack_for_viewer, member_available_for_viewer

        pack = get_pack_for_viewer(db, req.pack_id, viewer_id)
        if not any(
            member_available_for_viewer(db, item, viewer_id) and item.post_id == post.id
            for item in pack.items
        ):
            error(422, "POST_NOT_IN_PACK", "That reel is not available in this Reel Pack.", "post_id")
    clamped = clamp_playback(
        db,
        post.id,
        watch_ms=req.watch_ms,
        foreground_ms=req.foreground_ms,
        duration_ms=req.duration_ms,
        position_ms=req.position_ms,
    )
    qualified = req.completed or clamped["watch_ms"] >= (2000 if post.media_type == "image" else 3000)
    counted = False
    if qualified:
        key = f"u:{viewer_id}" if viewer_id else f"a:{anonymous_hash[:48]}"
        today = utcnow().date().isoformat()
        existing = db.query(ViewDedup.id).filter(
            ViewDedup.post_id == post.id,
            ViewDedup.viewer_key == key,
            ViewDedup.window_date == today,
        ).first()
        if not existing:
            db.add(ViewDedup(post_id=post.id, viewer_key=key, window_date=today))
            post.view_count = max(post.legacy_view_count, int(post.view_count or 0) + 1)
            counted = True
    record_event(
        db,
        event_type="view" if qualified else "playback",
        post_id=post.id,
        pack_id=pack.id if pack else None,
        user_id=viewer_id,
        anonymous_id=None if viewer_id else anonymous_hash,
        source=req.source,
        watch_ms=clamped["watch_ms"],
        foreground_ms=clamped["foreground_ms"],
        duration_ms=clamped["duration_ms"],
        watch_ratio=req.watch_ratio,
        position_ms=clamped["position_ms"],
        completed=req.completed,
        navigation_reason=req.navigation_reason,
        playback_quality=req.playback_quality,
        client_occurred_at=req.client_occurred_at,
        recommendation_impression_id=req.recommendation_impression_id,
        context=req.context,
        client_event_id=req.client_event_id,
    )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        counted = False
        post = get_target_post(db, post_id)
    return {"post_id": post.id, "views": post.view_count, "counted": counted}


@router.post("/api/events")
def create_event(
    req: EventRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    validate_origin(request)
    allowed = {
        "impression", "open", "playback", "view", "complete", "skip", "reward_eligible",
        "search_impression", "search_select", "share", "share_sent", "replay",
        "profile_open", "follow", "unfollow", "not_interested", "hide_creator", "dismiss_creator",
        "pack_impression", "pack_open", "pack_start", "pack_resume", "pack_item_view", "pack_complete",
        "pack_share", "pack_message_open", "collection_add",
    }
    event_type = req.event_type.strip().casefold()
    if event_type not in allowed:
        error(422, "INVALID_EVENT", "Unsupported event type.", "event_type")
    viewer_id = auth_user_id(context)
    anonymous_hash = ensure_anonymous_cookie(request, response)
    check_event_rate_limits(db, request, viewer_id, anonymous_hash)
    validate_event_dicts(req)
    post = get_visible_post(db, req.post_id, viewer_id) if req.post_id else None
    pack = None
    if req.pack_id:
        from server.routers.packs import get_pack_for_viewer, member_available_for_viewer

        pack = get_pack_for_viewer(db, req.pack_id, viewer_id)
        if post and not any(
            member_available_for_viewer(db, item, viewer_id) and item.post_id == post.id
            for item in pack.items
        ):
            error(422, "POST_NOT_IN_PACK", "That reel is not available in this Reel Pack.", "post_id")
    if pack and event_type == "pack_start":
        # A collection view is any member reel starting playback. Anonymous
        # and authenticated viewers both count, de-duplicated per viewer in a
        # rolling window so scrubbing between members never inflates the count.
        key = f"u:{viewer_id}" if viewer_id else f"a:{anonymous_hash[:48]}"
        cutoff = utcnow() - timedelta(minutes=PACK_VIEW_WINDOW_MINUTES)
        recent = db.query(ReelPackView.id).filter(
            ReelPackView.pack_id == pack.id,
            ReelPackView.viewer_key == key,
            ReelPackView.created_at >= cutoff,
        ).first()
        if not recent:
            db.add(ReelPackView(pack_id=pack.id, viewer_key=key))
            pack.view_count = max(0, int(pack.view_count or 0)) + 1
    row = record_event(
        db,
        event_type=event_type,
        post_id=post.id if post else None,
        pack_id=pack.id if pack else None,
        user_id=viewer_id,
        anonymous_id=None if viewer_id else anonymous_hash,
        source=req.source,
        watch_ms=req.watch_ms,
        foreground_ms=req.foreground_ms,
        duration_ms=req.duration_ms,
        watch_ratio=req.watch_ratio,
        position_ms=req.position_ms,
        completed=req.completed,
        navigation_reason=req.navigation_reason,
        playback_quality=req.playback_quality,
        client_occurred_at=req.client_occurred_at,
        recommendation_impression_id=req.recommendation_impression_id,
        context=req.context,
        client_event_id=req.client_event_id,
    )
    db.commit()
    return {"accepted": row is not None}


@router.post("/api/recommendations/feedback")
def recommendation_feedback(
    req: RecommendationFeedbackRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    from server.social.recommendations import (
        actor_identity,
        dismiss_creator_recommendation,
        dismiss_recommendation,
    )

    validate_origin(request)
    if context:
        validate_csrf(request, context)
    viewer_id = auth_user_id(context)
    anonymous_hash = ensure_anonymous_cookie(request, response)
    actor = actor_identity(viewer_id, None if viewer_id else anonymous_hash)
    limiter_key = viewer_id if viewer_id else f"ip:{request_identity(request)}"
    rate_limiter.check(db, f"rec-feedback:{limiter_key}", 30, 60)
    action = req.action.strip().casefold()
    post = get_visible_post(db, req.post_id, viewer_id) if req.post_id else None
    try:
        if post and action in {"not_interested", "hide_creator"}:
            dismissal = dismiss_recommendation(db, actor=actor, action=action, post=post)
            creator_id = post.owner_id
        elif req.creator_id and action in {"dismiss_creator", "hide_creator"}:
            creator = db.query(User).filter(User.id == req.creator_id, User.status == "active").first()
            if not creator or users_blocked(db, viewer_id, creator.id):
                error(404, "USER_NOT_FOUND", "Creator not found.")
            dismissal = dismiss_creator_recommendation(
                db,
                actor=actor,
                creator_id=creator.id,
                reason=action,
            )
            creator_id = creator.id
        else:
            error(422, "INVALID_RECOMMENDATION_FEEDBACK", "A matching post or creator target is required.")
        event = record_event(
            db,
            event_type=action,
            post_id=post.id if post else None,
            user_id=viewer_id,
            anonymous_id=None if viewer_id else anonymous_hash,
            source="reels",
            recommendation_impression_id=req.recommendation_impression_id,
            client_event_id=req.client_event_id,
            context={"target_user_id": creator_id},
        )
    except ValueError:
        error(422, "INVALID_RECOMMENDATION_FEEDBACK", "Recommendation feedback or attribution is invalid.")
    db.commit()
    return {
        "accepted": event is not None,
        "action": dismissal.reason,
        "post_id": post.id if post else None,
        "creator_id": creator_id if dismissal.target_type == "creator" else None,
    }


@router.get("/api/recommendations/creators")
def recommended_creators(
    request: Request,
    response: Response,
    cursor: str | None = None,
    limit: int = 8,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    from server.social.recommendations import RecommendationCursorError, actor_identity, get_creator_page

    viewer_id = auth_user_id(context)
    anonymous_hash = ensure_anonymous_cookie(request, response)
    actor = actor_identity(viewer_id, None if viewer_id else anonymous_hash)
    limiter_key = viewer_id if viewer_id else f"ip:{request_identity(request)}"
    rate_limiter.check(db, f"rec-creators:{limiter_key}", 60, 60, shared=True)
    try:
        page, creators = get_creator_page(db, actor=actor, cursor=cursor, limit=limit)
    except RecommendationCursorError as exc:
        error(422, "INVALID_CURSOR", str(exc), "cursor")
    response.headers["Cache-Control"] = "no-store"
    items = []
    for recommendation, creator in zip(page.items, creators):
        items.append(
            {
                "creator": creator,
                "recommendation": {
                    "impression_id": recommendation.impression_id,
                    "position": recommendation.position,
                    "reason_key": recommendation.reason_key,
                },
            }
        )
    return {
        "session_id": page.session_id,
        "request_id": page.request_id,
        "algorithm_version": page.algorithm_version,
        "items": items,
        "next_cursor": page.next_cursor,
        "has_more": page.has_more,
        "restarted": page.restarted,
    }


@router.get("/api/search/suggestions", dependencies=[HEAVY_READ])
def search_suggestions(
    q: str = "",
    limit: int = 6,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    from server.routers import reels as reels_router

    query = str(q or "").strip()
    key = query.casefold().lstrip("@#")
    bounded = max(1, min(int(limit), 12))
    viewer_id = auth_user_id(context)
    hidden_ids = blocked_user_ids(db, viewer_id)

    user_rows = []
    if key:
        candidate_query = db.query(User).filter(
            User.status == "active",
            or_(
                User.username_norm.contains(key),
                User.display_name.ilike(f"%{key}%"),
            ),
        )
        if hidden_ids:
            candidate_query = candidate_query.filter(~User.id.in_(hidden_ids))
        candidates = candidate_query.limit(bounded * 3).all()

        def user_score(user: User):
            display = user.display_name.casefold()
            if user.username_norm == key:
                return (0, -user.follower_count, user.username_norm)
            if user.username_norm.startswith(key):
                return (1, -user.follower_count, user.username_norm)
            if display.startswith(key):
                return (2, -user.follower_count, user.username_norm)
            return (3, -user.follower_count, user.username_norm)

        candidates.sort(key=user_score)
        for user in candidates[:bounded]:
            user_rows.append(public_user(user, viewer_id, relationship_state(db, viewer_id, user.id)))
    else:
        candidates = db.query(User).filter(User.status == "active", ~User.id.in_(hidden_ids) if hidden_ids else User.id.is_not(None)).order_by(
            User.follower_count.desc(), User.post_count.desc(), User.username_norm.asc()
        ).limit(bounded).all()
        user_rows = [
            public_user(user, viewer_id, relationship_state(db, viewer_id, user.id))
            for user in candidates
        ]

    tag_rows = reels_router.tag_suggestions(q=query, limit=bounded, db=db).get("tags", [])
    location_rows = reels_router.location_suggestions(q=query, limit=bounded, db=db).get("locations", []) if key else []

    posts = []
    if key:
        rows = post_query(db).join(User, User.id == Post.owner_id).filter(
            User.status == "active",
            or_(
                Post.title.ilike(f"%{key}%"),
                Post.caption.ilike(f"%{key}%"),
                User.username_norm.contains(key),
                User.display_name.ilike(f"%{key}%"),
            ),
        )
        if hidden_ids:
            rows = rows.filter(~Post.owner_id.in_(hidden_ids))
        rows = rows.order_by(Post.created_at.desc()).limit(bounded).all()
        state = viewer_post_state(db, viewer_id, rows, hidden_ids)
        posts = [media_card(post, db, viewer_id, state) for post in rows]

    return {
        "query": query,
        "strategy": "social-search-v1",
        "users": user_rows,
        "tags": tag_rows,
        "locations": location_rows,
        "posts": posts,
    }
