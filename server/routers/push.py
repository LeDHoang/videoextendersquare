"""The phone app registers for push notifications here (server/social/push.py)."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from server.social import push
from server.social.auth import AuthContext, rate_limiter, require_auth_csrf
from server.social.database import get_db
from server.social.models import PushToken

router = APIRouter(tags=["push"])


class PushTokenRequest(BaseModel):
    token: str = Field(pattern=r"^Expo(nent)?PushToken\[[\w:-]{1,150}\]$")


@router.put("/api/push/token")
def register_push_token(
    req: PushTokenRequest,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    """Send this person's pushes to this phone, in place of its old token and of whoever used the phone before."""
    if not push.enabled():
        return {"registered": False}
    rate_limiter.check(db, f"push-token:{context.user.id}", 30, 60 * 60)
    db.query(PushToken).filter(
        or_(PushToken.token == req.token, PushToken.session_id == context.session.id)
    ).delete(synchronize_session=False)
    db.add(PushToken(token=req.token, session_id=context.session.id, user_id=context.user.id))
    try:
        db.commit()
    except IntegrityError:
        # The same phone registered twice at once; the other request stored it.
        db.rollback()
    return {"registered": True}


@router.delete("/api/push/token")
def remove_push_token(context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db)):
    """No more pushes to the phone that asks."""
    db.query(PushToken).filter(PushToken.session_id == context.session.id).delete(synchronize_session=False)
    db.commit()
    return {"registered": False}
