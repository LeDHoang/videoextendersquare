import json
import subprocess
import uuid
from datetime import datetime, timezone
from pathlib import Path

import pytest
import sentry_sdk
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from server import copy_queue, media_store, media_worker
from server.social.database import Base
from server.social.models import Post, User

NOW = datetime(2026, 12, 6, 12, 0, tzinfo=timezone.utc)
COPIES = ("clip-2k.mp4", "clip-mono.mp4", "clip-explore.mp4", "clip-poster.jpg")


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    uploads = tmp_path / "output" / "uploads"
    uploads.mkdir(parents=True)
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:d=2", "-pix_fmt", "yuv420p",
         str(uploads / "clip.mp4")],
        check=True,
    )
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)
    monkeypatch.setattr(media_worker, "SessionLocal", Session)
    monkeypatch.setattr(media_store, "enabled", lambda: False)
    with Session() as db:
        db.add(User(id="u1", username="u1", username_norm="u1"))
        db.add(Post(id="p1", owner_id="u1", media_path="uploads/clip.mp4", media_type="video",
                    status="processing", copies_state="pending", duration_ms=2000, width=640, height=360))
        db.commit()
    return Session, uploads


def _post(Session) -> Post:
    with Session() as db:
        post = db.get(Post, "p1")
        db.expunge(post)
        return post


def _no_parts(uploads: Path) -> bool:
    return not [p for p in uploads.iterdir() if p.name.endswith(".part")]


def test_run_once_writes_four_copies_and_publishes(env):
    Session, uploads = env
    assert media_worker.run_once(NOW) == "p1"
    for name in COPIES:
        assert (uploads / name).stat().st_size > 0
    post = _post(Session)
    assert (post.status, post.copies_state) == ("published", "ready")
    assert {f"uploads/{name}" for name in COPIES} <= set(post.media_files)
    assert _no_parts(uploads)
    assert media_worker.run_once(NOW) is None


def test_failed_ffmpeg_releases_and_leaves_no_part_files(env, monkeypatch):
    Session, uploads = env
    def failing(source, parts):
        Path(parts["headset"]).write_bytes(b"half")
        return ["false"]
    monkeypatch.setattr(media_worker, "copies_command", failing)
    assert media_worker.run_once(NOW) == "p1"
    post = _post(Session)
    assert (post.status, post.copies_state, post.copies_claimed_at, post.copies_attempts) == ("processing", "pending", None, 1)
    assert _no_parts(uploads)
    assert not (uploads / "clip-2k.mp4").exists()


def test_three_failures_fail_the_post(env, monkeypatch):
    Session, _ = env
    monkeypatch.setattr(media_worker, "copies_command", lambda source, parts: ["false"])
    for _ in range(copy_queue.MAX_ATTEMPTS):
        media_worker.run_once(NOW)
    post = _post(Session)
    assert (post.status, post.copies_state) == ("failed", "failed")


def test_deleted_during_job_is_not_recorded(env, monkeypatch):
    Session, uploads = env
    real = media_worker.copies_command
    def delete_then_run(source, parts):
        with Session() as db:
            db.get(Post, "p1").deleted_at = NOW
            db.commit()
        return real(source, parts)
    monkeypatch.setattr(media_worker, "copies_command", delete_then_run)
    media_worker.run_once(NOW)
    post = _post(Session)
    assert not post.media_files
    assert post.status == "processing"
    for name in COPIES:
        assert not (uploads / name).exists()
    assert _no_parts(uploads)


def test_view_edit_during_job_discards_its_copies_and_builds_again(env, monkeypatch):
    Session, uploads = env
    real = media_worker.copies_command
    def edit_then_run(source, parts):
        with Session() as db:
            post = db.get(Post, "p1")
            post.stereo_layout, post.copies_attempts, post.copies_claimed_at = "sbs", 0, None
            db.commit()
        return real(source, parts)
    monkeypatch.setattr(media_worker, "copies_command", edit_then_run)
    media_worker.run_once(NOW)
    post = _post(Session)
    assert (post.status, post.copies_state, post.copies_attempts, post.copies_claimed_at) == ("processing", "pending", 0, None)
    assert not post.media_files
    for name in COPIES:
        assert not (uploads / name).exists()
    assert _no_parts(uploads)
    monkeypatch.setattr(media_worker, "copies_command", real)
    assert media_worker.run_once(NOW) == "p1"
    assert _post(Session).copies_state == "ready"


