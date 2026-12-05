"""Apple spatial video (MV-HEVC) restaged as full-width SBS at upload."""

from __future__ import annotations

import os
import shutil
import subprocess
import time
from pathlib import Path

from argon2 import PasswordHasher
from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from pipeline.stereo_detect import detect_projection, detect_stereo, probe_metadata
from server import mvhevc
from server.routers import billing, social, uploads, video
from server.social import auth
from server.social.database import Base, get_db
from server.social.models import Post
from verified_signup import register_verified


FIXTURE = Path(__file__).parent / "fixtures" / "spatial_mvhevc.mov"
HAS_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))

needs_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg/ffprobe not on PATH")
# Decoding both views needs ffmpeg 7.1+; older builds (CI's apt ffmpeg) skip.
needs_mvhevc = pytest.mark.skipif(
    not HAS_FFMPEG or mvhevc.spatial_probe(str(FIXTURE)) is None,
    reason="ffmpeg cannot read MV-HEVC views (needs 7.1+)",
)


def spatial(tmp_path) -> str:
    path = tmp_path / "spatial.mov"
    shutil.copy(FIXTURE, path)
    return str(path)


def frame_rgb(path: str) -> bytes:
    cmd = ["ffmpeg", "-v", "error", "-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    return subprocess.run(cmd, capture_output=True, check=True).stdout


def pixel(rgb: bytes, width: int, x: int, y: int) -> tuple[int, int, int]:
    i = (y * width + x) * 3
    return rgb[i], rgb[i + 1], rgb[i + 2]


# Real decoding (ffmpeg 7.1+) ---------------------------------------------------


@needs_mvhevc
def test_fixture_reads_as_spatial():
    data = mvhevc.spatial_probe(str(FIXTURE))
    stream = data["streams"][0]
    assert (stream["width"], stream["height"]) == (320, 180)


@needs_mvhevc
def test_converts_to_full_width_sbs(tmp_path):
    src = spatial(tmp_path)

    out, outcome = mvhevc.stage_as_sbs(src)

    assert outcome == "sbs"
    assert out == str(tmp_path / "spatial-sbs.mp4")
    assert Path(src).read_bytes() == FIXTURE.read_bytes()
    assert not list(tmp_path.glob(".*.part"))
    streams = mvhevc._probe(out)["streams"]
    video_stream = streams[0]
    assert (video_stream["codec_name"], video_stream["width"], video_stream["height"]) == ("h264", 640, 180)
    assert [s["codec_name"] for s in streams if s["codec_type"] == "audio"] == ["aac"]
    # The left view's box is red, the right view's blue.
    rgb = frame_rgb(out)
    r, g, b = pixel(rgb, 640, 50, 50)
    assert r > 200 and g < 60 and b < 60
    r, g, b = pixel(rgb, 640, 320 + 50, 50)
    assert b > 200 and r < 60 and g < 60


@needs_mvhevc
def test_converted_file_reads_as_flat_sbs(tmp_path):
    out, _ = mvhevc.stage_as_sbs(spatial(tmp_path))

    meta = probe_metadata(out)
    assert meta["layout"] == "sbs" and not meta["spherical"] and not meta["inverted"]
    assert detect_projection(out)["projection"] == "flat"
    stereo = detect_stereo(out, 640, 180, kind="video", duration=0.5)
    assert stereo["candidate"] == "sbs" and stereo["detected"] is True


@needs_ffmpeg
def test_plain_video_is_untouched(tmp_path):
    path = tmp_path / "clip.mp4"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
         "-frames:v", "5", "-pix_fmt", "yuv420p", str(path)],
        check=True,
    )
    before = path.read_bytes()

    assert mvhevc.stage_as_sbs(str(path)) == (None, None)
    assert path.read_bytes() == before


# Fail-safes (mocked ffprobe / ffmpeg) -------------------------------------------


def probe_data(**video_fields) -> dict:
    stream = {
        "index": 0, "codec_type": "video", "codec_name": "hevc", "view_pos_available": "1,2",
        "width": 1920, "height": 1080, "pix_fmt": "yuv420p", "avg_frame_rate": "30/1", "duration": "10.0",
        **video_fields,
    }
    return {"streams": [stream, {"index": 1, "codec_type": "audio", "codec_name": "aac"}],
            "format": {"duration": "10.0"}}


@pytest.fixture
def clip(tmp_path) -> Path:
    path = tmp_path / "IMG_0001.MOV"
    path.write_bytes(b"spatial video")
    return path


