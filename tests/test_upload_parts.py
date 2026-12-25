"""Uploads sent in parts: a slow connection sends a file a piece at a time, so no
one request runs long enough to be cut on the way (Cloudflare ends a request
body still arriving after about 125 s)."""

from __future__ import annotations

import os
import shutil
import subprocess
import time

from argon2 import PasswordHasher
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from verified_signup import register_verified
from server import quotas, stage_convert, upload_parts, upload_work
from server.routers import image, social, upload_parts as parts_router, uploads, video
from server.social import auth
from server.social.database import Base, get_db
from server.stage_labels import REFUSE_LENS_FILES


PASSWORD = "correct-horse-battery"


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret")
    monkeypatch.setattr("tempfile.tempdir", str(tmp_path))
    monkeypatch.setattr(image, "get_image_dimensions", lambda _path: (1000, 1000))
    engine = create_engine("sqlite:///" + str(tmp_path / "upload-parts.db"), connect_args={"check_same_thread": False})
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    Base.metadata.create_all(engine)
    application = FastAPI()
    for module in (social, image, video, parts_router, uploads):
        application.include_router(module.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    before = set(image.STAGED_UPLOADS)
    # User ids start again in each test's database: no earlier test's work may show.
    upload_work.WORK.clear()
    yield application
    upload_work.WORK.clear()
    for stage_id in set(image.STAGED_UPLOADS) - before:
        image.STAGED_UPLOADS.pop(stage_id, None)
    upload_parts.PENDING.clear()
    engine.dispose()


def signed_in(client, username):
    response = register_verified(client, json={
        "email": f"{username}@example.com", "username": username, "password": PASSWORD,
        "accept_terms": True, "display_name": username,
    })
    assert response.status_code == 200, response.text
    return client


def csrf(client):
    return {"x-csrf-token": client.cookies.get("echo_csrf")}


def start(client, name, size, kind="image"):
    return client.post("/api/uploads/parts", json={"name": name, "size": size, "kind": kind}, headers=csrf(client))


def put(client, upload_id, offset, body):
    return client.put(f"/api/uploads/parts/{upload_id}", params={"offset": offset}, content=body,
                      headers={**csrf(client), "content-type": "application/octet-stream"})


def send_all(client, name, body, kind="image", piece=4):
    upload_id = start(client, name, len(body), kind).json()["upload_id"]
    for offset in range(0, len(body), piece):
        response = put(client, upload_id, offset, body[offset:offset + piece])
        assert response.status_code == 200, response.text
        assert response.json() == {"received": min(offset + piece, len(body))}
    return upload_id


def tiny_mp4(path):
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=64x48:d=1:r=10", "-pix_fmt", "yuv420p", str(path)], check=True)
    return path.read_bytes()


def test_an_image_sent_in_parts_is_staged_as_one_file(app):
    body = b"0123456789abcdefghij-image-bytes"
    with TestClient(app) as client:
        signed_in(client, "parts_image")
        upload_id = send_all(client, "photo.png", body)
        response = client.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(client))
        assert response.status_code == 200, response.text
        meta = response.json()
        path = image.STAGED_UPLOADS[meta["stage_id"]][0]
        with open(path, "rb") as staged:
            assert staged.read() == body
        assert meta["filename"] == "photo.png"
        # Claimed: the parts are gone and the id cannot be used twice.
        assert upload_parts.PENDING == {}
        again = client.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(client))
        assert again.status_code == 404


def test_a_part_sent_again_replaces_itself_and_a_gap_is_refused(app):
    with TestClient(app) as client:
        signed_in(client, "parts_retry")
        upload_id = start(client, "photo.png", 8).json()["upload_id"]
        assert put(client, upload_id, 0, b"ab").json() == {"received": 2}
        # A piece cut on the way may have reached the server in part: the retry
        # starts again from its own offset.
        assert put(client, upload_id, 0, b"AB").json() == {"received": 2}
        gap = put(client, upload_id, 4, b"xx")
        assert gap.status_code == 409
        assert gap.json()["detail"]["received"] == 2
        assert put(client, upload_id, 2, b"CDEFGHIJ").status_code == 400  # past the declared size
        assert put(client, upload_id, 2, b"CDEFGH").json() == {"received": 8}
        assert client.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(client)).status_code == 200