def test_r2_only_master_is_fetched(env, monkeypatch):
    Session, uploads = env
    master = uploads / "clip.mp4"
    kept = master.read_bytes()
    master.unlink()
    asked = []
    def fetch(path):
        asked.append(Path(path).name)
        Path(path).write_bytes(kept)
        return True
    monkeypatch.setattr(media_store, "fetch_local", fetch)
    assert media_worker.run_once(NOW) == "p1"
    assert asked == ["clip.mp4"]
    assert _post(Session).copies_state == "ready"


def test_missing_master_counts_an_attempt(env, monkeypatch):
    Session, uploads = env
    (uploads / "clip.mp4").unlink()
    monkeypatch.setattr(media_store, "fetch_local", lambda path: False)
    media_worker.run_once(NOW)
    post = _post(Session)
    assert (post.copies_state, post.copies_attempts, post.copies_claimed_at) == ("pending", 1, None)


def test_stop_during_job_does_not_count_the_attempt(env, monkeypatch):
    Session, uploads = env
    def stop_then_sleep(source, parts):
        media_worker.request_stop()
        return ["sleep", "30"]
    monkeypatch.setattr(media_worker, "copies_command", stop_then_sleep)
    try:
        media_worker.run_once(NOW)
    finally:
        media_worker._stop.clear()
    post = _post(Session)
    assert (post.copies_state, post.copies_attempts, post.copies_claimed_at) == ("pending", 0, None)


def test_mvhevc_views_are_stacked_only_when_posted_sbs(env, monkeypatch):
    Session, uploads = env
    monkeypatch.setattr(media_worker.mvhevc, "spatial_probe", lambda path: {"streams": []})
    seen = []
    monkeypatch.setattr(media_worker, "copies_command", lambda source, parts: seen.append(source) or ["false"])
    media_worker.run_once(NOW)
    with Session() as db:
        post = db.get(Post, "p1")
        post.stereo_layout, post.copies_claimed_at = "sbs", None
        db.commit()
    media_worker.run_once(NOW)
    assert [(s.mvhevc, s.layout, s.width) for s in seen] == [(False, "mono", 640), (True, "sbs", 1280)]


def test_stale_claims_released_at_start(env):
    Session, _ = env
    with Session() as db:
        copy_queue.claim_next(db, NOW)
        db.commit()
    media_worker.release_claims_at_start()
    assert _post(Session).copies_claimed_at is None


def test_seed_post_copies_reach_r2(env, monkeypatch):
    # A seed post outside uploads/: R2 holds its master at its own key, so
    # the copies the feed links to must reach R2 too.
    Session, uploads = env
    seed = uploads.parent / "pairs"
    seed.mkdir()
    (uploads / "clip.mp4").rename(seed / "clip.mp4")
    with Session() as db:
        db.get(Post, "p1").media_path = "pairs/clip.mp4"
        db.commit()
    stored = []
    monkeypatch.setattr(media_store, "enabled", lambda: True)
    monkeypatch.setattr(media_store, "_upload", lambda local, rel: stored.append(rel))
    monkeypatch.setattr(media_store, "drop_local", lambda paths: 0)
    assert media_worker.run_once(NOW) == "p1"
    assert sorted(stored) == sorted(f"pairs/{name}" for name in COPIES)
    assert _post(Session).copies_state == "ready"


def _copies_for_master_at(env, monkeypatch, media_path: str) -> list[str]:
    # Moves the master to output/<media_path>, runs the worker with R2 on,
    # and returns the keys it stored.
    Session, uploads = env
    target = uploads.parent / media_path
    target.parent.mkdir(parents=True, exist_ok=True)
    (uploads / "clip.mp4").rename(target)
    with Session() as db:
        db.get(Post, "p1").media_path = media_path
        db.commit()
    stored = []
    monkeypatch.setattr(media_store, "enabled", lambda: True)
    monkeypatch.setattr(media_store, "_upload", lambda local, rel: stored.append(rel))
    monkeypatch.setattr(media_store, "drop_local", lambda paths: 0)
    assert media_worker.run_once(NOW) == "p1"
    return stored