def fake_ffmpeg(monkeypatch, *, returncode=0, raises=None, output=None):
    """Stand in for the ffmpeg run: write the part file, then exit or raise.

    *output* is what ffprobe then reports for the part file. Returns the
    (command, run keyword arguments) of each run.
    """
    calls = []

    def run(cmd, **kwargs):
        if cmd[0] == "ffprobe":
            raise AssertionError("ffprobe goes through _probe in these tests")
        calls.append((cmd, kwargs))
        Path(cmd[-1]).write_bytes(b"converted")
        if raises:
            raise raises
        return subprocess.CompletedProcess(cmd, returncode, "", "boom")

    monkeypatch.setattr(mvhevc.subprocess, "run", run)
    source = probe_data()
    monkeypatch.setattr(mvhevc, "_probe", lambda path: output if path.endswith(".part") else source)
    return calls


SBS_OUTPUT = {"streams": [{"codec_type": "video", "width": 3840, "height": 1080}]}
FLAT_SBS = {"layout": "sbs", "spherical": False, "inverted": False}


def assert_kept(clip, result, reason):
    path, outcome = result
    assert path is None
    assert outcome.startswith("2d: ") and reason in outcome
    assert clip.read_bytes() == b"spatial video"
    assert sorted(p.name for p in clip.parent.iterdir()) == [clip.name]


def test_hevc_without_views_is_not_spatial(clip, monkeypatch):
    # ffprobe before 7.1 has no view_pos_available: the upload stays 2D.
    monkeypatch.setattr(mvhevc, "_probe", lambda path: probe_data(view_pos_available=None))
    monkeypatch.setattr(mvhevc.subprocess, "run", lambda *a, **k: pytest.fail("ffmpeg ran"))

    assert mvhevc.stage_as_sbs(str(clip)) == (None, None)


def test_one_view_is_not_spatial(clip, monkeypatch):
    monkeypatch.setattr(mvhevc, "_probe", lambda path: probe_data(view_pos_available="1"))

    assert mvhevc.stage_as_sbs(str(clip)) == (None, None)


@pytest.mark.parametrize(("fields", "reason"), [
    ({"pix_fmt": "yuv420p10le"}, "pix_fmt yuv420p10le"),
    ({"side_data_list": [{"side_data_type": "Display Matrix", "rotation": -90}]}, "rotated"),
    ({"duration": "60.0"}, "over the time budget"),
    ({"avg_frame_rate": "0/0"}, "over the time budget"),
])
def test_unsupported_spatial_video_stays_2d(clip, monkeypatch, fields, reason):
    monkeypatch.setattr(mvhevc, "_probe", lambda path: probe_data(**fields))
    monkeypatch.setattr(mvhevc.subprocess, "run", lambda *a, **k: pytest.fail("ffmpeg ran"))

    assert_kept(clip, mvhevc.stage_as_sbs(str(clip)), reason)


def test_ffmpeg_failure_stays_2d(clip, monkeypatch):
    fake_ffmpeg(monkeypatch, returncode=1)

    assert_kept(clip, mvhevc.stage_as_sbs(str(clip)), "ffmpeg exit 1: boom")


def test_timeout_stays_2d(clip, monkeypatch):
    fake_ffmpeg(monkeypatch, raises=subprocess.TimeoutExpired("ffmpeg", 70))

    assert_kept(clip, mvhevc.stage_as_sbs(str(clip)), "TimeoutExpired")


def test_unexpected_output_stays_2d(clip, monkeypatch):
    output = {"streams": [{"codec_type": "video", "width": 1920, "height": 1080}]}
    fake_ffmpeg(monkeypatch, output=output)
    monkeypatch.setattr(mvhevc, "probe_metadata", lambda path: {"layout": "sbs", "spherical": False, "inverted": False})

    assert_kept(clip, mvhevc.stage_as_sbs(str(clip)), "unexpected output")


def test_output_read_as_spherical_stays_2d(clip, monkeypatch):
    output = {"streams": [{"codec_type": "video", "width": 3840, "height": 1080}]}
    fake_ffmpeg(monkeypatch, output=output)
    monkeypatch.setattr(mvhevc, "probe_metadata", lambda path: {"layout": "sbs", "spherical": True, "inverted": False})

    assert_kept(clip, mvhevc.stage_as_sbs(str(clip)), "unexpected output")


def test_over_the_size_limit_stays_2d(clip, monkeypatch):
    fake_ffmpeg(monkeypatch, output=SBS_OUTPUT)
    monkeypatch.setattr(mvhevc, "probe_metadata", lambda path: FLAT_SBS)
    monkeypatch.setattr(mvhevc.SM, "max_video_upload_bytes", lambda: 8)  # the fake output is 9 bytes

    assert_kept(clip, mvhevc.stage_as_sbs(str(clip)), "over the upload size limit")


