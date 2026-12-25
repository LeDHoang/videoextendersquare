"""Uploads sent in parts (server/upload_parts.py): open one, send its pieces
(or PUT the whole file to the signed link the opening returns, when direct
uploads are on), then post its id to /api/image/upload or /api/video/upload."""

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel
from sqlalchemy.orm import Session

from server import media as SM
from server import file_deletions, quotas, upload_parts
from server.social.auth import AuthContext, require_auth_csrf, validate_origin
from server.social.database import get_db
from server.social.models import utcnow

router = APIRouter(prefix="/api/uploads/parts", tags=["uploads"])


class Start(BaseModel):
    name: str
    size: int
    kind: Literal["image", "video"]


@router.post("")
def start_upload(body: Start, request: Request, context: AuthContext = Depends(require_auth_csrf), db: Session = Depends(get_db)):
    """Open an upload. It counts here, once, against the hourly upload budget."""
    validate_origin(request)
    quotas.check_upload_rate(db, request, context)
    try:
        key = upload_parts.start(context.user.id, body.kind, body.name, body.size)
    except SM.StagingFull as ex:
        raise quotas.storage_full_error(str(ex)) from ex
    except SM.UploadRejected as ex:
        raise HTTPException(status_code=400, detail=str(ex)) from ex
    reply = {"upload_id": key, "part_max": upload_parts.PART_MAX}
    # With direct uploads on, the browser first tries one PUT of the whole file
    # to this link, then falls back to sending pieces here.
    if put_url := upload_parts.direct_url(key):
        # On record before the browser can store anything: the object is deleted by this
        # exact key when the account closes, or after a day when nobody claimed it.
        file_deletions.enqueue(
            db, "incoming", [upload_parts.PENDING[key].remote], user_id=context.user.id, reason="unclaimed",
            not_before=utcnow() + file_deletions.UNCLAIMED_AFTER,
        )
        db.commit()
        reply["put_url"] = put_url
    return reply


@router.put("/{upload_id}")
async def send_part(upload_id: str, offset: int, request: Request, context: AuthContext = Depends(require_auth_csrf)):
    """One piece, as the raw request body, written at *offset*."""
    validate_origin(request)
    declared = request.headers.get("content-length")
    if declared is not None and int(declared) > upload_parts.PART_MAX:
        raise HTTPException(status_code=413, detail="This piece is too large")
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > upload_parts.PART_MAX:
            raise HTTPException(status_code=413, detail="This piece is too large")
    try:
        received = await run_in_threadpool(upload_parts.write, upload_id, context.user.id, offset, bytes(body))
    except upload_parts.NotFound as ex:
        raise HTTPException(status_code=404, detail=str(ex)) from ex
    except upload_parts.OutOfOrder as ex:
        raise HTTPException(status_code=409, detail={"message": str(ex), "received": ex.received}) from ex
    except SM.UploadRejected as ex:
        raise HTTPException(status_code=400, detail=str(ex)) from ex
    return {"received": received}


def claim(upload_id: str, context: AuthContext, kind: str) -> tuple[str, str]:
    """The staged path and picked name of a finished upload, for the upload routes."""
    try:
        return upload_parts.claim(upload_id, context.user.id, kind)
    except SM.UploadRejected as ex:
        raise HTTPException(status_code=400, detail=str(ex)) from ex
    except upload_parts.NotFound as ex:
        raise HTTPException(status_code=404, detail=str(ex)) from ex
    except upload_parts.OutOfOrder as ex:
        raise HTTPException(status_code=409, detail={"message": str(ex), "received": ex.received}) from ex
    except upload_parts.StoreUnavailable as ex:
        raise HTTPException(status_code=503, detail=str(ex)) from ex
