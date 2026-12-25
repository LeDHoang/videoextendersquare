"""MAKE 3D route (server/routers/stereo_convert.py) and publishing its result:
the real converter runs with the depth model stubbed, so this needs ffmpeg and
OpenCV, not torch."""
from __future__ import annotations

import shutil
import subprocess
import time
from pathlib import Path

import numpy as np
import pytest
from argon2 import PasswordHasher
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from verified_signup import register_verified
from pipeline import spatial_worker as sw
from server import media, output
from server.jobs import JobStatus, job_manager
from server.routers import config as config_router
from server.routers import image as image_router
from server.routers import social, stereo_convert, uploads
from server.routers import video as video_router
from server.social import auth, database
from server.social.database import Base, get_db
from server.social.models import Post

PASSWORD = "correct horse battery staple 2026"

pytestmark = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
    reason="ffmpeg/ffprobe are required to build and probe sample media",
)


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    (tmp_path / "output").mkdir()
    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret-for-hmac-cookies")
    monkeypatch.setenv("SX_STEREO_CONVERT_ENABLED", "1")
    monkeypatch.setattr(stereo_convert, "stereo_convert_installed", lambda: True)
    monkeypatch.setattr(output, "jobs_root", lambda: tmp_path / "jobs")
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setattr(uploads, "OUTPUT_DIR", Path("output"))
    monkeypatch.setattr(uploads, "UPLOAD_DIR", Path("output") / "uploads")
    # Depth stub: a left-to-right ramp, so the right eye gets real parallax.
    monkeypatch.setattr(sw, "_depth_image", lambda rgb: (
        np.broadcast_to(np.linspace(0, 1, rgb.shape[1], dtype=np.float32), rgb.shape[:2]).copy(), "stub"))
    monkeypatch.setattr(sw, "_depth_video", lambda frames, fps: (
        np.broadcast_to(np.linspace(0, 1, frames[0].shape[1], dtype=np.float32),
                        (len(frames), *frames[0].shape[:2])).copy(), "stub"))
    engine = create_engine("sqlite:///" + str(tmp_path / "convert.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr(database, "SessionLocal", Session)
    application = FastAPI()
    for router in (social.router, uploads.router, image_router.router, video_router.router,
                   stereo_convert.router, config_router.router):
        application.include_router(router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    with job_manager._lock:
        before = set(job_manager._jobs)
    with TestClient(application) as test_client:
        test_client.testing_session = Session
        yield test_client
    with job_manager._lock:
        for job_id in set(job_manager._jobs) - before:
            job_manager._jobs.pop(job_id, None)
    image_router.STAGED_UPLOADS.clear()
    video_router.STAGED_UPLOADS.clear()
    engine.dispose()


def _register(client, username):
    response = register_verified(client, json={
        "email": f"{username}@example.com", "username": username,
        "password": PASSWORD, "accept_terms": True, "display_name": username,
    })
    assert response.status_code == 200, response.text
    return response.json()["user"]


def _csrf(client):
    return {"x-csrf-token": client.cookies.get("echo_csrf")}


def _convert(client, body):
    return client.post("/api/stereo/convert", json=body, headers=_csrf(client))


def _publish(client, body):
    return client.post("/api/uploads/publish", json=body, headers=_csrf(client))


def _stage(tmp_path, user, name, size=(96, 96), suffix="png"):
    path = tmp_path / f"{name}.{suffix}"
    Image.fromarray(np.random.default_rng(0).integers(0, 256, (size[1], size[0], 3), np.uint8)).save(path)
    image_router.STAGED_UPLOADS[name] = (str(path), time.time(), f"user:{user['id']}")
    return name


def _stage_video(tmp_path, user, name, size="96x96", seconds=1):
    path = tmp_path / f"{name}.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=s={size}:r=10:d={seconds}",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)], check=True)
    video_router.STAGED_UPLOADS[name] = (str(path), time.time(), f"user:{user['id']}")
    return name


