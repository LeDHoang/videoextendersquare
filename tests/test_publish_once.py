"""A staged upload or a finished job makes one post, however often its publish request is sent.

SQLite by default; set SX_TEST_POSTGRES_URL (a throwaway database whose tables
are dropped and recreated per test) to run the same checks on PostgreSQL.
"""

from __future__ import annotations

import os
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier

from argon2 import PasswordHasher
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from test_media_store import register
from server.jobs import JobStatus, job_manager
from server.routers import image as image_router
from server.routers import social, uploads
from server.routers import video as video_router
from server.social import auth
from server.social.database import Base, get_db
from server.social.models import Post, User

POSTGRES_URL = os.environ.get("SX_TEST_POSTGRES_URL", "")


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret")
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setattr(uploads, "OUTPUT_DIR", Path("output"))
    monkeypatch.setattr(uploads, "UPLOAD_DIR", Path("output") / "uploads")
    if POSTGRES_URL:
        engine = create_engine(POSTGRES_URL)
        Base.metadata.drop_all(engine)
    else:
        engine = create_engine("sqlite:///" + str(tmp_path / "once.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    application = FastAPI()
    application.include_router(social.router)
    application.include_router(uploads.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    with TestClient(application) as test_client:
        test_client.Session = Session
        yield test_client
    image_router.STAGED_UPLOADS.clear()
    video_router.STAGED_UPLOADS.clear()
    if POSTGRES_URL:
        Base.metadata.drop_all(engine)
    engine.dispose()


def _user(client, name):
    return register(client, name)


def _stage(tmp_path, user, stage_id, kind="image"):
    source = tmp_path / f"{stage_id}.{'png' if kind == 'image' else 'mp4'}"
    if kind == "image":
        Image.new("RGB", (64, 64), (1, 2, 3)).save(source)
    else:
        source.write_bytes(b"\x00" * 4096)
    router = image_router if kind == "image" else video_router
    router.STAGED_UPLOADS[stage_id] = (str(source), time.time(), f"user:{user['id']}")
    return {"kind": kind, "title": "Once", "stage_id": stage_id}


def _publish(client, body):
    return client.post("/api/uploads/publish", json=body, headers={"x-csrf-token": client.cookies.get("echo_csrf")})


@pytest.mark.parametrize("kind", ["image", "video"])
def test_the_same_stage_again_answers_with_its_post(client, tmp_path, kind):
    user = _user(client, "retry")
    body = _stage(tmp_path, user, "once-retry", kind)
    first = _publish(client, body)
    assert first.status_code == 200, first.text
    # A restarted server has forgotten the stage; the post is still found.
    image_router.STAGED_UPLOADS.clear()
    video_router.STAGED_UPLOADS.clear()
    again = _publish(client, body)
    assert again.status_code == 200, again.text
    assert again.json() == first.json()
    with client.Session() as db:
        assert db.query(Post).count() == 1
        assert db.get(User, user["id"]).post_count == (1 if kind == "image" else 0)


def test_a_repeat_costs_no_publish(client, tmp_path, monkeypatch):
    monkeypatch.setattr(uploads.trust, "limit", lambda *_args: 1)
    body = _stage(tmp_path, _user(client, "thrifty"), "once-quota")
    assert [_publish(client, body).status_code for _ in range(3)] == [200, 200, 200]


def test_a_file_that_expired_costs_no_publish(client, tmp_path, monkeypatch):
    monkeypatch.setattr(uploads.trust, "limit", lambda *_args: 1)
    body = _stage(tmp_path, _user(client, "late"), "once-late")
    assert _publish(client, {**body, "stage_id": "long-gone"}).status_code == 400
    assert _publish(client, body).status_code == 200


@pytest.mark.parametrize("one_process", [True, False])
def test_two_requests_at_once_make_one_post(client, tmp_path, monkeypatch, one_process):
    """Behind the lock, and with the database alone keeping them apart."""
    user = _user(client, "twice")
    body = _stage(tmp_path, user, "once-race")
    if not one_process:
        together = Barrier(2)

        class NoLock:
            def __enter__(self):
                pass

            def __exit__(self, *_args):
                pass

        class Locks(dict):
            def setdefault(self, _key, _default):
                return NoLock()

        real = uploads._publish_once

        def publish_once(*args):
            together.wait(10)
            return real(*args)

        monkeypatch.setattr(uploads, "_publishing", Locks())
        monkeypatch.setattr(uploads, "_publish_once", publish_once)
    with ThreadPoolExecutor(2) as pool:
        first, second = pool.map(lambda _: _publish(client, body), range(2))
    assert (first.status_code, second.status_code) == (200, 200), (first.text, second.text)
    assert first.json()["post_id"] == second.json()["post_id"]
    with client.Session() as db:
        post = db.query(Post).one()
        assert db.get(User, user["id"]).post_count == 1
    # The one that lost took its files with it.
    assert [path.name for path in (tmp_path / "output/uploads").glob("*.png")] == [Path(post.media_path).name]


def test_a_deleted_or_failed_post_leaves_the_stage_free(client, tmp_path):
    body = _stage(tmp_path, _user(client, "again"), "once-deleted")
    first = _publish(client, body).json()["post_id"]
    client.delete(f"/api/posts/{first}", headers={"x-csrf-token": client.cookies.get("echo_csrf")})
    second = _publish(client, body).json()["post_id"]
    assert second != first
    assert _publish(client, body).json()["post_id"] == second
    with client.Session() as db:
        db.get(Post, second).status = "failed"
        db.commit()
    assert _publish(client, body).json()["post_id"] not in (first, second)


def test_a_stage_id_leads_only_to_the_persons_own_post(client, tmp_path):
    body = _stage(tmp_path, _user(client, "mine"), "once-foreign")
    assert _publish(client, body).status_code == 200
    client.cookies.clear()
    _user(client, "other")
    assert _publish(client, body).status_code == 403


def test_the_same_job_again_answers_with_its_post(client, tmp_path):
    user = _user(client, "maker")
    result = tmp_path / "made.png"
    Image.new("RGB", (64, 64), (1, 2, 3)).save(result)
    job_id = job_manager.create_job("image", owner_id=user["id"])
    record = job_manager.get_job(job_id)
    record.status, record.result = JobStatus.COMPLETE, {"path": str(result)}
    body = {"kind": "image", "title": "Once", "job_id": job_id}
    try:
        first = _publish(client, body)
        assert first.status_code == 200, first.text
        assert _publish(client, body).json() == first.json()
        with client.Session() as db:
            assert db.query(Post).count() == 1
    finally:
        job_manager.discard_job(job_id)
