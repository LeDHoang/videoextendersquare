"""Extend+ pricing, gpu billing stages, and the fal reconcile and reaper guards."""

from __future__ import annotations

import shutil
import subprocess
from datetime import timedelta

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from core import models
from core.pricing import quote_extend_plus
from server.billing.parameters import extend_plus_parameters
from server.billing.service import (
    PricingUnavailable,
    capture_stage,
    create_billing_job,
    create_quote,
    fail_stage,
    get_wallet,
    grant_credits,
    mark_stage_submitted,
    price_job,
)
from server.extend_plus.validate import playable_seconds
from server.social.database import Base
from server.social.models import AppSetting, CloudGenerationBilling, CloudGenerationStage, ExtendPlusJob, User, utcnow


# The credits of a default (15 s) Extend+ job.
PRICE = quote_extend_plus(duration=15, params=extend_plus_parameters({}))["credits"]


@pytest.fixture
def sessions():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    event.listen(engine, "connect", lambda connection, _: connection.execute("PRAGMA foreign_keys=ON"))
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine, expire_on_commit=False)


def _held_job(db, job_id: str, username: str) -> tuple[User, CloudGenerationBilling]:
    """A credit-funded Extend+ billing of PRICE credits, its stage still reserved."""
    user = User(username=username, username_norm=username, display_name=username)
    db.add(user)
    db.commit()
    grant_credits(db, user.id, PRICE, source="purchase", idempotency_key=f"purchase:{job_id}")
    db.commit()
    params = extend_plus_parameters({})
    quote = create_quote(
        db, user_id=user.id, kind="extend_plus", stage_id=f"{job_id}-stage",
        width=1920, height=1080, duration=15, params=params,
    )
    billing = create_billing_job(
        db, user_id=user.id, job_id=job_id, kind="extend_plus", payment_source="credits",
        stage_id=f"{job_id}-stage", params=params, quote_id=quote.id,
    )
    return user, billing


def test_quote_extend_plus_is_start_up_plus_per_second():
    quote = quote_extend_plus(duration=15, params=extend_plus_parameters({}))
    assert quote["credits"] == 85  # ($0.1597 + 15 × $0.0310) × 1.35, rounded up
    assert len(quote["stages"]) == 1
    assert quote["stages"][0]["stage"] == "extend_plus"
    assert quote["stages"][0]["model"] == models.EXTEND_PLUS_MODEL
    assert quote["stages"][0]["provider"] == "gpu"


@pytest.mark.parametrize(("trim", "credits", "billed"), [(1, 26, 1), (5, 43, 5), (5.1, 43, 5), (10, 64, 10)])
def test_quote_extend_plus_follows_the_clip_length(trim, credits, billed):
    """A shorter clip costs less; the seconds billed are the ones the worker renders (frames_for)."""
    params = {"trim_enabled": True, "trim_start": 0, "trim_duration": trim}
    quote = quote_extend_plus(duration=60, params=params)
    assert quote["credits"] == credits
    assert quote["stages"][0]["details"]["billed_seconds"] == billed


def test_quote_extend_plus_refuses_over_15s():
    # extend_plus_parameters always trims to 15 s or less, so only an untrimmed
    # 20 s segment is over the limit.
    with pytest.raises(PricingUnavailable):
        price_job(kind="extend_plus", width=1920, height=1080, duration=20, params={"trim_enabled": False})
    with pytest.raises(PricingUnavailable):
        price_job(kind="extend_plus", width=1920, height=1080, duration=0.5, params=extend_plus_parameters({}))


def test_billing_stage_gets_gpu_provider(sessions):
    with sessions() as db:
        _user, billing = _held_job(db, "ep-provider", "ep_provider")
        stage = db.query(CloudGenerationStage).filter_by(billing_id=billing.id).one()
        assert stage.stage_name == "extend_plus"
        assert stage.provider == "gpu"
        assert stage.reserved_credits == PRICE


def test_reconcile_skips_gpu_stage(sessions, monkeypatch):
    import fal_client

    from server.billing import runtime
    from server.social import database

    monkeypatch.setenv("FAL_KEY", "platform-fal-key")
    monkeypatch.setattr(database, "SessionLocal", sessions)
    calls = []
    monkeypatch.setattr(fal_client, "SyncClient", lambda *args, **kwargs: calls.append(kwargs))
    with sessions() as db:
        _held_job(db, "ep-reconcile", "ep_reconcile")
        mark_stage_submitted(db, "ep-reconcile", "extend_plus", "ep-reconcile")
    stats = runtime.reconcile_pending_requests()
    assert calls == []
    assert stats["checked"] == 0


