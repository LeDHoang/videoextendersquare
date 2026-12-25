"""Push notifications to the phone app, through Expo's push service. Off unless ``SX_PUSH_ENABLED=1``.

A push never quotes a message or a notice: it says who wrote, and the app loads the rest. The
data holds ids only. A route queues pushes (``queue``) and hands them over after its commit
(``send_queued``), like the notice emails. A token is tied to the sign-in it came with, so a
session that was signed out, revoked or ran out gets nothing.
"""

from __future__ import annotations

from collections.abc import Callable
import logging

from fastapi import BackgroundTasks
import httpx
from sqlalchemy.orm import Session

from server.settings import env_flag
from server.social.models import AuthSession, PushToken, utcnow

logger = logging.getLogger(__name__)

SEND_URL = "https://exp.host/--/api/v2/push/send"
TIMEOUT_SECONDS = 10.0
BATCH = 100
OUTBOX_KEY = "push_outbox"


def enabled() -> bool:
    return env_flag("SX_PUSH_ENABLED")


def queue(
    db: Session, user_id: str, title: str, body: str, data: dict, badge: Callable[[Session], int] | None = None,
) -> None:
    """``badge`` counts what the app icon shows. It runs later, and only for a person who has a phone here."""
    if enabled():
        # The two Android channels the app creates (mobile/src/session/push.ts).
        channel = "notices" if data["type"] == "notice" else "messages"
        message = {"title": title, "body": body, "data": data, "sound": "default", "channelId": channel}
        db.info.setdefault(OUTBOX_KEY, []).append((user_id, message, badge))


def send_queued(db: Session, background_tasks: BackgroundTasks) -> None:
    outbox = db.info.pop(OUTBOX_KEY, [])
    if outbox:
        background_tasks.add_task(deliver, db.get_bind(), outbox)


def deliver(bind, outbox: list[tuple]) -> None:
    """Background task: send to every phone of each person, and forget phones that removed the app.

    Expo reports most removed apps only in a later receipt, which is not fetched: such a token ends with its session."""
    with Session(bind=bind) as db:
        rows = db.query(PushToken.user_id, PushToken.token).join(AuthSession, AuthSession.id == PushToken.session_id).filter(
            PushToken.user_id.in_({user_id for user_id, *_ in outbox}),
            AuthSession.revoked_at.is_(None),
            AuthSession.expires_at > utcnow(),
        ).all()
        messages = []
        for user_id, message, badge in outbox:
            tokens = [token for owner, token in rows if owner == user_id]
            if tokens and badge:
                message = {**message, "badge": badge(db)}
            messages += [{"to": token, **message} for token in tokens]
    gone = set()
    for start in range(0, len(messages), BATCH):
        batch = messages[start:start + BATCH]
        try:
            response = httpx.post(SEND_URL, json=batch, timeout=TIMEOUT_SECONDS)
            response.raise_for_status()
            tickets = response.json()["data"]
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as error:
            # Not the exception's text: it can hold the answer, and that names tokens.
            logger.warning("Expo did not take %s pushes: %s", len(batch), type(error).__name__)
            continue
        for message, ticket in zip(batch, tickets):
            if ticket.get("status") == "ok":
                continue
            reason = (ticket.get("details") or {}).get("error")
            if reason == "DeviceNotRegistered":
                gone.add(message["to"])
            else:
                logger.warning("Expo refused a push: %s", reason)
    if gone:
        with Session(bind=bind) as db:
            db.query(PushToken).filter(PushToken.token.in_(gone)).delete(synchronize_session=False)
            db.commit()