def test_an_unfinished_upload_cannot_be_claimed(app):
    with TestClient(app) as client:
        signed_in(client, "parts_short")
        upload_id = start(client, "photo.png", 10).json()["upload_id"]
        put(client, upload_id, 0, b"12345")
        response = client.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(client))
        assert response.status_code == 409


def test_only_its_owner_can_send_to_or_claim_an_upload(app):
    with TestClient(app) as owner, TestClient(app) as other:
        signed_in(owner, "parts_owner")
        signed_in(other, "parts_other")
        upload_id = send_all(owner, "photo.png", b"abcdef")
        assert put(other, upload_id, 0, b"zz").status_code == 404
        assert other.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(other)).status_code == 404
        assert owner.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(owner)).status_code == 200


def test_parts_need_sign_in_and_csrf(app):
    with TestClient(app) as anonymous, TestClient(app) as client:
        assert anonymous.post("/api/uploads/parts", json={"name": "a.png", "size": 3, "kind": "image"}).status_code == 401
        signed_in(client, "parts_csrf")
        assert client.post("/api/uploads/parts", json={"name": "a.png", "size": 3, "kind": "image"}).status_code == 403
        upload_id = start(client, "a.png", 3).json()["upload_id"]
        assert client.put(f"/api/uploads/parts/{upload_id}", params={"offset": 0}, content=b"abc").status_code == 403


def test_start_checks_the_type_and_the_size_cap(app, monkeypatch):
    monkeypatch.setenv("SX_MAX_IMAGE_UPLOAD_MB", "1")
    with TestClient(app) as client:
        signed_in(client, "parts_caps")
        assert start(client, "notes.txt", 3).status_code == 400
        too_big = start(client, "photo.png", 1024 * 1024 + 1)
        assert too_big.status_code == 400
        assert "1MB" in too_big.json()["detail"]
        assert start(client, "clip.mp4", 3, kind="image").status_code == 400
        assert start(client, "photo.png", 0).status_code == 400


def test_one_file_counts_once_against_the_hourly_budget(app, monkeypatch):
    counted = []
    real = quotas.check_upload_rate
    monkeypatch.setattr(quotas, "check_upload_rate", lambda *args: (counted.append(1), real(*args))[1])
    with TestClient(app) as client:
        signed_in(client, "parts_budget")
        upload_id = send_all(client, "photo.png", b"x" * 40, piece=5)
        assert client.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(client)).status_code == 200
    assert counted == [1]


def test_bytes_still_arriving_count_toward_the_staging_ceiling(app, monkeypatch):
    monkeypatch.setenv("SX_STAGED_BYTES_MAX", "100")
    with TestClient(app) as client:
        signed_in(client, "parts_ceiling")
        assert start(client, "a.png", 60).status_code == 200
        full = start(client, "b.png", 60)
        assert full.status_code == 507
        assert full.json()["detail"]["code"] == "STORAGE_FULL"