def _wait(job_id, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rec = job_manager.get_job(job_id)
        if rec.status in (JobStatus.COMPLETE, JobStatus.FAILED, JobStatus.CANCELLED):
            return rec
        time.sleep(0.05)
    raise AssertionError(f"job {job_id} still {rec.status}")


def _finished_job(kind, owner_id, path: Path):
    """A completed job of `kind` whose result is `path` (an extend render)."""
    job_id = job_manager.create_job(kind, owner_id=owner_id)
    rec = job_manager.get_job(job_id)
    rec.status, rec.result = JobStatus.COMPLETE, {"path": str(path), "kind": kind}
    return job_id


def test_square_image_converts_and_publishes_as_sbs(client, tmp_path):
    user = _register(client, "convert_img")
    stage = _stage(tmp_path, user, "sq")
    response = _convert(client, {"kind": "image", "stage_id": stage})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "queued" and body["kind"] == "image" and body["payment_source"] == "local"
    rec = _wait(body["job_id"])
    assert rec.status == JobStatus.COMPLETE, rec.error
    assert rec.owner_id == user["id"] and rec.counted

    status = client.get(f"/api/image/jobs/{body['job_id']}").json()
    result = status["result"]
    assert "path" not in result
    assert result["stereo_layout"] == "sbs"
    assert result["download_url"] == f"/api/image/jobs/{body['job_id']}/download"
    assert any(m.startswith("Rendering 3D") for m in status["messages"])
    download = client.get(result["download_url"])
    assert download.status_code == 200 and download.headers["content-type"] == "image/jpeg"

    rw, rh, crop = sw.eye_geometry(96, 96)
    eye = rw - 2 * crop
    with Image.open(rec.result["path"]) as img:
        assert img.size == (2 * eye, eye)

    wrong_kind = _publish(client, {"kind": "video", "title": "Deep", "job_id": body["job_id"], "stereo_layout": "sbs"})
    assert wrong_kind.status_code == 422
    published = _publish(client, {"kind": "image", "title": "Deep", "job_id": body["job_id"], "stereo_layout": "sbs"})
    assert published.status_code == 200, published.text
    meta = published.json()["meta"]
    assert meta["stereo_layout"] == "sbs"
    assert meta["url"].endswith("-mono.jpg")
    assert meta["stereo_url"] == f"/media/{meta['path']}"
    assert meta["poster_url"].endswith("-mono-tile.webp")
    with Image.open(Path("output") / meta["url"].removeprefix("/media/")) as mono:
        assert mono.size == (eye, eye)
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert (post.stereo_layout, post.source) == ("sbs", "converted")


def test_extend_render_converts_and_publishes_as_sbs(client, tmp_path):
    user = _register(client, "convert_vid")
    render = tmp_path / "render.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=96x96:r=10:d=1",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(render)], check=True)
    extend_job = _finished_job("video", user["id"], render)

    response = _convert(client, {"kind": "video", "job_id": extend_job})
    assert response.status_code == 200, response.text
    job_id = response.json()["job_id"]
    rec = _wait(job_id)
    assert rec.status == JobStatus.COMPLETE, rec.error
    result = client.get(f"/api/video/jobs/{job_id}/result").json()["result"]
    assert result["stereo_layout"] == "sbs"
    assert "preview_url" not in result  # the H.264 master plays in the browser as-is
    assert client.get(result["download_url"]).status_code == 200
    assert media.get_video_codec(rec.result["path"]) == "h264"
    info = media.probe_media_info(rec.result["path"])
    rw, rh, crop = sw.eye_geometry(96, 96)
    assert (info["width"], info["height"]) == (2 * (rw - 2 * crop), rh - 2 * crop)

    # The extend render itself is still 2D-only; the MAKE 3D job is 3D-only.
    assert _publish(client, {"kind": "video", "title": "Ext", "job_id": extend_job, "stereo_layout": "sbs"}).status_code == 422
    mono = _publish(client, {"kind": "video", "title": "Flat", "job_id": job_id})
    assert mono.status_code == 422 and "side-by-side" in mono.text.lower()
    assert _publish(client, {"kind": "video", "title": "TB", "job_id": job_id, "stereo_layout": "tb"}).status_code == 422

    published = _publish(client, {"kind": "video", "title": "Deep", "job_id": job_id, "stereo_layout": "sbs"})
    assert published.status_code == 200, published.text
    meta = published.json()["meta"]
    # Hidden until the media worker has made its copies (its 2D copy is -mono.mp4).
    assert meta["stereo_layout"] == "sbs" and meta["url"] is None and published.json()["processing"] is True
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert (post.source, post.status, post.copies_state) == ("converted", "processing", "pending")


