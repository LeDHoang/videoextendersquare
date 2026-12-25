"""One person's own data as a JSON document (``GET /api/users/me/export``).

Every section names the fields it copies, so a new column never leaks by itself.
Other people appear only by username, where the person chose or saw them (follows,
blocks, messages); their posts and comments are listed by link, never by content.
Left out on purpose: password and session secrets, saved keys, IP hashes, staff
notes and names, the outcome of the person's reports, and what others reported.
"""

from __future__ import annotations

from sqlalchemy.orm import Session, aliased, selectinload

from server import media_store
from server.routers.messages import deleted_counterpart_clause, message_payload
from server.social import email
from server.social.auth import private_user
from server.social.models import (
    AuthSession,
    Comment,
    CommentLike,
    ConversationMember,
    CreditLedgerEntry,
    DirectMessage,
    EmailChangeRequest,
    Follow,
    Notice,
    Post,
    PostLike,
    PostSave,
    PostTag,
    ReelPack,
    ReelPackLike,
    ReelPackSave,
    Report,
    StripePurchase,
    SupportReply,
    SupportRequest,
    UploadTrace,
    User,
    UserBlock,
    utcnow,
)

NOT_INCLUDED = [
    "Your password and sign-in secrets, and any saved fal key: they are stored only as hashes or encrypted.",
    "Viewing history used for recommendations.",
    "Messages that were deleted, and conversations with people who closed their account.",
    "Staff notes, and reports other people made.",
    "The address that sends notifications to your phone.",
]


def _at(value) -> str | None:
    return value.isoformat() if value else None


def _post_link(post_id: str) -> str:
    return email.public_url(f"/reels/{post_id}")


def _pack_link(pack_id: str) -> str:
    return email.public_url(f"/packs/{pack_id}")


def _posts(db: Session, user_id: str) -> list[dict]:
    rows = db.query(Post).options(selectinload(Post.slides), selectinload(Post.tags).joinedload(PostTag.tag)).filter(
        Post.owner_id == user_id,
    ).order_by(Post.created_at, Post.id)
    return [{
        "id": row.id, "link": _post_link(row.id), "type": row.media_type, "title": row.title, "caption": row.caption,
        "tags": [link.tag.name for link in row.tags], "location": row.location, "visibility": row.visibility,
        "comments_enabled": row.comments_enabled,
        "status": row.status, "likes": row.like_count, "comments": row.comment_count, "views": row.view_count,
        "created_at": _at(row.created_at), "deleted_at": _at(row.deleted_at),
        "media": [] if row.media_purged_at else [
            media_store.public_url(rel) for rel in (row.media_path, *(slide.media_path for slide in row.slides))
        ],
    } for row in rows]


def _packs(db: Session, user_id: str) -> list[dict]:
    rows = db.query(ReelPack).options(selectinload(ReelPack.items)).filter(
        ReelPack.owner_id == user_id,
    ).order_by(ReelPack.created_at, ReelPack.id)
    return [{
        "id": row.id, "link": _pack_link(row.id), "title": row.title, "description": row.description,
        "status": row.status, "visibility": row.visibility, "location": row.location,
        "posts": [item.post_id for item in row.items if item.post_id],
        "created_at": _at(row.created_at), "deleted_at": _at(row.deleted_at),
    } for row in rows]


def _comments(db: Session, user_id: str) -> list[dict]:
    rows = db.query(Comment).filter(Comment.author_id == user_id).order_by(Comment.created_at, Comment.id)
    return [{
        "id": row.id, "post_link": _post_link(row.post_id), "text": row.text, "reply_to": row.parent_id,
        "created_at": _at(row.created_at), "deleted_at": _at(row.deleted_at),
    } for row in rows]


def _marked_posts(db: Session, model, user_id: str) -> list[dict]:
    rows = db.query(model.post_id, model.created_at).filter(model.user_id == user_id).order_by(model.created_at)
    return [{"post_id": post_id, "link": _post_link(post_id), "at": _at(at)} for post_id, at in rows]


