"""Password, cookie-session, CSRF, and lightweight rate-limit helpers."""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
import threading
import time
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerifyMismatchError
from fastapi import Depends, HTTPException, Request, Response
from sqlalchemy import delete, func, insert, literal, select
from sqlalchemy.orm import Session

from .database import get_db
from .models import AuthSession, EmailChangeRequest, RateLimitEvent, User, utcnow, uuid4_string


SESSION_COOKIE = "echo_session"
CSRF_COOKIE = "echo_csrf"
ANON_COOKIE = "echo_anon"
DEVICE_COOKIE = "sx_device"
SESSION_DAYS = max(1, int(os.environ.get("SX_SESSION_DAYS", "30")))
COOKIE_SECURE = os.environ.get("SX_COOKIE_SECURE", "0").lower() in {"1", "true", "yes"}
USERNAME_RE = re.compile(r"^[a-z0-9_]{3,30}$")
PASSWORD_HASHER = PasswordHasher(time_cost=3, memory_cost=65536, parallelism=2)
TRUST_PROXY_HEADERS = os.environ.get("SX_TRUST_PROXY_HEADERS", "0").lower() in {"1", "true", "yes"}
SECURITY_SECRET = os.environ.get("SX_SECURITY_SECRET", "echo-development-secret-change-me")


def normalize_email(value: str) -> str:
    return str(value or "").strip().casefold()


def normalize_username(value: str) -> str:
    return str(value or "").strip().casefold()


def validate_username(value: str) -> str:
    username = normalize_username(value)
    if not USERNAME_RE.fullmatch(username):
        raise HTTPException(
            status_code=422,
            detail={
                "code": "INVALID_USERNAME",
                "message": "Username must use 3–30 lowercase letters, numbers, or underscores.",
                "field": "username",
            },
        )
    return username


def validate_password(value: str) -> str:
    if len(value or "") < 10 or len(value or "") > 128:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "INVALID_PASSWORD",
                "message": "Password must be 10–128 characters.",
                "field": "password",
            },
        )
    return value


def hash_password(password: str) -> str:
    return PASSWORD_HASHER.hash(password)


def verify_password(password_hash: str | None, password: str) -> bool:
    if not password_hash:
        return False
    try:
        return bool(PASSWORD_HASHER.verify(password_hash, password))
    except (VerifyMismatchError, InvalidHashError):
        return False


def token_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()



def keyed_hash(value: str) -> str:
    return hmac.new(SECURITY_SECRET.encode("utf-8"), value.encode("utf-8"), hashlib.sha256).hexdigest()

