"""Wallet, quotes, Stripe Checkout, and encrypted Fal credential endpoints."""

from __future__ import annotations

import os
import time

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from core import models as model_catalog
from pipeline.utils import get_image_dimensions, get_video_dimensions_and_duration, get_video_frame_metadata, shown_image_size
from server.billing.crypto import FalKeyConfigurationError, encrypt_fal_key, key_hint
from server.billing.parameters import extend_plus_parameters, image_parameters, model_defaults, video_parameters
from server.billing.service import (
    BillingError,
    BillingNotConfigured,
    QuoteError,
    create_quote,
    estimate_payload,
    flag_enabled,
    get_wallet,
    list_transactions,
    price_job,
    quote_payload,
    require_billing_secrets,
    stage_fingerprint,
    top_up_daily_credits,
)
from server.billing.stripe_service import catalog as pack_catalog
from server.billing.stripe_service import create_checkout, process_webhook
from server.extend_plus import config as extend_plus_config
from server.extend_plus.validate import DURATION_TOLERANCE_S, playable_seconds
from server.social.auth import AuthContext, rate_limiter, request_identity, require_auth, require_auth_csrf, stage_owner_matches, validate_origin
from server.social.database import get_db
from server.social.models import FalCredential, utcnow

router = APIRouter(tags=["billing"])


# Probe cache: ffprobe subprocess results keyed by (path, size, mtime_ns)
# with a short TTL so repeated quotes on the same staged file skip the
# two subprocess spawns per call (master + preview metadata).
_PROBE_CACHE: dict[str, tuple[float, tuple]] = {}
_PROBE_CACHE_TTL_S = 300


def _cached_probe(cache_key: str, path: str, probe):
    try:
        stat = os.stat(path)
        fingerprint = (path, stat.st_size, stat.st_mtime_ns)
    except OSError:
        return probe()
    now = time.monotonic()
    cached = _PROBE_CACHE.get(cache_key)
    if cached and cached[0] > now and cached[1][0] == fingerprint:
        return cached[1][1]
    result = probe()
    _PROBE_CACHE[cache_key] = (now + _PROBE_CACHE_TTL_S, (fingerprint, result))
    # Bound memory: evict expired entries opportunistically.
    if len(_PROBE_CACHE) > 512:
        expired = [k for k, (exp, _) in _PROBE_CACHE.items() if exp <= now]
        for k in expired:
            _PROBE_CACHE.pop(k, None)
    return result


class QuoteRequest(BaseModel):
    kind: str
    stage_id: str = Field(min_length=1, max_length=64)
    parameters: dict = Field(default_factory=dict)


class CheckoutRequest(BaseModel):
    pack_id: str


class FalKeyRequest(BaseModel):
    fal_key: str = Field(min_length=8, max_length=500)


def _billing_http_error(exc: BillingError):
    code = getattr(exc, "code", "")
    if code == "INSUFFICIENT_CREDITS":
        status = 402
    elif code == "BILLING_MISCONFIGURED":
        status = 503
    elif isinstance(exc, QuoteError):
        status = 409
    else:
        status = 400
    raise HTTPException(status_code=status, detail={"code": code or "BILLING_ERROR", "message": str(exc)})


def require_extend_plus(db: Session, context: AuthContext) -> None:
    """404 unless Extend+ is on and open to this caller (spec 5.11)."""
    if not (extend_plus_config.enabled() and extend_plus_config.extend_plus_allowed(db, context.user)):
        raise HTTPException(status_code=404, detail={"code": "EXTEND_PLUS_DISABLED", "message": "Extend+ is not available."})