def test_staged_square_video_converts(client, tmp_path):
    user = _register(client, "convert_stage_vid")
    stage = _stage_video(tmp_path, user, "clip")
    response = _convert(client, {"kind": "video", "stage_id": stage})
    assert response.status_code == 200, response.text
    rec = _wait(response.json()["job_id"])
    assert rec.status == JobStatus.COMPLETE, rec.error
    assert rec.result["metrics"]["frames"] == 10


def test_off_by_default_and_unavailable_without_the_model(client, tmp_path, monkeypatch):
    user = _register(client, "convert_flags")
    stage = _stage(tmp_path, user, "sq")
    monkeypatch.delenv("SX_STEREO_CONVERT_ENABLED")
    assert _convert(client, {"kind": "image", "stage_id": stage}).status_code == 404
    monkeypatch.setenv("SX_STEREO_CONVERT_ENABLED", "1")
    monkeypatch.setattr(stereo_convert, "stereo_convert_installed", lambda: False)
    response = _convert(client, {"kind": "image", "stage_id": stage})
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "STEREO_CONVERT_UNAVAILABLE"


def test_config_reports_the_flag_and_the_install(client, monkeypatch):
    import server.features as features

    monkeypatch.setattr(features, "stereo_convert_installed", lambda: True)
    monkeypatch.setenv("SX_STEREO_CONVERT_ENABLED", "1")
    assert client.get("/api/config").json()["features"]["stereo_convert"] is True
    monkeypatch.setenv("SX_STEREO_CONVERT_ENABLED", "0")
    assert client.get("/api/config").json()["features"]["stereo_convert"] is False
    monkeypatch.setenv("SX_STEREO_CONVERT_ENABLED", "1")
    monkeypatch.setattr(features, "stereo_convert_installed", lambda: False)
    assert client.get("/api/config").json()["features"]["stereo_convert"] is False


def test_needs_sign_in_and_ownership(client, tmp_path):
    owner = _register(client, "convert_owner")
    stage = _stage(tmp_path, owner, "mine")
    render = tmp_path / "render.png"
    Image.new("RGB", (96, 96)).save(render)
    owned_job = _finished_job("image", owner["id"], render)

    client.cookies.clear()
    assert client.post("/api/stereo/convert", json={"kind": "image", "stage_id": stage}).status_code == 401
    _register(client, "convert_other")
    assert _convert(client, {"kind": "image", "stage_id": stage}).status_code == 403
    assert _convert(client, {"kind": "image", "job_id": owned_job}).status_code == 403


@pytest.mark.parametrize("make,code", [
    (lambda tmp_path, user: _stage(tmp_path, user, "wide", size=(128, 96)), "UNSUPPORTED_SHAPE"),
    (lambda tmp_path, user: _stage(tmp_path, user, "tiny", size=(66, 66)), "TOO_SMALL"),
])
def test_rejects_wrong_images(client, tmp_path, make, code):
    user = _register(client, f"convert_{code.lower()}")
    response = _convert(client, {"kind": "image", "stage_id": make(tmp_path, user)})
    assert response.status_code == 400
    assert response.json()["detail"]["code"] == code
    with job_manager._lock:
        assert not [rec for rec in job_manager._jobs.values() if rec.owner_id == user["id"]]