def test_abandoned_uploads_are_swept(app, monkeypatch):
    with TestClient(app) as client:
        signed_in(client, "parts_sweep")
        upload_id = start(client, "photo.png", 10).json()["upload_id"]
        put(client, upload_id, 0, b"12345")
        path = upload_parts.PENDING[upload_id].path
        assert os.path.exists(path)
        now = time.time() + upload_parts.TTL_S + 1
        assert upload_parts.sweep(now) == 1
        assert not os.path.exists(path)
        assert put(client, upload_id, 5, b"67890").status_code == 404


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
def test_a_video_and_a_lens_pair_sent_in_parts(app, tmp_path, monkeypatch):
    body = tiny_mp4(tmp_path / "src.mp4")
    with TestClient(app) as client:
        signed_in(client, "parts_video")
        one = send_all(client, "clip.mp4", body, kind="video", piece=4096)
        response = client.post("/api/video/upload", data={"upload_id": one}, headers=csrf(client))
        assert response.status_code == 200, response.text
        assert (response.json()["width"], response.json()["filename"]) == (64, "clip.mp4")
        # A lens pair: the big lens in parts, the other one in the same request.
        first = send_all(client, "VID_1_00_1.insv", body, kind="video", piece=4096)
        response = client.post(
            "/api/video/upload", data={"upload_id": first}, files={"pair": ("VID_1_10_1.insv", body, "video/mp4")},
            headers=csrf(client),
        )
        assert response.status_code == 400
        assert response.json()["detail"] == REFUSE_LENS_FILES


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
def test_a_slow_video_replies_at_once_and_is_asked_for_after(app, tmp_path, monkeypatch):
    # Cloudflare drops a reply that takes over 100 s: work that outlasts the
    # wait goes on after the request has its answer.
    from server import upload_work

    body = tiny_mp4(tmp_path / "src.mp4")
    gate = __import__("threading").Event()
    real = stage_convert.needs_convert
    monkeypatch.setattr(upload_work, "INLINE_WAIT_S", 0.2)
    monkeypatch.setattr(stage_convert, "needs_convert", lambda path: (gate.wait(10), real(path))[1])
    with TestClient(app) as owner, TestClient(app) as other:
        signed_in(owner, "slow_video")
        signed_in(other, "slow_other")
        first = owner.post("/api/video/upload", files={"file": ("clip.mp4", body, "video/mp4")}, headers=csrf(owner))
        assert first.status_code == 202, first.text
        stage_id = first.json()["stage_id"]
        assert first.json() == {"stage_id": stage_id, "processing": True}
        assert owner.get(f"/api/video/upload/{stage_id}").status_code == 202
        assert other.get(f"/api/video/upload/{stage_id}").status_code == 404
        gate.set()
        for _ in range(100):
            done = owner.get(f"/api/video/upload/{stage_id}")
            if done.status_code != 202:
                break
            time.sleep(0.05)
        assert done.status_code == 200, done.text
        assert (done.json()["stage_id"], done.json()["width"]) == (stage_id, 64)
        assert stage_id in video.STAGED_UPLOADS
        # Asked again (another tab), the same answer; collected, it is no longer listed.
        assert owner.get(f"/api/video/upload/{stage_id}").json()["stage_id"] == stage_id
        assert owner.get("/api/uploads/mine").json()["processing"] == []


def test_a_failure_after_the_reply_is_given_when_asked(app, monkeypatch):
    from server import upload_work

    monkeypatch.setattr(upload_work, "INLINE_WAIT_S", 0.05)

    def slow_failure(_path):
        time.sleep(0.3)
        raise HTTPException(status_code=400, detail="Could not read this video")

    monkeypatch.setattr(video, "probe_metadata", slow_failure)
    with TestClient(app) as client:
        signed_in(client, "slow_failure")
        first = client.post("/api/video/upload", files={"file": ("clip.mp4", b"not a video", "video/mp4")}, headers=csrf(client))
        assert first.status_code == 202
        stage_id = first.json()["stage_id"]
        for _ in range(100):
            done = client.get(f"/api/video/upload/{stage_id}")
            if done.status_code != 202:
                break
            time.sleep(0.05)
        assert done.status_code == 400
        assert done.json()["detail"] == "Could not read this video"