@pytest.mark.parametrize(("job_status", "submitted"), [("running", True), ("queued", False)])
def test_reaper_keeps_gpu_billing_with_live_job(sessions, monkeypatch, job_status, submitted):
    from server.billing.runtime import reap_stale_reservations

    monkeypatch.setenv("SX_BILLING_RESERVED_TTL_MIN", "30")
    with sessions() as db:
        user, billing = _held_job(db, "ep-live", "ep_live")
        db.add(ExtendPlusJob(id="ep-live", user_id=user.id, status=job_status))
        if submitted:
            mark_stage_submitted(db, "ep-live", "extend_plus", "ep-live")
        billing.created_at = utcnow() - timedelta(hours=2)
        db.commit()
        reap_stale_reservations(db)
        db.refresh(billing)
        stage = db.query(CloudGenerationStage).filter_by(billing_id=billing.id).one()
        assert billing.status == ("submitted" if submitted else "reserved")
        assert stage.status == ("submitted" if submitted else "reserved")
        assert get_wallet(db, user.id)["reserved_credits"] == PRICE


def test_reaper_releases_gpu_billing_without_job_row(sessions, monkeypatch):
    from server.billing.runtime import reap_stale_reservations

    monkeypatch.setenv("SX_BILLING_RESERVED_TTL_MIN", "30")
    with sessions() as db:
        user, billing = _held_job(db, "ep-orphan", "ep_orphan")
        # Submitted with our job id as its remote id, as the dispatcher marks it.
        mark_stage_submitted(db, "ep-orphan", "extend_plus", "ep-orphan")
        billing.created_at = utcnow() - timedelta(hours=2)
        db.commit()
        stats = reap_stale_reservations(db)
        assert stats["released_stages"] == 1
        assert stats["released_billings"] == 1
        db.refresh(billing)
        stage = db.query(CloudGenerationStage).filter_by(billing_id=billing.id).one()
        assert stage.status == "failed"
        assert billing.status == "failed"
        wallet = get_wallet(db, user.id)
        assert wallet["reserved_credits"] == 0
        assert wallet["available_credits"] == PRICE