def _marked_packs(db: Session, model, user_id: str) -> list[dict]:
    rows = db.query(model.pack_id, model.created_at).filter(model.user_id == user_id).order_by(model.created_at)
    return [{"pack_id": pack_id, "link": _pack_link(pack_id), "at": _at(at)} for pack_id, at in rows]


def _liked_comments(db: Session, user_id: str) -> list[dict]:
    rows = db.query(CommentLike.comment_id, Comment.post_id, CommentLike.created_at).join(
        Comment, Comment.id == CommentLike.comment_id,
    ).filter(CommentLike.user_id == user_id).order_by(CommentLike.created_at)
    return [{"comment_id": comment_id, "post_link": _post_link(post_id), "at": _at(at)} for comment_id, post_id, at in rows]


def _people(db: Session, model, person, mine, user_id: str) -> list[dict]:
    """Usernames on the other side of *model*'s rows where *mine* is this user."""
    rows = db.query(User.username, model.created_at).join(model, person == User.id).filter(
        mine == user_id, User.status != "deleted",
    ).order_by(model.created_at)
    return [{"username": username, "at": _at(at)} for username, at in rows]


def _messages(db: Session, user_id: str) -> list[dict]:
    """Messages of the person's own conversations, as the app shows them: no deleted
    ones, and none from a conversation whose other side closed their account."""
    mine, other = aliased(ConversationMember), aliased(ConversationMember)
    rows = db.query(DirectMessage, User.username).join(
        mine, mine.conversation_id == DirectMessage.conversation_id,
    ).join(other, other.conversation_id == DirectMessage.conversation_id).join(User, User.id == other.user_id).filter(
        mine.user_id == user_id, other.user_id != user_id, DirectMessage.deleted_at.is_(None),
        ~deleted_counterpart_clause(DirectMessage.conversation_id, user_id),
    ).order_by(DirectMessage.created_at, DirectMessage.id)
    me = db.get(User, user_id).username
    messages = []
    for row, them in rows:
        content, _unavailable = message_payload(row)
        sent = row.sender_id == user_id
        messages.append({
            "from": me if sent else them, "to": them if sent else me, "at": _at(row.created_at), "kind": row.kind,
            "text": content.get("text") or content.get("emote") or "", "gif": content.get("gif_url") or None,
            "post_link": _post_link(row.post_id) if row.post_id else None,
            "pack_link": _pack_link(row.pack_id) if row.pack_id else None,
        })
    return messages


def _support(db: Session, user_id: str) -> list[dict]:
    replies: dict[str, list[dict]] = {}
    for request_id, body, at in db.query(SupportReply.request_id, SupportReply.body, SupportReply.created_at).join(
        SupportRequest, SupportRequest.id == SupportReply.request_id,
    ).filter(SupportRequest.user_id == user_id).order_by(SupportReply.created_at):
        replies.setdefault(request_id, []).append({"body": body, "at": _at(at)})
    rows = db.query(SupportRequest).filter(SupportRequest.user_id == user_id).order_by(SupportRequest.created_at)
    return [{
        "id": row.id, "category": row.category, "status": row.status, "email": row.email, "subject": row.subject,
        "body": row.body, "link": row.link, "created_at": _at(row.created_at), "replies": replies.get(row.id, []),
    } for row in rows]


def _reports(db: Session, user_id: str) -> list[dict]:
    rows = db.query(Report).filter(Report.reporter_id == user_id).order_by(Report.created_at)
    return [{
        "about": row.target_type, "id": row.target_id, "reason": row.reason, "details": row.details,
        # How staff decided is not told to a reporter in the app either.
        "status": "open" if row.status == "open" else "reviewed", "created_at": _at(row.created_at),
    } for row in rows]