def test_a_deferred_upload_is_listed_until_a_page_collects_it(app, tmp_path, monkeypatch):
    # A page reloaded mid-work has lost the reply: the list finds the upload again.
    body = tiny_mp4(tmp_path / "src.mp4")
    gate = __import__("threading").Event()
    real = stage_convert.needs_convert
    monkeypatch.setattr(stage_convert, "needs_convert", lambda path: (gate.wait(10), real(path))[1])
    with TestClient(app) as owner, TestClient(app) as other:
        signed_in(owner, "defer_owner")
        signed_in(other, "defer_other")
        first = owner.post("/api/video/upload", data={"defer": "1"}, files={"file": ("clip.mp4", body, "video/mp4")}, headers=csrf(owner))
        assert first.status_code == 202, first.text
        stage_id = first.json()["stage_id"]
        assert owner.get("/api/uploads/mine").json()["processing"] == [{"stage_id": stage_id, "filename": "clip.mp4", "done": False}]
        assert other.get("/api/uploads/mine").json()["processing"] == []
        gate.set()
        for _ in range(100):
            if owner.get("/api/uploads/mine").json()["processing"][0]["done"]:
                break
            time.sleep(0.05)
        # Done while no page asked: still listed, so the reloaded page adds it.
        assert owner.get("/api/uploads/mine").json()["processing"] == [{"stage_id": stage_id, "filename": "clip.mp4", "done": True}]
        assert owner.get(f"/api/video/upload/{stage_id}").status_code == 200
        assert owner.get("/api/uploads/mine").json()["processing"] == []


def test_a_finished_result_lives_as_long_as_its_stage(app, tmp_path):
    # A phone back after hours in a pocket asks for the result then.
    with TestClient(app) as client:
        signed_in(client, "late_owner")
        reply = client.post("/api/video/upload", files={"file": ("clip.mp4", tiny_mp4(tmp_path / "src.mp4"), "video/mp4")}, headers=csrf(client))
        stage_id = reply.json()["stage_id"]
        assert upload_work.sweep(time.time() + video.STAGE_TTL_S - 60) == 0
        assert client.get(f"/api/video/upload/{stage_id}").json() == reply.json()
        assert upload_work.sweep(time.time() + video.STAGE_TTL_S + 1) == 1


def test_an_upload_answered_in_its_request_is_not_listed(app, tmp_path):
    with TestClient(app) as client:
        signed_in(client, "inline_owner")
        reply = client.post("/api/video/upload", files={"file": ("clip.mp4", tiny_mp4(tmp_path / "src.mp4"), "video/mp4")}, headers=csrf(client))
        assert reply.status_code == 200, reply.text
        assert client.get("/api/uploads/mine").json()["processing"] == []


class Missing(Exception):
    response = {"Error": {"Code": "404"}}


class FakeLogBucket:
    """The private log bucket: holds what a browser PUT to a signed link."""

    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.signed: list[dict] = []
        self.downloads = 0

    def generate_presigned_url(self, operation, Params, ExpiresIn):
        assert operation == "put_object"
        self.signed.append(Params)
        return f"https://r2.test/{Params['Bucket']}/{Params['Key']}?signed"

    def download_file(self, bucket, key, path):
        self.downloads += 1
        if key not in self.objects:
            raise Missing(key)
        with open(path, "wb") as out:
            out.write(self.objects[key])

    def delete_object(self, Bucket, Key):
        self.objects.pop(Key, None)


@pytest.fixture
def log_bucket(monkeypatch):
    for name, value in (("R2_LOG_BUCKET", "logs"), ("R2_LOG_ACCESS_KEY_ID", "id"), ("R2_LOG_SECRET_ACCESS_KEY", "secret")):
        monkeypatch.setenv(name, value)
    fake = FakeLogBucket()
    upload_parts.upload_log.set_client(fake)
    yield fake
    upload_parts.upload_log.set_client(None)


def test_direct_uploads_are_off_unless_switched_on(app, log_bucket):
    with TestClient(app) as client:
        signed_in(client, "direct_off")
        assert "put_url" not in start(client, "photo.png", 10).json()
        assert log_bucket.signed == []


