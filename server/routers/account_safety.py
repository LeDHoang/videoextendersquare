"""Account recovery, blocking, reporting, moderation, and account deletion APIs."""

from __future__ import annotations

import base64
import json
import logging
import os
import secrets
import uuid
from datetime import timedelta, timezone
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from cryptography.exceptions import InvalidTag
from pydantic import BaseModel, EmailStr
from sqlalchemy import and_, case, func, literal, or_
from sqlalchemy.orm import Session

from server import file_deletions
from server.social.auth import (
    AuthContext,
    cancel_email_change,
    clear_auth_cookies,
    hash_password,
    normalize_email,
    rate_limiter,
    request_identity,
    require_auth,
    require_auth_csrf,
    require_moderator,
    require_moderator_csrf,
    token_hash,
    validate_origin,
    validate_password,
    verify_password,
)
from server.settings import env_int
from server.social.database import get_db
from server.social.email import send_password_changed_email, send_password_reset_email, send_report_alert
from server.social.message_crypto import (
    MessageCryptoConfigurationError,
    decrypt_payload,
    encrypt_payload,
    message_aad,
    report_aad,
)
from server.social.models import (
    ActorCreatorAffinity,
    ActorItemAffinity,
    ActorTagAffinity,
    AuthSession,
    CloudGenerationBilling,
    Comment,
    CommentLike,
    CoWatchPair,
    CreditLedgerEntry,
    Conversation,
    ConversationMember,
    DirectMessage,
    EngagementEvent,
    FalCredential,
    Follow,
    MessageEvent,
    Notice,
    PasswordResetToken,
    Post,
    PostLike,
    PostSave,
    PushToken,
    ReelPack,
    ReelPackItem,
    ReelPackSave,
    ReelPackView,
    RecommendationDismissal,
    RecommendationImpression,
    RecommendationRequest,
    RecommendationSession,
    Report,
    StaffAction,
    SupportRequest,
    User,
    UserBlock,
    ViewDedup,
    utcnow,
)
from server.social.safety import recompute_follow_counts, remove_relationships
from server.social.services import parse_datetime, shared_preview_urls
from server.social.notices import send_queued_emails
from server.social.staff import (
    REMOVE_ACTION,
    close_sibling_reports,
    notify_content_removed,
    notify_reinstated,
    notify_reporters,
    notify_suspended,
    record_action,
    reinstate_user,
    removal_state,
    remove_target,
    suspend_user,
    target_owner,
)
from server.social.turnstile import verify_turnstile

router = APIRouter(tags=["account-safety"])
logger = logging.getLogger(__name__)
REPORT_REASONS = {
    "child_safety", "intimate_image", "illegal", "spam", "harassment", "hate", "sexual", "violence", "impersonation",
    "privacy", "other",
}
# Listed first in the queue, whatever their age, and staff get an email at once (docs/moderation-runbook.md, S1).
PRIORITY_REASONS = ("child_safety", "intimate_image", "illegal")
# A claim lapses after this, so a report a moderator walked away from is not stuck.
CLAIM_TTL = timedelta(minutes=30)


def fail(status: int, code: str, message: str, field: str | None = None):
    from fastapi import HTTPException

    detail = {"code": code, "message": message}
    if field:
        detail["field"] = field
    raise HTTPException(status_code=status, detail=detail)


class PasswordResetRequest(BaseModel):
    email: EmailStr
    turnstile_token: str | None = None


class PasswordResetConfirm(BaseModel):
    token: str
    new_password: str


class AccountDeleteRequest(BaseModel):
    current_password: str
    confirmation: str


class ReportCreateRequest(BaseModel):
    target_type: Literal["user", "post", "pack", "comment", "message"]
    target_id: str
    reason: str
    details: str = ""


class ModerationRequest(BaseModel):
    action: Literal["dismiss", "resolve", "remove_content", "suspend_user", "reinstate_user"]
    resolution: str = ""
    # The rule the author or account is told they broke (server.social.notice_texts.RULES);
    # none names the community rules as a whole. Never taken from the reporter's reason.
    rule: Literal["illegal", "minors", "non_consensual", "harassment", "copyright", "spam"] | None = None
    # Admins may act on a report another moderator has claimed; the override is audited.
    force: bool = False


def get_active_user(db: Session, username: str) -> User:
    user = db.query(User).filter(User.username_norm == username.strip().casefold(), User.status == "active").first()
    if not user:
        fail(404, "USER_NOT_FOUND", "Profile not found.")
    return user


def claim_holder(report: Report) -> str | None:
    """The id of the moderator holding a live claim on an open report, else None."""
    if report.status != "open" or not report.claimed_by_id or not report.claimed_at:
        return None
    claimed_at = report.claimed_at
    if claimed_at.tzinfo is None:
        claimed_at = claimed_at.replace(tzinfo=timezone.utc)
    return report.claimed_by_id if claimed_at > utcnow() - CLAIM_TTL else None


def report_history(db: Session, report_id: str) -> list[dict]:
    rows = db.query(StaffAction).filter(StaffAction.report_id == report_id).order_by(
        StaffAction.created_at.asc(), StaffAction.id.asc()
    ).all()
    history = []
    for row in rows:
        actor = db.get(User, row.actor_id) if row.actor_id else None
        history.append({
            "action": row.action,
            "actor": actor.username if actor else None,
            "reason": row.reason,
            "details": row.details or {},
            "created_at": row.created_at.isoformat() if row.created_at else None,
        })
    return history


# Member reels shown on a reported pack's card.
PACK_PREVIEW_ITEMS = 4


def post_preview(post: Post) -> dict:
    """What staff need to see a reported post: its media while live, and where it plays."""
    removed = post.deleted_at is not None
    preview = {"media_type": post.media_type, "link": f"/reels/{post.id}", "removed": removed}
    if not removed:
        # A removed post is hidden, so staff get no player for it. Its objects
        # stay in the bucket until an admin purges them.
        preview.update(shared_preview_urls(post))
    return preview


