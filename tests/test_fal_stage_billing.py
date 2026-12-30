"""fal stage settlement: failed requests, timeouts, downloads and restarts.

A stage fal received is charged once its result is saved; a request fal
reports failed, a result that cannot be saved, and a timeout fal accepted the
cancel for are released.
"""

from datetime import timedelta

import fal_client
import httpx
import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from pipeline import video_worker
from server.billing.service import (
    capture_stage,
    create_billing_job,
    create_quote,
    get_wallet,
    grant_credits,
    mark_stage_submitted,
)
from server.jobs import JobCancelled
from server.social.database import Base
from server.social.models import CloudGenerationBilling, CloudGenerationStage, User, utcnow


@pytest.fixture(autouse=True)
def _no_sleep(monkeypatch):
    monkeypatch.setattr(video_worker.time, "sleep", lambda _s: None)


def _events():
    events = []
    return events, lambda event, stage, request_id=None: events.append((event, stage))


class _Handle:
    request_id = "req-1"

    def __init__(self, statuses, result=None, get_error=None, cancel_error=None):
        self.statuses, self.result = list(statuses), result
        self.get_error, self.cancel_error = get_error, cancel_error
        self.cancelled = False

    def status(self, with_logs=False):
        return self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]

    def get(self):
        if self.get_error:
            raise self.get_error
        return self.result

    def cancel(self):
        self.cancelled = True
        if self.cancel_error:
            raise self.cancel_error


def _done(error=None):
    return fal_client.Completed(logs=None, metrics={}, error=error, error_type="internal_error" if error else None)


def _http_error(code):
    response = httpx.Response(code, json={"detail": "boom"})
    return fal_client.FalClientHTTPError("boom", code, {}, response=response)


# ─── Worker ──────────────────────────────────────────────────────────────────


def test_completed_with_error_fails_the_stage():
    events, billing = _events()
    with pytest.raises(RuntimeError, match="Internal error"):
        video_worker.poll_job_status(_Handle([_done("Internal error")]), "x", billing_callback=billing, billing_stage="outpaint")
    assert events == [("failed", "outpaint")]


def test_unreadable_result_fails_the_stage():
    events, billing = _events()
    with pytest.raises(fal_client.FalClientHTTPError):
        video_worker.poll_job_status(_Handle([_done()], get_error=_http_error(422)), "x", billing_callback=billing, billing_stage="upscale")
    assert events == [("failed", "upscale")]


def test_finished_request_is_not_captured_before_its_result_is_saved():
    events, billing = _events()
    result = video_worker.poll_job_status(_Handle([_done()], result={"video": {"url": "u"}}), "x", billing_callback=billing, billing_stage="outpaint")
    assert result == {"video": {"url": "u"}}
    assert events == []


def test_timeout_cancels_and_releases_when_fal_accepts_the_cancel():
    events, billing = _events()
    handle = _Handle([fal_client.InProgress(logs=[])])
    with pytest.raises(TimeoutError):
        video_worker.poll_job_status(handle, "x", timeout_s=-1, billing_callback=billing, billing_stage="outpaint")
    assert handle.cancelled
    assert events == [("failed", "outpaint")]


def test_timeout_keeps_the_stage_when_the_cancel_does_not_land():
    events, billing = _events()
    handle = _Handle([fal_client.InProgress(logs=[])], cancel_error=_http_error(400))
    with pytest.raises(TimeoutError):
        video_worker.poll_job_status(handle, "x", timeout_s=-1, billing_callback=billing, billing_stage="outpaint")
    assert handle.cancelled
    assert events == []


def test_timeout_without_billing_still_cancels():
    handle = _Handle([fal_client.InProgress(logs=[])])
    with pytest.raises(TimeoutError):
        video_worker.poll_job_status(handle, "x", timeout_s=-1)
    assert handle.cancelled


def test_user_cancel_while_fal_runs_leaves_the_stage_to_be_charged():
    events, billing = _events()

    def cancelled(_msg):
        raise JobCancelled()

    with pytest.raises(JobCancelled):
        video_worker.poll_job_status(_Handle([fal_client.Queued(position=0)]), "x", cancelled, billing_callback=billing, billing_stage="outpaint")
    assert events == []


def test_saved_result_captures_the_stage(monkeypatch, tmp_path):
    events, billing = _events()
    monkeypatch.setattr(video_worker, "fetch_fal_result", lambda url, dest, **_k: open(dest, "w").close())
    url = video_worker.fetch_stage_result({"video": {"url": "https://x/v.mp4"}}, video_worker.extract_video_url, str(tmp_path / "v.mp4"), billing, "upscale")
    assert url == "https://x/v.mp4"
    assert events == [("completed", "upscale")]


def test_failed_download_releases_the_stage(monkeypatch, tmp_path):
    events, billing = _events()

    def broken(url, dest, **_k):
        raise RuntimeError("404")

    monkeypatch.setattr(video_worker, "fetch_fal_result", broken)
    with pytest.raises(RuntimeError, match="404"):
        video_worker.fetch_stage_result({"video": {"url": "https://x/v.mp4"}}, video_worker.extract_video_url, str(tmp_path / "v.mp4"), billing, "outpaint")
    assert events == [("failed", "outpaint")]


def test_result_without_a_url_releases_the_stage(tmp_path):
    events, billing = _events()
    with pytest.raises(ValueError):
        video_worker.fetch_stage_result({}, video_worker.extract_video_url, str(tmp_path / "v.mp4"), billing, "outpaint")
    assert events == [("failed", "outpaint")]


# ─── Restart: reconcile and reaper ───────────────────────────────────────────


