"""Extend+ dispatcher, settle and validation: FakeBackend, a fake S3 that serves presigned URLs over HTTP, SQLite."""
from __future__ import annotations

import http.server
import logging
import threading
import urllib.parse
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from core import pricing
from server import media_store, output
from server.billing import runtime
from server.billing import service as billing
from server.billing.parameters import extend_plus_parameters
from server.extend_plus import config, dispatcher, jobs, validate
from server.extend_plus.backends import fake as fake_mod
from server.extend_plus.backends.base import RemoteState, RemoteStatus
from server.extend_plus.backends.fake import FakeBackend
from server.social import database
from server.social.database import Base
from server.social.models import (
    AppSetting,
    CloudGenerationBilling,
    CloudGenerationStage,
    CreditAccount,
    CreditLedgerEntry,
    ExtendPlusJob,
    User,
    UserRender,
    utcnow,
)

# The credits _make_job's job holds: its default 1 s trim.
PRICE = pricing.quote_extend_plus(duration=15, params=extend_plus_parameters({"trim_start": 0, "trim_duration": 1.0}))["credits"]

REAL_PROBE = validate._probe
FRAMES = 17  # trim 1.0 s: min(361, 8 * ((24 - 1) // 8) + 1)


class ClientError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.response = {"Error": {"Code": code}}


class FakeS3:
    """The boto3 calls media_store makes, plus an HTTP server for the presigned URLs."""

    def __init__(self):
        self.objects: dict[tuple[str, str], bytes] = {}
        self.copies: list[str] = []
        self.probe_overrides: dict[str, dict] = {}
        s3 = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _key(self):
                bucket, key = urllib.parse.urlsplit(self.path).path.lstrip("/").split("/", 1)
                return bucket, urllib.parse.unquote(key)

            def do_PUT(self):
                data = self.rfile.read(int(self.headers["Content-Length"]))
                s3.objects[self._key()] = data
                self.send_response(200)
                self.end_headers()

            def do_GET(self):
                data = s3.objects.get(self._key())
                if data is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                start, end = 0, len(data) - 1
                rng = self.headers.get("Range")
                if rng and rng.startswith("bytes="):
                    a, _, b = rng[6:].partition("-")
                    start, end = int(a or 0), int(b) if b else len(data) - 1
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {start}-{end}/{len(data)}")
                else:
                    self.send_response(200)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(end - start + 1))
                self.end_headers()
                try:
                    self.wfile.write(data[start:end + 1])
                except (BrokenPipeError, ConnectionResetError):
                    pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def generate_presigned_url(self, op, Params, ExpiresIn):
        port = self.server.server_address[1]
        return (f"http://127.0.0.1:{port}/{Params['Bucket']}/{Params['Key']}"
                f"?X-Amz-Expires={ExpiresIn}&X-Amz-Signature=secret")

    def head_object(self, Bucket, Key):
        if (Bucket, Key) not in self.objects:
            raise ClientError("404")
        return {"ContentLength": len(self.objects[(Bucket, Key)])}

    def upload_file(self, filename, Bucket, Key, ExtraArgs=None):
        self.objects[(Bucket, Key)] = Path(filename).read_bytes()

    def download_file(self, Bucket, Key, Filename):
        Path(Filename).write_bytes(self.objects[(Bucket, Key)])

    def copy_object(self, Bucket, Key, CopySource, **kwargs):
        self.copies.append(CopySource["Key"])
        self.objects[(Bucket, Key)] = self.objects[(CopySource["Bucket"], CopySource["Key"])]

    def put_object(self, Bucket, Key, Body, ContentType=None):
        self.objects[(Bucket, Key)] = Body

    def get_object(self, Bucket, Key):
        if (Bucket, Key) not in self.objects:
            raise ClientError("NoSuchKey")
        return {"Body": SimpleNamespace(read=lambda: self.objects[(Bucket, Key)])}

    def list_objects_v2(self, Bucket, Prefix, **kwargs):
        keys = [k for b, k in self.objects if b == Bucket and k.startswith(Prefix)]
        return {"Contents": [{"Key": k} for k in keys], "IsTruncated": False}

    def delete_objects(self, Bucket, Delete):
        for item in Delete["Objects"]:
            self.objects.pop((Bucket, item["Key"]), None)
        return {}

    def keys(self, bucket, prefix=""):
        return sorted(k for b, k in self.objects if b == bucket and k.startswith(prefix))

    def probe(self, url):
        """Stub for validate._probe: a good report for each file, unless a test overrides it."""
        name = urllib.parse.urlsplit(url).path.rsplit("/", 1)[-1]
        duration = str(FRAMES / 24)
        good = {
            "master.mp4": {"codec_type": "video", "codec_name": "hevc", "codec_tag_string": "hvc1",
                           "width": 3840, "height": 3840, "duration": duration},
            "preview.mp4": {"codec_type": "video", "codec_name": "h264", "codec_tag_string": "avc1",
                            "width": 2048, "height": 2048, "duration": duration},
            "poster.jpg": {"codec_type": "video", "codec_name": "mjpeg", "width": 2048, "height": 2048},
        }
        stream = {**good[name], **self.probe_overrides.get(name, {})}
        return {"streams": [stream], "format": {"duration": stream.get("duration", "0")}}