def test_root_level_post_gets_copies(env, monkeypatch):
    # Old seed posts sit at the top of output/ with no folder.
    Session, _ = env
    stored = _copies_for_master_at(env, monkeypatch, "clip.mp4")
    assert sorted(stored) == sorted(COPIES)
    post = _post(Session)
    assert post.copies_state == "ready"
    assert set(COPIES) <= set(post.media_files)


def test_folder_with_spaces_gets_copies(env, monkeypatch):
    Session, _ = env
    prefix = "FAL Playground test 4K/"
    stored = _copies_for_master_at(env, monkeypatch, f"{prefix}clip.mp4")
    assert sorted(stored) == sorted(f"{prefix}{name}" for name in COPIES)
    post = _post(Session)
    assert post.copies_state == "ready"
    assert {f"{prefix}{name}" for name in COPIES} <= set(post.media_files)


@pytest.mark.parametrize("prefix", ["", "FAL Playground test 4K/"])
def test_master_only_in_r2_is_fetched_by_its_key(env, monkeypatch, tmp_path, prefix):
    # Prod drops local originals that R2 holds: the worker downloads the
    # master by its output-relative key, root-level and spaced folders too.
    Session, uploads = env
    bucket = tmp_path / "bucket"
    (bucket / prefix).mkdir(parents=True, exist_ok=True)
    (uploads / "clip.mp4").rename(bucket / prefix / "clip.mp4")
    with Session() as db:
        db.get(Post, "p1").media_path = f"{prefix}clip.mp4"
        db.commit()
    fetched, stored = [], []

    def download(path, rel):
        fetched.append(rel)
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_bytes((bucket / rel).read_bytes())

    monkeypatch.setattr(media_store, "enabled", lambda: True)
    monkeypatch.setattr(media_store, "_download", download)
    monkeypatch.setattr(media_store, "_upload", lambda local, rel: stored.append(rel))
    monkeypatch.setattr(media_store, "drop_local", lambda paths: 0)
    assert media_worker.run_once(NOW) == "p1"
    assert fetched == [f"{prefix}clip.mp4"]
    assert sorted(stored) == sorted(f"{prefix}{name}" for name in COPIES)
    post = _post(Session)
    assert (post.status, post.copies_state) == ("published", "ready")
    assert {f"{prefix}{name}" for name in COPIES} <= set(post.media_files)


def test_master_missing_everywhere_is_not_marked_ready(env, monkeypatch):
    Session, uploads = env
    (uploads / "clip.mp4").unlink()

    def download(path, rel):
        raise FileNotFoundError(rel)

    monkeypatch.setattr(media_store, "enabled", lambda: True)
    monkeypatch.setattr(media_store, "_download", download)
    assert media_worker.run_once(NOW) == "p1"
    assert _post(Session).copies_state != "ready"


def test_uploads_run_with_no_open_session(env, monkeypatch):
    # The post's row lock must not be held across the R2 uploads.
    Session, _ = env
    open_sessions = []

    class Counted:
        def __init__(self):
            self.db = Session()

        def __enter__(self):
            open_sessions.append(self)
            return self.db.__enter__()

        def __exit__(self, *exc):
            open_sessions.remove(self)
            return self.db.__exit__(*exc)

    monkeypatch.setattr(media_worker, "SessionLocal", Counted)
    seen = []
    monkeypatch.setattr(media_store, "enabled", lambda: True)
    monkeypatch.setattr(media_store, "_upload", lambda local, rel: seen.append(len(open_sessions)))
    monkeypatch.setattr(media_store, "drop_local", lambda paths: 0)
    assert media_worker.run_once(NOW) == "p1"
    assert seen and set(seen) == {0}
    assert _post(Session).copies_state == "ready"


def test_deleted_during_upload_removes_stored_copies(env, monkeypatch):
    Session, uploads = env
    stored, removed = [], []

    def upload(local, rel):
        stored.append(rel)
        with Session() as db:
            db.get(Post, "p1").deleted_at = NOW
            db.commit()

    monkeypatch.setattr(media_store, "enabled", lambda: True)
    monkeypatch.setattr(media_store, "_upload", upload)
    monkeypatch.setattr(media_store, "delete", lambda rels, **kw: removed.extend(rels) or len(rels))
    media_worker.run_once(NOW)
    assert sorted(removed) == sorted(f"uploads/{name}" for name in COPIES)
    assert not _post(Session).media_files
    for name in COPIES:
        assert not (uploads / name).exists()