@pytest.fixture
def client(tmp_path, monkeypatch):
    from argon2 import PasswordHasher
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from server.routers import billing, social
    from server.social import auth
    from server.social.database import get_db

    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret")
    monkeypatch.setenv("SX_FAL_KEY_ENCRYPTION_KEY", "test-only-dedicated-fal-encryption-secret")
    monkeypatch.setenv("SX_CREDITS_ENABLED", "1")
    # The quote route refuses kind extend_plus unless the flag is on and open to the caller.
    monkeypatch.setenv("SX_EXTEND_PLUS_ENABLED", "1")
    monkeypatch.setattr(billing, "get_video_dimensions_and_duration", lambda _path, display=True: (1920, 1080, 20.0))
    monkeypatch.setattr(billing, "get_video_frame_metadata", lambda _path: (24.0, 480))
    engine = create_engine("sqlite:///" + str(tmp_path / "ep-routes.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    with Session() as db:
        db.add(AppSetting(key="extend_plus_access", value="all"))
        db.commit()
    application = FastAPI()
    application.include_router(social.router)
    application.include_router(billing.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    with TestClient(application) as test_client:
        yield test_client
    engine.dispose()



FLAT_MONO = {"projection": "flat", "fisheye": False, "stereo": False}


def _stage_video(client, tmp_path, monkeypatch, stage_id: str, *source: dict) -> None:
    """Stage a video owned by a new user; *source* is the stored verdict (none: an old entry)."""
    import time

    from verified_signup import register_verified
    from server.routers import video

    username = stage_id.replace("-", "_")
    user = register_verified(client, json={
        "email": f"{username}@example.com", "username": username, "password": "correct-horse-battery",
        "accept_terms": True, "display_name": username,
    }).json()["user"]
    path = tmp_path / f"{stage_id}.mp4"
    path.write_bytes(b"staged")
    entry = (str(path), time.time(), f"user:{user['id']}", "clip.mp4", None, {}, *source)
    monkeypatch.setitem(video.STAGED_UPLOADS, stage_id, entry)


def _quote(client, stage_id: str):
    body = {"kind": "extend_plus", "stage_id": stage_id, "parameters": {"trim_start": 2, "trim_duration": 20}}
    return client.post("/api/billing/quote", json=body, headers={"x-csrf-token": client.cookies.get("echo_csrf")})


def test_quote_route_prices_extend_plus(client, tmp_path, monkeypatch):
    _stage_video(client, tmp_path, monkeypatch, "ep-route", FLAT_MONO)
    quoted = _quote(client, "ep-route")
    assert quoted.status_code == 200, quoted.text
    assert quoted.json()["credits"] == quote_extend_plus(duration=20, params=extend_plus_parameters({}))["credits"]
    assert quoted.json()["stages"][0]["provider"] == "gpu"
    assert quoted.json()["details"]["effective_duration"] == 15.0


@pytest.mark.parametrize(
    "source",
    [
        {**FLAT_MONO, "projection": "equirect180"},
        {**FLAT_MONO, "projection": "equirect360"},
        {**FLAT_MONO, "fisheye": True},
        None,  # an entry staged before verdicts were stored: fail closed
    ],
)
def test_quote_route_extend_plus_rejects_spherical(client, tmp_path, monkeypatch, source):
    _stage_video(client, tmp_path, monkeypatch, "ep-sphere", *([source] if source else []))
    refused = _quote(client, "ep-sphere")
    assert refused.status_code == 400, refused.text
    assert refused.json()["detail"]["code"] == "EXTEND_PLUS_SOURCE"


def test_quote_route_extend_plus_rejects_stereo(client, tmp_path, monkeypatch):
    _stage_video(client, tmp_path, monkeypatch, "ep-stereo", {**FLAT_MONO, "stereo": True})
    refused = _quote(client, "ep-stereo")
    assert refused.status_code == 400, refused.text
    assert refused.json()["detail"]["code"] == "EXTEND_PLUS_SOURCE"


@pytest.mark.skipif(not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="ffmpeg/ffprobe not on PATH")
def test_video_upload_stores_the_source_verdict(tmp_path, monkeypatch):
    import subprocess

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from server.routers import social, video
    from server.social.database import get_db
    from verified_signup import register_verified

    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret")
    monkeypatch.setattr("tempfile.tempdir", str(tmp_path))
    clip = tmp_path / "flat.mp4"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=128x64:d=0.4:r=10",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", str(clip)],
        check=True,
    )
    engine = create_engine("sqlite:///" + str(tmp_path / "ep-upload.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    application = FastAPI()
    application.include_router(social.router)
    application.include_router(video.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    with TestClient(application) as client:
        register_verified(client, json={
            "email": "ep_upload@example.com", "username": "ep_upload", "password": "correct-horse-battery",
            "accept_terms": True, "display_name": "ep_upload",
        })
        uploaded = client.post(
            "/api/video/upload", files={"file": ("flat.mp4", clip.read_bytes())},
            headers={"x-csrf-token": client.cookies.get("echo_csrf")},
        )
        assert uploaded.status_code == 200, uploaded.text
        body = uploaded.json()
        entry = video.STAGED_UPLOADS.pop(body["stage_id"])
    engine.dispose()
    assert entry[6] == FLAT_MONO
    # The verdict is not a geometry label: the client and publish never see it.
    assert "projection" not in (body["geometry"] or {})


def test_failing_a_captured_stage_leaves_it_captured(sessions):
    with sessions() as db:
        user, billing = _held_job(db, "epcaptured01", "ep_captured")
        capture_stage(db, billing.job_id, "extend_plus")
        fail_stage(db, billing.job_id, "extend_plus")
        stage = db.query(CloudGenerationStage).filter_by(billing_id=billing.id).one()
        assert (stage.status, stage.captured_credits, stage.released_credits) == ("captured", PRICE, 0)
        assert get_wallet(db, user.id)["lifetime_spent"] == PRICE


def _clip(path, seconds, *extra):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=size=320x180:rate=24:duration={seconds}",
                    *extra, "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)], check=True)
    return path


def test_playable_seconds_counts_the_frames_the_file_holds(tmp_path):
    from pipeline.utils import get_video_dimensions_and_duration

    whole = _clip(tmp_path / "whole.mp4", 4, "-movflags", "+faststart")
    assert playable_seconds(str(whole)) == pytest.approx(4.0, abs=0.1)
    cut = tmp_path / "cut.mp4"  # an upload cut short: the header still lists every frame
    cut.write_bytes(whole.read_bytes()[: whole.stat().st_size // 2])
    assert get_video_dimensions_and_duration(str(cut))[2] == pytest.approx(4.0, abs=0.1)
    assert playable_seconds(str(cut)) < 3.0


def test_playable_seconds_none_when_unreadable(tmp_path):
    bad = tmp_path / "bad.mp4"
    bad.write_bytes(b"not a video")
    assert playable_seconds(str(bad)) is None