def _uploads(db: Session, user_id: str) -> list[dict]:
    rows = db.query(UploadTrace).filter(UploadTrace.user_id == user_id).order_by(UploadTrace.created_at)
    return [{
        "filename": row.filename, "type": row.kind, "bytes": row.size_bytes, "status": row.status,
        "post_link": _post_link(row.post_id) if row.post_id else None, "at": _at(row.created_at),
    } for row in rows]


def _credits(db: Session, user_id: str) -> list[dict]:
    """The ledger without ``details``: a staff adjustment keeps the staff name and reason there."""
    rows = db.query(CreditLedgerEntry).filter(CreditLedgerEntry.user_id == user_id).order_by(
        CreditLedgerEntry.created_at, CreditLedgerEntry.id,
    )
    return [{
        "type": row.entry_type, "source": row.source, "credits": row.delta_available, "reserved": row.delta_reserved,
        "balance": row.balance_available, "at": _at(row.created_at),
    } for row in rows]


def _purchases(db: Session, user_id: str) -> list[dict]:
    rows = db.query(StripePurchase).filter(StripePurchase.user_id == user_id).order_by(StripePurchase.created_at)
    return [{
        "pack": row.pack_id, "amount_cents": row.amount_total_cents, "currency": row.currency, "credits": row.credits,
        "refunded_cents": row.amount_refunded_cents, "status": row.status, "at": _at(row.created_at),
    } for row in rows]


def _sign_ins(db: Session, user_id: str) -> list[dict]:
    rows = db.query(AuthSession).filter(AuthSession.user_id == user_id).order_by(AuthSession.created_at)
    return [
        {"browser": row.user_agent, "at": _at(row.created_at), "last_used_at": _at(row.last_used_at)} for row in rows
    ]


def build(db: Session, user: User) -> dict:
    notices = db.query(Notice).filter(Notice.user_id == user.id).order_by(Notice.created_at)
    profile = private_user(user)
    waiting = db.query(EmailChangeRequest.new_email).filter(
        EmailChangeRequest.user_id == user.id, EmailChangeRequest.expires_at > utcnow(),
    ).order_by(EmailChangeRequest.created_at.desc()).first()
    return {
        "exported_at": _at(utcnow()),
        "not_included": NOT_INCLUDED,
        "profile": {
            **{key: profile[key] for key in (
                "id", "username", "email", "display_name", "bio", "website", "role",
                "post_count", "follower_count", "following_count", "created_at",
            )},
            "avatar_link": email.public_url(profile["avatar_url"]) if profile["avatar_url"] else None,
            "terms_version": user.terms_version, "terms_accepted_at": _at(user.terms_accepted_at),
            "age_band": user.age_band,
            "age_confirmed_at": _at(user.age_confirmed_at),
            "pending_email": waiting.new_email if waiting else None,
        },
        "posts": _posts(db, user.id),
        "packs": _packs(db, user.id),
        "comments": _comments(db, user.id),
        "likes": {
            "posts": _marked_posts(db, PostLike, user.id),
            "packs": _marked_packs(db, ReelPackLike, user.id),
            "comments": _liked_comments(db, user.id),
        },
        "saved": {"posts": _marked_posts(db, PostSave, user.id), "packs": _marked_packs(db, ReelPackSave, user.id)},
        "following": _people(db, Follow, Follow.followee_id, Follow.follower_id, user.id),
        "followers": _people(db, Follow, Follow.follower_id, Follow.followee_id, user.id),
        "blocked": _people(db, UserBlock, UserBlock.blocked_id, UserBlock.blocker_id, user.id),
        "messages": _messages(db, user.id),
        "support_requests": _support(db, user.id),
        "notices": [
            {"title": row.title, "body": row.body, "link": row.link, "at": _at(row.created_at)} for row in notices
        ],
        "reports": _reports(db, user.id),
        "credits": _credits(db, user.id),
        "purchases": _purchases(db, user.id),
        "uploads": _uploads(db, user.id),
        "sign_ins": _sign_ins(db, user.id),
    }
