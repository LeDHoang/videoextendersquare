"""A person's own data and storage use, for the account settings page."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from server import account_export, storage_quota
from server.social.auth import AuthContext, rate_limiter, require_auth, require_auth_csrf
from server.social.database import get_db
from server.social.models import utcnow
from server.social.recommendations.forget import forget_person

router = APIRouter(tags=["account"])

# It reads and decrypts everything the person has, so a few a day are plenty.
EXPORTS_PER_DAY = 5
# A clear also starts the person's daily share in a post's ranking stats again
# (contribution_allowed), so it must not be free to repeat.
CLEARS_PER_DAY = 5


@router.get("/api/users/me/export")
def export_my_data(context: AuthContext = Depends(require_auth), db: Session = Depends(get_db)):
    """A copy of the caller's own data, as a JSON download (server/account_export.py)."""
    rate_limiter.check(db, f"account-export:{context.user.id}", EXPORTS_PER_DAY, 24 * 60 * 60)
    name = f"echo-export-{context.user.username}-{utcnow():%Y-%m-%d}.json"
    return JSONResponse(account_export.build(db, context.user), headers={
        "Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "no-store, private",
    })


@router.get("/api/users/me/storage")
def my_storage(context: AuthContext = Depends(require_auth), db: Session = Depends(get_db)):
    """Bytes the caller's live posts use, and their limit (null: none)."""
    return storage_quota.usage(db, context.user)


@router.delete("/api/users/me/personalization")
def clear_my_personalization(context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db)):
    """Forget what the recommender learned about the caller. Likes, saves, follows and posts stay."""
    rate_limiter.check(db, f"clear-personalization:{context.user.id}", CLEARS_PER_DAY, 24 * 60 * 60)
    forget_person(db, context.user.id)
    db.commit()
    return {"ok": True}