def serialize_report(db: Session, report: Report, *, reporter_copy: bool = False) -> dict:
    reporter = db.get(User, report.reporter_id) if report.reporter_id else None
    moderator = db.get(User, report.moderator_id) if report.moderator_id else None
    holder_id = claim_holder(report)
    holder = db.get(User, holder_id) if holder_id else None
    target = {}
    if report.target_type == "user":
        user = db.get(User, report.target_id)
        if user:
            target = {
                "username": user.username,
                "display_name": user.display_name,
                "status": user.status,
                "link": f"/profile/{user.username}",
            }
    elif report.target_type == "post":
        post = db.get(Post, report.target_id)
        if post:
            owner = db.get(User, post.owner_id)
            target = {
                "title": post.title,
                "caption": post.caption,
                "owner_id": post.owner_id,
                "owner": owner.username if owner else None,
                "status": post.status,
                **post_preview(post),
                **removal_state(db, "post", post),
            }
    elif report.target_type == "pack":
        pack = db.get(ReelPack, report.target_id)
        if pack:
            owner = db.get(User, pack.owner_id)
            member_ids = [
                row[0]
                for row in db.query(ReelPackItem.post_id)
                .filter(ReelPackItem.pack_id == pack.id, ReelPackItem.post_id.isnot(None))
                .order_by(ReelPackItem.position)
                .all()
            ]
            if reporter_copy:
                # A private post opens for anyone holding its id, so the reply
                # to the reporter names public members only. Staff see them all.
                private_ids = {
                    row[0]
                    for row in db.query(Post.id).filter(Post.id.in_(member_ids), Post.visibility == "private")
                }
                member_ids = [post_id for post_id in member_ids if post_id not in private_ids]
            # Cover first, then pack order: the reels a viewer meets first.
            if pack.cover_post_id in member_ids:
                member_ids.remove(pack.cover_post_id)
                member_ids.insert(0, pack.cover_post_id)
            members = [db.get(Post, post_id) for post_id in member_ids[:PACK_PREVIEW_ITEMS]]
            target = {
                "title": pack.title,
                "description": pack.description,
                "owner_id": pack.owner_id,
                "owner": owner.username if owner else None,
                "status": pack.status,
                "visibility": pack.visibility,
                "link": f"/packs/{pack.id}",
                "removed": pack.deleted_at is not None,
                **removal_state(db, "pack", pack),
                "item_count": len(member_ids),
                "items": [{"id": post.id, "title": post.title, **post_preview(post)} for post in members if post],
            }
    elif report.target_type == "comment":
        comment = db.get(Comment, report.target_id)
        if comment:
            author = db.get(User, comment.author_id)
            post = db.get(Post, comment.post_id)
            target = {
                "text": comment.text,
                "author_id": comment.author_id,
                "author": author.username if author else None,
                "deleted": comment.deleted_at is not None,
                "removed": comment.deleted_at is not None,
                **removal_state(db, "comment", comment),
                "link": f"/reels/{comment.post_id}",
                # The post the comment sits under, for context.
                "post": {"title": post.title, **post_preview(post)} if post else None,
            }
    elif report.target_type == "message":
        target = {"unavailable": True}
        if report.evidence_ciphertext:
            try:
                target = decrypt_payload(
                    report.evidence_ciphertext,
                    aad=report_aad(report.id, report.target_id),
                )
            except (MessageCryptoConfigurationError, InvalidTag, ValueError, UnicodeDecodeError):
                target = {"unavailable": True, "reason": "Encrypted evidence cannot be read."}
    return {
        "id": report.id,
        "reporter": reporter.username if reporter else None,
        "target_type": report.target_type,
        "target_id": report.target_id,
        "target": target,
        "reason": report.reason,
        "priority": report.reason in PRIORITY_REASONS,
        # Everyone who reported this target, open or reviewed.
        "reporter_count": db.query(func.count(Report.id)).filter(
            Report.target_type == report.target_type, Report.target_id == report.target_id,
        ).scalar(),
        "details": report.details,
        "status": report.status,
        "resolution": report.resolution,
        "created_at": report.created_at.isoformat() if report.created_at else None,
        "reviewed_at": report.reviewed_at.isoformat() if report.reviewed_at else None,
        "handled_by": moderator.username if moderator else None,
        "claimed_by": holder.username if holder else None,
        "claimed_at": report.claimed_at.isoformat() if holder and report.claimed_at else None,
        "history": report_history(db, report.id),
    }


def _deliver_password_reset_email(recipient: str, raw_token: str) -> None:
    try:
        send_password_reset_email(recipient, raw_token)
    except Exception:
        logger.exception("Password reset email delivery failed")


@router.post("/api/auth/password-reset/request")
def request_password_reset(
    req: PasswordResetRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
):
    validate_origin(request)
    identity = request_identity(request)
    email = normalize_email(str(req.email))
    rate_limiter.check(db, f"password-reset-ip:{identity}", 8, 60 * 60)
    # Before the per-account limit, so tokenless bots cannot use up someone's quota.
    verify_turnstile(req.turnstile_token, identity, "reset")
    rate_limiter.check(db, f"password-reset-account:{email}", 3, 60 * 60)

    user = db.query(User).filter(
        User.email_norm == email,
        User.status == "active",
        User.account_type == "real",
    ).first()
    debug_token = None
    if user:
        now = utcnow()
        db.query(PasswordResetToken).filter(
            PasswordResetToken.user_id == user.id,
            PasswordResetToken.used_at.is_(None),
        ).update({PasswordResetToken.used_at: now}, synchronize_session=False)
        raw_token = secrets.token_urlsafe(40)
        db.add(
            PasswordResetToken(
                user_id=user.id,
                token_hash=token_hash(raw_token),
                expires_at=now + timedelta(minutes=30),
            )
        )
        db.commit()
        # After the response, so a real account answers as fast as an unknown one.
        background_tasks.add_task(_deliver_password_reset_email, user.email or email, raw_token)
        if os.environ.get("SX_PASSWORD_RESET_EXPOSE_TOKEN", "0").lower() in {"1", "true", "yes"}:
            debug_token = raw_token

    payload = {
        "ok": True,
        "message": "If that email belongs to an active account, a reset link has been sent.",
    }
    if debug_token:
        payload["debug_token"] = debug_token
    return payload