def test_a_file_put_straight_to_the_log_bucket_is_claimed_from_there(app, log_bucket, monkeypatch):
    monkeypatch.setenv("SX_DIRECT_UPLOADS", "1")
    body = b"a whole image sent in one PUT"
    with TestClient(app) as client:
        signed_in(client, "direct_put")
        reply = start(client, "photo.png", len(body)).json()
        upload_id = reply["upload_id"]
        key = f"incoming/{upload_id}.png"
        assert reply["put_url"] == f"https://r2.test/logs/{key}?signed"
        # The declared size is signed into the link, so R2 refuses any other body.
        assert log_bucket.signed == [{"Bucket": "logs", "Key": key, "ContentLength": len(body)}]
        # Claimed before the PUT lands: refused, and the upload stays open.
        early = client.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(client))
        assert early.status_code == 409
        log_bucket.objects[key] = body  # the browser's PUT
        response = client.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(client))
        assert response.status_code == 200, response.text
        with open(image.STAGED_UPLOADS[response.json()["stage_id"]][0], "rb") as staged:
            assert staged.read() == body
        assert log_bucket.objects == {}
        assert upload_parts.PENDING == {}
        assert not list(upload_parts.parts_dir().iterdir())


def test_a_browser_whose_put_fails_sends_pieces_to_the_same_upload(app, log_bucket, monkeypatch):
    monkeypatch.setenv("SX_DIRECT_UPLOADS", "1")
    body = b"sent in pieces after all"
    with TestClient(app) as client:
        signed_in(client, "direct_fallback")
        upload_id = send_all(client, "photo.png", body)
        response = client.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(client))
        assert response.status_code == 200, response.text
        with open(image.STAGED_UPLOADS[response.json()["stage_id"]][0], "rb") as staged:
            assert staged.read() == body
        assert log_bucket.downloads == 0


def test_a_swept_direct_upload_deletes_its_object(app, log_bucket, monkeypatch):
    monkeypatch.setenv("SX_DIRECT_UPLOADS", "1")
    with TestClient(app) as client:
        signed_in(client, "direct_sweep")
        upload_id = start(client, "photo.png", 4).json()["upload_id"]
        log_bucket.objects[f"incoming/{upload_id}.png"] = b"left"
        assert upload_parts.sweep(time.time() + upload_parts.TTL_S + 1) == 1
        assert log_bucket.objects == {}


def test_a_storage_error_at_claim_keeps_the_upload_for_a_retry(app, log_bucket, monkeypatch):
    monkeypatch.setenv("SX_DIRECT_UPLOADS", "1")
    with TestClient(app) as client:
        signed_in(client, "direct_flaky")
        upload_id = start(client, "photo.png", 4).json()["upload_id"]
        log_bucket.objects[f"incoming/{upload_id}.png"] = b"once"
        real = log_bucket.download_file

        def flaky(*args):
            log_bucket.download_file = real
            raise ConnectionError("R2 hiccup")

        log_bucket.download_file = flaky
        failed = client.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(client))
        assert failed.status_code == 503
        assert upload_id in upload_parts.PENDING
        again = client.post("/api/image/upload", data={"upload_id": upload_id}, headers=csrf(client))
        assert again.status_code == 200, again.text


@pytest.mark.skipif(shutil.which("ffprobe") is None, reason="needs ffprobe")
def test_a_file_that_is_not_a_video_is_refused_with_a_clear_message(app):
    with TestClient(app) as client:
        signed_in(client, "not_a_video")
        before = set(video.STAGED_UPLOADS)
        upload_id = send_all(client, "clip.mp4", b"\0" * 20000, kind="video", piece=8192)
        response = client.post("/api/video/upload", data={"upload_id": upload_id}, headers=csrf(client))
        assert response.status_code == 400
        assert response.json()["detail"] == video.UNREADABLE_VIDEO
        # Nothing is left staged for it.
        assert set(video.STAGED_UPLOADS) == before
