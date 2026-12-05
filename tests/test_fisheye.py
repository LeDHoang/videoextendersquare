from __future__ import annotations

import json
import shutil
import subprocess
import time
from pathlib import Path

import numpy as np
import pytest
from argon2 import PasswordHasher
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from verified_signup import register_verified
from server import fisheye, media
from server.routers import image as image_router
from server.routers import reels, social, uploads
from server.routers import video as video_router
from server.social import auth, database
from server.social.database import Base, get_db
from server.social.models import Post, User
from server.social.services import post_card

needs_ffmpeg = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
    reason="ffmpeg/ffprobe are required to convert sample media",
)

# Colours of the two image circles. The circle on the right half of the
# sensor is the left eye, so GREEN must land in the left half of the output.
LEFT_SENSOR = (30, 30, 220)
RIGHT_SENSOR = (30, 200, 30)
FRAME = (1024, 512)


def _dual_fisheye_frame(path: Path) -> None:
    """Two image circles side by side, each with a white dot 45° right of centre."""
    width, height = FRAME
    half = width // 2
    side = round(fisheye.CIRCLE * half)
    img = Image.new("RGB", FRAME, (0, 0, 0))
    draw = ImageDraw.Draw(img)
    # Equidistant fisheye: radius is proportional to the angle off the axis.
    dot = (45 / (fisheye.FOV / 2)) * (side / 2)
    for x0, colour in ((0, LEFT_SENSOR), (half, RIGHT_SENSOR)):
        cx, cy = x0 + half / 2, height / 2
        draw.ellipse([cx - side / 2, cy - side / 2, cx + side / 2, cy + side / 2], fill=colour)
        draw.ellipse([cx + dot - 6, cy - 6, cx + dot + 6, cy + 6], fill=(255, 255, 255))
    img.save(path)


# Stacked circles (a tall frame): the top one is the left eye.
TOP_CIRCLE = (220, 60, 30)
BOTTOM_CIRCLE = (200, 200, 30)
STACKED = (512, 1024)


def _stacked_fisheye_frame(path: Path) -> None:
    """Two image circles top over bottom, each a little wider than the frame
    (as on the Q360 sample), with a white dot 45° right of centre."""
    width, height = STACKED
    half = height // 2
    side = fisheye.CIRCLE_TB * half
    img = Image.new("RGB", STACKED, (0, 0, 0))
    draw = ImageDraw.Draw(img)
    dot = (45 / (fisheye.FOV / 2)) * (side / 2)
    for y0, colour in ((0, TOP_CIRCLE), (half, BOTTOM_CIRCLE)):
        cx, cy = width / 2, y0 + half / 2
        draw.ellipse([cx - side / 2, cy - side / 2, cx + side / 2, cy + side / 2], fill=colour)
        draw.ellipse([cx + dot - 6, cy - 6, cx + dot + 6, cy + 6], fill=(255, 255, 255))
    img.save(path)


def _dual_fisheye_video(path: Path, frame: Path) -> None:
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error", "-loop", "1", "-i", str(frame),
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
            "-t", "1", "-r", "10", "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-shortest", str(path),
        ],
        check=True,
    )


def _first_frame(path: Path, out: Path) -> Image.Image:
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(path), "-frames:v", "1", str(out)], check=True)
    return Image.open(out).convert("RGB")


def _streams(path: Path) -> list[dict]:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(path)],
        check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(out)["streams"]


def _close(pixel, colour, tol=40) -> bool:
    return all(abs(a - b) <= tol for a, b in zip(pixel, colour))


