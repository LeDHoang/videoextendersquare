"""Staff actions shared by report review and the admin console, and their audit rows.

The helpers change rows inside the caller's transaction and never commit. A
removal only hides content: a removed post keeps its R2 objects, so a restore
can publish it again. A purge (``PURGE_ACTION``, see ``server/routers/admin.py``)
deletes those objects; a purged post cannot be restored.
"""

from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy.orm import Session

from server.social import notice_texts
from server.social.counts import stepped
from server.social.notices import notify
from server.social.models import (
    AuthSession,
    Comment,
    Conversation,
    ConversationMember,
    DirectMessage,
    MessageEvent,
    Post,
    ReelPack,
    Report,
    StaffAction,
    User,
    utcnow,
)
from server.social.services import post_media_files, record_media_files

# Content type -> (model, column holding the author's user id).
CONTENT_MODELS = {
    "post": (Post, "owner_id"),
    "pack": (ReelPack, "owner_id"),
    "comment": (Comment, "author_id"),
    "message": (DirectMessage, "sender_id"),
}
REMOVE_ACTION = "content.remove"
PURGE_ACTION = "content.purge"
# Audit action for an open report closed because staff acted on its target through another route.
SIBLING_CLOSE_ACTION = "report.auto_resolve"
STAFF_ROLES = ("moderator", "admin")


def fail(status: int, code: str, message: str, field: str | None = None):
    detail = {"code": code, "message": message}
    if field:
        detail["field"] = field
    raise HTTPException(status_code=status, detail=detail)


def record_action(
    db: Session,
    actor: User,
    action: str,
    target_type: str,
    target_id: str,
    *,
    reason: str = "",
    report_id: str | None = None,
    details: dict | None = None,
) -> StaffAction:
    row = StaffAction(
        actor_id=actor.id,
        action=action,
        target_type=target_type,
        target_id=str(target_id),
        report_id=report_id,
        reason=(reason or "").strip()[:500],
        details=dict(details or {}),
    )
    db.add(row)
    return row


def target_owner(db: Session, target_type: str, target_id: str) -> User | None:
    """The account behind a target: the user itself, or the author of the content."""
    if target_type == "user":
        return db.get(User, target_id)
    model, owner_field = CONTENT_MODELS[target_type]
    row = db.get(model, target_id)
    return db.get(User, getattr(row, owner_field)) if row else None


def revoke_sessions(db: Session, user_id: str) -> int:
    return db.query(AuthSession).filter(
        AuthSession.user_id == user_id,
        AuthSession.revoked_at.is_(None),
    ).update({AuthSession.revoked_at: utcnow()}, synchronize_session=False)


def suspend_user(db: Session, actor: User, target: User) -> None:
    if target.role == "admin":
        fail(403, "ADMIN_PROTECTED", "Administrators cannot be suspended here.")
    if target.id == actor.id:
        fail(422, "SELF_SUSPENSION", "You cannot suspend your own account.")
    if actor.role != "admin" and target.role == "moderator":
        fail(403, "MODERATOR_PROTECTED", "Only an administrator can suspend a moderator.")
    # An unverified account cannot sign in; suspending it would let a later
    # reinstate make it active without the email check.
    if target.status == "pending":
        fail(409, "ACCOUNT_NOT_ACTIVE", "This account is not verified yet; it cannot be suspended.")
    # A deleted account stays deleted: "suspended" would make it appealable
    # and show its hidden DMs again.
    if target.status != "deleted":
        target.status = "suspended"
    revoke_sessions(db, target.id)


def reinstate_user(target: User) -> None:
    """Only ``suspended`` accounts go back to ``active``; deleted accounts are anonymized and never restored."""
    if target.status == "deleted":
        fail(409, "ACCOUNT_DELETED", "Deleted accounts cannot be reinstated.")
    if target.status != "suspended":
        fail(409, "ACCOUNT_NOT_SUSPENDED", "This account is not suspended.")
    target.status = "active"