def aware(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def avatar_url(user: User) -> str | None:
    return f"/avatars/{user.avatar_path}" if user.avatar_path else None


def public_user(user: User, viewer_id: str | None = None, is_following: bool = False) -> dict:
    return {
        "id": user.id,
        "username": user.username,
        "display_name": user.display_name,
        "bio": user.bio,
        "website": user.website,
        "avatar_url": avatar_url(user),
        "avatar_color": user.avatar_color,
        "account_type": user.account_type,
        "post_count": user.post_count,
        "follower_count": user.follower_count,
        "following_count": user.following_count,
        "is_me": viewer_id == user.id,
        "is_following": is_following,
        "created_at": user.created_at.isoformat() if user.created_at else None,
    }


def private_user(user: User) -> dict:
    return {
        **public_user(user, viewer_id=user.id),
        "email": user.email,
        "role": user.role,
        "can_moderate": user.role in {"moderator", "admin"},
    }


@dataclass
class AuthContext:
    user: User
    session: AuthSession


def create_auth_session(db: Session, user: User, request: Request, device_hash: str = "") -> tuple[AuthSession, str, str]:
    session_token = secrets.token_urlsafe(40)
    csrf_token = secrets.token_urlsafe(24)
    client_ip = request_identity(request)
    row = AuthSession(
        user_id=user.id,
        token_hash=token_hash(session_token),
        csrf_hash=token_hash(csrf_token),
        user_agent=request.headers.get("user-agent", "")[:300],
        ip_hash=keyed_hash(client_ip) if client_ip else "",
        device_hash=device_hash or None,
        expires_at=utcnow() + timedelta(days=SESSION_DAYS),
    )
    db.add(row)
    user.last_seen_at = utcnow()
    db.commit()
    db.refresh(row)
    return row, session_token, csrf_token


def cancel_email_change(db: Session, user_id: str) -> None:
    """Retire the link of a waiting email change (the caller commits). A new password does
    this too, so whoever asked for their own address with the old one loses that link."""
    db.query(EmailChangeRequest).filter(EmailChangeRequest.user_id == user_id).delete(synchronize_session=False)


def set_auth_cookies(response: Response, session_token: str, csrf_token: str) -> None:
    max_age = SESSION_DAYS * 24 * 60 * 60
    response.set_cookie(
        SESSION_COOKIE,
        session_token,
        max_age=max_age,
        httponly=True,
        secure=COOKIE_SECURE,
        samesite="lax",
        path="/",
    )
    response.set_cookie(
        CSRF_COOKIE,
        csrf_token,
        max_age=max_age,
        httponly=False,
        secure=COOKIE_SECURE,
        samesite="lax",
        path="/",
    )


def clear_auth_cookies(response: Response) -> None:
    response.delete_cookie(SESSION_COOKIE, path="/")
    response.delete_cookie(CSRF_COOKIE, path="/")


def get_optional_auth(request: Request, db: Session = Depends(get_db)) -> AuthContext | None:
    """Resolve the signed-in user, then end the read transaction.

    Every path that touched the database commits before returning, so the
    request session hands its pooled connection back before the endpoint
    runs (an open read would pin it for the whole request — or a 30-minute
    SSE stream — while helpers wait for a second one). Commit, not rollback:
    expire_on_commit=False keeps ``user``/``row`` loaded.
    """
    raw = request.cookies.get(SESSION_COOKIE)
    if not raw:
        return None
    row = db.query(AuthSession).filter(AuthSession.token_hash == token_hash(raw)).first()
    if not row or row.revoked_at is not None or aware(row.expires_at) <= utcnow():
        db.commit()
        return None
    user = db.query(User).filter(User.id == row.user_id, User.status == "active").first()
    if not user:
        db.commit()
        return None
    if (utcnow() - aware(row.last_used_at)).total_seconds() >= 300:
        row.last_used_at = utcnow()
        user.last_seen_at = utcnow()
    db.commit()
    return AuthContext(user=user, session=row)


def require_auth(context: AuthContext | None = Depends(get_optional_auth)) -> AuthContext:
    # get_optional_auth (same per-request db) has already committed, so a
    # require_auth endpoint starts with no connection checked out.
    if context is None:
        raise HTTPException(
            status_code=401,
            detail={"code": "AUTH_REQUIRED", "message": "Sign in to continue."},
        )
    return context


def stage_owner_identity(request: Request, response: Response, context: AuthContext | None) -> str:
    """Ownership tag for a freshly staged upload.

    Signed-in uploads bind to the user id; anonymous uploads bind to the
    anon-cookie hash so two browsers never share staged files.
    """
    if context is not None:
        return f"user:{context.user.id}"
    return "anon:" + ensure_anonymous_cookie(request, response)


def stage_owner_matches(staged_owner: str | None, request: Request, context: AuthContext | None) -> bool:
    """Whether the caller may quote/process a staged upload.

    Accepts the uploader's user id, or — for uploads staged anonymously
    before sign-in — the still-present anon cookie of the same browser.
    Unknown owners (pre-ownership entries cannot exist: the map is
    process-memory) fail closed.
    """
    if not staged_owner:
        return False
    if context is not None and staged_owner == f"user:{context.user.id}":
        return True
    raw_anon = _verify_anon_cookie(request.cookies.get(ANON_COOKIE, ""))
    return bool(raw_anon) and staged_owner == "anon:" + token_hash(raw_anon)


def require_auth_csrf(
    request: Request,
    context: AuthContext = Depends(require_auth),
) -> AuthContext:
    validate_csrf(request, context)
    return context


def validate_csrf(request: Request, context: AuthContext) -> None:
    cookie_value = request.cookies.get(CSRF_COOKIE, "")
    header_value = request.headers.get("x-csrf-token", "")
    if not cookie_value or not header_value or not hmac.compare_digest(cookie_value, header_value):
        raise HTTPException(
            status_code=403,
            detail={"code": "CSRF_FAILED", "message": "Security token is missing or invalid."},
        )
    if not hmac.compare_digest(token_hash(header_value), context.session.csrf_hash):
        raise HTTPException(
            status_code=403,
            detail={"code": "CSRF_FAILED", "message": "Security token is missing or invalid."},
        )


def require_moderator(context: AuthContext = Depends(require_auth)) -> AuthContext:
    if context.user.role not in {"moderator", "admin"}:
        raise HTTPException(
            status_code=403,
            detail={"code": "MODERATOR_REQUIRED", "message": "Moderator access is required."},
        )
    return context


def require_moderator_csrf(
    context: AuthContext = Depends(require_auth_csrf),
) -> AuthContext:
    if context.user.role not in {"moderator", "admin"}:
        raise HTTPException(
            status_code=403,
            detail={"code": "MODERATOR_REQUIRED", "message": "Moderator access is required."},
        )
    return context


def require_admin(context: AuthContext = Depends(require_auth)) -> AuthContext:
    if context.user.role != "admin":
        raise HTTPException(
            status_code=403,
            detail={"code": "ADMIN_REQUIRED", "message": "Administrator access is required."},
        )
    return context


def require_admin_csrf(context: AuthContext = Depends(require_auth_csrf)) -> AuthContext:
    if context.user.role != "admin":
        raise HTTPException(
            status_code=403,
            detail={"code": "ADMIN_REQUIRED", "message": "Administrator access is required."},
        )
    return context



def _sign_anon_cookie(raw: str, purpose: str = "anon") -> str:
    return f"{raw}.{keyed_hash(purpose + ':' + raw)}"


def _verify_anon_cookie(value: str | None, purpose: str = "anon") -> str | None:
    """Return the raw cookie value if HMAC-valid, else None.

    Unsigned legacy values and forged signatures are rejected so bots
    cannot mint arbitrary anonymous actors (rotate-and-continue: callers
    issue a fresh signed cookie on rejection).
    """
    if not value or "." not in value:
        return None
    raw, _, sig = value.rpartition(".")
    if not raw or not sig:
        return None
    try:
        expected = keyed_hash(purpose + ":" + raw)
    except Exception:
        return None
    if not hmac.compare_digest(sig, expected):
        return None
    return raw


def has_anonymous_cookie(request: Request) -> bool:
    """True when the request carries a valid anonymous cookie, i.e. a returning visitor."""
    return _verify_anon_cookie(request.cookies.get(ANON_COOKIE)) is not None


def ensure_anonymous_cookie(request: Request, response: Response) -> str:
    value = request.cookies.get(ANON_COOKIE)
    raw = _verify_anon_cookie(value)
    if raw:
        return token_hash(raw)
    raw = secrets.token_urlsafe(24)
    response.set_cookie(
        ANON_COOKIE,
        _sign_anon_cookie(raw),
        max_age=365 * 24 * 60 * 60,
        httponly=True,
        secure=COOKIE_SECURE,
        samesite="lax",
        path="/",
    )
    return token_hash(raw)


def device_cookie(request: Request) -> tuple[str, bool]:
    """Return (raw device id, minted) for the signed ``sx_device`` cookie.

    A security cookie apart from ``echo_anon``: it marks the browser for the
    signup and quota limits shared by every account on it. A missing or forged
    value gets a fresh id, which the caller sets with ``set_device_cookie``.
    """
    raw = _verify_anon_cookie(request.cookies.get(DEVICE_COOKIE), "device")
    if raw:
        return raw, False
    return secrets.token_urlsafe(24), True


def set_device_cookie(response: Response, raw: str) -> None:
    response.set_cookie(
        DEVICE_COOKIE,
        _sign_anon_cookie(raw, "device"),
        max_age=365 * 24 * 60 * 60,
        httponly=True,
        secure=COOKIE_SECURE,
        samesite="lax",
        path="/",
    )


def validate_origin(request: Request) -> None:
    origin = request.headers.get("origin")
    if not origin:
        return
    origin_parts = urlsplit(origin)
    request_host = request.headers.get("host", "")
    if origin_parts.netloc == request_host:
        return
    configured = {
        item.strip()
        for item in os.environ.get(
            "SX_DEV_ORIGINS",
            "http://localhost:5173,http://127.0.0.1:5173",
        ).split(",")
        if item.strip()
    }
    if origin.rstrip("/") not in {item.rstrip("/") for item in configured}:
        raise HTTPException(
            status_code=403,
            detail={"code": "ORIGIN_DENIED", "message": "Request origin is not allowed."},
        )


class RateLimiter:
    """In-process sliding-window limiter. The app runs as exactly one writer
    process (deploy/entrypoint.sh), which sees every request for the routes
    only it serves, without the four database round trips per check the
    table-backed limiter cost. Counts start over when the process restarts.

    ``shared=True`` is for a limit that the read-only processes check too
    (server/read_routes.py): its hits are rows in rate_limit_events, so the
    limit holds over all processes together instead of once per process.
    """

    _SWEEP_SECONDS = 60
    # Longest window a shared limit may use; older rows are pruned.
    SHARED_KEEP_SECONDS = 60 * 60

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._hits: dict[str, tuple[int, deque]] = {}
        self._next_sweep = 0.0

    def check(self, db: Session, key: str, limit: int, window_seconds: int, *, shared: bool = False) -> None:
        # `db` is used by shared limits only; every caller passes it.
        window = max(1, int(window_seconds))
        if shared:
            self._check_shared(db, key, limit, window)
            return
        now = time.monotonic()
        with self._lock:
            if now >= self._next_sweep:
                self._hits = {k: v for k, v in self._hits.items() if v[1] and v[1][-1] > now - v[0]}
                self._next_sweep = now + self._SWEEP_SECONDS
            hits = self._hits.get(key, (window, deque()))[1]
            self._hits[key] = (window, hits)
            while hits and hits[0] <= now - window:
                hits.popleft()
            if len(hits) >= limit:
                raise HTTPException(
                    status_code=429,
                    detail={"code": "RATE_LIMITED", "message": "Too many requests. Try again shortly."},
                )
            hits.append(now)

    def _check_shared(self, db: Session, key: str, limit: int, window: int) -> None:
        """One conditional insert and one commit: the hit is stored only while
        fewer than ``limit`` rows are inside the window, so a refused request
        is not counted. The key is stored as a keyed hash, never as the IP or
        user id itself."""
        events = RateLimitEvent.__table__
        now = utcnow()
        key_hash = keyed_hash(key)
        if db.get_bind().dialect.name == "postgresql":
            # Checks of one key take turns until the commit. Without it, every
            # request in flight at limit - 1 sees the same count and passes
            # (measured: 34 of a limit of 30 from 8 processes). SQLite
            # already runs one write at a time.
            db.execute(select(func.pg_advisory_xact_lock(int(key_hash[:15], 16))))
        recent = (
            select(func.count())
            .select_from(events)
            .where(events.c.key_hash == key_hash, events.c.created_at > now - timedelta(seconds=window))
            .scalar_subquery()
        )
        hit = select(
            literal(uuid4_string(), events.c.id.type),
            literal(key_hash, events.c.key_hash.type),
            literal(now, events.c.created_at.type),
        ).where(recent < limit)
        # RETURNING, not rowcount: psycopg reports no rowcount for an INSERT.
        stored = db.execute(
            insert(events).from_select(["id", "key_hash", "created_at"], hit).returning(events.c.id)
        ).first()
        db.commit()
        if stored is None:
            raise HTTPException(
                status_code=429,
                detail={"code": "RATE_LIMITED", "message": "Too many requests. Try again shortly."},
            )

    def count(self, key: str, window_seconds: int) -> int:
        """Hits on ``key`` inside the window, without adding one (in-process only)."""
        now = time.monotonic()
        with self._lock:
            entry = self._hits.get(key)
            if not entry:
                return 0
            return sum(1 for hit in entry[1] if hit > now - max(1, int(window_seconds)))

    def record(self, key: str, window_seconds: int) -> None:
        """Add a hit on ``key`` without checking a limit (in-process only)."""
        window = max(1, int(window_seconds))
        with self._lock:
            hits = self._hits.get(key, (window, deque()))[1]
            self._hits[key] = (window, hits)
            hits.append(time.monotonic())

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()
            self._next_sweep = 0.0


rate_limiter = RateLimiter()


def prune_shared_rate_limits() -> int:
    """Delete shared rate-limit hits that no window can still count (writer's cleanup loop)."""
    from .database import SessionLocal

    cutoff = utcnow() - timedelta(seconds=RateLimiter.SHARED_KEEP_SECONDS)
    with SessionLocal() as db:
        removed = db.execute(delete(RateLimitEvent).where(RateLimitEvent.created_at < cutoff)).rowcount
        db.commit()
    return removed


def request_identity(request: Request) -> str:
    """Client IP for rate limits.

    Behind Cloudflare, CF-Connecting-IP is set by the edge and cannot be
    forged by the client. The X-Forwarded-For fallback takes the rightmost
    hop (the one our proxy appended); the leftmost is client-controlled.
    """
    if TRUST_PROXY_HEADERS:
        cf_ip = request.headers.get("cf-connecting-ip", "").strip()
        if cf_ip:
            return cf_ip
        hops = [h.strip() for h in request.headers.get("x-forwarded-for", "").split(",") if h.strip()]
        if hops:
            return hops[-1]
    return request.client.host if request.client else "unknown"
