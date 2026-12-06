import subprocess
from datetime import datetime, timezone
from pathlib import Path

import pytest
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