def remove_target(db: Session, target_type: str, target_id: str) -> bool:
    """Soft-delete content. Returns False if it was already gone.

    A post's media stays in R2 (the post is only hidden), which lets an admin
    restore it.
    """
    now = utcnow()
    model, _owner_field = CONTENT_MODELS[target_type]
    row = db.get(model, target_id, with_for_update=True, populate_existing=True)
    if not row or row.deleted_at is not None:
        return False
    row.deleted_at = now
    if target_type == "post":
        # Only a published post is in its owner's count (not a dual-fisheye
        # post still converting or failed).
        counted = row.status == "published"
        row.status = "deleted"
        owner = db.get(User, row.owner_id)
        if owner and counted:
            owner.post_count = stepped(User.post_count, -1)
    elif target_type == "pack":
        row.status = "deleted"
    elif target_type == "comment":
        post = db.get(Post, row.post_id)
        if post:
            post.comment_count = stepped(Post.comment_count, -1)
    elif target_type == "message":
        conversation = db.get(Conversation, row.conversation_id)
        if conversation:
            conversation.updated_at = now
            member_ids = db.query(ConversationMember.user_id).filter(
                ConversationMember.conversation_id == conversation.id,
            ).all()
            for (recipient_id,) in member_ids:
                db.add(MessageEvent(
                    recipient_id=recipient_id,
                    conversation_id=conversation.id,
                    message_id=row.id,
                    event_type="message.deleted",
                ))
    return True


def _last_removal_action(db: Session, target_type: str, target_id: str) -> str | None:
    """The latest remove, restore or purge staff action on the target, if any."""
    last = db.query(StaffAction.action).filter(
        StaffAction.target_type == target_type,
        StaffAction.target_id == target_id,
        StaffAction.action.in_((REMOVE_ACTION, "content.restore", PURGE_ACTION)),
    ).order_by(StaffAction.created_at.desc(), StaffAction.id.desc()).first()
    return last[0] if last else None


def removal_state(db: Session, target_type: str, row) -> dict:
    """Who took a post, pack or comment down, and whether an admin can restore it.

    removed_by is None while the content is live, "account" when it went with a
    deleted account, "staff" after a staff removal, "creator" when the creator of
    the post deleted someone else's comment on it and "author" when the author
    deleted it. Only a staff removal whose media was not purged can be restored,
    as restore_target enforces.
    """
    if row.deleted_at is None:
        return {"removed_by": None, "restorable": False}
    owner = db.get(User, getattr(row, CONTENT_MODELS[target_type][1]))
    last = _last_removal_action(db, target_type, row.id)
    if not owner or owner.status == "deleted":
        removed_by = "account"
    elif last in (REMOVE_ACTION, PURGE_ACTION):
        removed_by = "staff"
    elif target_type == "comment" and row.deleted_by_id not in (None, row.author_id):
        removed_by = "creator"
    else:
        removed_by = "author"
    return {"removed_by": removed_by, "restorable": removed_by == "staff" and last == REMOVE_ACTION and not getattr(row, "media_purged_at", None)}


def restore_target(db: Session, target_type: str, target_id: str) -> list:
    """Undo a staff removal of a post, Reel Pack or comment. Returns media files to republish.

    Content the author deleted themselves, or that went with a deleted account,
    stays deleted: only the latest staff action on the target being a removal
    allows a restore, and a purged post has no media left to publish. A post's
    media files are returned: a post removed while
    removals still deleted its R2 objects kept local copies, which the caller
    uploads again before commit.
    """
    if target_type not in ("post", "pack", "comment"):
        fail(422, "INVALID_CONTENT_TYPE", "Only posts, Reel Packs and comments can be restored.")
    model, owner_field = CONTENT_MODELS[target_type]
    row = db.get(model, target_id, with_for_update=True, populate_existing=True)
    if not row:
        fail(404, "CONTENT_NOT_FOUND", "Content not found.")
    if row.deleted_at is None:
        fail(409, "CONTENT_NOT_REMOVED", "This content is not removed.")
    last = _last_removal_action(db, target_type, target_id)
    if last == PURGE_ACTION or getattr(row, "media_purged_at", None):
        fail(409, "MEDIA_PURGED", "This post's media was purged; it cannot be restored.")
    if last != REMOVE_ACTION:
        fail(409, "NOT_REMOVED_BY_STAFF", "Only content removed by staff can be restored.")
    owner = db.get(User, getattr(row, owner_field))
    if not owner or owner.status == "deleted":
        fail(409, "ACCOUNT_DELETED", "The author's account was deleted.")
    media_files = []
    if target_type == "post":
        media_files = post_media_files([row])
        record_media_files(row)
        # Only the originals are required; generated siblings that are missing get skipped.
        originals = [row.media_path, *(slide.media_path for slide in row.slides)]
        if not all(rel in (row.media_files or {}) for rel in originals if rel):
            fail(409, "MEDIA_MISSING", "The post's media files are no longer stored.")
        row.status = "published"
        owner.post_count = stepped(User.post_count, 1)
    elif target_type == "pack":
        # Removal does not keep the previous status; a restored pack comes back
        # as a draft so its owner decides when it is public again.
        row.status = "draft"
    else:
        post = db.get(Post, row.post_id)
        if post:
            post.comment_count = stepped(Post.comment_count, 1)
    row.deleted_at = None
    return media_files