@router.post("/api/auth/password-reset/confirm")
def confirm_password_reset(
    req: PasswordResetConfirm,
    request: Request,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
):
    validate_origin(request)
    rate_limiter.check(db, f"password-reset-confirm:{request_identity(request)}", 12, 15 * 60)
    raw_token = str(req.token or "").strip()
    new_password = validate_password(req.new_password)
    row = db.query(PasswordResetToken).filter(
        PasswordResetToken.token_hash == token_hash(raw_token),
        PasswordResetToken.used_at.is_(None),
        PasswordResetToken.expires_at > utcnow(),
    ).first()
    if not row:
        fail(400, "INVALID_RESET_TOKEN", "This password reset link is invalid or expired.")
    user = db.get(User, row.user_id)
    if not user or user.status != "active":
        fail(400, "INVALID_RESET_TOKEN", "This password reset link is invalid or expired.")

    user.password_hash = hash_password(new_password)
    row.used_at = utcnow()
    db.query(AuthSession).filter(
        AuthSession.user_id == user.id,
        AuthSession.revoked_at.is_(None),
    ).update({AuthSession.revoked_at: utcnow()}, synchronize_session=False)
    cancel_email_change(db, user.id)
    db.commit()
    if user.email:
        background_tasks.add_task(send_password_changed_email, user.email)
    response = JSONResponse({"ok": True})
    clear_auth_cookies(response)
    return response