def test_chatty_ffmpeg_does_not_stall(monkeypatch):
    # A damaged file makes ffmpeg write far more than a pipe buffer holds.
    import sys
    monkeypatch.setattr(media_worker, "JOB_TIMEOUT_S", 5)
    cmd = [sys.executable, "-c", "import sys; sys.stderr.write('x' * 400000)"]
    assert media_worker._run(cmd, timeout=5) == "ok"


def test_job_timeout_grows_with_duration():
    assert media_worker._timeout(10) == media_worker.JOB_TIMEOUT_S
    assert media_worker._timeout(3600) == 3600 * media_worker.TIMEOUT_PER_SECOND
    assert media_worker._timeout(None) == media_worker.JOB_TIMEOUT_S


@pytest.fixture
def sentry(monkeypatch):
    """What the worker would send to Sentry, as (item type, payload); nothing leaves the process."""
    sent = []

    class Capture(sentry_sdk.transport.Transport):
        def capture_envelope(self, envelope):
            sent.extend((item.type, item.payload.json) for item in envelope.items)

        def flush(self, *args, **kwargs):
            pass

    monkeypatch.setenv("SENTRY_DSN", "https://key@o1.ingest.sentry.io/1")
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "sit")
    monkeypatch.setenv("GIT_SHA", "abc123")
    with sentry_sdk.isolation_scope():
        media_worker._init_sentry()
        client = sentry_sdk.get_client()
        client.transport = Capture(client.options)
        yield sent
        monkeypatch.delenv("SENTRY_DSN")
        sentry_sdk.init()


def _sent(sentry, kind: str) -> list:
    sentry_sdk.flush()
    return [payload for item_type, payload in sentry if item_type == kind]


def _presigned() -> tuple[str, str]:
    """(url, signature). Built at runtime: an event's source-context lines quote this file."""
    signature = uuid.uuid4().hex * 2
    return (f"https://acc.r2.cloudflarestorage.com/gpu/master.mp4?X-Amz-Credential=k%2Fauto&X-Amz-Expires=600"
            f"&X-Amz-Signature={signature}"), signature


def _run_main(monkeypatch, run_once, once: bool = True) -> None:
    """main() for one pass of its loop, or until *run_once* itself asks to stop (once=False)."""
    def one_pass():
        if once:
            media_worker.request_stop()
        return run_once()

    monkeypatch.setattr(media_worker, "_init_sentry", lambda: None)  # the fixture's client stays
    monkeypatch.setattr(media_worker.signal, "signal", lambda *args: None)
    monkeypatch.setattr(media_worker, "run_once", one_pass)
    try:
        media_worker.main()
    finally:
        media_worker._stop.clear()


def test_an_error_log_is_one_sentry_event(sentry):
    assert media_worker._run(["/no/such/ffmpeg"]) == "failed"
    (event,) = _sent(sentry, "event")
    assert event["logger"] == "sx.media_worker"
    assert event["logentry"]["formatted"].startswith("Could not start ffmpeg: ")
    assert (event["environment"], event["release"]) == ("sit", "abc123")


def test_an_unexpected_exception_is_one_sentry_event_without_secrets(env, sentry, monkeypatch):
    url, signature = _presigned()
    local = uuid.uuid4().hex

    def run_once():
        frame_local = local  # noqa: F841
        try:
            raise subprocess.CalledProcessError(1, ["ffprobe", url])
        except subprocess.CalledProcessError as ex:
            raise ValueError(f"Could not read video metadata from {url}: {ex}") from ex

    _run_main(monkeypatch, run_once)
    (event,) = _sent(sentry, "event")
    assert event["logentry"]["message"] == "Media worker loop error"
    texts = [error["value"] for error in event["exception"]["values"]]
    assert len(texts) == 2 and all("/gpu/master.mp4?<redacted>" in text for text in texts)
    blob = json.dumps(sentry)
    assert signature not in blob and "k%2Fauto" not in blob
    assert local not in blob