def test_full_staging_stays_2d(clip, monkeypatch):
    fake_ffmpeg(monkeypatch, output=SBS_OUTPUT)
    monkeypatch.setattr(mvhevc, "probe_metadata", lambda path: FLAT_SBS)
    monkeypatch.setattr(mvhevc.SM, "staged_bytes", lambda: 2)
    monkeypatch.setattr(mvhevc.SM, "staged_bytes_max", lambda: 1)

    assert_kept(clip, mvhevc.stage_as_sbs(str(clip)), "staging storage is full")


def test_busy_slot_stays_2d(clip, monkeypatch):
    monkeypatch.setattr(mvhevc, "_probe", lambda path: probe_data())
    monkeypatch.setattr(mvhevc.subprocess, "run", lambda *a, **k: pytest.fail("ffmpeg ran"))
    assert mvhevc._SLOT.acquire(blocking=False)
    try:
        assert_kept(clip, mvhevc.stage_as_sbs(str(clip)), "another conversion is running")
    finally:
        mvhevc._SLOT.release()


def test_time_already_spent_counts_against_the_budget(clip, monkeypatch):
    monkeypatch.setattr(mvhevc, "_probe", lambda path: probe_data())
    monkeypatch.setattr(mvhevc.subprocess, "run", lambda *a, **k: pytest.fail("ffmpeg ran"))

    # 10 s of 1080p30 fits a fresh budget, not one with 55 of its 60 s gone.
    assert_kept(clip, mvhevc.stage_as_sbs(str(clip), time.monotonic() - 55), "over the time budget")


def test_crash_mid_conversion_leaves_no_part_file(clip, monkeypatch):
    fake_ffmpeg(monkeypatch, raises=RuntimeError("worker died"))

    with pytest.raises(RuntimeError):
        mvhevc.stage_as_sbs(str(clip))
    assert sorted(p.name for p in clip.parent.iterdir()) == [clip.name]
    assert mvhevc._SLOT.acquire(blocking=False)
    mvhevc._SLOT.release()


def test_sweep_removes_only_old_part_files(tmp_path):
    old = tmp_path / ".abc-sbs.mp4.part"
    fresh = tmp_path / ".def-sbs.mp4.part"
    other = tmp_path / ".x.mp4.part"
    for path in (old, fresh, other):
        path.write_bytes(b"x")
    stale = time.time() - mvhevc.PART_MAX_AGE_S - 1
    os.utime(old, (stale, stale))
    os.utime(other, (stale, stale))

    assert mvhevc.sweep_part_files(tmp_path) == 1
    assert sorted(p.name for p in tmp_path.iterdir()) == sorted([fresh.name, other.name])


def test_converted_command_and_files(clip, monkeypatch):
    calls = fake_ffmpeg(monkeypatch, output=SBS_OUTPUT)
    monkeypatch.setattr(mvhevc, "probe_metadata", lambda path: FLAT_SBS)

    path, outcome = mvhevc.stage_as_sbs(str(clip), time.monotonic() - 5)

    assert (path, outcome) == (str(clip.parent / "IMG_0001-sbs.mp4"), "sbs")
    assert sorted(p.name for p in clip.parent.iterdir()) == ["IMG_0001-sbs.mp4", "IMG_0001.MOV"]
    assert clip.read_bytes() == b"spatial video"
    [(cmd, kwargs)] = calls
    assert cmd[cmd.index("-filter_complex") + 1].startswith("[0:v:0:vpos:left][0:v:0:vpos:right]hstack=inputs=2")
    assert cmd[cmd.index("-metadata") + 1] == "stereo_mode=left_right"
    assert ["-map", "0:1", "-c:a", "aac"] == cmd[cmd.index("0:1") - 1:cmd.index("0:1") + 3]
    assert cmd[cmd.index("-threads") + 1] == str(mvhevc.THREADS)
    # What is left of the request's budget once its probes are set aside.
    assert 54 < kwargs["timeout"] <= mvhevc.REQUEST_BUDGET_S - mvhevc.AFTER_CONVERT_S - 5


