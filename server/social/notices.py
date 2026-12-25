"""In-app notices and the emails that go with them.

A route adds notices inside its transaction with ``notify`` (or queues a plain
email with ``queue_email``). After its commit it calls ``send_queued_emails``,
which mails them in the background and records on each row whether the email
went out: ``sent``, ``failed`` (logged with the error), or ``off`` when SMTP is
not configured (also logged). Nothing is mailed for a transaction that never
commits. A notice also goes to the person's phones, without its text (push.py).
"""

from __future__ import annotations

import logging
import uuid

from fastapi import BackgroundTasks
from sqlalchemy.orm import Session

from server.social import email as email_module
from server.social import notice_texts as texts, push
from server.social.models import Notice, SupportReply, User

logger = logging.getLogger(__name__)

OUTBOX_KEY = "notice_outbox"
_MODELS = {"notice": Notice, "support_reply": SupportReply}


def can_receive(user: User | None) -> bool:
    """Only people's own accounts get notices: not deleted, system or demo accounts."""
    return bool(user) and user.status != "deleted" and (user.account_type or "real") == "real"


def notify(db: Session, user: User | None, kind: str, *, link: str = "", email: bool = True, **values) -> Notice | None:
    if not can_receive(user):
        return None
    title, body = texts.render(kind, **values)
    row = Notice(id=str(uuid.uuid4()), user_id=user.id, kind=kind, title=title, body=body, link=link)
    if email and user.email:
        row.email_status = queue_email(db, "notice", row.id, user.email, title, body, kind, link)
    db.add(row)
    push.queue(db, user.id, "ECHO", "You have a new notice.", {"type": "notice"})
    return row


def queue_email(
    db: Session, model: str, row_id: str, recipient: str, subject: str, body: str, kind: str, link: str,
) -> str:
    """Queue an email for after commit; returns the row's first email_status."""
    if not email_module.smtp_configured():
        logger.warning("Email for %s %s not sent: SX_SMTP_HOST or SX_SMTP_FROM is unset", model, row_id)
        return "off"
    url = email_module.public_url(link) if link else None
    text = texts.email_text(body, texts.LINK_LABELS.get(kind), url)
    db.info.setdefault(OUTBOX_KEY, []).append((model, row_id, recipient, subject, text))
    return "queued"


def send_queued_emails(db: Session, background_tasks: BackgroundTasks) -> None:
    outbox = db.info.pop(OUTBOX_KEY, [])
    if outbox:
        background_tasks.add_task(deliver_outbox, db.get_bind(), outbox)
    push.send_queued(db, background_tasks)


def deliver_outbox(bind, outbox: list[tuple]) -> None:
    """Background task: send each email, then store how it went on its row."""
    results = []
    for model, row_id, recipient, subject, text in outbox:
        results.append((model, row_id, email_module.send_text_email(recipient, subject, text)))
    with Session(bind=bind) as db:
        for model, row_id, status in results:
            row = db.get(_MODELS[model], row_id)
            if row is not None:
                row.email_status = status
        db.commit()


def send_account_closed_email(recipient: str, username: str) -> str:
    """Background task after an admin closes an account: email only, the account is gone."""
    if not email_module.smtp_configured():
        logger.warning("Account-closed email not sent: SX_SMTP_HOST or SX_SMTP_FROM is unset")
        return "off"
    title, body = texts.render("account_closed", username=username)
    url = email_module.public_url(texts.SUPPORT_LINK)
    return email_module.send_text_email(
        recipient, title, texts.email_text(body, texts.LINK_LABELS["account_closed"], url),
    )


def serialize_notice(row: Notice) -> dict:
    return {
        "id": row.id,
        "kind": row.kind,
        "title": row.title,
        "body": row.body,
        "link": row.link or None,
        "link_label": texts.LINK_LABELS.get(row.kind) if row.link else None,
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "read": row.read_at is not None,
    }


def unread_count(db: Session, user_id: str) -> int:
    return db.query(Notice.id).filter(Notice.user_id == user_id, Notice.read_at.is_(None)).count()