def test_an_outage_is_one_sentry_event_until_the_worker_recovers(env, sentry, monkeypatch):
    # The loop retries every few seconds: an event per try would use up the shared error quota.
    passes = iter(["down", "down", "down", "up", "down"])

    def run_once():
        state = next(passes, None)
        if state is None:
            media_worker.request_stop()
        elif state == "down":
            raise RuntimeError("the database is down")

    monkeypatch.setattr(media_worker, "IDLE_SLEEP_S", 0)
    _run_main(monkeypatch, run_once, once=False)
    assert [event["logentry"]["message"] for event in _sent(sentry, "event")] == ["Media worker loop error"] * 2


def test_a_post_that_fails_for_good_is_one_sentry_event(env, sentry, monkeypatch):
    # ffmpeg's own failures are warnings: without this a dead post opens no issue.
    monkeypatch.setattr(media_worker, "copies_command", lambda source, parts: ["false"])
    for _ in range(copy_queue.MAX_ATTEMPTS - 1):
        media_worker.run_once(NOW)
    assert _sent(sentry, "event") == []
    media_worker.run_once(NOW)
    (event,) = _sent(sentry, "event")
    assert event["logentry"]["formatted"] == "Gave up on the copies of post p1 after 3 attempts"


def test_a_post_whose_worker_kept_dying_is_one_sentry_event(env, sentry):
    # Killed mid-job (out of memory), the worker never released the last attempt.
    Session, _ = env
    with Session() as db:
        db.get(Post, "p1").copies_attempts = copy_queue.MAX_ATTEMPTS
        db.commit()
    assert media_worker.run_once(NOW) is None
    (event,) = _sent(sentry, "event")
    assert event["logentry"]["formatted"] == "Gave up on the copies of post p1 after 3 attempts"


def test_ffmpeg_command_and_stderr_reach_sentry_without_the_signature(sentry):
    url, signature = _presigned()
    assert media_worker._run(["sh", "-c", 'echo "$0: Server returned 403" >&2; exit 1', url]) == "failed"
    # urllib3 words its errors with the path alone.
    media_worker.logger.error("Max retries exceeded with url: %s", url.partition(".com")[2])

    (event,) = _sent(sentry, "event")
    crumbs = {crumb["category"]: crumb["message"] for crumb in event["breadcrumbs"]["values"]}
    assert "/gpu/master.mp4?<redacted>" in crumbs["subprocess"]
    assert crumbs["sx.media_worker"].startswith("ffmpeg exit 1: https://")
    assert "/gpu/master.mp4?<redacted>" in crumbs["sx.media_worker"]
    assert "/gpu/master.mp4?<redacted>" in event["logentry"]["formatted"]
    logs = json.dumps(_sent(sentry, "log"))
    assert "ffmpeg exit 1: https://" in logs and "Max retries exceeded" in logs
    blob = json.dumps(sentry)
    assert signature not in blob and "k%2Fauto" not in blob


@pytest.mark.parametrize("kept", [30, 75, 120])  # inside the signature, its name, the query before it
def test_a_stderr_tail_cut_inside_a_url_drops_its_rest(sentry, caplog, kept):
    """The logged tail starts mid-URL: nothing marks the rest as a query string any more."""
    url, signature = _presigned()
    message = "Error opening input " + url + ": Server returned 403 ".ljust(400 - kept, "x")
    assert media_worker._run(["sh", "-c", 'printf %s "$0" >&2; exit 1', message]) == "failed"
    logs = json.dumps(_sent(sentry, "log"))
    assert "Server returned 403" in logs
    assert signature[-8:] not in logs and signature[-8:] not in caplog.text


def test_no_sentry_without_a_dsn(monkeypatch):
    monkeypatch.setenv("SENTRY_DSN", " ")
    monkeypatch.setattr(sentry_sdk, "init", lambda *args, **kwargs: pytest.fail("Sentry was set up"))
    media_worker._init_sentry()


def test_main_sets_up_sentry_before_its_first_query(monkeypatch):
    calls = []
    monkeypatch.setattr(media_worker, "_init_sentry", lambda: calls.append("sentry"))
    monkeypatch.setattr(media_worker, "release_claims_at_start", lambda: calls.append("query"))
    monkeypatch.setattr(media_worker.signal, "signal", lambda *args: None)
    media_worker.request_stop()
    try:
        media_worker.main()
    finally:
        media_worker._stop.clear()
    assert calls == ["sentry", "query"]