@pytest.mark.parametrize("size", [(192, 108), (108, 192)])
def test_wide_and_tall_images_convert(client, tmp_path, size):
    user = _register(client, f"convert_{size[0]}x{size[1]}")
    response = _convert(client, {"kind": "image", "stage_id": _stage(tmp_path, user, "shaped", size=size)})
    assert response.status_code == 200, response.text
    assert _wait(response.json()["job_id"]).status == JobStatus.COMPLETE


def test_depth_pack_skips_other_shapes_without_a_job(client, tmp_path):
    user = _register(client, "spatial_skip")
    stage = _stage(tmp_path, user, "wide", size=(128, 96))
    response = _convert(client, {"kind": "image", "stage_id": stage, "depth_pack": True})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["job_id"] is None and body["status"] == "skipped"
    assert body["code"] == "UNSUPPORTED_SHAPE"
    with job_manager._lock:
        assert not [rec for rec in job_manager._jobs.values() if rec.owner_id == user["id"]]


def test_smallest_source_is_68(client, tmp_path):
    user = _register(client, "convert_68")
    rw, _rh, crop = sw.eye_geometry(68, 68)
    assert rw - 2 * crop == 64
    response = _convert(client, {"kind": "image", "stage_id": _stage(tmp_path, user, "edge", size=(68, 68))})
    assert response.status_code == 200, response.text
    assert _wait(response.json()["job_id"]).status == JobStatus.COMPLETE


def test_rejects_long_video_and_wrong_kind(client, tmp_path, monkeypatch):
    user = _register(client, "convert_limits")
    monkeypatch.setattr(sw, "MAX_VIDEO_SECONDS", 1)
    long_clip = _stage_video(tmp_path, user, "long", seconds=2)
    response = _convert(client, {"kind": "video", "stage_id": long_clip})
    assert response.status_code == 400 and response.json()["detail"]["code"] == "SOURCE_TOO_LONG"
    monkeypatch.setattr(sw, "MAX_VIDEO_SECONDS", 60)
    monkeypatch.setattr(stereo_convert.SM, "probe_media_info", lambda path: {"width": 96, "height": 96, "duration_ms": None})
    response = _convert(client, {"kind": "video", "stage_id": long_clip})
    assert response.status_code == 400 and response.json()["detail"]["code"] == "SOURCE_TOO_LONG"

    still = tmp_path / "still.png"
    Image.new("RGB", (96, 96)).save(still)
    image_job = _finished_job("image", user["id"], still)
    response = _convert(client, {"kind": "video", "job_id": image_job})
    assert response.status_code == 400 and response.json()["detail"]["code"] == "WRONG_KIND"


def test_takes_a_queue_slot_and_is_rate_limited(client, tmp_path, monkeypatch):
    user = _register(client, "convert_caps")
    stage = _stage(tmp_path, user, "sq")
    monkeypatch.setenv("SX_MAX_JOBS_PER_USER", "1")
    held = job_manager.reserve_job("image", owner_id=user["id"])
    full = _convert(client, {"kind": "image", "stage_id": stage})
    assert full.status_code == 429
    job_manager.discard_job(held)

    monkeypatch.setenv("SX_MAX_JOBS_PER_USER", "5")
    monkeypatch.setattr(stereo_convert, "CONVERTS_PER_HOUR", 3)  # the queue-full try above counted
    for _ in range(2):
        ok = _convert(client, {"kind": "image", "stage_id": stage})
        assert ok.status_code == 200, ok.text
        _wait(ok.json()["job_id"])
    limited = _convert(client, {"kind": "image", "stage_id": stage})
    assert limited.status_code == 429 and limited.json()["detail"]["code"] == "RATE_LIMITED"