def _staged_metadata(kind: str, stage_id: str, request: Request, context: AuthContext) -> tuple[str, int, int, float | None, float | None, int | None]:
    if kind == "image":
        from server.routers.image import STAGED_UPLOADS

        staged = STAGED_UPLOADS.get(stage_id)
        path = staged[0] if staged else None
        owner = staged[2] if staged and len(staged) > 2 else None
        if not path or not os.path.exists(path) or not stage_owner_matches(owner, request, context):
            raise HTTPException(status_code=400, detail={"code": "INVALID_STAGE", "message": "Upload is invalid or expired."})
        try:
            # Display dims (EXIF orientation applied): the shape the job fills.
            width, height = _cached_probe(f"img:{stage_id}", path, lambda: shown_image_size(path, *get_image_dimensions(path)))
        except ValueError as ex:
            raise HTTPException(status_code=413, detail={"code": "IMAGE_DIMENSIONS_TOO_LARGE", "message": str(ex)}) from ex
        return path, width, height, None, None, None
    if kind in ("video", "extend_plus"):
        from server.routers.video import STAGED_UPLOADS

        staged = STAGED_UPLOADS.get(stage_id)
        path = staged[0] if staged else None
        owner = staged[2] if staged and len(staged) > 2 else None
        if not path or not os.path.exists(path) or not stage_owner_matches(owner, request, context):
            raise HTTPException(status_code=400, detail={"code": "INVALID_STAGE", "message": "Upload is invalid or expired."})
        if kind == "extend_plus":
            # The upload's stored verdict (video.py); none stored refuses too.
            source = staged[6] if len(staged) > 6 else None
            if not source or source["projection"] != "flat" or source["fisheye"] or source["stereo"]:
                raise HTTPException(
                    status_code=400,
                    detail={"code": "EXTEND_PLUS_SOURCE", "message": "Extend+ needs a flat (not 180°/360° or 3D) video."},
                )
        width, height, duration = _cached_probe(f"vid:{stage_id}", path, lambda: get_video_dimensions_and_duration(path, display=True))
        fps, frames = _cached_probe(f"frames:{stage_id}", path, lambda: get_video_frame_metadata(path))
        if kind == "extend_plus" and duration:
            # A file cut short: price and run the video it holds. A render of the header's length never
            # passes validation, so the GPU run would be paid for nothing.
            playable = _cached_probe(f"playable:{stage_id}", path, lambda: playable_seconds(path))
            if playable is not None and playable < duration - DURATION_TOLERANCE_S:
                duration = playable
        return path, width, height, duration, fps, frames
    raise HTTPException(status_code=422, detail={"code": "INVALID_KIND", "message": "kind must be image or video."})


def _parameters(kind: str, raw: dict, defaults: dict[str, str]) -> dict:
    if kind == "extend_plus":
        return extend_plus_parameters(raw)
    return image_parameters(raw, defaults) if kind == "image" else video_parameters(raw, defaults)


def _priced_size(kind: str, stage_id: str, params: dict, width: int, height: int) -> tuple[int, int]:
    """The frame a job upscales. An Apple spatial video made in 3D is upscaled
    from its left | right copy, so it is priced on that frame, both eyes; the
    fingerprint stays on the upload as staged."""
    from server.routers.uploads import staged_is_spatial, staged_labels, staged_sbs_path

    aspect = staged_labels(stage_id, "video").get("pixel_aspect") if kind == "video" else None
    if aspect:
        # The render squares the pixels at its start: the frame as shown.
        width = round(width * aspect)
    sbs_path = staged_sbs_path(stage_id) if kind == "video" and params.get("stereo_layout") == "sbs" else None
    if not sbs_path:
        # Not made yet (the render makes it): both views side by side.
        if kind == "video" and params.get("stereo_layout") == "sbs" and staged_is_spatial(stage_id):
            return 2 * width, height
        return width, height
    sbs_w, sbs_h, _duration = _cached_probe(f"sbs:{stage_id}", sbs_path, lambda: get_video_dimensions_and_duration(sbs_path, display=True))
    return sbs_w, sbs_h


@router.get("/api/billing/catalog")
def billing_catalog():
    defaults = {
        "outpaint_img": model_catalog.IMAGE_MODELS["outpaint_img"],
        "upscale_img": model_catalog.IMAGE_MODELS["upscale_img"],
        "outpaint_vid": model_catalog.DEFAULT_VIDEO_MODELS["outpaint_vid"],
        "upscale_vid": model_catalog.DEFAULT_VIDEO_MODELS["upscale_vid"],
    }
    return {
        "credits_enabled": flag_enabled("SX_CREDITS_ENABLED"),
        "stripe_enabled": flag_enabled("SX_STRIPE_ENABLED"),
        "reel_rewards_enabled": flag_enabled("SX_REEL_REWARDS_ENABLED"),
        "currency": {"name": "ECHO Credits", "usd_per_credit": "0.01", "markup": "1.35"},
        "packs": pack_catalog(),
        "models": model_catalog.config_payload(defaults),
    }


