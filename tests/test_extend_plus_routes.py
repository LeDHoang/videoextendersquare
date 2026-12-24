"""Extend+ submit, status and cancel routes, the access flag, and the library rows."""

from __future__ import annotations

import time
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace

from argon2 import PasswordHasher
from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from verified_signup import register_verified
from core.pricing import quote_extend_plus
from server import output
from server.billing.service import get_wallet, grant_credits
from server.routers import admin, billing, config, image, social, uploads, video
from server.routers import extend_plus as extend_plus_router
from server.social import auth, database
from server.social.database import Base, get_db
from server.social.models import (
    AppSetting,
    BillingQuote,
    CloudGenerationBilling,
    ExtendPlusJob,
    User,
    UserRender,
    utcnow,
)

FLAT_MONO = {"projection": "flat", "fisheye": False, "stereo": False}
PASSWORD = "correct-horse-battery-99"


# The credits of the 10 s trim quote() asks for.
PRICE = quote_extend_plus(duration=20, params={"trim_enabled": True, "trim_start": 1, "trim_duration": 10})["credits"]


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret")
    monkeypatch.setenv("SX_FAL_KEY_ENCRYPTION_KEY", "test-only-dedicated-fal-encryption-secret")
    monkeypatch.setenv("SX_CREDITS_ENABLED", "1")
    monkeypatch.setenv("SX_EXTEND_PLUS_ENABLED", "1")
    monkeypatch.setenv("SX_ADMIN_USERS", "ep_admin@example.com")
    monkeypatch.delenv("SX_EXTEND_PLUS_MAX_QUEUED", raising=False)
    monkeypatch.setattr(billing, "get_video_dimensions_and_duration", lambda _path, display=True: (1920, 1080, 20.0))
    monkeypatch.setattr(billing, "get_video_frame_metadata", lambda _path: (24.0, 480))
    monkeypatch.setattr(output, "jobs_root", lambda: tmp_path / "jobs")
    engine = create_engine("sqlite:///" + str(tmp_path / "ep-routes.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    # render_index writes through the global session factory.
    monkeypatch.setattr(database, "SessionLocal", Session)
    application = FastAPI()
    for module in (social, billing, config, admin, uploads, video, image, extend_plus_router):
        application.include_router(module.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    application.state.Session = Session
    set_setting(application, "extend_plus_heartbeat", {"at": utcnow().isoformat()})  # a live dispatcher
    yield application
    engine.dispose()


def register(client, username):
    response = register_verified(client, json={
        "email": f"{username}@example.com", "username": username, "password": PASSWORD,
        "accept_terms": True, "display_name": username,
    })
    assert response.status_code == 200, response.text
    return response.json()["user"]


def csrf(client):
    return {"x-csrf-token": client.cookies.get("echo_csrf")}


def set_setting(app, key, value):
    with app.state.Session() as db:
        row = db.get(AppSetting, key)
        if row is None:
            db.add(AppSetting(key=key, value=value))
        else:
            row.value = value
        db.commit()


def stage(monkeypatch, tmp_path, user, stage_id, source=FLAT_MONO):
    path = tmp_path / f"{stage_id}.mp4"
    path.write_bytes(b"staged video bytes")
    entry = (str(path), time.time(), f"user:{user['id']}", "clip.mp4", None, {}, *([source] if source else []))
    monkeypatch.setitem(video.STAGED_UPLOADS, stage_id, entry)
    return path


def fund(app, user, credits=None):
    credits = PRICE if credits is None else credits
    with app.state.Session() as db:
        grant_credits(db, user["id"], credits, source="purchase", idempotency_key=f"purchase:{user['id']}")
        db.commit()


def quote(client, stage_id, kind="extend_plus"):
    body = {"kind": kind, "stage_id": stage_id, "parameters": {"trim_start": 1, "trim_duration": 10}}
    return client.post("/api/billing/quote", json=body, headers=csrf(client))


def submit(client, stage_id, quote_id="no-quote"):
    body = {"stage_id": stage_id, "quote_id": quote_id, "trim_start": 1, "trim_duration": 10}
    return client.post("/api/extend-plus/jobs", json=body, headers=csrf(client))


def ready_user(app, client, monkeypatch, tmp_path, username, stage_id):
    """A funded user with a flat staged video and a live Extend+ quote."""
    user = register(client, username)
    stage(monkeypatch, tmp_path, user, stage_id)
    fund(app, user)
    quoted = quote(client, stage_id)
    assert quoted.status_code == 200, quoted.text
    return user, quoted.json()["quote_id"]


def add_job(app, user_id, job_id, status="queued", **fields):
    with app.state.Session() as db:
        now = utcnow()
        fields.setdefault("expires_at", now + extend_plus_router.config.EXPIRES)  # as jobs.create sets it
        db.add(ExtendPlusJob(id=job_id, user_id=user_id, status=status, created_at=now, updated_at=now, **fields))
        db.commit()


def error_code(response):
    return response.json()["detail"]["code"]


def test_disabled_returns_404(app, tmp_path, monkeypatch):
    with TestClient(app) as client:
        user = register(client, "ep_flag_user")
        stage(monkeypatch, tmp_path, user, "ep-flag")
        # Access defaults to admin: a regular user is refused.
        refused = submit(client, "ep-flag")
        assert refused.status_code == 404
        assert error_code(refused) == "EXTEND_PLUS_DISABLED"
        # The flag off refuses even with access for all.
        set_setting(app, "extend_plus_access", "all")
        monkeypatch.setenv("SX_EXTEND_PLUS_ENABLED", "0")
        refused = submit(client, "ep-flag")
        assert refused.status_code == 404
        assert error_code(refused) == "EXTEND_PLUS_DISABLED"
        assert client.get("/api/config").json()["features"]["extend_plus"] is False


def test_quote_and_estimate_refused_without_access(app, tmp_path, monkeypatch):
    with TestClient(app) as client:
        user = register(client, "ep_quote_gate")
        stage(monkeypatch, tmp_path, user, "ep-quote-gate")
        body = {"kind": "extend_plus", "stage_id": "ep-quote-gate", "parameters": {}}
        for path in ("/api/billing/quote", "/api/billing/estimate"):
            refused = client.post(path, json=body, headers=csrf(client))
            assert refused.status_code == 404, path
            assert error_code(refused) == "EXTEND_PLUS_DISABLED"
        set_setting(app, "extend_plus_access", "all")
        monkeypatch.setenv("SX_EXTEND_PLUS_ENABLED", "0")
        for path in ("/api/billing/quote", "/api/billing/estimate"):
            assert client.post(path, json=body, headers=csrf(client)).status_code == 404, path
        monkeypatch.setenv("SX_EXTEND_PLUS_ENABLED", "1")
        for path in ("/api/billing/quote", "/api/billing/estimate"):
            assert client.post(path, json=body, headers=csrf(client)).status_code == 200, path


def test_admin_only_access(app):
    with TestClient(app) as admin_client, TestClient(app) as user_client, TestClient(app) as other_client:
        register(admin_client, "ep_admin")
        user = register(user_client, "ep_member")
        register(other_client, "ep_other")
        flag = lambda client: client.get("/api/config").json()["features"]["extend_plus"]  # noqa: E731
        assert flag(admin_client) is True
        assert flag(user_client) is False
        with TestClient(app) as anonymous:
            assert flag(anonymous) is False

        put = lambda client, body: client.put(  # noqa: E731
            "/api/admin/extend-plus", json={"reason": "beta test", **body}, headers=csrf(client),
        )
        assert put(user_client, {"access": "all"}).status_code == 403
        assert put(admin_client, {"access": "everyone"}).status_code == 422
        changed = put(admin_client, {"access": "allowlist", "allowlist": [user["id"]]})
        assert changed.status_code == 200, changed.text
        assert changed.json()["access"] == "allowlist"
        assert changed.json()["allowlist"] == [user["id"]]
        assert flag(user_client) is True
        assert flag(other_client) is False
        assert flag(admin_client) is True

        assert put(admin_client, {"access": "all"}).status_code == 200
        assert flag(other_client) is True


def test_submit_creates_job_and_holds_credits(app, tmp_path, monkeypatch):
    set_setting(app, "extend_plus_access", "all")
    with TestClient(app) as client:
        user, quote_id = ready_user(app, client, monkeypatch, tmp_path, "ep_submit", "ep-submit")
        response = submit(client, "ep-submit", quote_id)
        assert response.status_code == 202, response.text
        job_id = response.json()["job_id"]
        assert len(job_id) == 12

    with app.state.Session() as db:
        billing_row = db.query(CloudGenerationBilling).filter_by(job_id=job_id).one()
        assert billing_row.status == "reserved"
        assert billing_row.kind == "extend_plus"
        assert billing_row.payment_source == "credits"
        assert billing_row.reserved_credits == PRICE
        wallet = get_wallet(db, user["id"])
        assert wallet["reserved_credits"] == PRICE
        assert wallet["available_credits"] == 0
        job = db.get(ExtendPlusJob, job_id)
        assert job.status == "queued"
        assert job.user_id == user["id"]
        assert job.params["trim_start"] == 1
        assert job.params["trim_duration"] == 10
        assert job.source_rel == f"extend_plus/{job_id}/source.mp4"
        assert (Path("output") / job.source_rel).read_bytes() == b"staged video bytes"
        render = db.get(UserRender, job_id)
        assert render.role == "ext180"
        assert render.kind == "video"
        assert render.projection == "equirect180"
        assert render.status == "working"


def test_submit_stores_the_trim_the_source_has(app, tmp_path, monkeypatch):
    """A trim past the clip's end is priced on what is there; the job renders that much, not the request."""
    set_setting(app, "extend_plus_access", "all")
    monkeypatch.setattr(billing, "get_video_dimensions_and_duration", lambda _path, display=True: (1920, 1080, 10.0))
    params = {"trim_start": 8.5, "trim_duration": 15}
    with TestClient(app) as client:
        user = register(client, "ep_short")
        stage(monkeypatch, tmp_path, user, "ep-short")
        fund(app, user)
        quoted = client.post("/api/billing/quote", json={"kind": "extend_plus", "stage_id": "ep-short", "parameters": params},
                             headers=csrf(client))
        assert quoted.status_code == 200, quoted.text
        response = client.post("/api/extend-plus/jobs", json={"stage_id": "ep-short", "quote_id": quoted.json()["quote_id"],
                                                               **params}, headers=csrf(client))
        assert response.status_code == 202, response.text
    with app.state.Session() as db:
        job = db.get(ExtendPlusJob, response.json()["job_id"])
        assert job.params["trim_start"] == 8.5
        assert job.params["trim_duration"] == 1.5


def test_spherical_source_rejected(app, tmp_path, monkeypatch):
    set_setting(app, "extend_plus_access", "all")
    with TestClient(app) as client:
        user = register(client, "ep_sphere")
        stage(monkeypatch, tmp_path, user, "ep-sphere", {**FLAT_MONO, "projection": "equirect180"})
        refused = submit(client, "ep-sphere")
        assert refused.status_code == 400
        assert error_code(refused) == "EXTEND_PLUS_SOURCE"
        # A missing or foreign stage is INVALID_STAGE.
        missing = submit(client, "ep-missing")
        assert missing.status_code == 400
        assert error_code(missing) == "INVALID_STAGE"


def test_user_limit_429(app, tmp_path, monkeypatch):
    set_setting(app, "extend_plus_access", "all")
    with TestClient(app) as client:
        user, quote_id = ready_user(app, client, monkeypatch, tmp_path, "ep_limit", "ep-limit")
        for index, status in enumerate(("queued", "running", "finalizing")):
            add_job(app, user["id"], f"eplimit{index}", status)
        add_job(app, user["id"], "eplimitdone", "complete")
        refused = submit(client, "ep-limit", quote_id)
        assert refused.status_code == 429
        assert error_code(refused) == "EXTEND_PLUS_USER_LIMIT"
    with app.state.Session() as db:
        assert db.query(CloudGenerationBilling).count() == 0
        assert get_wallet(db, user["id"])["reserved_credits"] == 0


def test_queue_full_429(app, tmp_path, monkeypatch):
    set_setting(app, "extend_plus_access", "all")
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_QUEUED", "2")
    with TestClient(app) as client, TestClient(app) as other_client:
        other = register(other_client, "ep_queue_other")
        add_job(app, other["id"], "epqueue0", "queued")
        add_job(app, other["id"], "epqueue1", "running")
        _user, quote_id = ready_user(app, client, monkeypatch, tmp_path, "ep_queue", "ep-queue")
        refused = submit(client, "ep-queue", quote_id)
        assert refused.status_code == 429
        assert error_code(refused) == "EXTEND_PLUS_BUSY"
    with app.state.Session() as db:
        assert db.query(CloudGenerationBilling).count() == 0


def _users(app, *user_ids):
    with app.state.Session() as db:
        for user_id in user_ids:
            db.add(User(id=user_id, username=user_id, username_norm=user_id))
        db.commit()


def test_queue_full_under_the_lock_releases_the_hold(app, tmp_path, monkeypatch):
    """Another submit fills the queue while this one bills: the locked check refuses and frees everything."""
    set_setting(app, "extend_plus_access", "all")
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_QUEUED", "1")
    _users(app, "ep_racer")
    real = extend_plus_router.create_billing_job

    def billing_then_race(db, **kwargs):
        row = real(db, **kwargs)
        add_job(app, "ep_racer", "epracer00001", "queued")
        return row

    monkeypatch.setattr(extend_plus_router, "create_billing_job", billing_then_race)
    with TestClient(app) as client:
        user, quote_id = ready_user(app, client, monkeypatch, tmp_path, "ep_race", "ep-race")
        refused = submit(client, "ep-race", quote_id)
        assert refused.status_code == 429, refused.text
        assert error_code(refused) == "EXTEND_PLUS_BUSY"

    with app.state.Session() as db:
        billing_row = db.query(CloudGenerationBilling).filter_by(user_id=user["id"]).one()
        assert billing_row.status == "failed"
        assert billing_row.error_code == "admission_refused"
        wallet = get_wallet(db, user["id"])
        assert wallet["reserved_credits"] == 0
        assert wallet["available_credits"] == PRICE
        assert [job.id for job in db.query(ExtendPlusJob)] == ["epracer00001"]
        assert db.get(UserRender, billing_row.job_id) is None
    assert not (Path("output") / "extend_plus" / billing_row.job_id).exists()


def test_admission_lock_only_on_postgres():
    calls = []

    def fake_db(dialect):
        bind = SimpleNamespace(dialect=SimpleNamespace(name=dialect))
        return SimpleNamespace(get_bind=lambda: bind, execute=lambda sql, params: calls.append((str(sql), params)))

    extend_plus_router._lock_admission(fake_db("sqlite"))
    assert calls == []
    extend_plus_router._lock_admission(fake_db("postgresql"))
    assert calls == [("SELECT pg_advisory_xact_lock(:key)", {"key": extend_plus_router.ADMISSION_LOCK})]


def test_wait_s_rounds_of_running_slots(monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_RUNNING", "3")
    # ahead = jobs in flight + jobs queued in front
    assert [extend_plus_router.wait_s(ahead, 480) for ahead in range(7)] == [600] * 3 + [1080] * 3 + [1560]
    assert extend_plus_router.wait_s(0, 100.4) == 220


def _done(app, user_id, job_id, run_s, status="complete"):
    finished = utcnow() - timedelta(minutes=1)
    add_job(app, user_id, job_id, status, started_at=finished - timedelta(seconds=run_s), finished_at=finished)


def test_run_s_median_of_completed_jobs(app):
    _users(app, "ep_runs")
    for index, seconds in enumerate((100, 1000)):
        _done(app, "ep_runs", f"eprun{index}", seconds)
    _done(app, "ep_runs", "eprunfailed", 5000, status="failed")  # only complete jobs count
    with app.state.Session() as db:
        assert extend_plus_router.run_s(db) == extend_plus_router.RUN_S  # fewer than 3 complete
    _done(app, "ep_runs", "eprun2", 300)
    with app.state.Session() as db:
        assert extend_plus_router.run_s(db) == 300


def test_queue_that_would_expire_refuses(app, tmp_path, monkeypatch):
    """1300 s runs on 3 slots: a 10th job starts 120 + 3 * 1300 s out, past the 60 min expiry."""
    set_setting(app, "extend_plus_access", "all")
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_QUEUED", "50")
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_RUNNING", "3")
    _users(app, "ep_q1", "ep_q2", "ep_q3")
    for index in range(3):
        _done(app, "ep_q1", f"epslow{index}", 1300)
    for index in range(9):
        add_job(app, f"ep_q{index // 3 + 1}", f"epwait{index}", "queued")
    with TestClient(app) as client:
        user, quote_id = ready_user(app, client, monkeypatch, tmp_path, "ep_expiry", "ep-expiry")
        refused = submit(client, "ep-expiry", quote_id)
        assert refused.status_code == 429, refused.text
        assert error_code(refused) == "EXTEND_PLUS_BUSY"
        with app.state.Session() as db:
            assert db.query(CloudGenerationBilling).count() == 0
            db.get(ExtendPlusJob, "epwait8").status = "cancelled"  # 9th in line starts 120 + 2 * 1300 s out
            db.commit()
        accepted = submit(client, "ep-expiry", quote_id)
        assert accepted.status_code == 202, accepted.text


def test_jobs_in_flight_count_toward_the_expiry(app, tmp_path, monkeypatch):
    """3 running + 6 queued at 1300 s: a new job starts 120 + 3 * 1300 s out, past the 60 min expiry."""
    set_setting(app, "extend_plus_access", "all")
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_QUEUED", "50")
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_RUNNING", "3")
    _users(app, "ep_f1", "ep_f2", "ep_f3")
    for index in range(3):
        _done(app, "ep_f1", f"epfslow{index}", 1300)
        add_job(app, f"ep_f{index + 1}", f"epfrun{index}", "running")
    for index in range(6):
        add_job(app, f"ep_f{index // 2 + 1}", f"epfwait{index}", "queued")
    with TestClient(app) as client:
        _user, quote_id = ready_user(app, client, monkeypatch, tmp_path, "ep_flight", "ep-flight")
        refused = submit(client, "ep-flight", quote_id)
        assert refused.status_code == 429, refused.text
        assert error_code(refused) == "EXTEND_PLUS_BUSY"
        with app.state.Session() as db:
            db.get(ExtendPlusJob, "epfrun0").status = "complete"  # 2 in flight + 6 queued: 120 + 2 * 1300 s
            db.commit()
        accepted = submit(client, "ep-flight", quote_id)
        assert accepted.status_code == 202, accepted.text


def test_paused_503(app, tmp_path, monkeypatch):
    set_setting(app, "extend_plus_access", "all")
    set_setting(app, "extend_plus_paused", {"reason": "auth", "at": utcnow().isoformat()})
    with TestClient(app) as client, TestClient(app) as admin_client:
        register(admin_client, "ep_admin")
        _user, quote_id = ready_user(app, client, monkeypatch, tmp_path, "ep_paused", "ep-paused")
        refused = submit(client, "ep-paused", quote_id)
        assert refused.status_code == 503
        assert error_code(refused) == "EXTEND_PLUS_PAUSED"

        unpaused = admin_client.put(
            "/api/admin/extend-plus", json={"reason": "auth fixed", "unpause": True}, headers=csrf(admin_client),
        )
        assert unpaused.status_code == 200, unpaused.text
        assert unpaused.json()["paused"] is None
        with app.state.Session() as db:
            assert db.get(AppSetting, "extend_plus_paused") is None
        assert submit(client, "ep-paused", quote_id).status_code == 202


@pytest.mark.parametrize("silent", [None, timedelta(minutes=6)])
def test_no_live_dispatcher_refuses_before_any_hold(app, tmp_path, monkeypatch, silent):
    set_setting(app, "extend_plus_access", "all")
    with app.state.Session() as db:
        row = db.get(AppSetting, "extend_plus_heartbeat")
        if silent is None:
            db.delete(row)  # it never ran
        else:
            row.value = {"at": (utcnow() - silent).isoformat()}
        db.commit()
    with TestClient(app) as client:
        user, quote_id = ready_user(app, client, monkeypatch, tmp_path, "ep_dead", "ep-dead")
        refused = submit(client, "ep-dead", quote_id)
        assert refused.status_code == 503
        assert error_code(refused) == "EXTEND_PLUS_OFFLINE"
        with app.state.Session() as db:
            assert get_wallet(db, user["id"])["available_credits"] == PRICE
            assert db.query(CloudGenerationBilling).count() == 0
        # The dispatcher is back: the same quote works.
        set_setting(app, "extend_plus_heartbeat", {"at": utcnow().isoformat()})
        assert submit(client, "ep-dead", quote_id).status_code == 202


def test_a_restarting_dispatcher_refuses_nobody(app, tmp_path, monkeypatch):
    set_setting(app, "extend_plus_access", "all")
    set_setting(app, "extend_plus_heartbeat", {"at": (utcnow() - timedelta(minutes=3)).isoformat()})
    with TestClient(app) as client:
        _user, quote_id = ready_user(app, client, monkeypatch, tmp_path, "ep_restart", "ep-restart")
        assert submit(client, "ep-restart", quote_id).status_code == 202


def test_a_clip_shorter_than_its_header_is_priced_and_run_at_its_real_length(app, tmp_path, monkeypatch):
    """The header says 20 s, the file holds 6 s of frames: a render of the header's length never validates."""
    set_setting(app, "extend_plus_access", "all")
    monkeypatch.setattr(billing, "playable_seconds", lambda _path: 6.0)
    with TestClient(app) as client:
        user = register(client, "ep_short")
        stage(monkeypatch, tmp_path, user, "ep-short")
        fund(app, user)
        quoted = quote(client, "ep-short").json()  # trim 1 s + 10 s
        assert quoted["credits"] == quote_extend_plus(
            duration=6, params={"trim_enabled": True, "trim_start": 1, "trim_duration": 10})["credits"] < PRICE
        response = submit(client, "ep-short", quoted["quote_id"])
        assert response.status_code == 202, response.text
        with app.state.Session() as db:
            assert db.get(ExtendPlusJob, response.json()["job_id"]).params["trim_duration"] == 5.0


def test_failure_after_reserve_releases(app, tmp_path, monkeypatch):
    set_setting(app, "extend_plus_access", "all")

    def broken_copy(src, dest):
        Path(dest).write_bytes(b"half")
        raise OSError("disk full")

    monkeypatch.setattr(extend_plus_router.shutil, "copyfile", broken_copy)
    with TestClient(app) as client:
        user, quote_id = ready_user(app, client, monkeypatch, tmp_path, "ep_copy_fail", "ep-copy-fail")
        response = submit(client, "ep-copy-fail", quote_id)
        assert response.status_code == 503, response.text
        assert error_code(response) == "JOB_ENQUEUE_FAILED"

    with app.state.Session() as db:
        billing_row = db.query(CloudGenerationBilling).filter_by(user_id=user["id"]).one()
        assert billing_row.status == "failed"
        assert billing_row.error_code == "enqueue_failed"
        wallet = get_wallet(db, user["id"])
        assert wallet["reserved_credits"] == 0
        assert wallet["available_credits"] == PRICE
        assert db.query(ExtendPlusJob).count() == 0
    assert not (Path("output") / "extend_plus" / billing_row.job_id).exists()


def test_video_quote_rejected_for_extend_plus(app, tmp_path, monkeypatch):
    set_setting(app, "extend_plus_access", "all")
    with TestClient(app) as client:
        user = register(client, "ep_video_quote")
        stage(monkeypatch, tmp_path, user, "ep-video-quote")
        fund(app, user)
        with app.state.Session() as db:
            row = BillingQuote(
                user_id=user["id"], kind="video", stage_id="ep-video-quote", parameter_hash="x" * 64,
                parameters={}, pricing_snapshot={"stages": []}, provider_cost_microusd=1, credits=1,
                expires_at=utcnow() + timedelta(minutes=10),
            )
            db.add(row)
            db.commit()
            quote_id = row.id
        refused = submit(client, "ep-video-quote", quote_id)
        assert refused.status_code == 409
        assert error_code(refused) == "INVALID_QUOTE"
    with app.state.Session() as db:
        assert db.query(CloudGenerationBilling).count() == 0
        assert db.query(ExtendPlusJob).count() == 0


def test_status_owner_only(app):
    with TestClient(app) as client, TestClient(app) as other_client:
        user = register(client, "ep_status")
        register(other_client, "ep_status_other")
        add_job(app, user["id"], "epstatus0001", "queued")
        add_job(app, user["id"], "epstatus0002", "queued")
        add_job(
            app, user["id"], "epstatus0003", "running", phase="render", progress=0.4,
            started_at=utcnow() - timedelta(seconds=100),
        )
        add_job(app, user["id"], "epstatus0004", "failed", error_code="TIMEOUT", error_detail="internal detail")

        queued = client.get("/api/extend-plus/jobs/epstatus0002")
        assert queued.status_code == 200, queued.text
        body = queued.json()
        assert body["job_id"] == "epstatus0002"
        assert body["status"] == "queued"
        assert body["queue_position"] == 2
        assert body["eta_s"] == 120 + 480  # 1 running + 1 queued ahead: the first round of 3 GPU slots
        assert set(body) == {"job_id", "status", "phase", "progress", "queue_position", "eta_s", "error_code", "message"}

        running = client.get("/api/extend-plus/jobs/epstatus0003").json()
        assert running["queue_position"] is None
        assert running["phase"] == "render"
        assert running["progress"] == 0.4
        assert 370 <= running["eta_s"] <= 380

        failed = client.get("/api/extend-plus/jobs/epstatus0004").json()
        assert failed["eta_s"] is None
        assert failed["error_code"] == "TIMEOUT"
        assert failed["message"]
        assert "internal detail" not in failed["message"]

        assert other_client.get("/api/extend-plus/jobs/epstatus0002").status_code == 404
        assert client.get("/api/extend-plus/jobs/nope").status_code == 404


def test_cancel_sets_flag(app):
    with TestClient(app) as client, TestClient(app) as other_client:
        user = register(client, "ep_cancel")
        register(other_client, "ep_cancel_other")
        add_job(app, user["id"], "epcancel0001", "running")
        assert client.post("/api/extend-plus/jobs/epcancel0001/cancel").status_code == 403
        assert other_client.post("/api/extend-plus/jobs/epcancel0001/cancel", headers=csrf(other_client)).status_code == 404
        response = client.post("/api/extend-plus/jobs/epcancel0001/cancel", headers=csrf(client))
        assert response.status_code == 202, response.text
        assert response.json()["cancel_requested"] is True
    with app.state.Session() as db:
        assert db.get(ExtendPlusJob, "epcancel0001").cancel_requested is True


def test_cancel_finalizing_409(app):
    with TestClient(app) as client:
        user = register(client, "ep_cancel_final")
        add_job(app, user["id"], "epfinal00001", "finalizing")
        response = client.post("/api/extend-plus/jobs/epfinal00001/cancel", headers=csrf(client))
        assert response.status_code == 409
        assert error_code(response) == "EXTEND_PLUS_FINALIZING"
    with app.state.Session() as db:
        assert db.get(ExtendPlusJob, "epfinal00001").cancel_requested is False


def test_cancel_that_loses_to_the_delivery_409(app, monkeypatch):
    """The dispatcher starts the delivery after the route read the job: the answer must not promise a cancel."""
    with TestClient(app) as client:
        user = register(client, "ep_cancel_late")
        add_job(app, user["id"], "eplate000001", "running")
        real = extend_plus_router._owned

        def owned(db, job_id, context):
            job = real(db, job_id, context)
            with app.state.Session() as other:
                other.get(ExtendPlusJob, job_id).status = "finalizing"
                other.commit()
            return job
        monkeypatch.setattr(extend_plus_router, "_owned", owned)
        response = client.post("/api/extend-plus/jobs/eplate000001/cancel", headers=csrf(client))
        assert response.status_code == 409
        assert error_code(response) == "EXTEND_PLUS_FINALIZING"
    with app.state.Session() as db:
        assert db.get(ExtendPlusJob, "eplate000001").cancel_requested is False


@pytest.mark.parametrize("status,code", [("complete", 409), ("failed", 409), ("cancelled", 202)])
def test_cancel_of_an_ended_job(app, status, code):
    with TestClient(app) as client:
        user = register(client, "ep_cancel_ended")
        add_job(app, user["id"], "epended00001", status, cancel_requested=status == "cancelled")
        response = client.post("/api/extend-plus/jobs/epended00001/cancel", headers=csrf(client))
        assert response.status_code == code
        if code == 409:
            assert error_code(response) == "EXTEND_PLUS_FINISHED"
        else:
            assert response.json()["cancel_requested"] is True


def test_admin_reads_and_flips_the_pause(app, monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_DAILY_USD", "100")
    monkeypatch.setenv("SX_EXTEND_PLUS_GPU_USD_PER_H", "3.6")
    path = "/api/admin/extend-plus"
    with TestClient(app) as admin_client, TestClient(app) as user_client:
        register(admin_client, "ep_admin")
        user = register(user_client, "ep_member")
        assert user_client.get(path).status_code == 403
        add_job(app, user["id"], "epspent00001", "complete", started_at=utcnow(), provider_cost_microusd=1_250_000)
        add_job(app, user["id"], "eprun0000001", "running", attempts=1)
        state = admin_client.get(path).json()
        assert state["enabled"] is True and state["paused"] is None
        assert (state["spend_usd_today"], state["in_flight_usd"], state["ceiling_usd"]) == (1.25, 2.43, 100.0)
        assert state["pauses_again"] is False
        assert state["dispatcher_alive"] is True and state["dispatcher_seen_at"]

        paused = admin_client.put(path, json={"reason": "bad renders", "pause": True}, headers=csrf(admin_client))
        assert paused.status_code == 200, paused.text
        assert paused.json()["paused"]["reason"] == "admin" and paused.json()["paused"]["at"]
        assert admin_client.get(path).json()["paused"] == paused.json()["paused"]
        # No room for one more run today: the dispatcher would pause again at once.
        monkeypatch.setenv("SX_EXTEND_PLUS_DAILY_USD", "3")
        assert admin_client.get(path).json()["pauses_again"] is True

        both = admin_client.put(path, json={"reason": "both", "pause": True, "unpause": True}, headers=csrf(admin_client))
        assert both.status_code == 422
        cleared = admin_client.put(path, json={"reason": "fixed now", "unpause": True}, headers=csrf(admin_client))
        assert cleared.json()["paused"] is None
        audit = admin_client.get("/api/admin/audit?action=system.extend_plus").json()["items"]
        assert [row["reason"] for row in audit] == ["fixed now", "bad renders"]


def _render_row(app, user_id, job_id, **fields):
    with app.state.Session() as db:
        now = utcnow()
        db.add(UserRender(
            id=job_id, user_id=user_id, kind="video", role="ext180", status="working", kept=False,
            projection="equirect180", created_at=now, updated_at=now, **fields,
        ))
        db.commit()


def test_mine_keeps_ext180_working_row_live(app):
    with TestClient(app) as client:
        user = register(client, "ep_mine")
        # JobManager knows neither id: only the Extend+ table says one is live.
        _render_row(app, user["id"], "epmine000001")
        add_job(app, user["id"], "epmine000001", "running")
        _render_row(app, user["id"], "epmine000002")
        body = client.get("/api/uploads/mine").json()
    statuses = {item["job_id"]: item["status"] for item in body["items"]}
    assert statuses == {"epmine000001": "working", "epmine000002": "failed"}


def test_render_item_master_url(app):
    with TestClient(app) as client:
        user = register(client, "ep_master")
        now = utcnow()
        _render_row(
            app, user["id"], "epmaster0001", file_name="master.mp4", preview_name="preview.mp4",
            thumb_name="poster.jpg",
        )
        with app.state.Session() as db:
            row = db.get(UserRender, "epmaster0001")
            row.status, row.kept, row.finished_at = "ready", True, now
            db.commit()
        [item] = client.get("/api/uploads/mine").json()["items"]
    prefix = output._r2_prefix("epmaster0001")
    assert item["media_url"].endswith(prefix + "preview.mp4")
    assert item["master_url"].endswith(prefix + "master.mp4")
    assert item["projection"] == "equirect180"


def _kept_result(monkeypatch, owner_id, job_id, *, cached):
    """A completed video record with its master on disk: cached in JobManager (a download while
    finalizing) or rebuilt from a job.json still in R2 (output.restore after a failed cleanup)."""
    from types import SimpleNamespace

    from server.jobs import JobRecord, JobStatus, job_manager

    # get_job keeps what it restores: a copy of the table keeps that out of later tests.
    monkeypatch.setattr(job_manager, "_jobs", dict(job_manager._jobs))
    master = output.job_dir(job_id) / "master.mp4"
    master.write_bytes(b"4k master bytes")
    record = JobRecord(job_id=job_id, kind="video", owner_id=owner_id, status=JobStatus.COMPLETE,
                       result={"path": str(master), "preview": str(master)})
    if cached:
        monkeypatch.setitem(job_manager._jobs, job_id, record)
    else:
        monkeypatch.setattr(output, "restore", lambda wanted: record if wanted == job_id else None)
    return SimpleNamespace(user=SimpleNamespace(id=owner_id))


@pytest.mark.parametrize("status,cached", [("finalizing", True), ("failed", False), ("cancelled", False),
                                           ("failed", True)])
def test_refunded_or_unsettled_result_is_not_downloadable(app, monkeypatch, status, cached):
    with TestClient(app) as client:
        user = register(client, "ep_dl")
        _kept_result(monkeypatch, user["id"], "epdl00000001", cached=cached)
        add_job(app, user["id"], "epdl00000001", status)
        for kind in ("master", "preview"):
            assert client.get(f"/api/video/jobs/epdl00000001/download?kind={kind}").status_code == 404
            assert client.get(f"/api/image/jobs/epdl00000001/download").status_code == 404


def test_complete_extend_plus_and_normal_results_download(app, monkeypatch):
    with TestClient(app) as client:
        user = register(client, "ep_dl_ok")
        _kept_result(monkeypatch, user["id"], "epdl00000002", cached=True)
        add_job(app, user["id"], "epdl00000002", "complete")
        _kept_result(monkeypatch, user["id"], "plain0000001", cached=True)  # no Extend+ row
        for job_id in ("epdl00000002", "plain0000001"):
            response = client.get(f"/api/video/jobs/{job_id}/download")
            assert response.status_code == 200 and response.content == b"4k master bytes"


def test_released_result_is_not_publishable(app, monkeypatch):
    from fastapi import HTTPException

    with TestClient(app) as client:
        user = register(client, "ep_pub")
    context = _kept_result(monkeypatch, user["id"], "eppub0000001", cached=True)
    add_job(app, user["id"], "eppub0000001", "failed")
    with pytest.raises(HTTPException) as refused:
        uploads._resolve_source("video", None, "eppub0000001", None, context)
    assert refused.value.status_code == 400
    with app.state.Session() as db:
        db.get(ExtendPlusJob, "eppub0000001").status = "complete"
        db.commit()
    path, _name = uploads._resolve_source("video", None, "eppub0000001", None, context)
    assert path.endswith("master.mp4")