def test_depth_pack_image_makes_the_sbsd_spatial_version(client, tmp_path, monkeypatch):
    user = _register(client, "spatial_img")
    stage = _stage(tmp_path, user, "sq")
    monkeypatch.delenv("SX_STEREO_CONVERT_ENABLED")  # the spatial version has its own switch
    response = _convert(client, {"kind": "image", "stage_id": stage, "depth_pack": True})
    assert response.status_code == 200, response.text
    rec = _wait(response.json()["job_id"])
    assert rec.status == JobStatus.COMPLETE, rec.error
    assert rec.result["stereo_layout"] == "sbsd"
    assert rec.result["converted_from"] == {"stage_id": stage, "job_id": None}
    assert rec.result["metrics"]["format"] == "colour+depth"
    eye = (lambda rw, rh, crop: rw - 2 * crop)(*sw.eye_geometry(96, 96))
    with Image.open(rec.result["path"]) as img:
        assert img.size == (2 * eye, eye)

    monkeypatch.setenv("SX_SPATIAL_DEFAULT_ENABLED", "0")
    assert _convert(client, {"kind": "image", "stage_id": stage, "depth_pack": True}).status_code == 404


def test_depth_pack_video_from_an_extend_render(client, tmp_path, monkeypatch):
    user = _register(client, "spatial_vid")
    render = tmp_path / "render.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=96x96:r=10:d=1",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(render)], check=True)
    extend_job = _finished_job("video", user["id"], render)
    # Videos are off unless SX_SPATIAL_VIDEO_ENABLED is set.
    off = _convert(client, {"kind": "video", "job_id": extend_job, "depth_pack": True})
    assert off.status_code == 400 and off.json()["detail"]["code"] == "VIDEO_DEPTH_OFF"
    monkeypatch.setenv("SX_SPATIAL_VIDEO_ENABLED", "1")
    response = _convert(client, {"kind": "video", "job_id": extend_job, "depth_pack": True})
    assert response.status_code == 200, response.text
    rec = _wait(response.json()["job_id"])
    assert rec.status == JobStatus.COMPLETE, rec.error
    assert rec.result["stereo_layout"] == "sbsd"
    assert rec.result["converted_from"] == {"stage_id": None, "job_id": extend_job}
    assert media.get_video_codec(rec.result["path"]) == "hevc"


def test_spatial_jobs_have_their_own_rate_bucket(client, tmp_path, monkeypatch):
    user = _register(client, "spatial_caps")
    stage = _stage(tmp_path, user, "sq")
    monkeypatch.setattr(stereo_convert, "CONVERTS_PER_HOUR", 1)
    _wait(_convert(client, {"kind": "image", "stage_id": stage}).json()["job_id"])
    assert _convert(client, {"kind": "image", "stage_id": stage}).status_code == 429
    ok = _convert(client, {"kind": "image", "stage_id": stage, "depth_pack": True})
    assert ok.status_code == 200, ok.text
    _wait(ok.json()["job_id"])
    monkeypatch.setattr(stereo_convert, "MAX_POST_IMAGES", 0)
    limited = _convert(client, {"kind": "image", "stage_id": stage, "depth_pack": True})
    assert limited.status_code == 429 and limited.json()["detail"]["code"] == "RATE_LIMITED"


def test_config_reports_spatial_default(client, monkeypatch):
    import server.features as features

    monkeypatch.setattr(features, "stereo_convert_installed", lambda: True)
    assert client.get("/api/config").json()["features"]["spatial_default"] is True
    assert client.get("/api/config").json()["features"]["spatial_video"] is False
    monkeypatch.setenv("SX_SPATIAL_VIDEO_ENABLED", "1")
    assert client.get("/api/config").json()["features"]["spatial_video"] is True
    monkeypatch.delenv("SX_SPATIAL_VIDEO_ENABLED")
    monkeypatch.setenv("SX_SPATIAL_DEFAULT_ENABLED", "0")
    assert client.get("/api/config").json()["features"]["spatial_default"] is False
    monkeypatch.delenv("SX_SPATIAL_DEFAULT_ENABLED")
    monkeypatch.setattr(features, "stereo_convert_installed", lambda: False)
    assert client.get("/api/config").json()["features"]["spatial_default"] is False