def _assert_eyes(img: Image.Image) -> None:
    eye = fisheye.output_size(*FRAME)[1]
    assert img.size == (2 * eye, eye)
    row = eye // 2
    assert _close(img.getpixel((eye // 2, row)), RIGHT_SENSOR), "left eye must come from the right circle"
    assert _close(img.getpixel((eye + eye // 2, row)), LEFT_SENSOR), "right eye must come from the left circle"
    # A half-equirect eye spans 180°: 45° right of centre is three quarters across.
    # A mirrored eye would put the dot at one quarter; a wrong FOV moves it.
    for x0 in (0, eye):
        brightest = max(range(eye), key=lambda x: sum(img.getpixel((x0 + x, row))))
        assert abs(brightest - 3 * eye / 4) <= eye * 0.03, (x0, brightest)


def _assert_stacked_eyes(img: Image.Image) -> None:
    eye = fisheye.output_size(*STACKED)[0]
    assert img.size == (eye, 2 * eye)
    for y0, colour in ((0, TOP_CIRCLE), (eye, BOTTOM_CIRCLE)):
        row = y0 + eye // 2
        assert _close(img.getpixel((eye // 4, row)), colour), f"eye at y={y0} must come from the circle at the same place"
        # The clipped circle is remapped at its own field of view, so 45° right
        # of centre still lands three quarters across.
        brightest = max(range(eye), key=lambda x: sum(img.getpixel((x, row))))
        assert abs(brightest - 3 * eye / 4) <= eye * 0.03, (y0, brightest)


def test_geometry_of_a_canon_rf52_frame():
    # R5 video (8192x4320) and R5 still (8192x5464) both give 2 x 2880 eyes.
    assert fisheye.output_size(8192, 4320) == (5760, 2880)
    assert fisheye.output_size(8192, 5464) == (5760, 2880)
    graph = fisheye.filter_graph(8192, 4320)
    # Each circle is ~4010 px, centred in its half; the right half is cropped from x=4096+43.
    assert "crop=4010:4010:43:155," in graph
    assert "crop=4010:4010:4139:155," in graph
    assert "ih_fov=190:iv_fov=190:w=2880:h=2880" in graph
    assert graph.endswith("[sensor_right][sensor_left]hstack,setsar=1[v]")


def test_geometry_of_a_stacked_q360_frame():
    # 3840x7680, circles ~3920 px: the 3840 px crop is 186.09° of the 190° lens.
    assert fisheye.layout_of(3840, 7680) == "tb"
    assert fisheye.output_size(3840, 7680) == (2880, 5760)
    graph = fisheye.filter_graph(3840, 7680)
    assert "crop=3840:3840:0:0," in graph
    assert "crop=3840:3840:0:3840," in graph
    assert "ih_fov=186.09:iv_fov=186.09:w=2880:h=2880" in graph
    assert graph.endswith("[top][bottom]vstack,setsar=1[v]")


def test_small_frames_keep_their_resolution():
    # Below the cap the eye is the circle's own size (0.979 x 512 = 501), kept even.
    assert fisheye.output_size(*FRAME) == (1000, 500)


def test_raw_path_is_hidden_and_not_a_part_file():
    raw = fisheye.raw_path(Path("output/uploads/clip-123.mp4"))
    assert raw == Path("output/uploads/.clip-123.fisheye")
    assert not raw.name.endswith(".part")


@needs_ffmpeg
def test_converts_a_dual_fisheye_video_to_side_by_side(tmp_path):
    frame = tmp_path / "frame.png"
    _dual_fisheye_frame(frame)
    src = tmp_path / "raw.mp4"
    _dual_fisheye_video(src, frame)
    dst = tmp_path / "sbs.mp4"

    fisheye.convert(src, dst)

    streams = _streams(dst)
    video = next(s for s in streams if s["codec_type"] == "video")
    assert (video["codec_name"], video["codec_tag_string"]) == ("hevc", "hvc1")
    assert any(s["codec_type"] == "audio" for s in streams), "audio must survive"
    _assert_eyes(_first_frame(dst, tmp_path / "out.png"))


@needs_ffmpeg
def test_converts_stacked_dual_fisheye_to_top_bottom(tmp_path):
    frame = tmp_path / "frame.png"
    _stacked_fisheye_frame(frame)
    src = tmp_path / "raw.mp4"
    _dual_fisheye_video(src, frame)
    dst = tmp_path / "tb.mp4"

    fisheye.convert(src, dst)

    _assert_stacked_eyes(_first_frame(dst, tmp_path / "out.png"))


@needs_ffmpeg
def test_rejects_a_square_frame(tmp_path):
    # Two circles side by side are wider than tall, stacked ones taller than wide.
    src = tmp_path / "frame.png"
    Image.new("RGB", (512, 512)).save(src)
    with pytest.raises(RuntimeError):
        fisheye.convert(src, tmp_path / "out.mp4")
    assert not (tmp_path / "out.mp4").exists()


def test_a_withdrawn_conversion_kills_ffmpeg(tmp_path, monkeypatch):
    monkeypatch.setattr(fisheye.SM, "probe_media_info", lambda src: {"width": 8192, "height": 4320, "duration_ms": 60000})
    popen = subprocess.Popen
    # A conversion that would run for a minute.
    monkeypatch.setattr(fisheye.subprocess, "Popen", lambda cmd, **kw: popen(["sleep", "60"], **kw))

    started = time.monotonic()
    with pytest.raises(fisheye.Cancelled):
        fisheye.convert(tmp_path / "raw.mp4", tmp_path / "out.mp4", cancelled=lambda: True)
    assert time.monotonic() - started < 5


# ─── Publishing a dual-fisheye upload ───────────────────────────────────

PASSWORD = "correct horse battery staple 2026"
FISHEYE_POST = {"kind": "video", "projection": "equirect180", "stereo_layout": "sbs", "fisheye": True}


@pytest.fixture
def client(tmp_path, monkeypatch):
    # Serializers resolve media under ./output like the server does.
    monkeypatch.chdir(tmp_path)
    (tmp_path / "output").mkdir()
    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret-for-hmac-cookies")
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setattr(uploads, "OUTPUT_DIR", Path("output"))
    monkeypatch.setattr(uploads, "UPLOAD_DIR", Path("output") / "uploads")
    # Background jobs run inline unless a test queues them.
    monkeypatch.setattr(uploads, "_submit_derived_assets", lambda fn: fn())
    engine = create_engine("sqlite:///" + str(tmp_path / "fisheye.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr(database, "SessionLocal", Session)
    application = FastAPI()
    for router in (social.router, uploads.router, image_router.router):
        application.include_router(router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    with TestClient(application) as test_client:
        test_client.testing_session = Session
        yield test_client
    engine.dispose()


@pytest.fixture(autouse=True)
def _clear_stages():
    yield
    image_router.STAGED_UPLOADS.clear()
    video_router.STAGED_UPLOADS.clear()


def _register(client, username):
    response = register_verified(client, json={
        "email": f"{username}@example.com", "username": username,
        "password": PASSWORD, "accept_terms": True, "display_name": username,
    })
    assert response.status_code == 200, response.text
    return response.json()["user"]


def _publish(client, body):
    return client.post("/api/uploads/publish", json=body, headers={"x-csrf-token": client.cookies.get("echo_csrf")})


def _stage_fisheye(tmp_path, user, name):
    frame = tmp_path / f"{name}.png"
    _dual_fisheye_frame(frame)
    video = tmp_path / f"{name}.mp4"
    _dual_fisheye_video(video, frame)
    video_router.STAGED_UPLOADS[name] = (str(video), time.time(), f"user:{user['id']}")
    return name


def _post_count(client, user):
    with client.testing_session() as db:
        return db.get(User, user["id"]).post_count


@needs_ffmpeg
def test_fisheye_post_stays_hidden_until_converted(client, tmp_path, monkeypatch):
    queued = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "fisheye_owner")
    stage = _stage_fisheye(tmp_path, user, "canon")

    response = _publish(client, {**FISHEYE_POST, "title": "Canon", "stage_id": stage})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["processing"] is True
    # Nothing to link yet.
    assert (body["media_url"], body["preview_url"], body["poster_url"]) == (None, None, None)
    assert body["meta"]["url"] is None and body["meta"]["processing"] is True
    dest = Path("output") / body["rel_path"]
    raw = fisheye.raw_path(dest)
    assert dest.suffix == ".mp4"
    assert raw.is_file() and not dest.exists()
    assert len(queued) == 1
    with client.testing_session() as db:
        assert db.get(Post, body["post_id"]).status == "processing"
    assert _post_count(client, user) == 0
    # Its owner sees it converting, with no media to open.
    mine = client.get(f"/api/posts/{body['post_id']}").json()["post"]
    assert (mine["status"], mine["processing"], mine["url"], mine["poster_url"]) == ("processing", True, None, None)
    # Its owner's profile lists it apart, as converting.
    profile = client.get("/api/users/fisheye_owner/posts").json()
    assert profile["items"] == []
    assert [(item["id"], item["status"], item["processing"]) for item in profile["pending"]] == [
        (body["post_id"], "processing", True)
    ]
    # Nobody else sees it yet: not its page, the profile grid or the media scan.
    client.cookies.clear()
    assert client.get(f"/api/posts/{body['post_id']}").status_code == 404
    assert client.get("/api/users/fisheye_owner/posts").json() == {"items": [], "next_cursor": None, "pending": []}
    assert reels._build_payload(list(media.scan_output_media("output")), "h264") == []

    queued.pop()()

    assert not raw.exists()
    video = next(s for s in _streams(dest) if s["codec_type"] == "video")
    assert (video["codec_name"], video["width"], video["height"]) == ("hevc", 1000, 500)
    _assert_eyes(_first_frame(dest, tmp_path / "out.png"))
    with client.testing_session() as db:
        post = db.get(Post, body["post_id"])
        assert (post.status, post.width, post.height) == ("published", 1000, 500)
        card = post_card(post, db)
    assert (card["stereo_layout"], card["projection"]) == ("sbs", "equirect180")
    # The background job also built the left-eye 2D rendition.
    assert card["stereo_crop"] is False
    assert card["url"].endswith("-mono.mp4")
    assert _post_count(client, user) == 1
    assert client.get(f"/api/posts/{body['post_id']}").status_code == 200
    published = client.get("/api/users/fisheye_owner/posts").json()
    assert ([item["id"] for item in published["items"]], published["pending"]) == ([body["post_id"]], [])


@needs_ffmpeg
def test_failed_fisheye_conversion_shows_its_owner_a_failed_post(client, tmp_path, monkeypatch):
    def broken(src, dst, **kwargs):
        Path(dst).write_bytes(b"half an mp4")
        raise RuntimeError("ffmpeg fisheye conversion failed (1)")

    monkeypatch.setattr(fisheye, "convert", broken)
    user = _register(client, "fisheye_fail")
    stage = _stage_fisheye(tmp_path, user, "broken")

    response = _publish(client, {**FISHEYE_POST, "title": "Broken", "stage_id": stage})
    assert response.status_code == 200, response.text
    body = response.json()
    dest = Path("output") / body["rel_path"]
    with client.testing_session() as db:
        post = db.get(Post, body["post_id"])
        assert (post.status, post.deleted_at) == ("failed", None)
    assert _post_count(client, user) == 0
    assert not dest.exists()
    assert not fisheye.raw_path(dest).exists()
    assert not media._part_path(dest).exists()
    assert not media.derived_pending(dest)
    assert list((Path("output") / "uploads").iterdir()) == []
    # Its owner sees why it never appeared, and can clear it away.
    mine = client.get(f"/api/posts/{body['post_id']}").json()["post"]
    assert (mine["status"], mine["processing"], mine["url"]) == ("failed", False, None)
    profile = client.get("/api/users/fisheye_fail/posts").json()
    assert profile["items"] == []
    assert [(item["id"], item["status"]) for item in profile["pending"]] == [(body["post_id"], "failed")]
    deleted = client.delete(f"/api/posts/{body['post_id']}", headers={"x-csrf-token": client.cookies.get("echo_csrf")})
    assert deleted.status_code == 200, deleted.text
    assert client.get(f"/api/posts/{body['post_id']}").status_code == 404
    assert client.get("/api/users/fisheye_fail/posts").json()["pending"] == []
    assert _post_count(client, user) == 0


def _csrf(client):
    return {"x-csrf-token": client.cookies.get("echo_csrf")}


def _publish_queued(client, tmp_path, monkeypatch, username):
    queued = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, username)
    response = _publish(client, {**FISHEYE_POST, "title": username, "stage_id": _stage_fisheye(tmp_path, user, username)})
    assert response.status_code == 200, response.text
    body = response.json()
    return user, body, Path("output") / body["rel_path"], queued


@needs_ffmpeg
def test_a_storage_error_retries_and_keeps_the_upload(client, tmp_path, monkeypatch):
    monkeypatch.setattr(uploads, "FISHEYE_COMMIT_RETRY_S", (0, 0))
    commit = uploads.media_store.commit
    calls = []

    def flaky(part, dest):
        calls.append(dest)
        if len(calls) <= 2:
            raise uploads.media_store.MediaStoreError("R2 is down")
        commit(part, dest)

    monkeypatch.setattr(uploads.media_store, "commit", flaky)
    user, body, dest, queued = _publish_queued(client, tmp_path, monkeypatch, "fisheye_flaky")

    queued.pop()()

    # Two failed tries, then the stored one; later commits are the 2D rendition's.
    assert [Path(target) for target in calls[:3]] == [dest] * 3
    with client.testing_session() as db:
        assert db.get(Post, body["post_id"]).status == "published"
    assert dest.is_file() and not fisheye.raw_path(dest).exists()
    assert _post_count(client, user) == 1


@needs_ffmpeg
def test_a_storage_outage_leaves_the_post_processing_for_the_next_boot(client, tmp_path, monkeypatch):
    monkeypatch.setattr(uploads, "FISHEYE_COMMIT_RETRY_S", (0, 0))
    commit = uploads.media_store.commit

    def down(part, dest):
        raise uploads.media_store.MediaStoreError("R2 is down")

    monkeypatch.setattr(uploads.media_store, "commit", down)
    user, body, dest, queued = _publish_queued(client, tmp_path, monkeypatch, "fisheye_outage")

    queued.pop()()

    with client.testing_session() as db:
        assert db.get(Post, body["post_id"]).status == "processing"
    raw = fisheye.raw_path(dest)
    assert raw.is_file() and not dest.exists() and not media._part_path(dest).exists()
    assert not media.derived_pending(dest)

    # Storage is back after a restart.
    monkeypatch.setattr(uploads.media_store, "commit", commit)
    assert uploads.requeue_missing_derived() == 1
    queued.pop()()
    with client.testing_session() as db:
        assert db.get(Post, body["post_id"]).status == "published"
    assert dest.is_file() and not raw.exists() and not fisheye.tries_path(raw).exists()
    assert _post_count(client, user) == 1


@needs_ffmpeg
def test_owner_deletes_a_queued_conversion(client, tmp_path, monkeypatch):
    converted = []
    monkeypatch.setattr(fisheye, "convert", lambda *a, **kw: converted.append(a))
    user, body, dest, queued = _publish_queued(client, tmp_path, monkeypatch, "fisheye_cancel")

    response = client.delete(f"/api/posts/{body['post_id']}", headers=_csrf(client))
    assert response.status_code == 200, response.text
    assert not fisheye.raw_path(dest).exists()
    queued.pop()()

    assert converted == []
    with client.testing_session() as db:
        assert db.get(Post, body["post_id"]).status == "deleted"
    assert _post_count(client, user) == 0
    assert list((Path("output") / "uploads").iterdir()) == []


@needs_ffmpeg
def test_owner_deletes_a_running_conversion(client, tmp_path, monkeypatch):
    user, body, dest, queued = _publish_queued(client, tmp_path, monkeypatch, "fisheye_stop")

    def running(src, dst, *, layout=None, cancelled):
        Path(dst).write_bytes(b"half an mp4")
        # The owner deletes the post while ffmpeg runs.
        assert client.delete(f"/api/posts/{body['post_id']}", headers=_csrf(client)).status_code == 200
        assert cancelled()
        raise fisheye.Cancelled("withdrawn")

    monkeypatch.setattr(fisheye, "convert", running)
    queued.pop()()

    with client.testing_session() as db:
        assert db.get(Post, body["post_id"]).status == "deleted"
    assert _post_count(client, user) == 0
    assert list((Path("output") / "uploads").iterdir()) == []


@needs_ffmpeg
def test_a_converting_post_keeps_its_180_side_by_side_view(client, tmp_path, monkeypatch):
    _user, body, _dest, _queued = _publish_queued(client, tmp_path, monkeypatch, "fisheye_patch")
    url = f"/api/posts/{body['post_id']}"

    for change in ({"projection": "flat"}, {"stereo_layout": "tb"}):
        response = client.patch(url, json=change, headers=_csrf(client))
        assert response.status_code == 409, response.text
    renamed = client.patch(url, json={"title": "Renamed", "projection": "equirect180"}, headers=_csrf(client))
    assert renamed.status_code == 200, renamed.text
    assert (renamed.json()["post"]["title"], renamed.json()["post"]["status"]) == ("Renamed", "processing")
    with client.testing_session() as db:
        post = db.get(Post, body["post_id"])
        assert (post.projection, post.stereo_layout, post.status) == ("equirect180", "sbs", "processing")

    # Nobody else can see, edit or delete it.
    _register(client, "fisheye_other")
    assert client.get(url).status_code == 404
    assert client.patch(url, json={"title": "Mine now"}, headers=_csrf(client)).status_code == 404
    assert client.delete(url, headers=_csrf(client)).status_code == 404


@needs_ffmpeg
def test_staff_removal_of_a_converting_post_keeps_the_count(client, tmp_path, monkeypatch):
    from server.social import staff

    user, body, _dest, _queued = _publish_queued(client, tmp_path, monkeypatch, "fisheye_staff")
    with client.testing_session() as db:
        assert staff.remove_target(db, "post", body["post_id"])
        db.commit()
    assert _post_count(client, user) == 0


@needs_ffmpeg
def test_upload_log_says_converting_not_published(client, tmp_path, monkeypatch):
    events = []
    monkeypatch.setattr(uploads.upload_log, "record", lambda trace, name, **kw: events.append(name))
    _publish_queued(client, tmp_path, monkeypatch, "fisheye_log")
    assert "fisheye_queued" in events and "publish" not in events
    assert uploads.upload_log.STATUS_BY_EVENT["fisheye_queued"] == "processing"


@needs_ffmpeg
@pytest.mark.parametrize("change", [
    {"projection": "flat"},
    {"stereo_layout": "mono"},  # no single circle in the middle of a dual-fisheye frame
    {"stereo_layout": "tb"},
    {"stage_id": None, "job_id": "job-123"},
])
def test_fisheye_needs_a_staged_180_side_by_side_video(client, tmp_path, change):
    user = _register(client, "fisheye_rules")
    stage = _stage_fisheye(tmp_path, user, "rules")

    response = _publish(client, {**FISHEYE_POST, "title": "Rules", "stage_id": stage, **change})
    assert response.status_code == 422, response.text
    with client.testing_session() as db:
        assert db.query(Post).count() == 0


@needs_ffmpeg
def test_stacked_fisheye_posts_as_180_top_bottom(client, tmp_path, monkeypatch):
    queued = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "fisheye_stacked")
    frame = tmp_path / "q360.png"
    _stacked_fisheye_frame(frame)
    video = tmp_path / "q360.mp4"
    _dual_fisheye_video(video, frame)
    video_router.STAGED_UPLOADS["q360"] = (str(video), time.time(), f"user:{user['id']}")

    # Stacked circles never post as side-by-side.
    wrong = _publish(client, {**FISHEYE_POST, "title": "Q", "stage_id": "q360"})
    assert wrong.status_code == 422 and "512x1024" in wrong.json()["detail"]

    response = _publish(client, {**FISHEYE_POST, "stereo_layout": "tb", "title": "Q", "stage_id": "q360"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["processing"] is True
    built = []
    monkeypatch.setattr(uploads, "_build_stereo_video_assets", lambda dest, layout, **kw: built.append((layout, kw)))
    queued.pop()()
    # The 2D view and posters come from the top (left) eye.
    assert built == [("tb", {"projection": "equirect180"})]

    dest = Path("output") / body["rel_path"]
    _assert_stacked_eyes(_first_frame(dest, tmp_path / "out.png"))
    with client.testing_session() as db:
        post = db.get(Post, body["post_id"])
        assert (post.status, post.projection, post.stereo_layout, post.width, post.height) == (
            "published", "equirect180", "tb", 512, 1024,
        )


def test_fisheye_rule_names_the_layout_it_needs(client):
    _register(client, "fisheye_words")
    response = _publish(client, {**FISHEYE_POST, "title": "Words", "stage_id": "none", "projection": "flat"})
    assert response.status_code == 422
    assert "equirect180" in response.json()["detail"] and "sbs" in response.json()["detail"]


def test_fisheye_rule_takes_staged_and_upscaled_files():
    # A video or photo may come from its stage or from an upscale: the
    # upscaled circles are converted.
    for kind in ("video", "image"):
        for pointer in ({"stage_id": "stage"}, {"stage_id": None, "job_id": "job-123"}):
            uploads._check_fisheye(uploads.PublishRequest(**{**FISHEYE_POST, "title": "Either", "kind": kind, **pointer}))


@needs_ffmpeg
def test_an_upscaled_fisheye_video_converts_at_its_larger_size(client, tmp_path, monkeypatch):
    from server.jobs import JobStatus, job_manager

    queued = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "fisheye_upscaled")
    frame = tmp_path / "frame.png"
    _dual_fisheye_frame(frame)
    video = tmp_path / "staged.mp4"
    _dual_fisheye_video(video, frame)
    # The upscale's result: the whole frame at twice the size, both circles in place.
    upscaled = tmp_path / "upscaled.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", str(video), "-vf", "scale=2048:1024",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "copy", str(upscaled)],
        check=True,
    )
    job_id = "fisheyeupjob1"
    job_manager.create_job(kind="video", owner_id=user["id"], job_id=job_id)
    record = job_manager.get_job(job_id)
    with record._lock:
        record.status = JobStatus.COMPLETE
        record.result = {"path": str(upscaled), "upscaled": True, "stereo_layout": "sbs", "projection": "equirect180"}
    try:
        response = _publish(client, {**FISHEYE_POST, "title": "Upscaled", "job_id": job_id})
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["processing"] is True
        dest = Path("output") / body["rel_path"]
        assert fisheye.raw_path(dest).is_file() and not dest.exists()

        queued.pop()()

        video_stream = next(s for s in _streams(dest) if s["codec_type"] == "video")
        # The staged file converts to 1000x500; twice the circles, twice the eyes.
        assert (video_stream["width"], video_stream["height"]) == (2004, 1002)
        _assert_eyes(_first_frame(dest, tmp_path / "out.png").resize((1000, 500)))
        with client.testing_session() as db:
            post = db.get(Post, body["post_id"])
            assert (post.status, post.projection, post.stereo_layout) == ("published", "equirect180", "sbs")
            assert (post.width, post.height) == (2004, 1002)
    finally:
        job_manager.discard_job(job_id)


@needs_ffmpeg
def test_fisheye_rejects_a_frame_that_is_not_two_circles_wide(client, tmp_path):
    user = _register(client, "fisheye_tall")
    tall = tmp_path / "tall.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=256x512:d=1:r=10",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", str(tall)],
        check=True,
    )
    video_router.STAGED_UPLOADS["tall"] = (str(tall), time.time(), f"user:{user['id']}")

    response = _publish(client, {**FISHEYE_POST, "title": "Tall", "stage_id": "tall"})
    assert response.status_code == 422
    assert "256x512" in response.json()["detail"]
    with client.testing_session() as db:
        assert db.query(Post).count() == 0
    assert not (Path("output") / "uploads").exists() or list((Path("output") / "uploads").iterdir()) == []


@needs_ffmpeg
def test_boot_requeues_a_fisheye_conversion_a_restart_lost(client, tmp_path, monkeypatch):
    queued = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "fisheye_boot")
    ids, dests = {}, {}
    for name in ("kept", "lost"):
        response = _publish(client, {**FISHEYE_POST, "title": name, "stage_id": _stage_fisheye(tmp_path, user, name)})
        assert response.status_code == 200, response.text
        ids[name] = response.json()["post_id"]
        dests[name] = Path("output") / response.json()["rel_path"]
    # A restart drops the queued jobs and the in-memory pending marks.
    queued.clear()
    for dest in dests.values():
        media.clear_derived_pending(dest)
    fisheye.raw_path(dests["lost"]).unlink()

    assert uploads.requeue_missing_derived() == 1
    with client.testing_session() as db:
        assert db.get(Post, ids["lost"]).status == "failed"
        assert db.get(Post, ids["kept"]).status == "processing"

    queued.pop()()
    with client.testing_session() as db:
        assert db.get(Post, ids["kept"]).status == "published"
    assert dests["kept"].is_file() and not fisheye.raw_path(dests["kept"]).exists()
    assert _post_count(client, user) == 1


@needs_ffmpeg
def test_boot_fails_a_conversion_that_keeps_crashing(client, tmp_path, monkeypatch):
    _user, body, dest, queued = _publish_queued(client, tmp_path, monkeypatch, "fisheye_crash")
    queued.clear()
    media.clear_derived_pending(dest)
    raw = fisheye.raw_path(dest)
    # Each start counts; a crash leaves the count behind.
    fisheye.tries_path(raw).write_text(str(uploads.FISHEYE_MAX_ATTEMPTS))

    assert uploads.requeue_missing_derived() == 0
    assert queued == []
    with client.testing_session() as db:
        assert db.get(Post, body["post_id"]).status == "failed"
    assert not raw.exists() and not fisheye.tries_path(raw).exists()


@needs_ffmpeg
def test_boot_sweeps_raw_files_with_no_converting_post(client, tmp_path, monkeypatch):
    _user, body, dest, queued = _publish_queued(client, tmp_path, monkeypatch, "fisheye_sweep")
    queued.clear()
    media.clear_derived_pending(dest)
    uploads_dir = Path("output") / "uploads"
    orphan = uploads_dir / ".gone-20260101-000000-abcdef.fisheye"
    orphan.write_bytes(b"raw")
    fisheye.tries_path(orphan).write_text("1")
    stray_tries = uploads_dir / ".older.fisheye.tries"
    stray_tries.write_text("2")

    # A young raw file may belong to a publish still in flight.
    uploads.requeue_missing_derived()
    assert orphan.exists()

    queued.clear()
    media.clear_derived_pending(dest)
    monkeypatch.setattr(uploads, "FISHEYE_ORPHAN_GRACE_S", 0)
    uploads.requeue_missing_derived()
    assert not orphan.exists() and not fisheye.tries_path(orphan).exists()
    assert not stray_tries.exists()
    # The converting post keeps its raw file.
    assert fisheye.raw_path(dest).is_file()


# ─── One circle (a circular fisheye lens) and fisheye photos ────────────────

SINGLE = (768, 512)
SINGLE_CIRCLE = (230, 140, 40)


def _single_fisheye_frame(path: Path, size=SINGLE, share=0.97) -> None:
    """One image circle in the middle of a 3:2 frame, a little smaller than
    its height, with a white dot 45° right of centre (180° lens)."""
    width, height = size
    side = share * min(size)
    img = Image.new("RGB", size, (0, 0, 0))
    draw = ImageDraw.Draw(img)
    dot = (45 / (fisheye.FOV_SINGLE / 2)) * (side / 2)
    cx, cy = width / 2, height / 2
    draw.ellipse([cx - side / 2, cy - side / 2, cx + side / 2, cy + side / 2], fill=SINGLE_CIRCLE)
    draw.ellipse([cx + dot - 6, cy - 6, cx + dot + 6, cy + 6], fill=(255, 255, 255))
    img.save(path)


def _assert_single_eye(img: Image.Image) -> None:
    eye = img.size[0]
    assert img.size == (eye, eye)
    row = eye // 2
    assert _close(img.getpixel((eye // 4, row)), SINGLE_CIRCLE)
    # The measured circle is remapped at 180°: 45° right lands three quarters across,
    # and the circle's rim meets the edge of the view (no black band).
    brightest = max(range(eye), key=lambda x: sum(img.getpixel((x, row))))
    assert abs(brightest - 3 * eye / 4) <= eye * 0.03, brightest
    assert _close(img.getpixel((3, row)), SINGLE_CIRCLE, tol=70)


def test_geometry_of_a_single_circle_frame():
    assert fisheye.output_size(6000, 4000, layout="mono") == (2880, 2880)
    assert fisheye.output_size(6000, 4000, layout="mono", eye_max=fisheye.EYE_MAX_PHOTO) == (4000, 4000)
    graph = fisheye.filter_graph(6000, 4000, layout="mono", circle=0.97)
    # The square around the middle; a black ring round the circle widens the crop's angle.
    assert graph.startswith("[0:v]crop=4000:4000:1000:0,")
    assert "ih_fov=185.57:iv_fov=185.57:w=2880:h=2880" in graph
    assert fisheye.filter_graph(4000, 6000, layout="mono").startswith("[0:v]crop=4000:4000:0:1000,")


@needs_ffmpeg
def test_single_circle_photo_converts_to_a_180_eye(tmp_path):
    src = tmp_path / "circle.jpg"
    _single_fisheye_frame(src)
    assert abs(fisheye.measure_circle(Image.open(src).convert("RGB")) - 0.97) < 0.02
    out = tmp_path / "out.jpg"
    fisheye.convert_image(src, out, "mono")
    img = Image.open(out).convert("RGB")
    assert img.size == (512, 512)
    _assert_single_eye(img)


@needs_ffmpeg
def test_dual_fisheye_photos_convert_like_their_videos(tmp_path):
    side, stacked = tmp_path / "pair.png", tmp_path / "stacked.png"
    _dual_fisheye_frame(side)
    _stacked_fisheye_frame(stacked)
    fisheye.convert_image(side, tmp_path / "pair.jpg", "sbs")
    fisheye.convert_image(stacked, tmp_path / "stacked.jpg", "tb")
    _assert_eyes(Image.open(tmp_path / "pair.jpg").convert("RGB"))
    _assert_stacked_eyes(Image.open(tmp_path / "stacked.jpg").convert("RGB"))
    with pytest.raises(RuntimeError):
        fisheye.convert_image(side, tmp_path / "bad.jpg", "tb")


@needs_ffmpeg
def test_single_circle_video_converts_to_a_180_eye(tmp_path):
    frame, video = tmp_path / "circle.png", tmp_path / "circle.mp4"
    _single_fisheye_frame(frame)
    _dual_fisheye_video(video, frame)
    out = tmp_path / "out.mp4"
    fisheye.convert(video, out, layout="mono")
    _assert_single_eye(_first_frame(out, tmp_path / "out.png"))


@needs_ffmpeg
def test_single_fisheye_photo_posts_as_180_now(client, tmp_path):
    user = _register(client, "fisheye_photo")
    src = tmp_path / "circle.jpg"
    _single_fisheye_frame(src)
    image_router.STAGED_UPLOADS["circle"] = (str(src), time.time(), f"user:{user['id']}")
    body = {"kind": "image", "projection": "equirect180", "stereo_layout": "mono", "fisheye": True, "title": "Circle", "stage_id": "circle"}

    response = _publish(client, body)
    assert response.status_code == 200, response.text
    stored = Path("output") / response.json()["rel_path"]
    assert stored.suffix == ".jpg" and not response.json()["processing"]
    _assert_single_eye(Image.open(stored).convert("RGB"))
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert (post.status, post.projection, post.stereo_layout or "mono") == ("published", "equirect180", "mono")
    assert not list((Path("output") / "uploads").glob(".fisheye-*"))


@needs_ffmpeg
def test_a_photo_without_a_circle_is_not_posted_as_single_fisheye(client, tmp_path):
    user = _register(client, "fisheye_plain")
    src = tmp_path / "plain.jpg"
    Image.new("RGB", SINGLE, (120, 160, 200)).save(src)
    image_router.STAGED_UPLOADS["plain"] = (str(src), time.time(), f"user:{user['id']}")
    body = {"kind": "image", "projection": "equirect180", "stereo_layout": "mono", "fisheye": True, "title": "Plain", "stage_id": "plain"}
    response = _publish(client, body)
    assert response.status_code == 422
    assert "image circle" in response.json()["detail"]
    with client.testing_session() as db:
        assert db.query(Post).count() == 0


@needs_ffmpeg
def test_single_fisheye_video_converts_in_the_background_as_mono(client, tmp_path, monkeypatch):
    queued, layouts = [], []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "fisheye_single_video")
    frame, video = tmp_path / "circle.png", tmp_path / "circle.mp4"
    _single_fisheye_frame(frame)
    _dual_fisheye_video(video, frame)
    video_router.STAGED_UPLOADS["single"] = (str(video), time.time(), f"user:{user['id']}")

    response = _publish(client, {**FISHEYE_POST, "stereo_layout": "mono", "title": "Single", "stage_id": "single"})
    assert response.status_code == 200, response.text
    assert response.json()["processing"]
    convert = fisheye.convert
    monkeypatch.setattr(fisheye, "convert", lambda src, dst, *, layout=None, cancelled=None: (layouts.append(layout), convert(src, dst, layout=layout, cancelled=cancelled)))
    built = []
    monkeypatch.setattr(uploads, "_build_stereo_video_assets", lambda *a, **kw: built.append("stereo"))
    monkeypatch.setattr(uploads, "_build_video_assets", lambda *a, **kw: built.append("2d"))
    queued.pop(0)()
    assert layouts == ["mono"]
    # One eye: its posters and previews are those of any 2D video.
    assert built == ["2d"]
    stored = Path("output") / response.json()["rel_path"]
    _assert_single_eye(_first_frame(stored, tmp_path / "stored.png"))
    with client.testing_session() as db:
        assert db.query(Post).one().status == "published"


@needs_ffmpeg
def test_a_restart_reconverts_a_single_fisheye_video_as_mono(client, tmp_path, monkeypatch):
    queued, layouts = [], []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "fisheye_single_boot")
    frame, video = tmp_path / "circle.png", tmp_path / "circle.mp4"
    _single_fisheye_frame(frame)
    _dual_fisheye_video(video, frame)
    video_router.STAGED_UPLOADS["boot"] = (str(video), time.time(), f"user:{user['id']}")
    response = _publish(client, {**FISHEYE_POST, "stereo_layout": "mono", "title": "Boot", "stage_id": "boot"})
    assert response.status_code == 200, response.text
    # The server stops before the job runs.
    queued.clear()
    media.clear_derived_pending(Path("output") / response.json()["rel_path"])

    monkeypatch.setattr(fisheye, "convert", lambda src, dst, *, layout=None, cancelled=None: layouts.append(layout) or Path(dst).write_bytes(b"x"))
    assert uploads.requeue_missing_derived() == 1
    queued.pop(0)()
    assert layouts == ["mono"]


@needs_ffmpeg
def test_converted_fisheye_videos_get_2d_assets_from_the_right_picture(client, tmp_path, monkeypatch):
    queued = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    monkeypatch.setattr(uploads, "_submit_captions", lambda dest: None)
    user = _register(client, "fisheye_assets")
    stacked_png, stacked = tmp_path / "q360.png", tmp_path / "q360.mp4"
    _stacked_fisheye_frame(stacked_png)
    _dual_fisheye_video(stacked, stacked_png)
    single_png, single = tmp_path / "circle.png", tmp_path / "circle.mp4"
    _single_fisheye_frame(single_png)
    _dual_fisheye_video(single, single_png)
    video_router.STAGED_UPLOADS["tb"] = (str(stacked), time.time(), f"user:{user['id']}")
    video_router.STAGED_UPLOADS["one"] = (str(single), time.time(), f"user:{user['id']}")

    tb = _publish(client, {**FISHEYE_POST, "stereo_layout": "tb", "title": "TB", "stage_id": "tb"}).json()
    queued.pop()()
    one = _publish(client, {**FISHEYE_POST, "stereo_layout": "mono", "title": "One", "stage_id": "one"}).json()
    queued.pop()()

    # Stacked: the 2D copy is the top (left) eye, a square, not half of both.
    tb_dest = Path("output") / tb["rel_path"]
    left = _first_frame(media.mono_sibling_path(str(tb_dest)), tmp_path / "left.png")
    assert left.size[0] == left.size[1]
    assert _close(left.getpixel((left.size[0] // 4, left.size[1] // 2)), TOP_CIRCLE)
    # One circle: the whole frame is the 2D picture, with a poster of its own.
    one_dest = Path("output") / one["rel_path"]
    assert not media.mono_sibling_path(str(one_dest)).exists()
    assert media.explore_poster_path(str(one_dest)).is_file()


@needs_ffmpeg
def test_a_single_fisheye_video_with_a_dark_middle_still_posts(client, tmp_path, monkeypatch):
    # The publish check votes over the same frames as the stage, so a clip
    # dark at its middle (a cut, a tunnel) is not refused after being pre-ticked.
    monkeypatch.setattr(uploads, "_submit_derived_assets", lambda job: None)
    user = _register(client, "fisheye_dark_middle")
    frame, video = tmp_path / "circle.png", tmp_path / "dark.mp4"
    _single_fisheye_frame(frame)
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-loop", "1", "-i", str(frame), "-t", "2", "-r", "10",
         "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='between(t,0.8,1.2)'",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", str(video)],
        check=True,
    )
    video_router.STAGED_UPLOADS["dark"] = (str(video), time.time(), f"user:{user['id']}")
    response = _publish(client, {**FISHEYE_POST, "stereo_layout": "mono", "title": "Dark", "stage_id": "dark"})
    assert response.status_code == 200, response.text


# A back-to-back 360° camera: two circles of different scenes, each lens
# FOV_360 wide, made from a known 360° picture with ffmpeg's own dual-fisheye
# output (so it proves the plumbing, not a real camera's lens model).
B2B = (512, 256)


def _sphere(path: Path) -> Image.Image:
    from test_stereo_detect import scene

    img = scene(*B2B, 3)
    img.save(path)
    return img


def _back_to_back_frame(
    path: Path, sphere: Path, layout: str = "sbs", share: float = 1.0, size=None, fov: float = fisheye.FOV_360,
) -> None:
    """The 360° picture *sphere* as two back-to-back circles on black,
    side by side ("sbs") or stacked ("tb"), each *share* of its half's
    shorter side across (over 1: clipped by the frame) and *fov* degrees
    wide, in a frame of *size* (default 2:1 or 1:2). The first circle looks ahead."""
    raw = path.with_name(f"{path.stem}-raw.png")
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", str(sphere),
         "-vf", f"v360=e:dfisheye:h_fov={fov}:v_fov={fov}:w={B2B[0]}:h={B2B[1]}", "-frames:v", "1", str(raw)],
        check=True,
    )
    side = B2B[1]
    width, height = size or ((2 * side, side) if layout == "sbs" else (side, 2 * side))
    half = (width // 2, height) if layout == "sbs" else (width, height // 2)
    across = round(share * min(half))
    frame = Image.open(raw).convert("RGB")
    mask = Image.new("L", (across, across), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, across - 1, across - 1), fill=255)
    out = Image.new("RGB", (width, height))
    for index in range(2):
        # ffmpeg's dual-fisheye output puts the view ahead in its right
        # circle; a camera's file holds it in the first.
        circle = frame.crop(((1 - index) * side, 0, (2 - index) * side, side)).resize((across, across))
        x, y = (half[0] - across) // 2, (half[1] - across) // 2
        out.paste(circle, (index * half[0] + x, y) if layout == "sbs" else (x, index * half[1] + y), mask)
    out.save(path)



def _theta_frame(path: Path, sphere: Path) -> None:
    """The 360° picture *sphere* as a Ricoh Theta S file holds it: two
    back-to-back circles, each filling the top of its half over a black band
    (16:9), the lenses lying on their side (a quarter turn)."""
    raw = path.with_name(f"{path.stem}-raw.png")
    fov = fisheye.FOV_360
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", str(sphere),
         "-vf", f"v360=e:dfisheye:h_fov={fov}:v_fov={fov}:roll={-fisheye.ROLL_TOP}:w={B2B[0]}:h={B2B[1]}",
         "-frames:v", "1", str(raw)],
        check=True,
    )
    side = B2B[1]
    frame = Image.open(raw).convert("RGB")
    mask = Image.new("L", (side, side), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, side - 1, side - 1), fill=255)
    out = Image.new("RGB", (2 * side, round(side * 9 / 8)))
    for index in range(2):
        out.paste(frame.crop(((1 - index) * side, 0, (2 - index) * side, side)), (index * side, 0), mask)
    out.save(path)

def _sphere_gap(img: Image.Image, sphere: Image.Image) -> float:
    """Mean grey-level difference of *img* from the 360° picture it was made from."""
    from PIL import ImageChops, ImageStat

    grey = lambda im: im.convert("L").resize(B2B)
    return ImageStat.Stat(ImageChops.difference(grey(img), grey(sphere))).mean[0]


def _assert_sphere(img: Image.Image, sphere: Image.Image) -> None:
    assert img.size[0] == 2 * img.size[1]
    gap = _sphere_gap(img, sphere)
    # Turned half a turn or mirrored, the picture is far off.
    from PIL import ImageChops

    assert gap < 6, gap
    assert _sphere_gap(ImageChops.offset(img, img.size[0] // 2, 0), sphere) > 3 * gap
    assert _sphere_gap(img.transpose(Image.FLIP_LEFT_RIGHT), sphere) > 3 * gap


def test_geometry_of_a_back_to_back_frame():
    assert fisheye.output_size(6080, 3040, layout="360") == (5760, 2880)
    assert fisheye.output_size(6080, 3040, layout="360", eye_max=fisheye.EYE_MAX_PHOTO) == (6080, 3040)
    assert fisheye.output_size(1440, 2880, layout="360") == (2880, 1440)
    graph = fisheye.filter_graph(1920, 960, layout="360")
    assert "[a]crop=960:960:0:0[first];[b]crop=960:960:960:0[second]" in graph
    assert "[first]v360=input=fisheye:output=equirect:ih_fov=190:iv_fov=190:w=1920:h=960[ahead]" in graph
    assert "[second]v360=input=fisheye:output=equirect:ih_fov=190:iv_fov=190:yaw=180:w=1920:h=960[behind]" in graph
    assert "[behind][ahead][seam]maskedmerge" in graph
    # Stacked: the bottom circle is the second; a smaller circle is cropped close.
    graph = fisheye.filter_graph(960, 1920, layout="360", circle=0.9)
    assert "[b]crop=864:864:48:1008[second]" in graph and "ih_fov=190" in graph
    with pytest.raises(RuntimeError):
        fisheye._check_frame(960, 960, "360")


@needs_ffmpeg
@pytest.mark.parametrize("fov", [188, 197])
def test_the_lens_fov_of_a_back_to_back_pair_is_fitted(tmp_path, fov):
    # Lenses wider or narrower than FOV_360 (made by ffmpeg's own
    # dual-fisheye output) are found within a degree, and used.
    sphere = _sphere(tmp_path / "sphere.png")
    frame, out = tmp_path / "b2b.png", tmp_path / "out.jpg"
    _back_to_back_frame(frame, tmp_path / "sphere.png", fov=fov)
    img = Image.open(frame).convert("RGB")
    assert abs(fisheye.fit_fov(img, fisheye.frame_circle(img, "360")) - fov) <= 1
    fisheye.convert_image(frame, out, "360")
    _assert_sphere(Image.open(out).convert("RGB"), sphere)


def test_no_lens_fov_is_fitted_on_a_blank_frame():
    assert fisheye.fit_fov(Image.new("RGB", (1024, 512), (128, 128, 128))) is None
    assert fisheye.fit_fov(Image.new("RGB", (1024, 512))) is None
    assert "ih_fov=190:" in fisheye.filter_graph(1024, 512, layout="360", fov=None)


def test_a_back_to_back_fov_spans_the_crop_of_a_clipped_circle():
    # Real clipped circles fit at 188-197 across the crop: no shrinking
    # below 180°, which would leave the seam out of both lenses.
    assert "ih_fov=190:" in fisheye.filter_graph(2000, 1000, layout="360", circle=1.06)


@needs_ffmpeg
def test_back_to_back_lenses_blend_across_the_seam(tmp_path):
    # A white lens ahead and a black one behind: the picture ramps from one
    # to the other over SEAM_BLEND degrees either side of the seam (90° to
    # each side of straight ahead), with no step.
    frame, out = tmp_path / "b2b.png", tmp_path / "out.png"
    img = Image.new("RGB", (1440, 720), "black")
    ImageDraw.Draw(img).ellipse((0, 0, 719, 719), fill="white")
    ImageDraw.Draw(img).ellipse((720, 0, 1439, 719), fill=(1, 1, 1))
    img.save(frame)
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", str(frame), "-filter_complex",
         fisheye.filter_graph(1440, 720, layout="360"), "-map", "[v]", "-frames:v", "1", str(out)],
        check=True,
    )
    pic = Image.open(out).convert("L")
    w, h = pic.size
    row = [pic.getpixel((x, h // 2)) for x in range(w)]
    deg = lambda lon: round((lon + 180) / 360 * w)
    assert row[deg(0)] > 240 and row[deg(180) - 1] < 15
    for side in (-1, 1):
        assert 100 < row[deg(side * 90)] < 155
        assert row[deg(side * (90 - fisheye.SEAM_BLEND - 1))] > 230
        assert row[deg(side * (90 + fisheye.SEAM_BLEND + 1))] < 25
        # A ramp, not a step: no two neighbours far apart across the seam.
        span = range(deg(side * 86), deg(side * 94), side)
        assert max(abs(row[x] - row[x + side]) for x in span) < 40


@needs_ffmpeg
@pytest.mark.parametrize("share", [0.9, 1.05])
def test_back_to_back_circles_of_another_size_are_measured(tmp_path, share):
    # Smaller than their half (a black ring), or clipped by it (a wider
    # lens, whose crop spans FOV_360): both still land where the 360°
    # picture had them.
    sphere = _sphere(tmp_path / "sphere.png")
    frame, out = tmp_path / "b2b.png", tmp_path / "out.jpg"
    _back_to_back_frame(frame, tmp_path / "sphere.png", share=share, fov=fisheye.FOV_360 * max(share, 1))
    fisheye.convert_image(frame, out, "360")
    _assert_sphere(Image.open(out).convert("RGB"), sphere)


@needs_ffmpeg
@pytest.mark.parametrize("layout", ["sbs", "tb"])
def test_back_to_back_photos_and_videos_convert_to_360(tmp_path, layout):
    sphere = _sphere(tmp_path / "sphere.png")
    frame = tmp_path / "b2b.png"
    _back_to_back_frame(frame, tmp_path / "sphere.png", layout)
    out = tmp_path / "photo.jpg"
    fisheye.convert_image(frame, out, "360")
    _assert_sphere(Image.open(out).convert("RGB"), sphere)
    video, converted = tmp_path / "b2b.mp4", tmp_path / "out.mp4"
    _dual_fisheye_video(video, frame)
    fisheye.convert(video, converted, layout="360")
    _assert_sphere(_first_frame(converted, tmp_path / "out.png"), sphere)


@needs_ffmpeg
@pytest.mark.parametrize("theta, up", [(False, None), (False, (0.3, 0.93, 0.18)), (True, (0.3, 0.93, 0.18))])
def test_a_360_photo_is_converted_one_v360_at_a_time(tmp_path, monkeypatch, theta, up):
    # Each v360 holds a lookup table the size of its picture (about 0.7 GB
    # for a 6000 x 3000 photo): run together in one ffmpeg they outgrew
    # SIT's memory. One per run now, and the same picture as one run.
    frame, out = tmp_path / "b2b.png", tmp_path / "out.jpg"
    _sphere(tmp_path / "sphere.png")
    (_theta_frame if theta else _back_to_back_frame)(frame, tmp_path / "sphere.png")
    img = Image.open(frame).convert("RGB")
    circle = fisheye.frame_circle(img, "360")
    top = fisheye.circles_on_top(img)
    assert top == theta
    level = fisheye.insta360.level_angles(up) if up else None
    graph = fisheye.filter_graph(
        *img.size, layout="360", fov=fisheye.fit_fov(img, circle, top), circle=circle,
        eye_max=fisheye.EYE_MAX_PHOTO, top=top, level=level,
    )
    # The one-run picture, lossless and as the JPEG it was written as.
    for ref in ("ref.png", "ref.jpg"):
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-i", str(frame), "-filter_complex", graph,
             "-map", "[v]", "-frames:v", "1", "-q:v", "2", "-f", "image2", str(tmp_path / ref)],
            check=True,
        )
    runs = []
    real = subprocess.run

    def spy(cmd, *args, **kwargs):
        if cmd and cmd[0] == "ffmpeg":
            runs.append(" ".join(map(str, cmd)))
        return real(cmd, *args, **kwargs)

    monkeypatch.setattr(fisheye.subprocess, "run", spy)
    fisheye.convert_image(frame, out, "360", up=up)
    assert runs and all(run.count("v360=") <= 1 for run in runs)
    assert len(runs) == 2 + 1 + theta + bool(up)
    # The same picture: as near the lossless one as the one-run JPEG (the
    # two JPEGs differ only by rounding).
    got, lossless, before = (np.asarray(Image.open(p).convert("RGB"), np.int16) for p in (out, tmp_path / "ref.png", tmp_path / "ref.jpg"))
    assert got.shape == lossless.shape
    assert np.abs(got - lossless).mean() <= np.abs(before - lossless).mean() + 0.25
    assert not list(tmp_path.glob(".*"))


@needs_ffmpeg
def test_a_theta_s_frame_is_found_and_turned_upright(tmp_path):
    from pipeline import stereo_detect

    sphere = _sphere(tmp_path / "sphere.png")
    frame = tmp_path / "theta.png"
    _theta_frame(frame, tmp_path / "sphere.png")
    width, height = Image.open(frame).size
    assert stereo_detect.detect_back_to_back(str(frame), width, height, kind="image")
    assert fisheye.circles_on_top(Image.open(frame).convert("RGB"))
    graph = fisheye.filter_graph(width, height, layout="360", top=True)
    assert "[a]crop=256:256:0:0[first]" in graph and f"output=equirect:roll={fisheye.ROLL_TOP}:" in graph
    assert "roll" not in fisheye.filter_graph(width, height, layout="360")
    out = tmp_path / "photo.jpg"
    fisheye.convert_image(frame, out, "360")
    _assert_sphere(Image.open(out).convert("RGB"), sphere)
    video, converted = tmp_path / "theta.mp4", tmp_path / "out.mp4"
    _dual_fisheye_video(video, frame)
    fisheye.convert(video, converted, layout="360")
    _assert_sphere(_first_frame(converted, tmp_path / "out.png"), sphere)
    # Centred circles are not on top; nor is a top circle over a lit band.
    centred = tmp_path / "centred.png"
    _back_to_back_frame(centred, tmp_path / "sphere.png", size=(512, 288))
    assert not fisheye.circles_on_top(Image.open(centred).convert("RGB"))
    lit = Image.open(frame).convert("RGB")
    ImageDraw.Draw(lit).rectangle((0, 260, 511, 287), fill=(120, 90, 60))
    lit.save(tmp_path / "lit.png")
    assert not stereo_detect.detect_back_to_back(str(tmp_path / "lit.png"), width, height, kind="image")

@needs_ffmpeg
def test_back_to_back_circles_ringed_by_a_dim_lens_bezel_are_found(tmp_path):
    # An Insta360 ONE X2 raw photo: a grey bezel (above the rim threshold)
    # rings one circle out to ~0.15 of its radius past the picture.
    from pipeline import stereo_detect

    frame = tmp_path / "bezel.png"
    _sphere(tmp_path / "sphere.png")
    _back_to_back_frame(frame, tmp_path / "sphere.png")
    img = Image.open(frame).convert("RGB")
    w, h = img.size
    ringed = Image.new("RGB", img.size, (0, 0, 0))
    draw = ImageDraw.Draw(ringed)
    cx, cy, r = w // 4, h // 2, h // 2
    draw.ellipse([cx - 1.15 * r, cy - 1.15 * r, cx + 1.15 * r, cy + 1.15 * r], fill=(32, 32, 32))
    ringed.paste((0, 0, 0), (w // 2, 0, w, h))
    mask = Image.new("L", img.size, 0)
    ImageDraw.Draw(mask).ellipse([cx - r, cy - r, cx + r, cy + r], fill=255)
    ImageDraw.Draw(mask).rectangle([w // 2, 0, w, h], fill=255)
    ringed.paste(img, (0, 0), mask)
    ringed.save(frame)
    left = stereo_detect.centre_square(stereo_detect.eye_halves(ringed, "sbs")[0])
    assert stereo_detect.circle_radius(left) == pytest.approx(1.0, abs=0.05)
    assert stereo_detect.detect_back_to_back(str(frame), w, h, kind="image")


@needs_ffmpeg
def test_back_to_back_circles_are_told_from_a_3d_pair(tmp_path):
    from pipeline import stereo_detect
    from test_stereo_detect import _circled, pack, stereo_pair

    _sphere(tmp_path / "sphere.png")
    for layout in ("sbs", "tb"):
        frame = tmp_path / f"{layout}.png"
        _back_to_back_frame(frame, tmp_path / "sphere.png", layout)
        w, h = Image.open(frame).size
        stereo = stereo_detect.detect_stereo(str(frame), w, h, kind="image")
        assert not stereo["detected"]
        assert stereo_detect.fisheye360_verdict(str(frame), w, h, stereo, "flat", kind="image")
        assert not stereo_detect.fisheye_verdict(str(frame), w, h, stereo, "flat", kind="image")
    # Circles smaller than their half, clipped by it, or in a 16:9 frame.
    for name, share, size in (("small", 0.9, None), ("clipped", 1.05, None), ("wide", 1.0, (512, 288))):
        frame = tmp_path / f"{name}.png"
        _back_to_back_frame(frame, tmp_path / "sphere.png", share=share, size=size)
        assert stereo_detect.detect_back_to_back(str(frame), *Image.open(frame).size, kind="image"), name
    # Two circles of one scene (a VR180 pair) are not, even far apart (30 px
    # of a 256 px eye, ~22°) where the 3D pass misses them; nor are flat
    # circles with nothing to compare.
    for disparity in (6, 20, 30):
        pair = tmp_path / f"pair{disparity}.png"
        pack("sbs", *(_circled(eye) for eye in stereo_pair(256, disparity))).save(pair)
        assert not stereo_detect.detect_back_to_back(str(pair), 512, 256, kind="image"), disparity
    flat = tmp_path / "flat.png"
    _dual_fisheye_frame(flat)
    assert not stereo_detect.detect_back_to_back(str(flat), *FRAME, kind="image")


@needs_ffmpeg
def test_back_to_back_photo_posts_as_360_now(client, tmp_path):
    user = _register(client, "b2b_photo")
    sphere = _sphere(tmp_path / "sphere.png")
    src = tmp_path / "b2b.jpg"
    _back_to_back_frame(src, tmp_path / "sphere.png")
    image_router.STAGED_UPLOADS["b2b"] = (str(src), time.time(), f"user:{user['id']}")
    body = {"kind": "image", "projection": "equirect360", "stereo_layout": "mono", "fisheye": True, "title": "B2B", "stage_id": "b2b"}

    response = _publish(client, body)
    assert response.status_code == 200, response.text
    stored = Path("output") / response.json()["rel_path"]
    assert stored.suffix == ".jpg" and not response.json()["processing"]
    _assert_sphere(Image.open(stored).convert("RGB"), sphere)
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert (post.status, post.projection, post.stereo_layout or "mono") == ("published", "equirect360", "mono")


@needs_ffmpeg
@pytest.mark.parametrize("change", [{"stereo_layout": "sbs"}, {"projection": "flat"}])
def test_back_to_back_needs_360_2d(client, tmp_path, change):
    user = _register(client, "b2b_rules")
    src = tmp_path / "b2b.png"
    _sphere(tmp_path / "sphere.png")
    _back_to_back_frame(src, tmp_path / "sphere.png")
    image_router.STAGED_UPLOADS["rules"] = (str(src), time.time(), f"user:{user['id']}")
    body = {"kind": "image", "projection": "equirect360", "stereo_layout": "mono", "fisheye": True, "title": "R", "stage_id": "rules"}
    assert _publish(client, {**body, **change}).status_code == 422


@needs_ffmpeg
def test_back_to_back_needs_a_wide_or_tall_frame(client, tmp_path):
    # Ticked by hand when the stage missed it: only the frame's shape is checked.
    user = _register(client, "b2b_square")
    src = tmp_path / "square.png"
    Image.new("RGB", (256, 256), (120, 160, 200)).save(src)
    image_router.STAGED_UPLOADS["square"] = (str(src), time.time(), f"user:{user['id']}")
    body = {"kind": "image", "projection": "equirect360", "stereo_layout": "mono", "fisheye": True, "title": "S", "stage_id": "square"}
    response = _publish(client, body)
    assert response.status_code == 422
    assert "back-to-back" in response.json()["detail"]
    with client.testing_session() as db:
        assert db.query(Post).count() == 0


@needs_ffmpeg
def test_back_to_back_video_converts_in_the_background_as_360(client, tmp_path, monkeypatch):
    queued, layouts, built = [], [], []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "b2b_video")
    sphere = _sphere(tmp_path / "sphere.png")
    frame, video = tmp_path / "b2b.png", tmp_path / "b2b.mp4"
    _back_to_back_frame(frame, tmp_path / "sphere.png")
    _dual_fisheye_video(video, frame)
    video_router.STAGED_UPLOADS["b2b"] = (str(video), time.time(), f"user:{user['id']}")

    body = {**FISHEYE_POST, "projection": "equirect360", "stereo_layout": "mono", "title": "B2B", "stage_id": "b2b"}
    response = _publish(client, body)
    assert response.status_code == 200, response.text
    assert response.json()["processing"]
    convert = fisheye.convert
    monkeypatch.setattr(fisheye, "convert", lambda src, dst, *, layout=None, cancelled=None: (layouts.append(layout), convert(src, dst, layout=layout, cancelled=cancelled)))
    monkeypatch.setattr(uploads, "_build_stereo_video_assets", lambda *a, **kw: built.append("stereo"))
    monkeypatch.setattr(uploads, "_build_video_assets", lambda *a, **kw: built.append("2d"))
    queued.pop(0)()
    assert layouts == ["360"]
    # One 2:1 picture, not a side-by-side pair: the assets of any 2D video.
    assert built == ["2d"]
    stored = Path("output") / response.json()["rel_path"]
    _assert_sphere(_first_frame(stored, tmp_path / "stored.png"), sphere)
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert (post.status, post.projection, post.stereo_layout or "mono") == ("published", "equirect360", "mono")



@needs_ffmpeg
def test_a_restart_reconverts_a_back_to_back_video_as_360(client, tmp_path, monkeypatch):
    queued, layouts = [], []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "b2b_boot")
    _sphere(tmp_path / "sphere.png")
    frame, video = tmp_path / "b2b.png", tmp_path / "b2b.mp4"
    _back_to_back_frame(frame, tmp_path / "sphere.png")
    _dual_fisheye_video(video, frame)
    video_router.STAGED_UPLOADS["boot"] = (str(video), time.time(), f"user:{user['id']}")
    body = {**FISHEYE_POST, "projection": "equirect360", "stereo_layout": "mono", "title": "Boot", "stage_id": "boot"}
    again = _publish(client, body)
    assert again.status_code == 200, again.text
    # The server stops before the job runs; it is converted as 360 again, not as one circle.
    queued.clear()
    media.clear_derived_pending(Path("output") / again.json()["rel_path"])
    monkeypatch.setattr(fisheye, "convert", lambda src, dst, *, layout=None, cancelled=None: layouts.append(layout) or Path(dst).write_bytes(b"x"))
    assert uploads.requeue_missing_derived() == 1
    queued.pop(0)()
    assert layouts == ["360"]
