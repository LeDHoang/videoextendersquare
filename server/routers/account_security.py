"""Change email and signed-in devices, for the account settings page.

What happens to links and sessions, and why: docs/account-security.md.
"""

from __future__ import annotations

import re
import secrets
from datetime import timedelta

from fastapi import APIRouter, BackgroundTasks, Depends, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, EmailStr
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from server.routers.social import _expose_verification_token, drop_pending_user, error
from server.social.auth import (
    AuthContext,
    aware,
    cancel_email_change,
    normalize_email,
    rate_limiter,
    request_identity,
    require_auth,
    require_auth_csrf,
    token_hash,
    validate_origin,
    verify_password,
)
from server.social.database import get_db
from server.social.email import (
    send_email_change_link,
    send_email_change_requested_email,
    send_email_change_taken_email,
    send_email_changed_email,
)
from server.social.models import AuthSession, EmailChangeRequest, PasswordResetToken, User, utcnow

router = APIRouter(tags=["account"])

# send_email_change_link names this time in its text.
EMAIL_CHANGE_TTL = timedelta(hours=1)
TAKEN_EMAILS_PER_DAY = 3
SESSIONS_LISTED = 100


class EmailChangeBody(BaseModel):
    new_email: EmailStr
    current_password: str


class ConfirmEmailChangeBody(BaseModel):
    token: str


def _waiting(row: EmailChangeRequest | None) -> dict:
    return {
        "pending_email": row.new_email if row else None,
        "expires_at": aware(row.expires_at).isoformat() if row else None,
    }


def _tell_owner_once(owner: User, background_tasks: BackgroundTasks) -> None:
    """The cap is silent: an error would tell the asker that the address has an account."""
    key = f"email-change-taken:{owner.email_norm}"
    if rate_limiter.count(key, 24 * 60 * 60) < TAKEN_EMAILS_PER_DAY:
        rate_limiter.record(key, 24 * 60 * 60)
        background_tasks.add_task(send_email_change_taken_email, owner.email)


@router.get("/api/users/me/email-change")
def waiting_email_change(context: AuthContext = Depends(require_auth), db: Session = Depends(get_db)):
    return _waiting(db.query(EmailChangeRequest).filter(
        EmailChangeRequest.user_id == context.user.id, EmailChangeRequest.expires_at > utcnow(),
    ).order_by(EmailChangeRequest.created_at.desc()).first())


@router.post("/api/users/me/email-change", status_code=202)
def request_email_change(
    req: EmailChangeBody,
    background_tasks: BackgroundTasks,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    """Mail a link to the new address. The answer is the same when that address already
    has an account; its owner gets an email instead of a link."""
    user = context.user
    # Before the password check, so wrong guesses count.
    rate_limiter.check(db, f"email-change:{user.id}", 5, 60 * 60)
    if not verify_password(user.password_hash, req.current_password):
        error(400, "INVALID_PASSWORD", "Current password is incorrect.", "current_password")
    new_email = normalize_email(str(req.new_email))
    if new_email == user.email_norm:
        error(422, "EMAIL_UNCHANGED", "That is already your email address.", "new_email")
    rate_limiter.check(db, f"email-change-to:{new_email}", 5, 60 * 60)
    now = utcnow()
    cancel_email_change(db, user.id)
    db.query(EmailChangeRequest).filter(EmailChangeRequest.expires_at <= now).delete(synchronize_session=False)
    raw_token = secrets.token_urlsafe(40)
    row = EmailChangeRequest(
        user_id=user.id, new_email=new_email, token_hash=token_hash(raw_token), expires_at=now + EMAIL_CHANGE_TTL,
    )
    db.add(row)
    # A sign-up nobody confirmed does not own its address.
    owner = db.query(User).filter(User.email_norm == new_email, User.status != "pending").first()
    db.commit()
    payload = _waiting(row)
    if owner:
        _tell_owner_once(owner, background_tasks)
    else:
        background_tasks.add_task(send_email_change_link, new_email, user.username, raw_token)
        if _expose_verification_token():
            payload["debug_token"] = raw_token
    if user.email:
        background_tasks.add_task(send_email_change_requested_email, user.email, new_email)
    return payload


@router.delete("/api/users/me/email-change")
def stop_email_change(context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db)):
    cancel_email_change(db, context.user.id)
    db.commit()
    return _waiting(None)


