"""Site visits: one row per browser per UTC day, for the moderation Overview's visitor and ad figures.

The SPA posts here once per page load (web/src/utils/visit.js), so the count covers people who
leave without playing anything, signed in or not. No cookie is set: the browser is told apart by a
keyed hash of the day, its IP and its user-agent, which cannot be matched from one day to the next.
Phones that share an IP and a user-agent count once, and a phone that changes network counts twice.
"""

from __future__ import annotations

import re
from datetime import timedelta

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel
from sqlalchemy import case, func
from sqlalchemy.orm import Session

from server.social.auth import (
    AuthContext,
    get_optional_auth,
    keyed_hash,
    rate_limiter,
    request_identity,
    validate_origin,
)
from server.social.database import get_db
from server.social.models import SiteVisit, User, utcnow
from server.social.recommendations.events import get_or_create

router = APIRouter(tags=["visits"])

KEEP_DAYS = 90
SOURCES_SHOWN = 20
# Crawlers and link checkers that run the page's scripts; ad platforms send some to every ad link.
_BOT = re.compile(r"bot|crawl|spider|headless|lighthouse|facebookexternalhit|meta-external", re.IGNORECASE)


class VisitRequest(BaseModel):
    source: str = ""


def clean_source(value: str | None) -> str:
    """The ad tag as stored: up to three parts (utm source/campaign/content), lower case, plain characters."""
    parts = (re.sub(r"[^\w.-]+", "-", part).strip("-")[:40] for part in str(value or "").casefold().split("/")[:3])
    return "/".join(part for part in parts if part)


@router.post("/api/visits", status_code=204)
def record_visit(
    req: VisitRequest,
    request: Request,
    db: Session = Depends(get_db),
    context: AuthContext | None = Depends(get_optional_auth),
):
    validate_origin(request)
    user_agent = request.headers.get("user-agent", "")
    if not user_agent or _BOT.search(user_agent) or (context and context.user.role in {"moderator", "admin"}):
        return
    identity = request_identity(request)
    # High enough for many phones behind one mobile carrier's address.
    rate_limiter.check(db, f"visits-ip:{identity}", 300, 60)
    source = clean_source(req.source)
    visitor = keyed_hash(f"visit:{utcnow().date().isoformat()}:{identity}:{user_agent}")
    row = get_or_create(db, SiteVisit, SiteVisit.visitor == visitor, visitor=visitor, source=source)
    # The day's first ad tag wins, also when the browser had come without one before.
    row.source = row.source or source
    row.signed_in = row.signed_in or context is not None
    db.commit()


def source_rows(db: Session, start) -> list[dict]:
    """Visitors, and the accounts they made, per ad tag since *start*; the empty tag is everyone else."""
    rows = {
        source: {"source": source, "visitors": visitors, "signups": 0, "verified": 0}
        for source, visitors in db.query(SiteVisit.source, func.count())
        .filter(SiteVisit.created_at > start).group_by(SiteVisit.source)
    }
    accounts = db.query(
        User.signup_source, func.count(), func.sum(case((User.status != "pending", 1), else_=0)),
    ).filter(User.created_at > start, User.account_type == "real", User.status != "deleted").group_by(User.signup_source)
    for source, signups, verified in accounts:
        row = rows.setdefault(source or "", {"source": source or "", "visitors": 0, "signups": 0, "verified": 0})
        row["signups"] += signups
        row["verified"] += int(verified)
    return sorted(rows.values(), key=lambda row: (-row["visitors"], -row["signups"], row["source"]))[:SOURCES_SHOWN]


def prune() -> int:
    """Delete visits older than KEEP_DAYS (the writer's cleanup loop)."""
    from server.social.database import SessionLocal

    with SessionLocal() as db:
        removed = db.query(SiteVisit).filter(
            SiteVisit.created_at < utcnow() - timedelta(days=KEEP_DAYS),
        ).delete(synchronize_session=False)
        db.commit()
    return removed
