"""Signed-in accounts for the load probe (docs/perf-probes/2026-12-17-signed-in/README.md).

    python - enable 100 < scripts/probe_accounts.py > tokens.jsonl   # in the app container
    python - disable < scripts/probe_accounts.py

enable makes sure probe_001..probe_NNN exist, sets them active, revokes their
old sessions and prints one fresh session (token and CSRF token) per account
as JSON lines.
disable sets every probe account to "disabled" and revokes all their sessions.

Probe accounts have account_type "probe", no email and no password, so nobody
can sign in to them, and the counts of real accounts skip them. Between runs
they are disabled: the sitemap, search, profiles and creator suggestions only
list active users. The script is piped in, not shipped in the image, so the
session-minting code never runs in production unless someone pipes it there.
"""
from __future__ import annotations

import json
import secrets
import sys
import uuid
from datetime import timedelta

from sqlalchemy.orm import Session

from server.social.auth import token_hash
from server.social.models import AuthSession, User, utcnow

ACCOUNT_TYPE = "probe"
SESSION_TTL = timedelta(hours=2)


def _username(index: int) -> str:
    return f"probe_{index:03d}"


def _revoke_sessions(db: Session, user_ids: list[str], now) -> None:
    if user_ids:
        db.query(AuthSession).filter(
            AuthSession.user_id.in_(user_ids), AuthSession.revoked_at.is_(None)
        ).update({AuthSession.revoked_at: now}, synchronize_session=False)


def enable(db: Session, count: int) -> list[tuple[str, str, str]]:
    now = utcnow()
    names = [_username(index) for index in range(1, count + 1)]
    existing = {user.username_norm: user for user in db.query(User).filter(User.username_norm.in_(names))}
    taken = sorted(name for name, user in existing.items() if user.account_type != ACCOUNT_TYPE)
    if taken:
        raise SystemExit(f"not probe accounts, left alone: {', '.join(taken)}")
    users = []
    for name in names:
        user = existing.get(name)
        if user is None:
            user = User(
                id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"echo-probe-user:{name}")),
                username=name,
                username_norm=name,
                display_name=f"Load probe {name[-3:]}",
                account_type=ACCOUNT_TYPE,
            )
            db.add(user)
        user.status = "active"
        users.append(user)
    db.flush()
    _revoke_sessions(db, [user.id for user in users], now)
    tokens = []
    for user in users:
        token, csrf = secrets.token_urlsafe(40), secrets.token_urlsafe(24)
        db.add(AuthSession(
            user_id=user.id,
            token_hash=token_hash(token),
            csrf_hash=token_hash(csrf),
            user_agent="echo-loadprobe",
            expires_at=now + SESSION_TTL,
        ))
        tokens.append((user.username, token, csrf))
    db.commit()
    return tokens


def disable(db: Session) -> int:
    users = db.query(User).filter(User.account_type == ACCOUNT_TYPE).all()
    for user in users:
        user.status = "disabled"
    _revoke_sessions(db, [user.id for user in users], utcnow())
    db.commit()
    return len(users)


def main(argv: list[str]) -> None:
    from server.social.database import SessionLocal

    with SessionLocal() as db:
        if argv[:1] == ["enable"] and len(argv) == 2:
            for username, token, csrf in enable(db, int(argv[1])):
                print(json.dumps({"username": username, "token": token, "csrf": csrf}))
        elif argv == ["disable"]:
            print(f"disabled {disable(db)} probe accounts", file=sys.stderr)
        else:
            raise SystemExit("usage: probe_accounts.py enable COUNT | disable")


if __name__ == "__main__":
    main(sys.argv[1:])