@pytest.fixture
def r2(client, monkeypatch):
    from server import media_store
    from test_media_store import FakeS3

    monkeypatch.setenv("SX_MEDIA_BASE_URL", "https://media.example.com")
    monkeypatch.setenv("R2_PUBLIC_BUCKET", "public-media")
    fake = FakeS3()
    media_store.set_client(fake)
    yield fake
    media_store.set_client(None)


def _spatial(client, body):
    response = _convert(client, {**body, "depth_pack": True})
    assert response.status_code == 200, response.text
    rec = _wait(response.json()["job_id"])
    assert rec.status == JobStatus.COMPLETE, rec.error
    return response.json()["job_id"]


def _published_log(monkeypatch):
    events = []
    monkeypatch.setattr(uploads.upload_log, "record", lambda trace, event, **fields: events.append((event, fields)))
    return events


def test_slideshow_publishes_a_spatial_version_per_slide_to_r2(client, r2, tmp_path, monkeypatch):
    user = _register(client, "spatial_pub_img")
    cover, extra = _stage(tmp_path, user, "cover"), _stage(tmp_path, user, "extra")
    spatial = [_spatial(client, {"kind": "image", "stage_id": cover}),
               _spatial(client, {"kind": "image", "stage_id": extra})]
    log = _published_log(monkeypatch)

    # The spatial version is never a post of its own, and goes with the file it was made from.
    alone = _publish(client, {"kind": "image", "title": "Deep", "job_id": spatial[0]})
    assert alone.status_code == 422 and "spatial_job_ids" in alone.text
    swapped = _publish(client, {"kind": "image", "title": "Deep", "stage_id": cover, "extra_stage_ids": [extra],
                                "spatial_job_ids": spatial[::-1]})
    assert swapped.status_code == 422
    short = _publish(client, {"kind": "image", "title": "Deep", "stage_id": cover, "extra_stage_ids": [extra],
                              "spatial_job_ids": spatial[:1]})
    assert short.status_code == 422

    published = _publish(client, {"kind": "image", "title": "Deep", "stage_id": cover, "extra_stage_ids": [extra],
                                  "spatial_job_ids": spatial})
    assert published.status_code == 200, published.text
    body = published.json()
    assert "spatial" not in body
    stem = Path(body["rel_path"]).stem
    depth_keys = [f"uploads/{stem}-depth.jpg", f"uploads/{stem}-2-depth.jpg"]
    assert all(key in r2.objects for key in depth_keys)
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert (post.stereo_layout, post.source) == ("mono", "upload")
        assert all(key in post.media_files for key in depth_keys)
    # Image posts live in R2 only after publish; the feed reads the record, not the disk.
    assert not any((Path("output") / key).exists() for key in depth_keys)
    meta = body["meta"]
    assert meta["depth_url"] == f"https://media.example.com/{depth_keys[0]}"
    assert [image["depth_url"] for image in meta["images"]] == [f"https://media.example.com/{key}" for key in depth_keys]
    event, fields = [entry for entry in log if entry[0] == "publish"][0]
    assert fields["spatial"]["files"] == [Path(key).name for key in depth_keys]
    assert fields["spatial"]["bytes"] > 0


