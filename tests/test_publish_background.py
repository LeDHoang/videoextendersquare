"""Video publish stores the original and hides the post until the media worker
has made its copies; only captions run here, in the background."""

from __future__ import annotations

import logging
import subprocess
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from argon2 import PasswordHasher
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server import media as SM
from server import media_store
from server.routers import reels, social, uploads
from server.routers import video as video_router
from server.social import auth, database
from server.social.database import Base, get_db
from server.social.models import Post
from server.social.safety import unavailable_media_paths_for_viewer
from server.social.services import post_media_items
from test_media_store import FakeS3, register


class OrderedS3(FakeS3):
    """Fails the test if a local file appears before its R2 object."""

    def upload_file(self, filename, bucket, key, ExtraArgs=None):
        assert not (Path("output") / key).exists(), f"{key} existed locally before its R2 object"
        super().upload_file(filename, bucket, key, ExtraArgs)


class FakeFfmpeg:
    """Stands in for ffmpeg/ffprobe: each encode waits on *gate*, then writes its output."""

    def __init__(self):
        self.gate = threading.Event()
        self.encodes: list[str] = []
        self.fail: set[str] = set()

    def __call__(self, cmd, **kwargs):
        if cmd[0] == "ffprobe":
            if "stream=codec_name" in cmd:
                return subprocess.CompletedProcess(cmd, 0, stdout="hevc\n", stderr="")
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="no probe in tests")
        out = Path(cmd[-1])
        self.encodes.append(out.name)
        assert self.gate.wait(10), "test never released the encode"
        out.write_bytes(b"encoded " + out.name.encode())
        failed = any(out.name.endswith(f"{suffix}.part") for suffix in self.fail)
        return subprocess.CompletedProcess(cmd, 1 if failed else 0, stdout=b"", stderr=b"")


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    (tmp_path / "output" / "uploads").mkdir(parents=True)
    monkeypatch.setenv("SX_MEDIA_BASE_URL", "https://media.example.com")
    monkeypatch.setenv("R2_PUBLIC_BUCKET", "public-media")
    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret")
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setattr(uploads, "OUTPUT_DIR", Path("output"))
    monkeypatch.setattr(uploads, "UPLOAD_DIR", Path("output") / "uploads")
    s3 = OrderedS3()
    media_store.set_client(s3)
    ffmpeg = FakeFfmpeg()
    monkeypatch.setattr(SM.subprocess, "run", ffmpeg)
    futures = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", lambda fn: pytest.fail("publish queued a derived encode"))
    # futures[0] is the captions job; their own worker is tested in test_graceful_shutdown.
    monkeypatch.setattr(
        uploads, "_submit_captions", lambda dest: futures.append(uploads._captions_pool.submit(uploads._build_captions, dest))
    )

    engine = create_engine("sqlite:///" + str(tmp_path / "publish.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    # The background job checks the post on the module-level session factory.
    monkeypatch.setattr(database, "SessionLocal", Session)
    application = FastAPI()
    application.include_router(social.router)
    application.include_router(uploads.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    with TestClient(application) as client:
        yield client, Session, s3, ffmpeg, futures
    ffmpeg.gate.set()
    for future in futures:
        future.result(timeout=10)
    media_store.set_client(None)
    video_router.STAGED_UPLOADS.pop("bg-video", None)
    engine.dispose()


class FakeSpeech:
    """Stands in for the Whisper model: transcribe() yields *segments*, or raises *error*."""

    def __init__(self, segments=(), error=None):
        self.segments = [SimpleNamespace(start=start, end=end, text=text, words=None) for start, end, text in segments]
        self.error = error
        self.calls: list[tuple[str, dict]] = []

    def transcribe(self, src, **kwargs):
        self.calls.append((src, kwargs))
        if self.error:
            raise self.error
        return iter(self.segments), SimpleNamespace(language="en")


def speech_model(monkeypatch, speech):
    """Let make_captions run *speech* on a clip that has audio (the fake ffprobe finds none)."""
    monkeypatch.setattr(SM, "_caption_model", lambda: speech)
    monkeypatch.setattr(SM, "has_audio", lambda src: True)


def publish_video(client, tmp_path):
    user = register(client, "bg_publisher")
    source = tmp_path / "clip.mp4"
    source.write_bytes(b"\x00" * 4096)
    video_router.STAGED_UPLOADS["bg-video"] = (str(source), time.time(), f"user:{user['id']}")
    response = client.post(
        "/api/uploads/publish",
        json={"kind": "video", "title": "Big clip", "stage_id": "bg-video"},
        headers={"x-csrf-token": client.cookies.get("echo_csrf")},
    )
    assert response.status_code == 200, response.text
    return response.json()


def publish_live(client, tmp_path, Session, futures):
    """A published video as the media worker leaves it: live, its original only in R2."""
    body = publish_video(client, tmp_path)
    futures[0].result(timeout=10)
    with Session() as db:
        post = db.query(Post).one()
        post.status, post.copies_state = "published", "ready"
        post.owner.post_count = int(post.owner.post_count or 0) + 1
        db.commit()
    media_store.drop_local([stored_path(body)])
    return body


def stored_path(body) -> Path:
    return Path("output") / body["rel_path"]


def sibling(stored: Path, suffix: str) -> Path:
    return stored.with_name(stored.stem + suffix)


def part_files() -> list[Path]:
    return list(Path("output/uploads").glob(".*.part"))


def test_publish_stores_the_original_and_hides_the_post_until_ready(setup, tmp_path):
    client, Session, s3, ffmpeg, futures = setup
    body = publish_video(client, tmp_path)
    stored = stored_path(body)
    futures[0].result(timeout=10)
    assert body["processing"] is True
    assert (body["media_url"], body["preview_url"], body["poster_url"]) == (None, None, None)
    assert set(s3.objects) == {body["rel_path"]}
    assert ffmpeg.encodes == []
    assert part_files() == []
    with Session() as db:
        post = db.query(Post).one()
        assert (post.status, post.copies_state) == ("processing", "pending")
        assert post.media_files == {body["rel_path"]: {"bytes": 4096, "codec": "hevc", "width": None, "height": None}}
        # Every reader hides it until it is published.
        assert body["rel_path"] in unavailable_media_paths_for_viewer(None, db=db)


def test_post_deleted_while_processing_keeps_its_r2_media(setup, tmp_path):
    client, Session, s3, ffmpeg, futures = setup
    body = publish_video(client, tmp_path)
    response = client.delete(
        f"/api/posts/{body['post_id']}", headers={"x-csrf-token": client.cookies.get("echo_csrf")}
    )
    assert response.status_code == 200, response.text
    futures[0].result(timeout=10)
    assert media_store.rel_path(stored_path(body)) in s3.objects
    with Session() as db:
        assert db.query(Post).one().deleted_at is not None


def test_captions_fetch_an_original_the_worker_dropped(setup, tmp_path, monkeypatch):
    client, Session, s3, ffmpeg, futures = setup
    speech = FakeSpeech([(0.0, 1.0, "Hi")])
    speech_model(monkeypatch, speech)
    queued = []
    monkeypatch.setattr(uploads, "_submit_captions", queued.append)
    body = publish_video(client, tmp_path)
    stored = stored_path(body)
    media_store.drop_local([stored])
    assert not stored.exists()
    assert uploads._build_captions(queued[0]) is True
    assert not stored.exists()
    assert speech.calls[0][0] == str(stored)
    assert media_store.rel_path(sibling(stored, ".vtt")) in s3.objects


def test_captions_land_last_and_reach_the_feed(setup, tmp_path, monkeypatch):
    client, Session, s3, ffmpeg, futures = setup
    speech = FakeSpeech([(0.0, 1.5, " Hello there "), (2.0, 2.4, "   "), (3.25, 4.0, "Fish & <chips>")])
    speech_model(monkeypatch, speech)
    body = publish_live(client, tmp_path, Session, futures)
    stored = stored_path(body)

    vtt = media_store.rel_path(sibling(stored, ".vtt"))
    assert speech.calls == [(str(stored), {"vad_filter": True, "word_timestamps": True})]
    # Through R2 like the other siblings, served as WebVTT.
    assert list(s3.objects)[-1] == vtt
    assert s3.objects[vtt]["ContentType"] == "text/vtt"
    assert s3.objects[vtt]["body"].decode() == (
        "WEBVTT\n\n"
        "00:00:00.000 --> 00:00:01.500\nHello there\n\n"
        "00:00:03.250 --> 00:00:04.000\nFish &amp; &lt;chips&gt;\n"
    )
    assert not sibling(stored, ".vtt").exists()
    assert part_files() == []
    with Session() as db:
        assert vtt in db.query(Post).one().media_files
        payload = reels._build_payload(post_media_items(db), "h264", db=db)
    assert [item["captions_url"] for item in payload] == [f"https://media.example.com/uploads/{stored.stem}.vtt"]


def test_no_speech_model_publishes_without_captions(setup, tmp_path, monkeypatch, caplog):
    client, Session, s3, ffmpeg, futures = setup
    monkeypatch.setattr(SM, "_caption_model", lambda: None)
    monkeypatch.setattr(SM, "has_audio", lambda src: True)
    with caplog.at_level(logging.WARNING, logger="server.routers.uploads"):
        body = publish_live(client, tmp_path, Session, futures)
    stored = stored_path(body)
    # Skipping is the expected outcome, not a failure.
    assert [r.getMessage() for r in caplog.records if r.name == "server.routers.uploads" and r.levelno >= logging.WARNING] == []
    assert media_store.rel_path(sibling(stored, ".vtt")) not in s3.objects
    with Session() as db:
        assert set(db.query(Post).one().media_files) == {body["rel_path"]}
        payload = reels._build_payload(post_media_items(db), "h264", db=db)
    assert [item["captions_url"] for item in payload] == [None]


def test_a_failing_transcription_is_logged_and_the_post_stays_up(setup, tmp_path, monkeypatch, caplog):
    client, Session, s3, ffmpeg, futures = setup
    speech_model(monkeypatch, FakeSpeech(error=RuntimeError("decoder crashed")))
    with caplog.at_level(logging.ERROR, logger="server.routers.uploads"):
        body = publish_live(client, tmp_path, Session, futures)
    stored = stored_path(body)
    assert f"Building the captions of {stored.name} raised" in caplog.text
    assert part_files() == []
    assert media_store.rel_path(sibling(stored, ".vtt")) not in s3.objects
    with Session() as db:
        assert db.query(Post).one().status == "published"


def test_startup_sweep_removes_stale_part_files(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    uploads_dir = tmp_path / "output" / "uploads"
    uploads_dir.mkdir(parents=True)
    (uploads_dir / ".clip-preview.mp4.part").write_bytes(b"half")
    (uploads_dir / "clip.mp4").write_bytes(b"keep")
    assert SM.sweep_part_files() == 1
    assert [path.name for path in uploads_dir.iterdir()] == ["clip.mp4"]


def test_publish_lands_in_the_upload_log(setup, tmp_path, monkeypatch):
    from server import upload_log
    from test_upload_log import FakeLogS3

    monkeypatch.setenv("R2_LOG_BUCKET", "upload-logs")
    monkeypatch.setenv("R2_LOG_ACCESS_KEY_ID", "key")
    monkeypatch.setenv("R2_LOG_SECRET_ACCESS_KEY", "secret")
    logs = FakeLogS3()
    upload_log.set_client(logs)
    try:
        client, Session, s3, ffmpeg, futures = setup
        body = publish_video(client, tmp_path)
        futures[0].result(timeout=10)
        upload_log.flush()

        trace = upload_log.read_by_post(body["post_id"])
        assert trace["trace_id"] == "bg-video"
        events = {event["event"]: event for event in trace["events"]}
        assert events["publish"]["rel_path"] == body["rel_path"]
        assert isinstance(events["publish"]["ms"], int)
    finally:
        upload_log.set_client(None)


@pytest.mark.parametrize(("stereo", "size", "scale", "maxrate"), [
    (None, (4096, 4096), "scale=2048:2048,setsar=1", "8M"),
    (None, (3840, 2160), "scale=2730:1536,setsar=1", "8M"),
    (None, (2160, 3840), "scale=1536:2730,setsar=1", "8M"),
    ("sbs", (8192, 4096), "scale=4096:2048,setsar=1", "14M"),
    ("sbs", (7680, 2160), "scale=5460:1536,setsar=1", "14M"),
    ("tb", (4096, 8192), "scale=2048:4096,setsar=1", "14M"),
    # Unknown size (no ffprobe): the aspect-keeping expressions.
    (None, None, "2*trunc(min(iw,2048)/2)", "8M"),
    ("sbs", None, "scale='2*trunc(min(iw,4096)/2)':-2", "14M"),
    ("tb", None, "scale=-2:'2*trunc(min(ih,4096)/2)'", "14M"),
])
def test_vr_rendition_is_hevc_at_2048_per_eye(tmp_path, monkeypatch, stereo, size, scale, maxrate):
    src = tmp_path / "clip.mp4"
    src.write_bytes(b"master")
    info = {"duration_ms": 1000, "width": size[0], "height": size[1]} if size else None
    monkeypatch.setattr(SM, "probe_media_info", lambda path: info)
    calls = []

    def run(cmd, **kwargs):
        calls.append(cmd)
        Path(cmd[-1]).write_bytes(b"2k")
        return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")

    monkeypatch.setattr(SM.subprocess, "run", run)
    monkeypatch.setattr(SM, "_audio_state", lambda path: True)
    monkeypatch.setattr(SM, "_commit_part", lambda part, dest: (part.replace(dest), str(dest))[1])
    assert SM.make_vr2k_rendition(str(src), stereo) == str(tmp_path / "clip-2k.mp4")
    cmd = calls[0]
    assert cmd[cmd.index("-c:v") + 1] == "libx265"
    assert cmd[cmd.index("-preset") + 1] == "veryfast"
    assert cmd[cmd.index("-tag:v") + 1] == "hvc1"
    assert cmd[cmd.index("-maxrate") + 1] == maxrate
    assert scale in cmd[cmd.index("-vf") + 1]
    assert SM.is_derived_media("clip-2k.mp4")
    # Fresh rendition on disk: not encoded again.
    assert SM.make_vr2k_rendition(str(src), stereo) == str(tmp_path / "clip-2k.mp4")
    assert len(calls) == 1