@router.get("/api/billing/price-examples")
def billing_price_examples(db: Session = Depends(get_db)):
    """Public: every credit model priced on a reference clip and photo (the /pricing page).

    Extend+ is listed only while it is on and open to everyone.
    """
    from server.billing.price_examples import REFERENCE, price_examples

    extend_plus = extend_plus_config.enabled() and extend_plus_config.access(db) == "all"
    return {"reference": REFERENCE, "examples": price_examples(extend_plus=extend_plus)}


@router.get("/api/billing/wallet")
def wallet(context: AuthContext = Depends(require_auth), db: Session = Depends(get_db)):
    offer = top_up_daily_credits(db, context.user)
    return {**get_wallet(db, context.user.id), "daily_offer": offer}


@router.get("/api/billing/transactions")
def transactions(
    limit: int = 50,
    before: str | None = None,
    context: AuthContext = Depends(require_auth),
    db: Session = Depends(get_db),
):
    try:
        return {"transactions": list_transactions(db, context.user.id, limit=limit, before=before)}
    except BillingError as exc:
        _billing_http_error(exc)


def _quote_rpm() -> int:
    try:
        return max(1, int(os.environ.get("SX_QUOTE_RPM", "15")))
    except (TypeError, ValueError):
        return 15


@router.post("/api/billing/quote")
def quote(
    body: QuoteRequest,
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    validate_origin(request)
    if not flag_enabled("SX_CREDITS_ENABLED"):
        raise HTTPException(status_code=503, detail={"code": "CREDITS_DISABLED", "message": "ECHO Credits are disabled."})
    quote_rpm = _quote_rpm()
    rate_limiter.check(db, f"quote:{context.user.id}", quote_rpm, 60)
    rate_limiter.check(db, f"quote-ip:{request_identity(request)}", max(quote_rpm * 4, 60), 60)
    try:
        require_billing_secrets()
    except BillingError as exc:
        _billing_http_error(exc)
    kind = body.kind.strip().casefold()
    if kind == "extend_plus":
        require_extend_plus(db, context)
    stage_path, width, height, duration, source_fps, source_frames = _staged_metadata(kind, body.stage_id, request, context)
    parameters = _parameters(kind, body.parameters, model_defaults(db))
    priced_w, priced_h = _priced_size(kind, body.stage_id, parameters, width, height)
    try:
        row = create_quote(
            db,
            user_id=context.user.id,
            kind=kind,
            stage_id=body.stage_id,
            width=priced_w,
            height=priced_h,
            duration=duration,
            params=parameters,
            source_fps=source_fps,
            source_frames=source_frames,
            fingerprint=stage_fingerprint(stage_path, width=width, height=height, duration=duration),
        )
    except BillingError as exc:
        _billing_http_error(exc)
    return quote_payload(row)


@router.post("/api/billing/estimate")
def estimate(
    body: QuoteRequest,
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    """Price a staged item without creating a quote.

    Works while ECHO Credits are disabled so the UI can still show what a
    cloud render costs (e.g. before paying with MY FAL KEY). Nothing is
    persisted and no quote_id is issued, so an estimate can never fund a
    render; credit renders still need /api/billing/quote.
    """
    validate_origin(request)
    # Pure pricing (probe results are cached), re-run on every settings change
    # and once per batch item, so it gets a wider budget than real quotes.
    quote_rpm = _quote_rpm()
    rate_limiter.check(db, f"estimate:{context.user.id}", max(quote_rpm * 4, 60), 60)
    rate_limiter.check(db, f"estimate-ip:{request_identity(request)}", max(quote_rpm * 16, 240), 60)
    kind = body.kind.strip().casefold()
    if kind == "extend_plus":
        require_extend_plus(db, context)
    _stage_path, width, height, duration, source_fps, source_frames = _staged_metadata(kind, body.stage_id, request, context)
    parameters = _parameters(kind, body.parameters, model_defaults(db))
    priced_w, priced_h = _priced_size(kind, body.stage_id, parameters, width, height)
    try:
        snapshot = price_job(
            kind=kind,
            width=priced_w,
            height=priced_h,
            duration=duration,
            params=parameters,
            source_fps=source_fps,
            source_frames=source_frames,
            estimate=True,
        )
    except BillingError as exc:
        _billing_http_error(exc)
    return estimate_payload(snapshot, kind=kind, stage_id=body.stage_id)


@router.post("/api/billing/checkout-session")
def checkout_session(
    body: CheckoutRequest,
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    validate_origin(request)
    base_url = os.environ.get("SX_PUBLIC_BASE_URL", "").strip()
    if not base_url:
        raise HTTPException(status_code=503, detail={"code": "CHECKOUT_MISCONFIGURED", "message": "Checkout is not configured."})
    try:
        require_billing_secrets()
        return create_checkout(db, user_id=context.user.id, pack_id=body.pack_id, base_url=base_url)
    except BillingError as exc:
        _billing_http_error(exc)


@router.post("/api/billing/webhooks/stripe")
async def stripe_webhook(request: Request, db: Session = Depends(get_db)):
    import logging

    try:
        webhook_max_bytes = max(1024, int(os.environ.get("SX_STRIPE_WEBHOOK_MAX_BYTES", "1048576")))
    except (TypeError, ValueError):
        webhook_max_bytes = 1048576
    try:
        webhook_rpm = max(1, int(os.environ.get("SX_STRIPE_WEBHOOK_RPM", "120")))
    except (TypeError, ValueError):
        webhook_rpm = 120
    rate_limiter.check(db, f"stripe-webhook:{request_identity(request)}", webhook_rpm, 60)
    payload = await request.body()
    if len(payload) > webhook_max_bytes:
        raise HTTPException(status_code=413, detail={"code": "WEBHOOK_TOO_LARGE", "message": "Stripe event body is too large."})
    signature = request.headers.get("stripe-signature", "")
    try:
        return process_webhook(db, payload=payload, signature=signature)
    except Exception as exc:
        db.rollback()
        logging.getLogger("server.routers.billing").warning("Stripe webhook rejected: %s", exc)
        raise HTTPException(status_code=400, detail={"code": "INVALID_STRIPE_EVENT", "message": "Stripe event could not be verified."}) from exc


@router.get("/api/account/fal-key")
def get_fal_key(context: AuthContext = Depends(require_auth), db: Session = Depends(get_db)):
    row = db.get(FalCredential, context.user.id)
    return {"configured": bool(row), "hint": row.key_hint if row else ""}


@router.put("/api/account/fal-key")
def put_fal_key(
    body: FalKeyRequest,
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    validate_origin(request)
    try:
        require_billing_secrets()
    except BillingError as exc:
        _billing_http_error(exc)
    value = body.fal_key.strip()
    try:
        ciphertext = encrypt_fal_key(context.user.id, value)
    except (FalKeyConfigurationError, ValueError) as exc:
        raise HTTPException(status_code=503, detail={"code": "FAL_KEY_ENCRYPTION_UNAVAILABLE", "message": str(exc)}) from exc
    row = db.get(FalCredential, context.user.id)
    if row:
        row.ciphertext = ciphertext
        row.key_hint = key_hint(value)
        row.key_version = 1
        row.updated_at = utcnow()
    else:
        row = FalCredential(user_id=context.user.id, ciphertext=ciphertext, key_hint=key_hint(value))
        db.add(row)
    db.commit()
    return {"configured": True, "hint": row.key_hint}


@router.delete("/api/account/fal-key")
def delete_fal_key(
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    validate_origin(request)
    db.query(FalCredential).filter(FalCredential.user_id == context.user.id).delete(synchronize_session=False)
    db.commit()
    return {"configured": False, "hint": ""}