@pytest.fixture
def sessions(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    event.listen(engine, "connect", lambda connection, _: connection.execute("PRAGMA foreign_keys=ON"))
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    import server.social.database as database

    monkeypatch.setattr(database, "SessionLocal", factory)
    return factory


PARAMS = {
    "prompt": "", "upscale_only": False, "upscale_engine": "fal", "sharpening": 0.0,
    "outpaint_model": "minimax/h3-max/reframe-video",
    "upscale_model": "fal-ai/bytedance-upscaler/upscale/video",
    "ltx_resolution": "720p", "ltx_audio": True, "ltx_guidance": 1.0,
    "ltx_prompt_expansion": False, "ltx_negative_prompt": "", "ltx_loras": [],
    "minimax_resolution": "480p", "seedvr_factor": 2.0, "seedvr_target": "1080p",
    "bytedance_target_res": "4k", "bytedance_target_fps": "30fps",
    "bytedance_tier": "fast", "bytedance_preset": "general",
    "bytedance_fidelity": "medium", "trim_enabled": False,
    "trim_start": 0.0, "trim_duration": 15.0,
    "custom_outpaint_args": {}, "custom_upscale_args": {},
}


def _two_stage_job(db, name):
    user = User(username=name, username_norm=name, display_name=name)
    db.add(user)
    db.commit()
    grant_credits(db, user.id, 1000, source="purchase", idempotency_key=f"purchase:{name}")
    db.commit()
    quote = create_quote(db, user_id=user.id, kind="video", stage_id=f"{name}-stage", width=1920, height=1080, duration=5, params=PARAMS)
    create_billing_job(
        db, user_id=user.id, job_id=f"{name}-job", kind="video", payment_source="credits",
        stage_id=f"{name}-stage", params=PARAMS, quote_id=quote.id,
    )
    billing = db.query(CloudGenerationBilling).filter_by(job_id=f"{name}-job").one()
    return user, billing


def _stages(db, billing):
    return {s.stage_name: s for s in db.query(CloudGenerationStage).filter_by(billing_id=billing.id)}


def _fake_fal(monkeypatch, handle):
    class _Client:
        def __init__(self, *_a, **_k):
            pass

        def get_handle(self, _model, _request_id):
            return handle

    monkeypatch.setenv("FAL_KEY", "test-key")
    monkeypatch.setattr(fal_client, "SyncClient", _Client)


@pytest.mark.parametrize(
    ("handle", "outcome"),
    [
        (_Handle([_done("Internal error")]), "failed"),
        (_Handle([_done()], get_error=_http_error(422)), "failed"),
        (_Handle([_done()], get_error=_http_error(500)), "submitted"),
        (_Handle([_done()], get_error=_http_error(401)), "submitted"),
        (_Handle([_done()], result={"video": {"url": "u"}}), "captured"),
    ],
    ids=["completed-with-error", "error-result", "server-error", "auth-error", "finished"],
)
def test_reconcile_settles_a_finished_request_by_its_outcome(sessions, monkeypatch, handle, outcome):
    from server.billing.runtime import reconcile_pending_requests

    _fake_fal(monkeypatch, handle)
    with sessions() as db:
        _, billing = _two_stage_job(db, f"rec_{outcome}_{id(handle)}")
        mark_stage_submitted(db, billing.job_id, "outpaint", "req-1")
    reconcile_pending_requests()
    with sessions() as db:
        assert _stages(db, billing)["outpaint"].status == outcome


def _stage1_captured_stage2_reserved(db, name):
    user, billing = _two_stage_job(db, name)
    mark_stage_submitted(db, billing.job_id, "outpaint", "req-1")
    capture_stage(db, billing.job_id, "outpaint")
    billing.created_at = utcnow() - timedelta(minutes=60)
    db.commit()
    return user, billing


def test_reaper_releases_a_later_stage_stranded_by_a_restart(sessions):
    from server.billing.runtime import reap_stale_reservations

    with sessions() as db:
        user, billing = _stage1_captured_stage2_reserved(db, "strand")
        stage1 = _stages(db, billing)["outpaint"].reserved_credits
        stats = reap_stale_reservations(db)
        assert stats == {"checked": 1, "released_billings": 1, "released_stages": 1}
        stages = _stages(db, billing)
        assert (stages["outpaint"].status, stages["upscale"].status) == ("captured", "released")
        db.refresh(billing)
        assert billing.status == "failed"
        wallet = get_wallet(db, user.id)
        assert wallet["reserved_credits"] == 0
        assert wallet["available_credits"] == 1000 - stage1


def test_reaper_leaves_a_later_stage_of_a_job_still_running(sessions, monkeypatch):
    from server.billing.runtime import reap_stale_reservations
    from server.jobs import job_manager

    with sessions() as db:
        _, billing = _stage1_captured_stage2_reserved(db, "running")
        job_manager.create_job("video", job_id=billing.job_id)
        try:
            stats = reap_stale_reservations(db)
        finally:
            job_manager.discard_job(billing.job_id)
        assert stats["released_stages"] == 0
        assert _stages(db, billing)["upscale"].status == "reserved"


def test_reaper_leaves_a_queued_job_past_the_reservation_ttl(sessions):
    from server.billing.runtime import reap_stale_reservations
    from server.jobs import job_manager

    with sessions() as db:
        user, billing = _two_stage_job(db, "queued")
        billing.created_at = utcnow() - timedelta(minutes=60)
        db.commit()
        job_manager.create_job("video", job_id=billing.job_id)
        try:
            stats = reap_stale_reservations(db)
        finally:
            job_manager.discard_job(billing.job_id)
        assert stats["released_stages"] == 0
        assert {s.status for s in _stages(db, billing).values()} == {"reserved"}
        assert get_wallet(db, user.id)["reserved_credits"] > 0