def test_video_spatial_version_is_recorded_after_the_background_assets(client, r2, tmp_path, monkeypatch):
    monkeypatch.setenv("SX_SPATIAL_VIDEO_ENABLED", "1")
    user = _register(client, "spatial_pub_vid")
    clip = _stage_video(tmp_path, user, "clip")
    spatial = _spatial(client, {"kind": "video", "stage_id": clip})
    published = _publish(client, {"kind": "video", "title": "Deep", "stage_id": clip, "spatial_job_ids": [spatial]})
    assert published.status_code == 200, published.text
    depth_key = f"uploads/{Path(published.json()['rel_path']).stem}-depth.mp4"
    assert depth_key in r2.objects
    with client.testing_session() as db:
        post = db.query(Post).one()
        # The faststart original is newer than the job's file; the copy must not look stale.
        assert depth_key in post.media_files
        from server.social.services import post_card
        assert post_card(post, db, user["id"])["depth_url"] == f"https://media.example.com/{depth_key}"


def test_flat_publish_has_no_spatial_version(client, tmp_path, monkeypatch):
    user = _register(client, "spatial_none")
    stage = _stage(tmp_path, user, "sq")
    log = _published_log(monkeypatch)
    published = _publish(client, {"kind": "image", "title": "Flat", "stage_id": stage})
    assert published.status_code == 200, published.text
    assert published.json()["meta"]["depth_url"] is None
    assert [fields["spatial"] for event, fields in log if event == "publish"] == [None]
    # A MAKE 3D (sbs) job is not a spatial version. (An upload makes one post, so this is another.)
    stage = _stage(tmp_path, user, "sq2")
    sbs = _convert(client, {"kind": "image", "stage_id": stage}).json()["job_id"]
    _wait(sbs)
    wrong = _publish(client, {"kind": "image", "title": "Flat", "stage_id": stage, "spatial_job_ids": [sbs]})
    assert wrong.status_code == 422


def test_depth_sibling_is_derived_media():
    assert media.depth_sibling_path("output/uploads/a.mp4").name == "a-depth.mp4"
    assert media.depth_sibling_path("output/uploads/a.png").name == "a-depth.jpg"
    assert media.is_derived_media("a-depth.jpg") and not media.is_derived_media("a.jpg")
    assert Path("output/uploads/a-depth.jpg") in media.derived_files(Path("output/uploads/a.png"))


def test_failed_spatial_commit_discards_the_whole_publish(client, r2, tmp_path):
    user = _register(client, "spatial_fail")
    stage = _stage(tmp_path, user, "sq")
    spatial = _spatial(client, {"kind": "image", "stage_id": stage})
    upload = r2.upload_file

    def depth_down(filename, bucket, key, ExtraArgs=None):
        if "-depth" in key:
            raise RuntimeError("R2 down")
        upload(filename, bucket, key, ExtraArgs)

    r2.upload_file = depth_down
    failed = _publish(client, {"kind": "image", "title": "Deep", "stage_id": stage, "spatial_job_ids": [spatial]})
    assert failed.status_code == 503
    with client.testing_session() as db:
        assert db.query(Post).count() == 0
    # The 2D original went up first; a half-made post leaves nothing behind.
    assert not any(key.startswith("uploads/") for key in r2.objects)
    assert not list(Path("output/uploads").glob("*"))


def test_upscaled_3d_upload_publishes_in_its_own_layout(client, tmp_path):
    user = _register(client, "upscaled_pair")
    render = tmp_path / "upscaled.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=256x64:r=10:d=1",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(render)], check=True)
    job_id = _finished_job("video", user["id"], render)
    job_manager.get_job(job_id).result.update(stereo_layout="sbs", upscaled=True)

    flat = _publish(client, {"kind": "video", "title": "Pair", "job_id": job_id})
    assert flat.status_code == 422
    assert "publish it in that layout" in flat.json()["detail"]
    published = _publish(client, {"kind": "video", "title": "Pair", "job_id": job_id, "stereo_layout": "sbs"})
    assert published.status_code == 200, published.text
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert (post.stereo_layout, post.source, post.width, post.height) == ("sbs", "extended", 256, 64)
