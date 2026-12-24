"""A person's own data and storage use, for the account settings page."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from server import account_export, storage_quota
from server.social.auth import AuthContext, rate_limiter, require_auth
from server.social.database import get_db
from server.social.models import utcnow

router = APIRouter(tags=["account"])

# It reads and decrypts everything the person has, so a few a day are plenty.
EXPORTS_PER_DAY = 5


@router.get("/api/users/me/export")
def export_my_data(context: AuthContext = Depends(require_auth), db: Session = Depends(get_db)):
    """Everything ECHO keeps about the caller, as a JSON download (server/account_export.py)."""
    rate_limiter.check(db, f"account-export:{context.user.id}", EXPORTS_PER_DAY, 24 * 60 * 60)
    name = f"echo-export-{context.user.username}-{utcnow():%Y-%m-%d}.json"
    return JSONResponse(account_export.build(db, context.user), headers={
        "Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "no-store, private",
    })


@router.get("/api/users/me/storage")
def my_storage(context: AuthContext = Depends(require_auth), db: Session = Depends(get_db)):
    """Bytes the caller's live posts use, and their limit (null: none)."""
    return storage_quota.usage(db, context.user)