@pytest.fixture
def env(tmp_path, monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr(database, "SessionLocal", session_factory)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("SX_GPU_BUCKET", "gpu")
    monkeypatch.setenv("R2_PUBLIC_BUCKET", "public")
    monkeypatch.setenv("SX_MEDIA_BASE_URL", "https://media.test/")
    for name in ("SX_EXTEND_PLUS_WARM", "SX_EXTEND_PLUS_DAILY_USD", "SX_EXTEND_PLUS_GPU_USD_PER_H",
                 "SX_EXTEND_PLUS_MAX_RUNNING", "SX_EXTEND_PLUS_BACKEND", "SX_EXTEND_PLUS_ENABLED"):
        monkeypatch.delenv(name, raising=False)
    s3 = FakeS3()
    media_store.set_client(s3)
    monkeypatch.setattr(FakeBackend, "script", {})
    backend = FakeBackend()
    monkeypatch.setattr(validate, "_probe", s3.probe)
    monkeypatch.setattr(dispatcher, "_last_warm", None)
    monkeypatch.setattr(dispatcher, "_warm_n", None)
    monkeypatch.setattr(dispatcher, "_warm_since", None)
    yield SimpleNamespace(Session=session_factory, s3=s3, fake=backend, backend_for=lambda name: backend,
                          now=utcnow())
    media_store.set_client(None)
    s3.server.shutdown()


_seq = iter(range(1, 10_000))


def _make_job(env, job_id: str | None = None, *, trim: float = 1.0, at: datetime | None = None) -> str:
    """A queued Extend+ job holding PRICE credits, its UserRender row and its local source file."""
    job_id = job_id or f"{next(_seq):012x}"
    at = at or env.now
    with env.Session() as db:
        user = User(username=f"u{job_id}", username_norm=f"u{job_id}", display_name="u")
        db.add(user)
        db.commit()
        billing.grant_credits(db, user.id, PRICE, source="purchase", idempotency_key=f"purchase:{job_id}")
        db.commit()
        params = extend_plus_parameters({"trim_start": 0, "trim_duration": trim})
        quote = billing.create_quote(db, user_id=user.id, kind="extend_plus", stage_id=f"{job_id}-st",
                                     width=1920, height=1080, duration=15, params=params)
        billing.create_billing_job(db, user_id=user.id, job_id=job_id, kind="extend_plus",
                                   payment_source="credits", stage_id=f"{job_id}-st", params=params,
                                   quote_id=quote.id)
        db.add(UserRender(id=job_id, user_id=user.id, kind="video", role="ext180", status="working",
                          projection="equirect180"))
        source_rel = f"extend_plus/{job_id}/source.mp4"
        local = Path("output") / source_rel
        local.parent.mkdir(parents=True, exist_ok=True)
        local.write_bytes(b"source-bytes")
        jobs.create(db, job_id=job_id, user_id=user.id, params=params, source_rel=source_rel, now=at)
        db.commit()
    return job_id


def _job(env, job_id) -> ExtendPlusJob:
    with env.Session() as db:
        return db.get(ExtendPlusJob, job_id)


def _tick(env, now):
    dispatcher.tick(now, backend_for=env.backend_for)


def _run(env, job_id, *, start=None, until=None, step=timedelta(seconds=16), limit=30):
    """Tick until *until(job)* holds (default: terminal); returns the job and the next clock."""
    until = until or (lambda job: job.status in jobs.TERMINAL)
    now = start or env.now
    for _ in range(limit):
        _tick(env, now)
        now += step
        job = _job(env, job_id)
        if until(job):
            return job, now
    raise AssertionError(f"job {job_id} stuck in {_job(env, job_id).status}")


def _money(env, job_id):
    with env.Session() as db:
        bill = db.query(CloudGenerationBilling).filter_by(job_id=job_id).one()
        stage = db.query(CloudGenerationStage).filter_by(billing_id=bill.id).one()
        account = db.get(CreditAccount, bill.user_id)
        captures = db.query(CreditLedgerEntry).filter_by(reference_id=job_id, entry_type="capture").count()
        return SimpleNamespace(billing=bill.status, stage=stage.status, available=account.available_balance,
                               reserved=account.reserved_balance, spent=account.lifetime_spent, captures=captures)


def _assert_released(env, job_id):
    money = _money(env, job_id)
    assert money.billing == "failed"
    assert money.stage in {"released", "failed"}
    assert (money.available, money.reserved, money.captures) == (PRICE, 0, 0)
    assert env.s3.keys("gpu", f"extend-plus/{job_id}/") == []
    assert not (Path("output") / f"extend_plus/{job_id}").exists()  # no empty folder left behind


def _render(env, job_id) -> UserRender:
    with env.Session() as db:
        return db.get(UserRender, job_id)


def test_happy_path_captures_once(env):
    job_id = _make_job(env)
    job, now = _run(env, job_id)
    assert job.status == "complete" and job.attempts == 1
    money = _money(env, job_id)
    assert money.billing == "complete" and money.stage == "captured"
    assert (money.available, money.reserved, money.spent, money.captures) == (0, 0, PRICE, 1)
    row = _render(env, job_id)
    assert row.status == "ready" and row.kept
    assert (row.file_name, row.preview_name, row.thumb_name) == ("master.mp4", "preview.mp4", "poster.jpg")
    prefix = output._r2_prefix(job_id)
    assert env.s3.keys("public", prefix) == sorted(
        prefix + name for name in ("job.json", "master.mp4", "poster.jpg", "preview.mp4"))
    record = output.restore(job_id)
    assert record.kind == "video" and record.result["projection"] == "equirect180"
    assert record.result["path"].endswith("master.mp4") and record.result["preview"].endswith("preview.mp4")
    payload = next(iter(env.fake._jobs.values()))["payload"]
    assert payload["contract"] == 1 and payload["deadline_s"] == 1800
    assert payload["source"]["trim_duration"] == 1.0
    assert "/a1/master.mp4" in payload["outputs"]["master"]["put_url"]
    assert not (Path("output") / f"extend_plus/{job_id}").exists()
    assert env.s3.keys("gpu", f"extend-plus/{job_id}/") == []  # source and attempt files are gone
    _tick(env, now + timedelta(minutes=30))  # settled jobs stay settled
    assert _money(env, job_id).captures == 1


def test_success_keeps_the_job_when_the_gpu_cleanup_fails(env, monkeypatch):
    job_id = _make_job(env)
    real = media_store.delete_prefix

    def flaky(bucket, prefix):
        if bucket == "gpu":
            raise RuntimeError("R2 503")
        return real(bucket, prefix)
    monkeypatch.setattr(media_store, "delete_prefix", flaky)
    job, _ = _run(env, job_id)
    assert job.status == "complete" and _money(env, job_id).captures == 1


def test_local_media_delivers_under_output(env, monkeypatch, tmp_path):
    """Without public R2 (development), output/ stands in for the bucket: the /media/ URL of the
    render serves the result, and the job restores and fetches from there."""
    monkeypatch.delenv("SX_MEDIA_BASE_URL")
    monkeypatch.setattr(media_store, "OUTPUT_ROOT", tmp_path / "output")
    monkeypatch.setattr(output, "jobs_root", lambda: tmp_path / "jobs")
    job_id = _make_job(env)
    job, _ = _run(env, job_id)
    assert job.status == "complete" and _money(env, job_id).captures == 1
    assert env.s3.keys("public") == []
    kept = tmp_path / "output" / output._r2_prefix(job_id)
    assert sorted(p.name for p in kept.iterdir()) == ["job.json", "master.mp4", "poster.jpg", "preview.mp4"]
    url = media_store.public_url(output._r2_prefix(job_id) + "preview.mp4")
    assert url.startswith("/media/") and (tmp_path / "output" / url.removeprefix("/media/")).is_file()
    record = output.restore(job_id)
    assert record.kind == "video" and record.result["path"] == str(tmp_path / "jobs" / job_id / "master.mp4")
    assert output.fetch(job_id, record.result["preview"]) and Path(record.result["preview"]).is_file()


def test_local_media_release_touches_no_public_bucket(env, monkeypatch, tmp_path):
    monkeypatch.delenv("SX_MEDIA_BASE_URL")
    monkeypatch.delenv("R2_PUBLIC_BUCKET")
    monkeypatch.setattr(media_store, "OUTPUT_ROOT", tmp_path / "output")
    monkeypatch.setattr(media_store, "delete_prefix", lambda bucket, prefix: (bucket or pytest.fail("no bucket")) and 0)
    job_id = _make_job(env)
    env.fake.script[job_id] = "fatal"
    job, _ = _run(env, job_id)
    assert job.status == "failed" and _money(env, job_id).available == PRICE
    assert not (tmp_path / "output" / output._r2_prefix(job_id)).exists()


def test_running_job_takes_the_workers_stage_and_progress(env, monkeypatch):
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "hang"
    _, now = _run(env, job_id, until=lambda job: job.status == "running")
    seen = []
    for i, (stage, progress) in enumerate((("download", 0.02), ("render", 0.5), ("render", 0.4), ("upload", 0.98))):
        monkeypatch.setattr(env.fake, "status", lambda remote_id, s=stage, p=progress:
                            RemoteStatus(RemoteState.RUNNING, progress=p, stage=s))
        _tick(env, now + timedelta(minutes=i + 1))
        job = _job(env, job_id)
        seen.append((job.phase, job.progress))
    # Progress never goes back within an attempt.
    assert seen == [("downloading", 0.02), ("generating", 0.5), ("generating", 0.5), ("uploading", 0.98)]


def test_retryable_then_success(env):
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "retryable"
    job, now = _run(env, job_id, until=lambda job: job.attempts == 2)
    FakeBackend.script.pop(job_id)
    job, _ = _run(env, job_id, start=now)
    assert job.status == "complete" and job.attempts == 2
    money = _money(env, job_id)
    assert (money.stage, money.captures, money.available) == ("captured", 1, 0)


def test_fatal_releases(env):
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "fatal"
    job, _ = _run(env, job_id)
    assert job.status == "failed" and job.error_code == "SOURCE_UNREADABLE" and job.attempts == 1
    _assert_released(env, job_id)
    assert _render(env, job_id).status == "failed"


def test_cancel_before_dispatch_releases(env):
    job_id = _make_job(env)
    with env.Session() as db:
        db.get(ExtendPlusJob, job_id).cancel_requested = True
        db.commit()
    _tick(env, env.now)
    assert _job(env, job_id).status == "cancelled"
    assert env.fake._jobs == {}
    _assert_released(env, job_id)
    assert _render(env, job_id).status == "cancelled"


def test_cancel_while_running_cancels_remote(env):
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "hang"
    job, now = _run(env, job_id, until=lambda job: job.status == "running")
    with env.Session() as db:
        db.get(ExtendPlusJob, job_id).cancel_requested = True
        db.commit()
    _tick(env, now)
    assert _job(env, job_id).status == "cancelled"
    assert env.fake._jobs[job.remote_id]["state"] == RemoteState.CANCELLED
    _assert_released(env, job_id)


def _cancel(env, job_id):
    with env.Session() as db:
        db.get(ExtendPlusJob, job_id).cancel_requested = True
        db.commit()


def test_cancel_during_validation_is_honoured(env, monkeypatch):
    """The API accepts a cancel until delivery starts, so one that lands during the file checks is not charged."""
    job_id = _make_job(env)
    real = validate.check_outputs

    def check(*args, **kwargs):
        result = real(*args, **kwargs)
        _cancel(env, job_id)
        return result
    monkeypatch.setattr(validate, "check_outputs", check)
    job, _ = _run(env, job_id)
    assert job.status == "cancelled"
    _assert_released(env, job_id)
    assert env.s3.keys("public", output._r2_prefix(job_id)) == []


def test_cancel_during_the_upload_starts_no_run(env, monkeypatch):
    job_id = _make_job(env)
    real = media_store.upload_to

    def upload(*args, **kwargs):
        real(*args, **kwargs)
        _cancel(env, job_id)
    monkeypatch.setattr(media_store, "upload_to", upload)
    _tick(env, env.now)
    assert _job(env, job_id).status == "cancelled" and env.fake._jobs == {}
    _assert_released(env, job_id)


def test_each_tick_writes_the_heartbeat(env):
    with env.Session() as db:
        assert not config.dispatcher_alive(db, env.now)  # never ran
    _tick(env, env.now)
    with env.Session() as db:
        assert config.dispatcher_alive(db, env.now + timedelta(minutes=4))  # a deploy's restart
        assert not config.dispatcher_alive(db, env.now + timedelta(minutes=6))
    _tick(env, env.now + timedelta(minutes=10))
    with env.Session() as db:
        assert config.dispatcher_alive(db, env.now + timedelta(minutes=11))


def _pause(env, value):
    with env.Session() as db:
        db.add(AppSetting(key=config.PAUSED_KEY, value=value))
        db.commit()


def test_expired_while_paused_releases(env):
    job_id = _make_job(env)
    _pause(env, {"reason": "auth", "at": env.now.isoformat()})
    _tick(env, env.now)
    assert _job(env, job_id).status == "queued"
    _tick(env, env.now + timedelta(minutes=61))
    job = _job(env, job_id)
    assert job.status == "failed" and job.error_code == "EXPIRED"
    _assert_released(env, job_id)


def test_no_capacity_releases(env):
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "stuck_queued"
    _tick(env, env.now)
    _tick(env, env.now + timedelta(minutes=31))
    job = _job(env, job_id)
    assert job.status == "failed" and job.error_code == "NO_CAPACITY"
    assert env.fake._jobs[job.remote_id]["state"] == RemoteState.CANCELLED
    _assert_released(env, job_id)


def test_timeout_releases(env):
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "hang"
    job, _ = _run(env, job_id, until=lambda job: job.status == "running")
    _tick(env, env.now + timedelta(minutes=41))
    job = _job(env, job_id)
    assert job.status == "failed" and job.error_code == "TIMEOUT"
    assert env.fake._jobs[job.remote_id]["state"] == RemoteState.CANCELLED
    _assert_released(env, job_id)


def test_validation_failure_is_final(env):
    """The same clip renders to the same bad file: a second GPU run would only cost again."""
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "bad_codec"
    env.s3.probe_overrides["master.mp4"] = {"codec_name": "h264", "codec_tag_string": "avc1"}
    job, _ = _run(env, job_id)
    assert (job.status, job.error_code, job.attempts) == ("failed", "VALIDATION_FAILED", 1)
    assert len(env.fake._jobs) == 1
    _assert_released(env, job_id)


def test_a_failed_probe_is_checked_again_not_rendered_again(env, monkeypatch):
    calls = _fail_first_call(monkeypatch, validate, "_probe", RuntimeError("ffprobe exited with 1"))
    job_id = _make_job(env)
    job, _ = _run(env, job_id)
    assert (job.status, job.attempts) == ("complete", 1) and calls["n"] > 1
    assert len(env.fake._jobs) == 1


def test_retry_ignores_attempt_one_files(env):
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "retryable"
    job, now = _run(env, job_id, until=lambda job: job.attempts == 2)
    FakeBackend.script.pop(job_id)
    payload = env.fake._jobs[job.remote_id]["payload"]
    assert all("/a2/" in out["put_url"] for out in payload["outputs"].values())
    # A late upload from attempt 1 lands after attempt 2 started.
    env.s3.objects[("gpu", f"extend-plus/{job_id}/a1/master.mp4")] = b"late upload from attempt 1"
    job, _ = _run(env, job_id, start=now)
    assert job.status == "complete"
    assert env.s3.copies and all(f"extend-plus/{job_id}/a2/" in key for key in env.s3.copies)
    master = env.s3.objects[("public", output._r2_prefix(job_id) + "master.mp4")]
    assert master and master != b"late upload from attempt 1"
    assert env.s3.keys("gpu", f"extend-plus/{job_id}/") == []  # both attempts' files go once complete


class Crash(BaseException):
    """A hard stop of the dispatcher process: not caught by the per-job error handling."""


def _crash_once(monkeypatch, owner, name, *, after=False):
    original = getattr(owner, name)
    state = {"done": False}

    def wrapper(*args, **kwargs):
        if state["done"]:
            return original(*args, **kwargs)
        state["done"] = True
        if after:
            original(*args, **kwargs)
        raise Crash(name)

    monkeypatch.setattr(owner, name, wrapper)
    return state


CRASH_POINTS = [
    ("media_store", "upload_to", False, None),
    ("media_store", "presign_put", False, None),
    ("billing", "mark_stage_submitted", False, None),
    ("backend", "submit", False, None),
    ("backend", "submit", True, None),
    ("backend", "status", False, None),
    ("validate", "check_outputs", False, None),
    ("media_store", "copy_to_public", False, None),
    ("media_store", "put_json", False, None),
    ("billing", "capture_stage", False, None),
    ("billing", "capture_stage", True, None),
    ("billing", "finalize_job_success", False, None),
    ("billing", "finalize_job_success", True, None),
    ("billing", "fail_stage", False, "fatal"),
    ("billing", "fail_stage", True, "fatal"),
    ("billing", "finalize_job_failure", False, "fatal"),
    ("billing", "finalize_job_failure", True, "fatal"),
    ("media_store", "delete_prefix", False, "fatal"),
    # NO_CAPACITY releases the hold and cancels the remote job; capacity then comes back.
    ("billing", "fail_stage", True, "stuck_queued"),
    ("billing", "finalize_job_failure", True, "stuck_queued"),
    ("media_store", "delete_prefix", False, "stuck_queued"),
]


def _reap(env, job_id):
    """The app's reaper at its TTL: it must never refund or strand an Extend+ hold the dispatcher owns."""
    with env.Session() as db:
        bill = db.query(CloudGenerationBilling).filter_by(job_id=job_id).one()
        bill.created_at = utcnow() - timedelta(hours=2)
        db.commit()
        runtime.reap_stale_reservations(db)


@pytest.mark.parametrize("owner,name,after,script", CRASH_POINTS,
                         ids=[f"{o}.{n}{'-after' if a else ''}{'-' + s if s else ''}" for o, n, a, s in CRASH_POINTS])
def test_crash_at_each_step_settles(env, monkeypatch, owner, name, after, script):
    job_id = _make_job(env)
    if script:
        FakeBackend.script[job_id] = script
    target = {"media_store": media_store, "billing": billing, "validate": validate, "backend": env.fake}[owner]
    state = _crash_once(monkeypatch, target, name, after=after)
    now = env.now
    for _ in range(40):
        try:
            _tick(env, now)
        except Crash:
            # Restart: leases released, the app's reaper runs, the loop resumes.
            dispatcher.release_leases_at_start()
            _reap(env, job_id)
            if script == "stuck_queued":
                FakeBackend.script.pop(job_id)
        # A stuck job jumps past its queued deadline once, then ticks on as usual. So does a job a
        # crash left in submitting: its run may exist, so it waits for that deadline, never resubmits.
        stuck = script == "stuck_queued" and now == env.now
        lost = _job(env, job_id).status == "submitting" and not state.get("jumped")
        if lost:
            state["jumped"] = True
        now += timedelta(minutes=31) if stuck or lost else timedelta(seconds=16)
        if _job(env, job_id).status in jobs.TERMINAL:
            break
    assert state["done"], f"{owner}.{name} never ran"
    job = _job(env, job_id)
    assert job.status in jobs.TERMINAL
    _reap(env, job_id)
    money = _money(env, job_id)
    assert money.billing in {"complete", "failed"}
    assert money.reserved == 0 and money.captures <= 1
    if job.status == "complete":
        assert (money.stage, money.captures, money.available, money.spent) == ("captured", 1, 0, PRICE)
        assert _render(env, job_id).status == "ready"
    else:
        assert money.stage in {"released", "failed"}
        assert (money.available, money.captures) == (PRICE, 0)


def test_finalize_stale_with_captured_stage_finishes_as_success(env, monkeypatch):
    job_id = _make_job(env)
    original = billing.finalize_job_success

    def broken(db, job_id):
        raise RuntimeError("db hiccup")

    monkeypatch.setattr(billing, "finalize_job_success", broken)
    job, now = _run(env, job_id, until=lambda job: job.status == "finalizing")
    _tick(env, now)
    assert _job(env, job_id).status == "finalizing" and _money(env, job_id).stage == "captured"
    monkeypatch.setattr(billing, "finalize_job_success", original)
    _tick(env, now + timedelta(minutes=11))
    assert _job(env, job_id).status == "complete"
    money = _money(env, job_id)
    assert (money.billing, money.stage, money.captures) == ("complete", "captured", 1)
    assert _render(env, job_id).status == "ready"


def _put_fixtures(env, prefix):
    hevc = fake_mod._HEVC
    files = {
        "master.mp4": fake_mod._make("master", FRAMES, 3840, hevc),
        "preview.mp4": fake_mod._make("preview", FRAMES, 2048, ["-c:v", "libx264", "-preset", "ultrafast"]),
        "poster.jpg": fake_mod._make("poster", 1, 2048, []),
    }
    for name, path in files.items():
        env.s3.objects[("gpu", prefix + name)] = path.read_bytes()


def test_validation_accepts_silent_when_source_silent(env, monkeypatch):
    monkeypatch.setattr(validate, "_probe", REAL_PROBE)  # real ffprobe over the presigned URLs
    prefix = "extend-plus/abc/a1/"
    _put_fixtures(env, prefix)
    assert validate.check_outputs("gpu", prefix, frames=FRAMES, source_has_audio=False) == (True, None)
    ok, reason = validate.check_outputs("gpu", prefix, frames=FRAMES, source_has_audio=True)
    assert not ok and "audio" in reason
    ok, reason = validate.check_outputs("gpu", prefix, frames=FRAMES + 24, source_has_audio=False)
    assert not ok and "duration" in reason


def test_auth_error_pauses_dispatch(env):
    first = _make_job(env, at=env.now - timedelta(minutes=1))
    second = _make_job(env)
    FakeBackend.script[first] = "auth"
    _tick(env, env.now)
    with env.Session() as db:
        pause = db.get(AppSetting, config.PAUSED_KEY).value
    assert pause["reason"] == "auth" and pause["at"]
    job, now = _run(env, first)
    assert job.status == "failed"
    _assert_released(env, first)
    _tick(env, now)
    assert _job(env, second).status == "queued"  # a free slot, but dispatch is paused
    with env.Session() as db:
        db.delete(db.get(AppSetting, config.PAUSED_KEY))
        db.commit()
    _tick(env, now)
    assert _job(env, second).status == "submitted"


def test_daily_spend_pauses_dispatch(env, monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_DAILY_USD", "1")
    spent = _make_job(env)
    with env.Session() as db:
        row = db.get(ExtendPlusJob, spent)
        row.status, row.started_at, row.provider_cost_microusd = "complete", env.now, 1_000_000
        db.commit()
    job_id = _make_job(env)
    _tick(env, env.now)
    assert _job(env, job_id).status == "queued"
    with env.Session() as db:
        assert db.get(AppSetting, config.PAUSED_KEY).value["reason"] == "daily_spend"


def _book(env, usd: float) -> None:
    """A finished job that cost *usd* today."""
    spent = _make_job(env)
    with env.Session() as db:
        row = db.get(ExtendPlusJob, spent)
        row.status, row.started_at, row.provider_cost_microusd = "complete", env.now, int(usd * 1_000_000)
        db.commit()


def _pause_reason(env):
    with env.Session() as db:
        return (config.paused(db) or {}).get("reason")


# At $3.60/h ($0.001 a second) the most one attempt can book: 40 min to its deadline + the 30 s idle tail.
RUN_USD = 2.43


@pytest.fixture
def rate(monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_GPU_USD_PER_H", "3.6")


def test_runs_in_flight_hold_the_next_dispatch_without_a_pause(env, monkeypatch, rate):
    """Two runs could cost $4.86 together: over $4, so the second waits for the first one's real cost."""
    monkeypatch.setenv("SX_EXTEND_PLUS_DAILY_USD", "4")
    first, second = _make_job(env, at=env.now - timedelta(minutes=1)), _make_job(env)
    FakeBackend.script[first] = "hang"
    _tick(env, env.now)
    _tick(env, env.now + timedelta(seconds=16))
    assert (_job(env, first).status, _job(env, second).status) == ("submitted", "queued") or \
        (_job(env, first).status, _job(env, second).status) == ("running", "queued")
    assert _pause_reason(env) is None
    FakeBackend.script.pop(first)  # it ends, for far less than the worst case
    job, _ = _run(env, second, start=env.now + timedelta(seconds=32))
    assert job.status == "complete" and _job(env, first).status == "complete"


def test_no_room_for_one_more_run_pauses(env, monkeypatch, rate):
    """Booked spend only grows: once a whole run no longer fits today, dispatch stops before the ceiling."""
    monkeypatch.setenv("SX_EXTEND_PLUS_DAILY_USD", "10")
    _book(env, 10 - RUN_USD + 0.01)
    job_id = _make_job(env)
    _tick(env, env.now)
    assert _job(env, job_id).status == "queued" and _pause_reason(env) == "daily_spend"


def test_a_run_that_fits_under_the_ceiling_starts(env, monkeypatch, rate):
    monkeypatch.setenv("SX_EXTEND_PLUS_DAILY_USD", "10")
    _book(env, 10 - RUN_USD)
    job_id = _make_job(env)
    _tick(env, env.now)
    assert _job(env, job_id).status == "submitted" and _pause_reason(env) is None


def test_an_attempt_is_counted_once(env, rate):
    """In flight at the worst case until its cost is booked, then only the booked cost."""
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "retryable"
    _tick(env, env.now)
    with env.Session() as db:
        assert dispatcher.in_flight_microusd(db) == int(RUN_USD * 1_000_000)
        assert dispatcher.in_flight_microusd(db, exclude=job_id) == 0
        job = db.get(ExtendPlusJob, job_id)
        job.result = {"attempt": 1}
        db.commit()
        assert dispatcher.in_flight_microusd(db) == 0


def test_retry_stops_at_the_ceiling(env, monkeypatch, rate):
    monkeypatch.setenv("SX_EXTEND_PLUS_DAILY_USD", "10")
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "retryable"
    _tick(env, env.now)
    _book(env, 9)
    job, _ = _run(env, job_id, start=env.now + timedelta(seconds=16))
    assert (job.status, job.error_code, job.attempts) == ("failed", "OOM", 1)
    assert len(env.fake._jobs) == 1 and _pause_reason(env) == "daily_spend"
    _assert_released(env, job_id)


def test_retry_stops_while_paused(env):
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "retryable"
    _tick(env, env.now)
    _pause(env, {"reason": "admin", "at": env.now.isoformat()})
    job, _ = _run(env, job_id, start=env.now + timedelta(seconds=16))
    assert (job.status, job.attempts) == ("failed", 1) and len(env.fake._jobs) == 1
    _assert_released(env, job_id)


def test_a_lost_submit_is_booked_when_given_up(env, rate):
    """The provider may have run it: its worst case must not leave today's spend when the job ends."""
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "lost_reply"
    _tick(env, env.now)
    _tick(env, env.now + timedelta(minutes=30))
    job = _job(env, job_id)
    assert job.error_code == "SUBMIT_LOST" and job.provider_cost_microusd == 1_830_000  # 30 min + the tail


def test_a_failed_remote_cancel_books_the_whole_run(env, monkeypatch, rate):
    """The run goes on without us: it may bill to its deadline."""
    from server.extend_plus.backends.base import BackendError

    job_id = _make_job(env)
    FakeBackend.script[job_id] = "hang"
    _run(env, job_id, until=lambda job: job.status == "running")
    _cancel(env, job_id)

    def broken(remote_id):
        raise BackendError("fake: read timed out")
    monkeypatch.setattr(env.fake, "cancel", broken)
    _tick(env, env.now + timedelta(minutes=5))
    job = _job(env, job_id)
    assert job.status == "cancelled" and job.provider_cost_microusd == int(RUN_USD * 1_000_000)


def test_provider_cost_from_report_total(env, monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_GPU_USD_PER_H", "3.6")
    submitted = env.now
    job = ExtendPlusJob(id="x", gpu_seconds=None, provider_cost_microusd=None,
                        run_deadline_at=submitted + config.RUN_DEADLINE)
    dispatcher._record_cost(job, {"timings": {"total": 100.0, "model_source": "r2"}}, submitted + timedelta(hours=1))
    assert (job.gpu_seconds, job.provider_cost_microusd) == (130.0, 130_000)  # + the 30 s idle tail
    # No total (a crash, a preemption): the wall clock since the attempt's submit, + the idle tail.
    dispatcher._record_cost(job, {"ok": False, "error_code": "OOM"}, submitted + timedelta(seconds=50))
    assert (job.gpu_seconds, job.provider_cost_microusd) == (210.0, 210_000)


def test_provider_cost_counts_the_containers_boot_and_idle(env, monkeypatch):
    """The provider bills the container: its first job adds the boot and the one idle tail."""
    monkeypatch.setenv("SX_EXTEND_PLUS_GPU_USD_PER_H", "3.6")
    job = ExtendPlusJob(id="x", gpu_seconds=None, provider_cost_microusd=None, run_deadline_at=env.now)
    cold = {"timings": {"total": 139.4}, "container": {"cold": True, "boot_s": 20.0, "idle_before_s": 0.4,
                                                       "job_s": 150.0}}
    dispatcher._record_cost(job, cold, env.now)
    assert (job.gpu_seconds, job.provider_cost_microusd) == (200.4, 200_400)  # 20 + 0.4 + 150 + 30


def test_back_to_back_jobs_on_one_container_add_what_it_bills(env, monkeypatch):
    """Boot 20, job 150, idle 15, job 100, idle 30 then scaled down: Modal bills 315 s."""
    first = ExtendPlusJob(id="a", gpu_seconds=None, run_deadline_at=env.now)
    second = ExtendPlusJob(id="b", gpu_seconds=None, run_deadline_at=env.now)
    dispatcher._record_cost(first, {"container": {"cold": True, "boot_s": 20.0, "idle_before_s": 0.0,
                                                  "job_s": 150.0}}, env.now)
    dispatcher._record_cost(second, {"container": {"cold": False, "boot_s": 0.0, "idle_before_s": 15.0,
                                                   "job_s": 100.0}}, env.now)
    assert first.gpu_seconds + second.gpu_seconds == 315.0


def test_a_warm_pool_gap_adds_at_most_the_tail(env, monkeypatch):
    """A gap longer than the scaledown window is a warm-pool worker, which _accrue_warm counts."""
    job = ExtendPlusJob(id="a", gpu_seconds=None, run_deadline_at=env.now)
    dispatcher._record_cost(job, {"container": {"cold": False, "idle_before_s": 3600.0, "job_s": 100.0}}, env.now)
    assert job.gpu_seconds == 130.0


def test_warm_workers_count_toward_the_daily_ceiling(env, monkeypatch):
    """Two workers kept warm for an hour at $3.60/h: $7.20 today, with no job."""
    monkeypatch.setenv("SX_EXTEND_PLUS_GPU_USD_PER_H", "3.6")
    monkeypatch.setattr(dispatcher, "_warm_n", 2)
    now = env.now.replace(hour=12, minute=0, second=0, microsecond=0)  # +2 h stays in the same UTC day
    with env.Session() as db:
        dispatcher._accrue_warm(db, now)  # the first tick only starts the clock
        assert dispatcher.daily_spend_microusd(db, now) == 0
        dispatcher._accrue_warm(db, now + timedelta(minutes=30))
        dispatcher._accrue_warm(db, now + timedelta(hours=1))
        assert dispatcher.daily_spend_microusd(db, now + timedelta(hours=1)) == 7_200_000
        assert dispatcher.daily_spend_microusd(db, now + timedelta(days=1)) == 0  # a new day starts at 0
    monkeypatch.setattr(dispatcher, "_warm_n", 0)
    with env.Session() as db:
        dispatcher._accrue_warm(db, now + timedelta(hours=2))
        assert dispatcher.daily_spend_microusd(db, now + timedelta(hours=2)) == 7_200_000


def test_a_started_run_never_shows_waiting_again(env, monkeypatch):
    """Modal reports QUEUED for a moment after the worker clears its progress entry at the job's end."""
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "hang"
    _run(env, job_id, until=lambda job: job.status == "running")
    monkeypatch.setattr(FakeBackend, "status", lambda self, rid: RemoteStatus(RemoteState.QUEUED))
    _tick(env, env.now + timedelta(minutes=5))
    job = _job(env, job_id)
    assert job.status == "running" and job.phase != "waiting_gpu"


def test_timeout_counts_toward_the_daily_ceiling(env, monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_GPU_USD_PER_H", "3.6")
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "hang"
    _run(env, job_id, until=lambda job: job.status == "running")
    _tick(env, env.now + timedelta(minutes=41))
    _tick(env, env.now + timedelta(minutes=42))
    job = _job(env, job_id)
    assert job.status == "failed" and job.error_code == "TIMEOUT"
    assert job.gpu_seconds == 41 * 60 + 30 and job.provider_cost_microusd == 2_490_000
    with env.Session() as db:
        assert dispatcher.daily_spend_microusd(db, env.now) == 2_490_000


def test_cancel_while_running_is_costed_once(env, monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_GPU_USD_PER_H", "3.6")
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "hang"
    _run(env, job_id, until=lambda job: job.status == "running")
    with env.Session() as db:
        db.get(ExtendPlusJob, job_id).cancel_requested = True
        db.commit()
    _fail_first_call(monkeypatch, media_store, "delete_prefix", RuntimeError("R2 503"))
    _tick(env, env.now + timedelta(minutes=10))  # the release fails after the cost was committed
    _tick(env, env.now + timedelta(minutes=20))
    job = _job(env, job_id)
    # The next poll saw the remote job CANCELLED: it adds no second cost for the attempt.
    assert job.status in jobs.TERMINAL and job.gpu_seconds == 10 * 60 + 30


def test_failed_attempt_without_timings_is_costed(env, monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_GPU_USD_PER_H", "3.6")
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "provider_failed"  # no report at all
    job, _ = _run(env, job_id)
    assert job.status == "failed" and job.attempts == 2
    assert job.gpu_seconds and job.gpu_seconds > 0


def test_main_refuses_a_real_backend_without_spend_settings(env, monkeypatch, caplog):
    started = []
    monkeypatch.setattr(dispatcher, "release_leases_at_start", lambda: started.append(True))
    monkeypatch.setattr(dispatcher, "_init_sentry", lambda: None)
    monkeypatch.setattr(dispatcher.signal, "signal", lambda *args: None)
    monkeypatch.setattr(dispatcher, "get_backend", lambda name=None: env.fake)
    stop = threading.Event()
    stop.set()
    monkeypatch.setattr(dispatcher, "_stop", stop)
    monkeypatch.setenv("SX_EXTEND_PLUS_BACKEND", "runpod")
    for rate, ceiling in ((None, None), ("4.39", None), (None, "10"), ("0", "10"), ("4.39", "abc")):
        for name, value in (("SX_EXTEND_PLUS_GPU_USD_PER_H", rate), ("SX_EXTEND_PLUS_DAILY_USD", ceiling)):
            if value is None:
                monkeypatch.delenv(name, raising=False)
            else:
                monkeypatch.setenv(name, value)
        with pytest.raises(SystemExit) as exit_info:
            dispatcher.main()
        assert exit_info.value.code == 1
    assert started == [] and "will not start" in caplog.text
    monkeypatch.setenv("SX_EXTEND_PLUS_DAILY_USD", "10")
    dispatcher.main()
    assert started == [True]
    caplog.clear()
    for name in ("SX_EXTEND_PLUS_GPU_USD_PER_H", "SX_EXTEND_PLUS_DAILY_USD"):
        monkeypatch.delenv(name)
    monkeypatch.setenv("SX_EXTEND_PLUS_BACKEND", "fake")  # the fake costs nothing
    dispatcher.main()
    assert started == [True, True]
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]


def test_presigned_urls_not_logged(env, monkeypatch, caplog):
    caplog.set_level(logging.DEBUG)
    monkeypatch.setattr(validate, "_probe", REAL_PROBE)
    good = _make_job(env)
    bad = _make_job(env)
    FakeBackend.script[bad] = "bad_codec"
    monkeypatch.setenv("SX_EXTEND_PLUS_MAX_RUNNING", "2")
    _run(env, good)
    job, _ = _run(env, bad)
    assert job.status == "failed"
    env.s3.objects[("gpu", "extend-plus/junk/a1/master.mp4")] = b"not a video"
    with pytest.raises(RuntimeError) as err:
        validate._probe(media_store.presign_get("gpu", "extend-plus/junk/a1/master.mp4", 60))
    assert "X-Amz-" not in str(err.value) and err.value.__cause__ is None
    assert "X-Amz-" not in caplog.text
    for job_id in (good, bad):
        row = _job(env, job_id)
        assert "X-Amz-" not in f"{row.result} {row.error_detail} {row.params}"


def test_warm_schedule_calls_set_min_workers(env, monkeypatch):
    calls = []
    original = env.fake.set_min_workers
    monkeypatch.setattr(env.fake, "set_min_workers", lambda n: (calls.append(n), original(n)))
    base = datetime(2026, 12, 6, 13, 30, tzinfo=timezone.utc)  # 20:30 ICT
    env.fake.min_workers = 3  # left warm by an earlier dispatcher
    _tick(env, base)
    assert env.fake.min_workers == 0 and calls == [0]  # unset: the first tick clears it
    _tick(env, base + timedelta(minutes=1))
    assert calls == [0]  # set only when the number changes
    monkeypatch.setenv("SX_EXTEND_PLUS_WARM", "19:00-23:00=1, 23:30-01:00=2")
    _tick(env, base + timedelta(minutes=2))
    assert env.fake.min_workers == 0  # the feature is off: no worker is kept warm
    monkeypatch.setenv("SX_EXTEND_PLUS_ENABLED", "1")
    _tick(env, base + timedelta(minutes=3))
    assert env.fake.min_workers == 1
    monkeypatch.setenv("SX_EXTEND_PLUS_WARM", "19:00-23:00=4")
    _tick(env, base + timedelta(minutes=3, seconds=30))  # once a minute
    assert env.fake.min_workers == 1
    monkeypatch.setenv("SX_EXTEND_PLUS_WARM", "19:00-23:00=1, 23:30-01:00=2")
    _tick(env, base + timedelta(hours=4))  # 00:30 ICT, the window across midnight
    assert env.fake.min_workers == 2
    _tick(env, base + timedelta(hours=8))  # 04:30 ICT
    assert env.fake.min_workers == 0


@pytest.mark.parametrize("turn_off", ["feature", "spec", "pause"])
def test_warm_workers_scale_to_zero_when_turned_off(env, monkeypatch, turn_off):
    base = datetime(2026, 12, 6, 13, 30, tzinfo=timezone.utc)  # 20:30 ICT
    monkeypatch.setenv("SX_EXTEND_PLUS_ENABLED", "1")
    monkeypatch.setenv("SX_EXTEND_PLUS_WARM", "19:00-23:00=2")
    _tick(env, base)
    assert env.fake.min_workers == 2
    if turn_off == "feature":
        monkeypatch.setenv("SX_EXTEND_PLUS_ENABLED", "0")
    elif turn_off == "spec":
        monkeypatch.delenv("SX_EXTEND_PLUS_WARM")
    else:
        with env.Session() as db:
            dispatcher._pause(db, "daily_spend", base)
            db.commit()
    _tick(env, base + timedelta(minutes=1))
    assert env.fake.min_workers == 0


def test_stopped_dispatcher_keeps_no_worker_warm(env, monkeypatch):
    monkeypatch.setattr(dispatcher, "release_leases_at_start", lambda: None)
    monkeypatch.setattr(dispatcher, "_init_sentry", lambda: None)
    monkeypatch.setattr(dispatcher.signal, "signal", lambda *args: None)
    monkeypatch.setattr(dispatcher, "get_backend", lambda name=None: env.fake)
    monkeypatch.setenv("SX_EXTEND_PLUS_BACKEND", "fake")
    monkeypatch.setattr(dispatcher, "_warm_n", 2)
    env.fake.min_workers = 2
    stop = threading.Event()
    stop.set()
    monkeypatch.setattr(dispatcher, "_stop", stop)
    dispatcher.main()
    assert env.fake.min_workers == 0


def test_lost_submit_reply_waits_then_releases(env):
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "lost_reply"
    now = env.now
    for _ in range(20):  # 5 min of ticks
        _tick(env, now)
        now += timedelta(seconds=16)
    job = _job(env, job_id)
    assert (job.status, job.attempts) == ("submitting", 1)
    assert len(env.fake._jobs) == 1  # one run at the provider, not two
    assert _money(env, job_id).reserved == PRICE
    _tick(env, env.now + timedelta(minutes=31))  # the queued deadline
    job = _job(env, job_id)
    assert (job.status, job.error_code) == ("failed", "SUBMIT_LOST")
    assert len(env.fake._jobs) == 1
    _assert_released(env, job_id)


def test_lost_submit_reply_adopts_the_run_once_its_files_land(env, monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_GPU_USD_PER_H", "3.6")
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "lost_reply"
    _tick(env, env.now)
    (orphan,) = env.fake._jobs.values()
    # The run the provider took finishes on its own and uploads to the attempt's presigned URLs.
    env.fake._finish(orphan, None)
    assert orphan["output"]["ok"]
    job, _ = _run(env, job_id, start=env.now + timedelta(minutes=8))
    assert (job.status, job.attempts) == ("complete", 1)
    assert len(env.fake._jobs) == 1
    assert job.gpu_seconds and job.provider_cost_microusd  # the wall clock since the submit
    money = _money(env, job_id)
    assert (money.stage, money.captures, money.spent) == ("captured", 1, PRICE)


def test_refused_submit_retries_at_once(env):
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "refused"
    _tick(env, env.now)
    job = _job(env, job_id)
    assert (job.status, job.attempts, job.error_code) == ("failed", 2, "SUBMIT_FAILED")
    assert env.fake._jobs == {}
    _assert_released(env, job_id)


def test_alert_metrics(env, monkeypatch):
    from server import metrics

    monkeypatch.setenv("SX_EXTEND_PLUS_DAILY_USD", "5")
    _make_job(env, at=utcnow() - timedelta(minutes=45))  # queued for 45 min
    stuck = _make_job(env)
    spent = _make_job(env)
    with env.Session() as db:
        row = db.get(ExtendPlusJob, stuck)
        row.status, row.run_deadline_at = "running", utcnow() - timedelta(minutes=11)
        row = db.get(ExtendPlusJob, spent)
        row.status, row.finished_at, row.started_at = "failed", utcnow(), utcnow()
        row.provider_cost_microusd = 6_000_000
        db.commit()
    gauges = metrics.extend_plus_gauges()
    assert gauges["oldest_queued_s"] >= 45 * 60
    assert (gauges["failures_hour"], gauges["holds_past_deadline"], gauges["spend_usd_today"]) == (1, 1, 6.0)
    snap = {"requests": {"count": 0}, "events": {}, "jobs": {"active": 0, "capacity": 6}, "db_pool": {},
            "extend_plus": gauges}
    alerts = metrics.evaluate_alerts(snap)
    assert {"extend_plus_queue_age", "extend_plus_stuck_holds", "extend_plus_spend"} <= set(alerts)
    assert "extend_plus_failures" not in alerts  # 1 failure, under SX_ALERT_FAILURES (3)
    under = {**gauges, "spend_usd_today": 2.0}
    assert "extend_plus_spend" not in metrics.evaluate_alerts({**snap, "extend_plus": under})
    # Dispatch pauses while one more run no longer fits, before the booked spend reaches the ceiling.
    assert "extend_plus_spend" in metrics.evaluate_alerts({**snap, "extend_plus": {**under, "paused": "daily_spend"}})
    snap["extend_plus"] = {**gauges, "failures_hour": 3}
    assert "extend_plus_failures" in metrics.evaluate_alerts(snap)


def _fail_first_call(monkeypatch, owner, name, error):
    original = getattr(owner, name)
    calls = {"n": 0}

    def wrapper(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            raise error
        return original(*args, **kwargs)

    monkeypatch.setattr(owner, name, wrapper)
    return calls


def test_released_hold_is_never_revived(env, monkeypatch):
    """NO_CAPACITY releases the hold, then the cleanup fails: the job must not run again for free."""
    job_id = _make_job(env)
    FakeBackend.script[job_id] = "stuck_queued"
    _tick(env, env.now)
    _fail_first_call(monkeypatch, media_store, "delete_prefix", RuntimeError("R2 503"))
    now = env.now + timedelta(minutes=31)
    # The hold is released but the cleanup failed. The same tick's poll then sees the remote
    # job CANCELLED, which is retried when nothing stops it.
    _tick(env, now)
    assert _money(env, job_id).stage == "failed"
    FakeBackend.script.pop(job_id)  # capacity is back
    job, _ = _run(env, job_id, start=now + timedelta(seconds=16))
    assert job.status == "failed" and job.attempts == 1
    assert len(env.fake._jobs) == 1  # no second attempt
    _assert_released(env, job_id)
    assert _render(env, job_id).status == "failed"


def test_success_after_release_finishes_released(env):
    job_id = _make_job(env)
    job, now = _run(env, job_id, until=lambda job: job.status == "running")
    with env.Session() as db:
        billing.fail_stage(db, job_id, "extend_plus", definitive=True)
        row = db.get(ExtendPlusJob, job_id)
        row.status, row.heartbeat_at = "finalizing", now
        db.commit()
    _tick(env, now)
    assert _job(env, job_id).status == "failed"
    assert env.s3.keys("public", output._r2_prefix(job_id)) == []
    _assert_released(env, job_id)


def test_cost_recorded_once_per_attempt(env, monkeypatch):
    monkeypatch.setenv("SX_EXTEND_PLUS_GPU_USD_PER_H", "3.6")
    original_status = env.fake.status

    def status(remote_id):
        result = original_status(remote_id)
        if result.output:
            result.output["timings"]["total"] = 100.0
        return result

    monkeypatch.setattr(env.fake, "status", status)
    calls = _fail_first_call(monkeypatch, validate, "check_outputs", media_store.MediaStoreError("Could not check"))
    job_id = _make_job(env)
    job, _ = _run(env, job_id)
    assert job.status == "complete" and calls["n"] == 2  # polled again after the error
    assert (job.gpu_seconds, job.provider_cost_microusd) == (130.0, 130_000)


def test_main_refuses_without_backend(env, monkeypatch, caplog):
    started = []
    monkeypatch.setattr(dispatcher, "release_leases_at_start", lambda: started.append(True))
    monkeypatch.setattr(dispatcher, "_init_sentry", lambda: None)
    monkeypatch.setattr(dispatcher.signal, "signal", lambda *args: None)
    stop = threading.Event()
    stop.set()
    monkeypatch.setattr(dispatcher, "_stop", stop)
    for value in (None, "", "  "):
        if value is None:
            monkeypatch.delenv("SX_EXTEND_PLUS_BACKEND", raising=False)
        else:
            monkeypatch.setenv("SX_EXTEND_PLUS_BACKEND", value)
        with pytest.raises(SystemExit) as exit_info:
            dispatcher.main()
        assert exit_info.value.code == 1
    assert started == [] and "SX_EXTEND_PLUS_BACKEND" in caplog.text
    monkeypatch.setenv("SX_EXTEND_PLUS_BACKEND", "fake")  # fake only when named
    dispatcher.main()
    assert started == [True]


def test_upload_failing_forever_expires(env, monkeypatch):
    """A source upload that never works: the job expires and the hold is released, never stuck in preparing."""
    def broken(*args, **kwargs):
        raise media_store.MediaStoreError("R2 down")

    monkeypatch.setattr(media_store, "upload_to", broken)
    job_id = _make_job(env)
    now = env.now
    while now < env.now + timedelta(minutes=75):
        _tick(env, now)
        if _job(env, job_id).status in jobs.TERMINAL:
            break
        now += timedelta(seconds=30)
    job = _job(env, job_id)
    assert job.status == "failed" and job.error_code == "EXPIRED"
    assert env.fake._jobs == {}
    _assert_released(env, job_id)


def test_cancelled_queued_job_is_never_dispatched(env, monkeypatch):
    """A cancel whose cleanup fails leaves the row queued: the same tick's dispatch must not start it."""
    job_id = _make_job(env)
    with env.Session() as db:
        db.get(ExtendPlusJob, job_id).cancel_requested = True
        db.commit()
    _fail_first_call(monkeypatch, media_store, "delete_prefix", RuntimeError("R2 503"))
    _tick(env, env.now)
    assert env.fake._jobs == {}
    _tick(env, env.now + timedelta(seconds=16))
    assert _job(env, job_id).status == "cancelled"
    assert env.fake._jobs == {}
    _assert_released(env, job_id)


def test_release_after_public_copy_removes_the_result(env, monkeypatch):
    """The files and job.json are public, then the capture fails for good: the refund takes the result away."""
    def broken(db, job_id, stage_name):
        raise RuntimeError("db hiccup")

    monkeypatch.setattr(billing, "capture_stage", broken)
    job_id = _make_job(env)
    job, now = _run(env, job_id, until=lambda job: job.status == "finalizing")
    prefix = output._r2_prefix(job_id)
    assert prefix + "job.json" in env.s3.keys("public", prefix)
    _tick(env, now + timedelta(minutes=11))
    job = _job(env, job_id)
    assert job.status == "failed" and job.error_code == "FINALIZE_FAILED"
    _assert_released(env, job_id)
    assert env.s3.keys("public", prefix) == []
    assert output.restore(job_id) is None  # the download and publish routes find nothing


def test_validation_accepts_one_step_fewer_frames(env, monkeypatch):
    """The worker renders the trimmed source's frames, which may land one 8-frame step under frames_for."""
    monkeypatch.setattr(validate, "_probe", REAL_PROBE)
    prefix = "extend-plus/abc/a1/"
    _put_fixtures(env, prefix)  # 17 frames
    assert validate.check_outputs("gpu", prefix, frames=FRAMES + 8, source_has_audio=False) == (True, None)
    ok, reason = validate.check_outputs("gpu", prefix, frames=FRAMES + 16, source_has_audio=False)
    assert not ok and "duration" in reason


def test_source_with_audio_completes(env, monkeypatch):
    """The fake backend muxes the source's audio, so a clip with sound passes the real validation."""
    import subprocess

    monkeypatch.setattr(validate, "_probe", REAL_PROBE)
    job_id = _make_job(env)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=30:duration=1.5",
                    "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5", "-c:v", "libx264", "-preset", "ultrafast",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", f"output/extend_plus/{job_id}/source.mp4"],
                   check=True, capture_output=True)
    job, _ = _run(env, job_id)
    assert job.status == "complete" and job.attempts == 1
    assert job.params["source_has_audio"] is True


def test_sentry_scrubs_presigned_urls_from_subprocess_records(env):
    """Sentry's stdlib integration names a subprocess crumb and span after its argv: ffprobe's presigned URL."""
    url = media_store.presign_get("gpu", "extend-plus/abc/a1/master.mp4", 600)
    command = " ".join(["ffprobe", "-v", "error", "-of", "json", url])
    crumb = dispatcher._scrub_breadcrumb(
        {"type": "subprocess", "category": "subprocess", "message": command, "data": {}}, {})
    assert "X-Amz-" not in crumb["message"] and "extend-plus/abc/a1/master.mp4" in crumb["message"]
    event = dispatcher._scrub_event({"spans": [{"op": "subprocess", "description": command, "data": {}},
                                               {"op": "http.client", "description": "GET " + url,
                                                "data": {"http.query": "X-Amz-Signature=secret"}}]}, {})
    assert "X-Amz-" not in repr(event)


def test_one_dispatch_per_tick(env):
    first = _make_job(env, at=env.now - timedelta(seconds=2))
    second = _make_job(env, at=env.now - timedelta(seconds=1))
    _tick(env, env.now)
    assert list(env.fake._jobs) and len(env.fake._jobs) == 1
    assert _job(env, first).status != "queued"
    assert _job(env, second).status == "queued"
    _tick(env, env.now + timedelta(seconds=5))
    assert len(env.fake._jobs) == 2
    assert _job(env, second).status != "queued"


def _main_ready(monkeypatch, env):
    monkeypatch.setattr(dispatcher, "_init_sentry", lambda: None)
    monkeypatch.setattr(dispatcher.signal, "signal", lambda *args: None)
    monkeypatch.setattr(dispatcher, "get_backend", lambda name=None: env.fake)
    monkeypatch.setenv("SX_EXTEND_PLUS_BACKEND", "fake")
    monkeypatch.setattr(database, "engine", env.Session.kw["bind"])
    monkeypatch.setattr(dispatcher, "_stop", threading.Event())


def test_singleton_on_sqlite_is_a_plain_connection(env, monkeypatch):
    monkeypatch.setattr(database, "engine", env.Session.kw["bind"])
    conn = dispatcher._singleton()
    assert dispatcher._still_held(conn) is True
    conn.close()
    assert dispatcher._still_held(conn) is False


def test_main_exits_when_the_lock_connection_dies(env, monkeypatch):
    _main_ready(monkeypatch, env)
    ticks = []
    monkeypatch.setattr(dispatcher, "release_leases_at_start", lambda: None)
    monkeypatch.setattr(dispatcher, "tick", lambda now: (ticks.append(now), dispatcher._stop.set()))  # never loops on
    monkeypatch.setattr(dispatcher, "_still_held", lambda conn: False)
    with pytest.raises(SystemExit) as exit_info:
        dispatcher.main()
    assert exit_info.value.code == 1 and ticks == []


def test_main_without_the_lock_touches_no_lease(env, monkeypatch):
    _main_ready(monkeypatch, env)
    started = []
    monkeypatch.setattr(dispatcher, "release_leases_at_start", lambda: started.append(True))
    monkeypatch.setattr(dispatcher, "_singleton", lambda: None)  # a stop came while another held it
    dispatcher.main()
    assert started == []


def test_singleton_on_postgres_waits_for_the_lock(monkeypatch):
    class Conn:
        def __init__(self, got):
            self.got, self.sql, self.closed = got, [], False

        def execute(self, sql, params):
            self.sql.append((str(sql), params))
            return SimpleNamespace(scalar=lambda: self.got)

        def commit(self):
            pass

        def close(self):
            self.closed = True

    conns = [Conn(False), Conn(True)]
    engine = SimpleNamespace(dialect=SimpleNamespace(name="postgresql"), connect=lambda: conns.pop(0))
    monkeypatch.setattr(database, "engine", engine)
    monkeypatch.setattr(dispatcher, "_stop", SimpleNamespace(is_set=lambda: False, wait=lambda s: None))
    refused, held = conns
    assert dispatcher._singleton() is held
    assert refused.closed and not held.closed
    assert held.sql == [("SELECT pg_try_advisory_lock(:key)", {"key": dispatcher.SINGLETON_LOCK})]
    monkeypatch.setattr(dispatcher, "_stop", SimpleNamespace(is_set=lambda: True))
    assert dispatcher._singleton() is None