def close_sibling_reports(
    db: Session, actor: User, target_type: str, target_id: str, *, action: str, via_report_id: str | None = None,
) -> list[Report]:
    """Resolve the other open reports on a target that staff removed or suspended, one audit row each.

    Only removal and suspension close them: a dismissal or a plain resolve
    answers one reporter, and another report on the same target may give a
    graver reason (child safety), so those stay in the queue.
    """
    query = db.query(Report).filter(
        Report.target_type == target_type, Report.target_id == str(target_id), Report.status == "open",
    )
    if via_report_id:
        query = query.filter(Report.id != via_report_id)
    resolution = f"Closed with {action} on the same target" + (f" (report {via_report_id})" if via_report_id else "")
    closed = []
    for report in query.order_by(Report.created_at, Report.id).all():
        # Compare-and-swap, as for the report staff acted on.
        changed = db.query(Report).filter(Report.id == report.id, Report.status == "open").update({
            Report.status: "resolved",
            Report.resolution: resolution[:500],
            Report.moderator_id: actor.id,
            Report.reviewed_at: utcnow(),
        }, synchronize_session=False)
        if changed:
            record_action(
                db, actor, SIBLING_CLOSE_ACTION, "report", report.id,
                reason=resolution, report_id=report.id,
                details={"action": action, "via_report": via_report_id},
            )
            closed.append(report)
    return closed


def content_label(target_type: str, row) -> str:
    """The owner's own words for the item, so a notice says which one it was."""
    if target_type == "post":
        return row.title or row.caption or ""
    if target_type == "pack":
        return row.title or ""
    if target_type == "comment":
        return row.text or ""
    return ""


def notify_content_removed(db: Session, target_type: str, target_id: str, rule: str | None) -> None:
    model, owner_field = CONTENT_MODELS[target_type]
    row = db.get(model, target_id)
    if not row:
        return
    notify(
        db, db.get(User, getattr(row, owner_field)), "content_removed",
        link=notice_texts.APPEAL_LINK,
        thing=notice_texts.THINGS[target_type],
        label=notice_texts.label_phrase(content_label(target_type, row)),
        rule=notice_texts.rule_phrase(rule),
    )


def notify_content_restored(db: Session, target_type: str, target_id: str) -> None:
    model, owner_field = CONTENT_MODELS[target_type]
    row = db.get(model, target_id)
    if not row:
        return
    notify(
        db, db.get(User, getattr(row, owner_field)), "content_restored",
        thing=notice_texts.THINGS[target_type],
        label=notice_texts.label_phrase(content_label(target_type, row)),
        draft=notice_texts.PACK_DRAFT if target_type == "pack" else "",
    )


def notify_suspended(db: Session, user: User, rule: str | None) -> None:
    notify(
        db, user, "account_suspended",
        link=notice_texts.APPEAL_LINK, username=user.username, rule=notice_texts.rule_phrase(rule),
    )


def notify_reinstated(db: Session, user: User) -> None:
    notify(db, user, "account_reinstated", username=user.username)


def notify_reporters(db: Session, actor: User, reports: list[Report]) -> None:
    """The same outcome-neutral text to each reporter, once per reporter.

    Staff who filed a report (from the support inbox, or their own) see the
    outcome in the queue and get nothing.
    """
    seen = set()
    for report in reports:
        reporter_id = report.reporter_id
        if not reporter_id or reporter_id == actor.id or reporter_id in seen:
            continue
        seen.add(reporter_id)
        reporter = db.get(User, reporter_id)
        if reporter is None or reporter.role in STAFF_ROLES:
            continue
        notify(db, reporter, "report_reviewed", thing=notice_texts.THINGS.get(report.target_type, "post"))