@router.post("/api/auth/confirm-email-change")
def confirm_email_change(
    req: ConfirmEmailChangeBody,
    request: Request,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
):
    """Use the link: it proves the inbox, and the password was checked when it was asked for,
    so it also works in a browser that is not signed in."""
    validate_origin(request)
    rate_limiter.check(db, f"email-change-confirm:{request_identity(request)}", 12, 15 * 60)
    row = db.query(EmailChangeRequest).filter(
        EmailChangeRequest.token_hash == token_hash(req.token.strip()), EmailChangeRequest.expires_at > utcnow(),
    ).first()
    user = db.query(User).filter(User.id == row.user_id, User.status == "active").first() if row else None
    holder = db.query(User).filter(User.email_norm == row.new_email).first() if user else None
    if holder and holder.status == "pending":
        drop_pending_user(db, holder)
        db.flush()
        holder = None
    # Deleting the row claims the link: a cancel, a new password or a second click that came first leaves none.
    claimed = user and not holder and db.query(EmailChangeRequest).filter(
        EmailChangeRequest.id == row.id,
    ).delete(synchronize_session=False)
    if not claimed:
        db.rollback()
        error(400, "INVALID_EMAIL_CHANGE_TOKEN", "This link is invalid, already used or expired.")
    cancel_email_change(db, user.id)
    old_email = user.email
    user.email = user.email_norm = row.new_email
    # Reset links went to the old inbox.
    db.query(PasswordResetToken).filter(
        PasswordResetToken.user_id == user.id, PasswordResetToken.used_at.is_(None),
    ).update({PasswordResetToken.used_at: utcnow()}, synchronize_session=False)
    try:
        db.commit()
    except IntegrityError:
        # Another account took the address in the same moment.
        db.rollback()
        error(400, "INVALID_EMAIL_CHANGE_TOKEN", "This link is invalid, already used or expired.")
    if old_email:
        background_tasks.add_task(send_email_changed_email, old_email, row.new_email)
    return {"ok": True, "email": row.new_email}


# First match wins: most browsers also name the ones they are built on or pretend to be.
_BROWSERS = (
    ("ECHO/", "ECHO app"),  # mobile/src/api/client.ts
    ("OculusBrowser/", "Meta Quest Browser"),
    ("Edg", "Edge"),
    ("OPR/", "Opera"),
    ("SamsungBrowser/", "Samsung Internet"),
    ("Firefox/", "Firefox"),
    ("FxiOS/", "Firefox"),
    ("CriOS/", "Chrome"),
    ("Chrome/", "Chrome"),
    ("Safari/", "Safari"),
)
_SYSTEMS = (
    ("iPhone", "iPhone"),
    ("iPad", "iPad"),
    ("Android", "Android"),
    ("Windows", "Windows"),
    ("Macintosh", "Mac"),
    ("CrOS", "ChromeOS"),
    ("Linux", "Linux"),
)


def device_name(user_agent: str) -> str:
    """"Chrome on Mac", from the browser's user agent; "Unknown device" when it names no system."""
    quest = re.search(r"\bQuest(?: \w+)?", user_agent)
    system = quest.group() if quest else next((name for mark, name in _SYSTEMS if mark in user_agent), None)
    if not system:
        return "Unknown device"
    return f"{next((name for mark, name in _BROWSERS if mark in user_agent), 'Browser')} on {system}"


def _live_sessions(db: Session, user_id: str):
    return db.query(AuthSession).filter(
        AuthSession.user_id == user_id, AuthSession.revoked_at.is_(None), AuthSession.expires_at > utcnow(),
    )


@router.get("/api/users/me/sessions")
def my_sessions(context: AuthContext = Depends(require_auth), db: Session = Depends(get_db)):
    """The caller's live sessions, this one first. ``id`` is the row id, never the token or its hash."""
    current = context.session.id
    rows = _live_sessions(db, context.user.id).order_by(
        (AuthSession.id == current).desc(), AuthSession.last_used_at.desc(), AuthSession.id,
    ).limit(SESSIONS_LISTED)
    return JSONResponse({"sessions": [{
        "id": row.id, "device": device_name(row.user_agent), "current": row.id == current,
        "signed_in_at": aware(row.created_at).isoformat(), "last_used_at": aware(row.last_used_at).isoformat(),
    } for row in rows]}, headers={"Cache-Control": "no-store, private"})


@router.delete("/api/users/me/sessions")
def sign_out_other_devices(context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db)):
    signed_out = _live_sessions(db, context.user.id).filter(AuthSession.id != context.session.id).update(
        {AuthSession.revoked_at: utcnow()}, synchronize_session=False,
    )
    db.commit()
    return {"signed_out": signed_out}


@router.delete("/api/users/me/sessions/{session_id}")
def sign_out_device(
    session_id: str, context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db),
):
    if session_id == context.session.id:
        error(400, "CURRENT_SESSION", "This is the device you are using. Use Sign out instead.")
    signed_out = _live_sessions(db, context.user.id).filter(AuthSession.id == session_id).update(
        {AuthSession.revoked_at: utcnow()}, synchronize_session=False,
    )
    db.commit()
    if not signed_out:
        error(404, "SESSION_NOT_FOUND", "That device is already signed out.")
    return {"signed_out": signed_out}