# Upload endpoint ----------------------------------------------------------------


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret")
    monkeypatch.setattr("tempfile.tempdir", str(tmp_path))
    monkeypatch.setattr(uploads, "OUTPUT_DIR", tmp_path / "output")
    monkeypatch.setattr(uploads, "UPLOAD_DIR", tmp_path / "output" / "uploads")
    engine = create_engine("sqlite:///" + str(tmp_path / "mvhevc.db"), connect_args={"check_same_thread": False})
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    Base.metadata.create_all(engine)
    application = FastAPI()
    application.include_router(social.router)
    application.include_router(video.router)
    application.include_router(uploads.router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    before = set(video.STAGED_UPLOADS)
    with TestClient(application) as test_client:
        response = register_verified(test_client, json={
            "email": "spatial@example.com", "username": "spatial", "password": "correct-horse-battery",
            "accept_terms": True, "display_name": "spatial",
        })
        assert response.status_code == 200, response.text
        test_client.Session = Session
        yield test_client
    for stage_id in set(video.STAGED_UPLOADS) - before:
        video.STAGED_UPLOADS.pop(stage_id, None)
    engine.dispose()


def upload_spatial(client):
    response = client.post(
        "/api/video/upload",
        files={"file": ("IMG_0001.MOV", FIXTURE.read_bytes(), "video/quicktime")},
        headers={"x-csrf-token": client.cookies.get("echo_csrf")},
    )
    assert response.status_code == 200, response.text
    return response.json()


def publish(client, stage_id, stereo_layout):
    return client.post(
        "/api/uploads/publish",
        json={"kind": "video", "title": "Spatial", "stage_id": stage_id, "stereo_layout": stereo_layout},
        headers={"x-csrf-token": client.cookies.get("echo_csrf")},
    )


@needs_mvhevc
def test_upload_proposes_sbs_and_stages_only_the_original(client):
    body = upload_spatial(client)

    assert (body["width"], body["height"]) == (640, 180)
    assert body["stereo"]["candidate"] == "sbs" and body["stereo"]["detected"] is True
    assert body["projection"]["projection"] == "flat"
    assert body["filename"] == "IMG_0001.MOV"
    assert body["spatial"] == {
        "converted": True, "reason": None,
        "base": {"width": 320, "height": 180, "padding": {"top": 70, "bottom": 70, "left": 0, "right": 0}},
    }
    staged = video.STAGED_UPLOADS[body["stage_id"]]
    # Nothing is encoded at upload: the media worker stacks the two views.
    assert Path(staged[0]).read_bytes() == FIXTURE.read_bytes()
    assert staged[4] is None
    assert body["size_bytes"] == os.path.getsize(staged[0])


@needs_ffmpeg
def test_plain_upload_has_no_spatial_meta(client, tmp_path):
    path = tmp_path / "clip.mp4"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
         "-frames:v", "5", "-pix_fmt", "yuv420p", str(path)],
        check=True,
    )
    response = client.post(
        "/api/video/upload",
        files={"file": ("clip.mp4", path.read_bytes(), "video/mp4")},
        headers={"x-csrf-token": client.cookies.get("echo_csrf")},
    )

    assert response.status_code == 200, response.text
    assert response.json()["spatial"] is None
    assert video.STAGED_UPLOADS[response.json()["stage_id"]][4] is None


@needs_mvhevc
def test_published_as_sbs_keeps_the_original_at_both_views_width(client, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)  # the post's size is probed under ./output
    stage_id = upload_spatial(client)["stage_id"]

    response = publish(client, stage_id, "sbs")

    assert response.status_code == 200, response.text
    published = tmp_path / "output" / response.json()["rel_path"]
    # The original, both views kept: the media worker stacks them.
    assert published.suffix == ".mov" and mvhevc.spatial_probe(str(published)) is not None
    with client.Session() as db:
        post = db.get(Post, response.json()["post_id"])
        assert (post.stereo_layout, post.width, post.height) == ("sbs", 640, 180)
        assert (post.status, post.copies_state) == ("processing", "pending")


@needs_mvhevc
def test_published_in_2d_uses_the_original(client, tmp_path):
    stage_id = upload_spatial(client)["stage_id"]

    response = publish(client, stage_id, "mono")

    assert response.status_code == 200, response.text
    published = tmp_path / "output" / response.json()["rel_path"]
    assert published.suffix == ".mov"
    assert mvhevc._first_video(mvhevc._probe(str(published)))["width"] == 320


@needs_mvhevc
def test_quote_prices_the_original(client, monkeypatch):
    stage_id = upload_spatial(client)["stage_id"]
    monkeypatch.setattr(billing, "stage_owner_matches", lambda owner, request, context: True)

    path, width, height, *_ = billing._staged_metadata("video", stage_id, None, None)

    assert (path, width, height) == (video.STAGED_UPLOADS[stage_id][0], 320, 180)


@needs_mvhevc
def test_expired_stage_removes_both_files(client, monkeypatch):
    stage_id = upload_spatial(client)["stage_id"]
    # A 3D render makes the left | right copy on first use.
    assert video._spatial_sbs_copy(stage_id).endswith("-sbs.mp4")
    staged = video.STAGED_UPLOADS[stage_id]
    video.STAGED_UPLOADS[stage_id] = (staged[0], time.time() - video.STAGE_TTL_S - 1, *staged[2:])

    video.cleanup_stale_uploads()

    assert stage_id not in video.STAGED_UPLOADS
    assert not os.path.exists(staged[0]) and not os.path.exists(staged[4])