@router.put("/api/users/{username}/block")
def block_user(
    username: str,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    target = get_active_user(db, username)
    if target.id == context.user.id:
        fail(422, "SELF_BLOCK", "You cannot block yourself.")
    rate_limiter.check(db, f"block:{context.user.id}", 60, 60)
    row = db.query(UserBlock).filter(
        UserBlock.blocker_id == context.user.id,
        UserBlock.blocked_id == target.id,
    ).first()
    if not row:
        db.add(UserBlock(blocker_id=context.user.id, blocked_id=target.id))
        remove_relationships(db, context.user.id, target.id)
        db.flush()
        recompute_follow_counts(db, {context.user.id, target.id})
        conversation = db.query(Conversation).filter(
            Conversation.direct_key == ":".join(sorted((context.user.id, target.id)))
        ).first()
        if conversation:
            now = utcnow()
            for recipient_id in (context.user.id, target.id):
                db.add(MessageEvent(
                    recipient_id=recipient_id,
                    conversation_id=conversation.id,
                    event_type="conversation.blocked",
                    created_at=now,
                ))
        db.commit()
    return {"blocked": True, "username": target.username}


@router.delete("/api/users/{username}/block")
def unblock_user(
    username: str,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    # Also a suspended account: it stays in the list of blocked people.
    target = db.query(User).filter(User.username_norm == username.strip().casefold()).first()
    if target is None:
        fail(404, "USER_NOT_FOUND", "Profile not found.")
    db.query(UserBlock).filter(
        UserBlock.blocker_id == context.user.id,
        UserBlock.blocked_id == target.id,
    ).delete(synchronize_session=False)
    db.commit()
    return {"blocked": False, "username": target.username}


@router.get("/api/users/me/blocked")
def list_blocked_users(
    context: AuthContext = Depends(require_auth),
    db: Session = Depends(get_db),
):
    rows = db.query(UserBlock, User).join(User, UserBlock.blocked_id == User.id).filter(
        UserBlock.blocker_id == context.user.id
    ).order_by(UserBlock.created_at.desc()).all()
    return {
        "users": [
            {
                "id": user.id,
                "username": user.username,
                "display_name": user.display_name,
                "avatar_url": f"/avatars/{user.avatar_path}" if user.avatar_path else None,
            }
            for _block, user in rows
        ]
    }


def file_report(
    db: Session,
    reporter: User,
    target_type: str,
    target_id: str,
    reason: str,
    details: str = "",
) -> tuple[Report, bool]:
    """Validate a report target and create an open Report (shared with the support inbox).

    Returns ``(report, duplicate)``; an open report by the same reporter on the
    same target is returned instead of a new row, with an urgent reason if this one brings it. Raises HTTP errors via fail().
    """
    reason = reason.strip().casefold()
    if reason not in REPORT_REASONS:
        fail(422, "INVALID_REPORT_REASON", "Choose a valid report reason.", "reason")
    target_id = target_id.strip()
    if target_type == "user":
        target = db.get(User, target_id)
        if not target or target.status == "deleted":
            fail(404, "REPORT_TARGET_NOT_FOUND", "The reported profile no longer exists.")
        target_owner_id = target.id
    elif target_type == "post":
        target = db.get(Post, target_id)
        if not target or target.deleted_at is not None:
            fail(404, "REPORT_TARGET_NOT_FOUND", "The reported post no longer exists.")
        target_owner_id = target.owner_id
    elif target_type == "pack":
        target = db.get(ReelPack, target_id)
        if not target or target.deleted_at is not None or target.status == "deleted":
            fail(404, "REPORT_TARGET_NOT_FOUND", "The reported Reel Pack no longer exists.")
        target_owner_id = target.owner_id
    elif target_type == "comment":
        target = db.get(Comment, target_id)
        if not target or target.deleted_at is not None:
            fail(404, "REPORT_TARGET_NOT_FOUND", "The reported comment no longer exists.")

        target_owner_id = target.author_id
    else:
        target = db.get(DirectMessage, target_id)
        if not target or target.deleted_at is not None:
            fail(404, "REPORT_TARGET_NOT_FOUND", "The reported message no longer exists.")
        member = db.query(ConversationMember).filter(
            ConversationMember.conversation_id == target.conversation_id,
            ConversationMember.user_id == reporter.id,
        ).first()
        if not member:
            fail(404, "REPORT_TARGET_NOT_FOUND", "The reported message no longer exists.")
        target_owner_id = target.sender_id
    if target_owner_id == reporter.id:
        fail(422, "SELF_REPORT", "You cannot report your own content.")
    existing = db.query(Report).filter(
        Report.reporter_id == reporter.id,
        Report.target_type == target_type,
        Report.target_id == target_id,
        Report.status == "open",
    ).first()
    if existing:
        if reason not in PRIORITY_REASONS or existing.reason in PRIORITY_REASONS:
            return existing, True
        # The same person now names an urgent reason: the report moves up, and counts as new.
        existing.reason = reason
        db.commit()
        return existing, False

    report_id = str(uuid.uuid4())
    evidence_ciphertext = None
    if target_type == "message":
        try:
            content = decrypt_payload(
                target.payload_ciphertext,
                aad=message_aad(target.id, target.conversation_id, target.sender_id, target.kind),
            )
            evidence_ciphertext = encrypt_payload(
                {
                    "message_id": target.id,
                    "conversation_id": target.conversation_id,
                    "sender_id": target.sender_id,
                    "kind": target.kind,
                    "content": content,
                    "post_id": target.post_id,
                    "pack_id": target.pack_id,
                    "created_at": target.created_at.isoformat() if target.created_at else None,
                },
                aad=report_aad(report_id, target.id),
            )
        except MessageCryptoConfigurationError:
            fail(503, "MESSAGE_ENCRYPTION_UNAVAILABLE", "Direct messaging encryption is not configured.")
        except (InvalidTag, ValueError, UnicodeDecodeError):
            fail(409, "MESSAGE_EVIDENCE_UNAVAILABLE", "The message evidence could not be captured.")
    report = Report(
        id=report_id,
        reporter_id=reporter.id,
        target_type=target_type,
        target_id=target_id,
        reason=reason,
        details=(details or "").strip()[:500],
        evidence_ciphertext=evidence_ciphertext,
    )
    db.add(report)
    db.commit()
    db.refresh(report)
    return report, False


def alert_staff(background_tasks: BackgroundTasks, report: Report, duplicate: bool) -> None:
    """Email staff about a new report that cannot wait for the next look at the queue."""
    if not duplicate and report.reason in PRIORITY_REASONS:
        background_tasks.add_task(send_report_alert, report.id, report.reason, report.target_type)


@router.post("/api/reports")
def create_report(
    req: ReportCreateRequest,
    background_tasks: BackgroundTasks,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    rate_limiter.check(db, f"report:{context.user.id}", 20, 60 * 60)
    report, duplicate = file_report(db, context.user, req.target_type, req.target_id, req.reason, req.details)
    alert_staff(background_tasks, report, duplicate)
    return {"report": serialize_report(db, report, reporter_copy=True), "duplicate": duplicate}


QUEUE_PAGE_MAX = 100


def encode_queue_cursor(row, rank: int = 0) -> str:
    raw = json.dumps({"r": rank, "c": row.created_at.isoformat(), "i": row.id}, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_queue_cursor(value: str | None) -> tuple[int, object, str] | None:
    if not value:
        return None
    try:
        data = json.loads(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)).decode())
        return int(data["r"]), parse_datetime(data["c"]), str(data["i"])
    except Exception:
        fail(422, "INVALID_CURSOR", "The page cursor is not valid; reload the queue.", "cursor")


def oldest_first_page(query, model, cursor: str | None, limit: int, rank=None) -> tuple[list, str | None]:
    """Keyset page, oldest first, by (rank, created_at, id): rows filed meanwhile never shift a page.

    ``rank`` is an optional SQL expression sorted ahead of the age (priority reports first).
    """
    limit = max(1, min(int(limit), QUEUE_PAGE_MAX))
    rank_column = rank if rank is not None else literal(0)
    decoded = decode_queue_cursor(cursor)
    if decoded:
        after_rank, created_at, row_id = decoded
        later = or_(model.created_at > created_at, and_(model.created_at == created_at, model.id > row_id))
        query = query.filter(
            or_(rank_column > after_rank, and_(rank_column == after_rank, later)) if rank is not None else later
        )
    order = ([rank] if rank is not None else []) + [model.created_at.asc(), model.id.asc()]
    rows = query.order_by(*order).limit(limit + 1).all()
    more = len(rows) > limit
    rows = rows[:limit]
    next_cursor = None
    if more:
        last = rows[-1]
        last_rank = 0
        if rank is not None:
            # A report's reason, or a support request's category.
            kind = getattr(last, "reason", None) or getattr(last, "category", None)
            last_rank = 0 if kind in PRIORITY_REASONS else 1
        next_cursor = encode_queue_cursor(last, last_rank)
    return rows, next_cursor


@router.get("/api/moderation/reports")
def list_reports(
    status: str = "open",
    reason: str = "",
    target_type: str = "",
    limit: int = 50,
    cursor: str | None = None,
    context: AuthContext = Depends(require_moderator),
    db: Session = Depends(get_db),
):
    """Oldest first, with the PRIORITY_REASONS reports ahead of the rest; paged by next_cursor."""
    del context
    query = db.query(Report)
    if status != "all":
        query = query.filter(Report.status == status)
    if reason:
        query = query.filter(Report.reason == reason)
    if target_type:
        query = query.filter(Report.target_type == target_type)
    rank = case((Report.reason.in_(PRIORITY_REASONS), 0), else_=1)
    rows, next_cursor = oldest_first_page(query, Report, cursor, limit, rank=rank)
    return {"reports": [serialize_report(db, row) for row in rows], "next_cursor": next_cursor}


STATS_WINDOWS = {"24h": timedelta(hours=24), "7d": timedelta(days=7)}
SPIKE_FACTOR = 3
ACTIVE_NOW_WINDOW = timedelta(minutes=15)


def online_now(db: Session, now) -> tuple[int, int]:
    """(active real accounts, those seen in the last ACTIVE_NOW_WINDOW).

    last_seen_at is refreshed at most every 5 min (server/social/auth.py), so the
    window must be longer; signed-out viewers are not counted.
    """
    real_accounts = db.query(func.count(User.id)).filter(User.account_type == "real", User.status == "active")
    return real_accounts.scalar(), real_accounts.filter(User.last_seen_at > now - ACTIVE_NOW_WINDOW).scalar()


def _spike(current: int, previous: int, floor: int) -> bool:
    """A metric spikes when it is at least 3x the previous window and above the noise floor."""
    return current >= floor and current >= SPIKE_FACTOR * previous


def _windowed(count_query, now, delta, floor: int) -> dict:
    """count_query(start, end) -> int. Returns the current and previous window and a spike flag."""
    current = int(count_query(now - delta, now) or 0)
    previous = int(count_query(now - 2 * delta, now - delta) or 0)
    return {"current": current, "previous": previous, "spike": _spike(current, previous, floor)}


@router.get("/api/moderation/stats")
def moderation_stats(
    context: AuthContext = Depends(require_moderator),
    db: Session = Depends(get_db),
):
    """Operations overview: each metric for the last 24 h and 7 d against the period before it."""
    del context
    from server.metrics import alert_limits
    from server.routers.health import disk_status

    now = utcnow()
    limits = alert_limits(db)
    floor = limits["spike_min"]

    def between(model_column, *filters):
        def run(start, end):
            return db.query(func.count()).select_from(model_column.class_).filter(
                model_column > start, model_column <= end, *filters
            ).scalar()
        return run

    def captured(start, end):
        total = db.query(func.coalesce(func.sum(-CreditLedgerEntry.delta_reserved), 0)).filter(
            CreditLedgerEntry.entry_type == "capture",
            CreditLedgerEntry.created_at > start,
            CreditLedgerEntry.created_at <= end,
        ).scalar()
        return total

    windows = {}
    for label, delta in STATS_WINDOWS.items():
        start = now - delta
        by_reason = dict(
            db.query(Report.reason, func.count()).filter(Report.created_at > start).group_by(Report.reason).all()
        )
        by_status = dict(
            db.query(Report.status, func.count()).filter(Report.created_at > start).group_by(Report.status).all()
        )
        top_senders = (
            db.query(User.username, func.count(DirectMessage.id).label("sent"))
            .join(User, User.id == DirectMessage.sender_id)
            .filter(DirectMessage.created_at > start)
            .group_by(User.username)
            .order_by(func.count(DirectMessage.id).desc(), User.username.asc())
            .limit(5)
            .all()
        )
        windows[label] = {
            "reports": {
                **_windowed(between(Report.created_at), now, delta, floor),
                "by_reason": by_reason,
                "by_status": by_status,
            },
            "registrations": {
                "active": _windowed(between(User.created_at, User.status == "active"), now, delta, floor),
                "pending": _windowed(between(User.created_at, User.status == "pending"), now, delta, floor),
            },
            "messages": {
                **_windowed(between(DirectMessage.created_at), now, delta, floor),
                "top_senders": [{"username": name, "sent": int(sent)} for name, sent in top_senders],
            },
            "posts": _windowed(between(Post.created_at), now, delta, floor),
            "credits_captured": _windowed(captured, now, delta, floor),
            "support_requests": _windowed(between(SupportRequest.created_at), now, delta, floor),
        }
    total_accounts, active_now = online_now(db, now)
    return {
        "accounts": {
            "total": total_accounts,
            "active_now": active_now,
            "active_window_min": int(ACTIVE_NOW_WINDOW.total_seconds() // 60),
            "capacity": limits["online_capacity"],
            "capacity_warn": limits["online_warn"],
        },
        "generated_at": now.isoformat(),
        "spike_floor": floor,
        "open_reports": db.query(func.count(Report.id)).filter(Report.status == "open").scalar(),
        "open_support_requests": db.query(func.count(SupportRequest.id)).filter(SupportRequest.status == "open").scalar(),
        "queue_limits": {key: limits[key] for key in ("open_reports", "open_support_requests")},
        "windows": windows,
        "disk": disk_status(),
    }


def flagged_accounts(db: Session, now) -> list[dict]:
    """Accounts over a per-account alert limit (``alert_limits``), one row per signal:

    - ``spend_hourly``: credits reserved on cloud jobs in the last hour.
    - ``accounts_per_ip`` / ``accounts_per_device``: distinct accounts signed in
      from one IP or device in the last 24 h.
    - ``new_account_spend``: credits captured by an account younger than 24 h.
    - ``reporters_per_target``: people with an open report on one post, pack,
      comment, message or profile, filed in the last 24 h.
    - ``reporters_per_account``: people with an open report on an account or
      its content, filed in the last 7 days.
    - ``new_account_activity``: posts, comments and messages in the last hour
      by an account younger than ``SX_TRUST_NEW_HOURS``.

    Free jobs leave no row, so free-usage bursts are not covered here.
    """
    from server import trust
    from server.metrics import alert_limits

    limits = alert_limits(db)
    day_ago = now - timedelta(hours=24)
    rows: list[dict] = []
    users: dict[str, User] = {}

    def summary(user_id):
        user = users.get(user_id) or db.get(User, user_id)
        if not user:
            return None
        users[user_id] = user
        return {"id": user.id, "username": user.username, "tier": trust.tier(db, user)}

    spenders = (
        db.query(CloudGenerationBilling.user_id, func.sum(CloudGenerationBilling.reserved_credits))
        .filter(CloudGenerationBilling.payment_source == "credits", CloudGenerationBilling.created_at > now - timedelta(hours=1))
        .group_by(CloudGenerationBilling.user_id)
        .having(func.sum(CloudGenerationBilling.reserved_credits) >= limits["user_spend_hourly"])
        .all()
    )
    for user_id, total in spenders:
        rows.append({"signal": "spend_hourly", "key": user_id, "value": int(total), "limit": limits["user_spend_hourly"], "users": [summary(user_id)]})
    for signal, column in (("accounts_per_ip", AuthSession.ip_hash), ("accounts_per_device", AuthSession.device_hash)):
        groups = (
            db.query(column, func.count(func.distinct(AuthSession.user_id)))
            .filter(AuthSession.created_at > day_ago, column.is_not(None), column != "")
            .group_by(column)
            .having(func.count(func.distinct(AuthSession.user_id)) >= limits[signal])
            .all()
        )
        for key, count in groups:
            user_ids = [row[0] for row in db.query(AuthSession.user_id).filter(column == key, AuthSession.created_at > day_ago).distinct().limit(10)]
            rows.append({"signal": signal, "key": key[:12], "value": int(count), "limit": limits[signal], "users": [u for u in map(summary, user_ids) if u]})
    newcomers = (
        db.query(CloudGenerationBilling.user_id, func.sum(CloudGenerationBilling.captured_credits))
        .join(User, User.id == CloudGenerationBilling.user_id)
        .filter(User.created_at > day_ago, CloudGenerationBilling.created_at > day_ago)
        .group_by(CloudGenerationBilling.user_id)
        .having(func.sum(CloudGenerationBilling.captured_credits) >= limits["new_account_spend"])
        .all()
    )
    for user_id, total in newcomers:
        rows.append({"signal": "new_account_spend", "key": user_id, "value": int(total), "limit": limits["new_account_spend"], "users": [summary(user_id)]})

    open_reports = db.query(Report.target_type, Report.target_id, Report.reporter_id, Report.created_at).filter(
        Report.status == "open", Report.created_at > now - timedelta(days=7), Report.reporter_id.is_not(None),
    ).all()
    owners: dict[tuple, User | None] = {}
    by_target: dict[tuple, set] = {}
    by_account: dict[str, set] = {}
    for target_type, target_id, reporter_id, created_at in open_reports:
        target = (target_type, target_id)
        if target not in owners:
            owners[target] = target_owner(db, target_type, target_id)
        owner = owners[target]
        if owner:
            users[owner.id] = owner
            by_account.setdefault(owner.id, set()).add(reporter_id)
        if created_at.tzinfo is None:  # SQLite hands back naive UTC
            created_at = created_at.replace(tzinfo=timezone.utc)
        if created_at > day_ago:
            by_target.setdefault(target, set()).add(reporter_id)
    for (target_type, target_id), reporters in by_target.items():
        if len(reporters) >= limits["reporters_per_target"]:
            owner = owners[(target_type, target_id)]
            rows.append({
                "signal": "reporters_per_target", "key": target_id, "target_type": target_type,
                "value": len(reporters), "limit": limits["reporters_per_target"],
                "users": [summary(owner.id)] if owner else [],
            })
    for user_id, reporters in by_account.items():
        if len(reporters) >= limits["reporters_per_account"]:
            rows.append({"signal": "reporters_per_account", "key": user_id, "value": len(reporters), "limit": limits["reporters_per_account"], "users": [summary(user_id)]})

    hour_ago = now - timedelta(hours=1)
    young = now - timedelta(hours=env_int("SX_TRUST_NEW_HOURS", 72, minimum=0))
    activity: dict[str, int] = {}
    for created, author in ((Post.created_at, Post.owner_id), (Comment.created_at, Comment.author_id), (DirectMessage.created_at, DirectMessage.sender_id)):
        counts = db.query(author, func.count()).join(User, User.id == author).filter(
            User.created_at > young, created > hour_ago,
        ).group_by(author).all()
        for user_id, count in counts:
            activity[user_id] = activity.get(user_id, 0) + int(count)
    for user_id, total in activity.items():
        if total >= limits["new_account_activity"]:
            rows.append({"signal": "new_account_activity", "key": user_id, "value": total, "limit": limits["new_account_activity"], "users": [summary(user_id)]})
    return rows


@router.get("/api/moderation/stats/accounts")
def moderation_flagged_accounts(
    context: AuthContext = Depends(require_moderator),
    db: Session = Depends(get_db),
):
    """Accounts over a per-account alert limit right now (the same rows the watchdog logs)."""
    del context
    now = utcnow()
    return {"generated_at": now.isoformat(), "accounts": flagged_accounts(db, now)}


HOURLY_SPAN_H = 14 * 24


@router.get("/api/moderation/stats/hourly")
def moderation_stats_hourly(
    context: AuthContext = Depends(require_moderator),
    db: Session = Depends(get_db),
):
    """The stats metrics per UTC hour for the last 14 days, oldest first; the last hour is still running.

    Fourteen days cover the 7-day window and the 7 days before it. Buckets follow hour boundaries,
    so their sums can differ slightly from the rolling windows in /api/moderation/stats.
    """
    del context
    end = utcnow().replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
    start = end - timedelta(hours=HOURLY_SPAN_H)

    def hourly(column, *filters, amount=None):
        counts = [0] * HOURLY_SPAN_H
        rows = db.query(column, literal(1) if amount is None else amount).filter(column >= start, *filters)
        for created_at, value in rows:
            if created_at.tzinfo is None:  # SQLite hands back naive UTC
                created_at = created_at.replace(tzinfo=timezone.utc)
            index = int((created_at - start).total_seconds() // 3600)
            if 0 <= index < HOURLY_SPAN_H:
                counts[index] += int(value or 0)
        return counts

    return {
        "start": start.isoformat(),
        "hours": HOURLY_SPAN_H,
        "series": {
            "reports": hourly(Report.created_at),
            "support_requests": hourly(SupportRequest.created_at),
            "posts": hourly(Post.created_at),
            "signups": hourly(User.created_at, User.status == "active"),
            "unverified": hourly(User.created_at, User.status == "pending"),
            "messages": hourly(DirectMessage.created_at),
            "credits_captured": hourly(
                CreditLedgerEntry.created_at, CreditLedgerEntry.entry_type == "capture",
                amount=-CreditLedgerEntry.delta_reserved,
            ),
        },
    }


def get_report(db: Session, report_id: str) -> Report:
    report = db.get(Report, report_id)
    if not report:
        fail(404, "REPORT_NOT_FOUND", "Report not found.")
    return report


def claimed_conflict(db: Session, holder_id: str):
    holder = db.get(User, holder_id)
    raise HTTPException(status_code=409, detail={
        "code": "REPORT_CLAIMED",
        "message": f"@{holder.username if holder else 'another moderator'} is working on this report.",
        "claimed_by": holder.username if holder else None,
    })


@router.post("/api/moderation/reports/{report_id}/claim")
def claim_report(
    report_id: str,
    context: AuthContext = Depends(require_moderator_csrf),
    db: Session = Depends(get_db),
):
    report = get_report(db, report_id)
    if report.status != "open":
        fail(409, "REPORT_ALREADY_REVIEWED", "This report has already been reviewed.")
    now = utcnow()
    # Compare-and-swap: take the claim only while it is free, stale, or already ours.
    claimed = db.query(Report).filter(
        Report.id == report.id,
        Report.status == "open",
        or_(
            Report.claimed_by_id.is_(None),
            Report.claimed_at.is_(None),
            Report.claimed_at <= now - CLAIM_TTL,
            Report.claimed_by_id == context.user.id,
        ),
    ).update({Report.claimed_by_id: context.user.id, Report.claimed_at: now}, synchronize_session=False)
    if not claimed:
        db.rollback()
        db.refresh(report)
        holder_id = claim_holder(report)
        if not holder_id:
            fail(409, "REPORT_ALREADY_REVIEWED", "This report has already been reviewed.")
        claimed_conflict(db, holder_id)
    record_action(db, context.user, "report.claim", "report", report.id, report_id=report.id)
    db.commit()
    db.refresh(report)
    return {"report": serialize_report(db, report)}


@router.delete("/api/moderation/reports/{report_id}/claim")
def release_report(
    report_id: str,
    context: AuthContext = Depends(require_moderator_csrf),
    db: Session = Depends(get_db),
):
    report = get_report(db, report_id)
    holder_id = claim_holder(report)
    if holder_id and holder_id != context.user.id and context.user.role != "admin":
        claimed_conflict(db, holder_id)
    if report.claimed_by_id:
        report.claimed_by_id = None
        report.claimed_at = None
        record_action(db, context.user, "report.release", "report", report.id, report_id=report.id)
        db.commit()
    return {"report": serialize_report(db, report)}


@router.patch("/api/moderation/reports/{report_id}")
def moderate_report(
    report_id: str,
    req: ModerationRequest,
    background_tasks: BackgroundTasks,
    context: AuthContext = Depends(require_moderator_csrf),
    db: Session = Depends(get_db),
):
    report = get_report(db, report_id)
    if req.action == "reinstate_user":
        result = reinstate_reported_user(db, report, req, context)
        send_queued_emails(db, background_tasks)
        return result
    if report.status != "open":
        fail(409, "REPORT_ALREADY_REVIEWED", "This report has already been reviewed.")
    if req.action == "remove_content" and report.target_type == "user":
        fail(422, "INVALID_MODERATION_ACTION", "User reports do not have removable content.")
    holder_id = claim_holder(report)
    forced_from = None
    if holder_id and holder_id != context.user.id:
        if not (req.force and context.user.role == "admin"):
            claimed_conflict(db, holder_id)
        holder = db.get(User, holder_id)
        forced_from = holder.username if holder else holder_id

    target_type, target_id = report.target_type, report.target_id
    target_user = target_owner(db, target_type, target_id)
    resolution = (req.resolution.strip() or req.action.replace("_", " "))[:500]
    # Compare-and-swap: when two moderators act at once, only the first changes the report.
    reviewed = db.query(Report).filter(Report.id == report.id, Report.status == "open").update({
        Report.status: "dismissed" if req.action == "dismiss" else "resolved",
        Report.resolution: resolution,
        Report.moderator_id: context.user.id,
        Report.reviewed_at: utcnow(),
    }, synchronize_session=False)
    if not reviewed:
        fail(409, "REPORT_ALREADY_REVIEWED", "This report has already been reviewed.")
    db.expire(report)

    audit = (f"report.{req.action}", "report", report.id)
    rule = req.rule
    closed: list[Report] = []
    if req.action == "remove_content":
        if remove_target(db, target_type, target_id):
            notify_content_removed(db, target_type, target_id, rule)
        audit = (REMOVE_ACTION, target_type, target_id)
        closed = close_sibling_reports(
            db, context.user, target_type, target_id, action=REMOVE_ACTION, via_report_id=report.id,
        )
    elif req.action == "suspend_user":
        if not target_user:
            fail(404, "REPORT_TARGET_NOT_FOUND", "The reported user no longer exists.")
        was_active = target_user.status == "active"
        suspend_user(db, context.user, target_user)
        if was_active and target_user.status == "suspended":
            notify_suspended(db, target_user, rule)
        audit = ("user.suspend", "user", target_user.id)
        closed = close_sibling_reports(
            db, context.user, target_type, target_id, action="user.suspend", via_report_id=report.id,
        )
        if target_type != "user":
            # Reports on the account itself are settled by its suspension too, as from the console.
            closed += close_sibling_reports(
                db, context.user, "user", target_user.id, action="user.suspend", via_report_id=report.id,
            )
    record_action(
        db, context.user, *audit,
        reason=resolution,
        report_id=report.id,
        details={**({"forced_claim_of": forced_from} if forced_from else {}), **({"rule": rule} if rule else {})} or None,
    )
    # Every outcome, dismissal included, tells the reporters the same neutral text.
    notify_reporters(db, context.user, [report, *closed])
    db.commit()
    send_queued_emails(db, background_tasks)
    return {"report": serialize_report(db, report), "closed_reports": [row.id for row in closed]}


def reinstate_reported_user(db: Session, report: Report, req: ModerationRequest, context: AuthContext) -> dict:
    """Undo a suspension after an appeal. Admin-only; works on reviewed reports too."""
    if context.user.role != "admin":
        fail(403, "ADMIN_REQUIRED", "Only an administrator can reinstate an account.")
    target_user = target_owner(db, report.target_type, report.target_id)
    if not target_user:
        fail(404, "REPORT_TARGET_NOT_FOUND", "The reported user no longer exists.")
    reinstate_user(target_user)
    note = (req.resolution.strip() or "reinstated user")[:500]
    if report.status == "open":
        report.status = "resolved"
        report.reviewed_at = utcnow()
    # The report's last handler is the admin who reinstated; who suspended stays in its history.
    report.moderator_id = context.user.id
    report.resolution = (f"{report.resolution} | {note}" if report.resolution else note)[:500]
    record_action(db, context.user, "user.reinstate", "user", target_user.id, reason=note, report_id=report.id)
    notify_reinstated(db, target_user)
    db.commit()
    logger.info("Admin %s reinstated user %s via report %s", context.user.id, target_user.id, report.id)
    return {"report": serialize_report(db, report)}


@router.delete("/api/users/me")
def delete_account(
    req: AccountDeleteRequest,
    background_tasks: BackgroundTasks,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    if req.confirmation != "DELETE":
        fail(422, "CONFIRMATION_REQUIRED", 'Type "DELETE" to confirm account deletion.', "confirmation")
    if not verify_password(context.user.password_hash, req.current_password):
        fail(400, "INVALID_PASSWORD", "Current password is incorrect.", "current_password")
    rate_limiter.check(db, f"delete-account:{context.user.id}", 3, 24 * 60 * 60)
    erase_account(db, context.user)
    background_tasks.add_task(file_deletions.run_due, db.get_bind())
    response = JSONResponse({"ok": True})
    clear_auth_cookies(response)
    return response


def erase_account(db: Session, user: User) -> None:
    """Anonymize an account and remove its content, then commit. Ledger rows are kept as legal records.

    Its stored files are only queued here (server/file_deletions.py), so a bucket that is
    down cannot stop the deletion; the caller starts ``file_deletions.run_due`` afterwards.
    """
    now = utcnow()

    follow_rows = db.query(Follow.follower_id, Follow.followee_id).filter(
        or_(Follow.follower_id == user.id, Follow.followee_id == user.id)
    ).all()
    affected_users = {value for row in follow_rows for value in row if value != user.id}
    db.query(Follow).filter(or_(Follow.follower_id == user.id, Follow.followee_id == user.id)).delete(
        synchronize_session=False
    )

    liked_post_ids = {row[0] for row in db.query(PostLike.post_id).filter(PostLike.user_id == user.id).all()}
    saved_post_ids = {row[0] for row in db.query(PostSave.post_id).filter(PostSave.user_id == user.id).all()}
    saved_pack_ids = {row[0] for row in db.query(ReelPackSave.pack_id).filter(ReelPackSave.user_id == user.id).all()}
    liked_comment_ids = {
        row[0] for row in db.query(CommentLike.comment_id).filter(CommentLike.user_id == user.id).all()
    }
    db.query(PostLike).filter(PostLike.user_id == user.id).delete(synchronize_session=False)
    db.query(PostSave).filter(PostSave.user_id == user.id).delete(synchronize_session=False)
    db.query(ReelPackSave).filter(ReelPackSave.user_id == user.id).delete(synchronize_session=False)
    db.query(CommentLike).filter(CommentLike.user_id == user.id).delete(synchronize_session=False)

    authored_comments = db.query(Comment).filter(Comment.author_id == user.id, Comment.deleted_at.is_(None)).all()
    affected_comment_posts = {comment.post_id for comment in authored_comments}
    for comment in authored_comments:
        comment.deleted_at = now

    db.query(Post).filter(Post.owner_id == user.id, Post.deleted_at.is_(None)).update(
        {Post.status: "deleted", Post.deleted_at: now}, synchronize_session=False
    )
    db.query(ReelPack).filter(ReelPack.owner_id == user.id, ReelPack.deleted_at.is_(None)).update(
        {ReelPack.status: "deleted", ReelPack.deleted_at: now}, synchronize_session=False
    )
    db.query(UserBlock).filter(or_(UserBlock.blocker_id == user.id, UserBlock.blocked_id == user.id)).delete(
        synchronize_session=False
    )
    db.query(PasswordResetToken).filter(PasswordResetToken.user_id == user.id).delete(synchronize_session=False)
    cancel_email_change(db, user.id)
    # Encrypted BYOK credentials must not survive account closure: unlike
    # financial ledger rows (retained as legal records), a usable third-party
    # API key has no retention basis once the account is gone.
    db.query(FalCredential).filter(FalCredential.user_id == user.id).delete(synchronize_session=False)
    # Notices name the person's content and account: they go with the account.
    db.query(Notice).filter(Notice.user_id == user.id).delete(synchronize_session=False)
    db.query(Report).filter(Report.reporter_id == user.id).update(
        {Report.reporter_id: None}, synchronize_session=False
    )
    # Recommendation state is personal history, not a legal record: delete it.
    # Requests, impressions and event links are cleared explicitly rather than
    # left to ON DELETE, which SQLite skips without its foreign_keys pragma.
    # The anonymous id is cleared too, so the cookie's earlier signed-out
    # history cannot be tied back to the account.
    actor_key = f"u:{user.id}"
    session_ids = [
        row[0]
        for row in db.query(RecommendationSession.id).filter(
            or_(RecommendationSession.user_id == user.id, RecommendationSession.actor_key == actor_key)
        )
    ]
    if session_ids:
        db.query(EngagementEvent).filter(EngagementEvent.recommendation_session_id.in_(session_ids)).update(
            {
                EngagementEvent.recommendation_session_id: None,
                EngagementEvent.recommendation_request_id: None,
                EngagementEvent.recommendation_impression_id: None,
            },
            synchronize_session=False,
        )
        for model in (RecommendationImpression, RecommendationRequest):
            db.query(model).filter(model.session_id.in_(session_ids)).delete(synchronize_session=False)
        db.query(RecommendationSession).filter(RecommendationSession.id.in_(session_ids)).delete(
            synchronize_session=False
        )
    for model in (RecommendationDismissal, ActorItemAffinity, ActorCreatorAffinity, ActorTagAffinity):
        db.query(model).filter(or_(model.user_id == user.id, model.actor_key == actor_key)).delete(
            synchronize_session=False
        )
    db.query(CoWatchPair).filter(CoWatchPair.actor_key == actor_key).delete(synchronize_session=False)
    db.query(ViewDedup).filter(ViewDedup.viewer_key == actor_key).delete(synchronize_session=False)
    db.query(ReelPackView).filter(ReelPackView.viewer_key == actor_key).delete(synchronize_session=False)
    db.query(EngagementEvent).filter(EngagementEvent.user_id == user.id).update(
        {EngagementEvent.user_id: None, EngagementEvent.anonymous_id: None}, synchronize_session=False
    )
    db.query(AuthSession).filter(AuthSession.user_id == user.id).update(
        {AuthSession.revoked_at: now}, synchronize_session=False
    )
    db.query(PushToken).filter(PushToken.user_id == user.id).delete(synchronize_session=False)
    file_deletions.enqueue_account(db, user.id, avatar=user.avatar_path)
    db.flush()

    recompute_follow_counts(db, affected_users)
    for post_id in liked_post_ids | saved_post_ids | affected_comment_posts:
        post = db.get(Post, post_id)
        if not post:
            continue
        if post_id in liked_post_ids:
            post.like_count = int(post.legacy_like_count or 0) + db.query(PostLike.id).filter(PostLike.post_id == post_id).count()
        if post_id in saved_post_ids:
            post.save_count = db.query(PostSave.id).filter(PostSave.post_id == post_id).count()
        if post_id in affected_comment_posts:
            post.comment_count = db.query(Comment.id).filter(
                Comment.post_id == post_id, Comment.deleted_at.is_(None)
            ).count()
    for comment_id in liked_comment_ids:
        comment = db.get(Comment, comment_id)
        if comment:
            comment.like_count = int(comment.legacy_like_count or 0) + db.query(CommentLike.id).filter(
                CommentLike.comment_id == comment_id
            ).count()
    for pack_id in saved_pack_ids:
        pack = db.get(ReelPack, pack_id)
        if pack:
            pack.save_count = db.query(ReelPackSave.id).filter(ReelPackSave.pack_id == pack_id).count()

    tombstone = "deleted_" + user.id.replace("-", "")[:12]
    user.email = None
    user.email_norm = None
    user.username = tombstone
    user.username_norm = tombstone
    user.password_hash = None
    user.display_name = "Deleted user"
    user.bio = ""
    user.website = ""
    user.avatar_path = None
    user.age_band = None
    user.account_type = "deleted"
    user.role = "user"
    user.status = "deleted"
    user.post_count = 0
    user.follower_count = 0
    user.following_count = 0
    db.commit()
    try:
        file_deletions.forget_staged(user.id)
    except Exception:
        logger.exception("Could not drop the staged uploads of a closed account")
