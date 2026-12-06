"""Reel entries for the player's source choice: the master's bitrate and
codec, the 2D copy, and the grid route that never encodes a video."""
from __future__ import annotations

import shutil
import subprocess
import time
from pathlib import Path

import pytest

from server import media, media_store
from server.routers import reels
from server.routers import video as video_router
from server.social.models import Post
from test_mvhevc import FIXTURE, needs_mvhevc
from test_stereo_posts import _build_copies, _clear_stages, _publish, _register, client, needs_ffmpeg  # noqa: F401


def _video(path: Path, codec: str = "libx264", size: str = "128x128") -> None:
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"testsrc2=s={size}:d=1:r=10",
         "-c:v", codec, "-pix_fmt", "yuv420p", str(path)],
        check=True,
    )


def _post_video(client, tmp_path, name: str, codec: str = "libx264") -> dict:
    user = _register(client, name)
    source = tmp_path / f"{name}.mp4"
    _video(source, codec)
    video_router.STAGED_UPLOADS[name] = (str(source), time.time(), f"user:{user['id']}")
    meta = _publish(client, {"kind": "video", "title": name, "stage_id": name}).json()["meta"]
    _build_copies()
    return meta


def _entry(title: str, mode: str = "hevc") -> dict:
    payload = reels._build_payload(list(media.scan_output_media("output")), mode)
    return next(item for item in payload if item["title"] == title)


@needs_ffmpeg
def test_entry_has_master_mbps_and_codec(client, tmp_path):
    meta = _post_video(client, tmp_path, "rate")
    with client.testing_session() as db:
        post = db.query(Post).one()
        size = post.media_files[meta["path"]]["bytes"]
        duration_ms = post.duration_ms
    entry = _entry("rate")
    assert entry["master_codec"] == "h264"
    assert entry["master_mbps"] == pytest.approx(size * 8 / (duration_ms / 1000) / 1e6, abs=1e-3)


@needs_ffmpeg
def test_mono_entry_display_url_is_2d_copy(client, tmp_path):
    meta = _post_video(client, tmp_path, "flat")
    entry = _entry("flat")
    assert entry["display_url"] == f"/media/{media.mono_sibling_path(meta['path']).as_posix()}"
    # The master stays the entry's url: a headset plays it when it can.
    assert entry["url"] == f"/media/{meta['path']}"


@needs_ffmpeg
def test_h264_mode_falls_back_to_2d_copy(client, tmp_path):
    meta = _post_video(client, tmp_path, "old", codec="mpeg4")
    entry = _entry("old", mode="h264")
    assert entry["url"] == f"/media/{media.mono_sibling_path(meta['path']).as_posix()}"
    assert entry["codec"] == "H264" and entry["is_proxy"] is True
    assert entry["master_codec"] == "mpeg4"


@needs_mvhevc
def test_multilayer_master_codec_is_mvhevc(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    uploads = Path("output") / "uploads"
    uploads.mkdir(parents=True)
    stored = uploads / "spatial.mov"
    shutil.copy(FIXTURE, stored)
    files = media.local_media_files(stored)
    assert files[media_store.rel_path(stored)]["codec"] == "mvhevc"


@needs_ffmpeg
def test_explore_preview_route_never_encodes_video(tmp_path, monkeypatch):
    monkeypatch.setattr(reels, "OUTPUT_DIR", tmp_path)
    (tmp_path / "uploads").mkdir()
    _video(tmp_path / "uploads" / "clip.mp4")

    def encode(*args, **kwargs):
        raise AssertionError("the grid route must not encode a video")

    monkeypatch.setattr(media, "make_explore_poster", encode)
    for layout in ("mono", "sbs"):
        assert reels._gen_explore_assets("uploads/clip.mp4", layout) == ("uploads/clip.mp4", None, None, "pending")


@needs_ffmpeg
def test_wmv_upload_publishes_and_gets_copies(client, tmp_path):
    from server import stage_convert

    user = _register(client, "wmv")
    src = tmp_path / "movie.wmv"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=128x128:d=1:r=10",
                    "-c:v", "wmv2", str(src)], check=True)
    staged = stage_convert.convert_video(src)
    video_router.STAGED_UPLOADS["wmv"] = (staged, time.time(), f"user:{user['id']}")
    response = _publish(client, {"kind": "video", "title": "wmv", "stage_id": "wmv"})
    assert response.status_code == 200, response.text
    _build_copies()
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert (post.status, post.copies_state) == ("published", "ready")


@needs_ffmpeg
def test_h264_mode_mono_grid_comes_from_the_original(client, tmp_path):
    # A mono post's grid clip sits beside its original, not its 2D copy.
    meta = _post_video(client, tmp_path, "grid", codec="mpeg4")
    grid = media.explore_preview_path(meta["path"]).as_posix()
    poster = media.explore_poster_path(meta["path"]).as_posix()
    entry = _entry("grid", mode="h264")
    assert entry["url"].endswith("-mono.mp4")
    assert entry["preview_url"] == f"/media/{grid}"
    assert entry["poster_url"] == f"/media/{poster}"
    with client.testing_session() as db:
        files = db.query(Post).one().media_files
    assert reels._gen_explore_assets(meta["path"], "mono", files)[1:] == (f"/media/{grid}", f"/media/{poster}", None)


def _add_legacy_preview(client, rel: str) -> None:
    # A -preview.mp4 left from before the media worker, recorded on the post.
    from server.social.services import rerecord_media_files

    stored = Path("output") / rel
    shutil.copy(stored, stored.with_name(stored.stem + "-preview.mp4"))
    with client.testing_session() as db:
        rerecord_media_files(db, [rel])
        db.commit()
        assert any(key.endswith("-preview.mp4") for key in db.query(Post).one().media_files)


@needs_ffmpeg
def test_h264_mode_plays_the_2d_copy_over_a_legacy_preview(client, tmp_path):
    meta = _post_video(client, tmp_path, "hevcold", codec="libx265")
    _add_legacy_preview(client, meta["path"])
    entry = _entry("hevcold", mode="h264")
    assert entry["url"].endswith("-mono.mp4")


@needs_ffmpeg
def test_stereo_url_is_the_original_even_with_a_legacy_preview(client, tmp_path):
    from test_stereo_posts import _stereo_video

    user = _register(client, "sbsold")
    source = tmp_path / "sbsold.mp4"
    _stereo_video(source, "sbs")
    video_router.STAGED_UPLOADS["sbsold"] = (str(source), time.time(), f"user:{user['id']}")
    meta = _publish(client, {"kind": "video", "title": "sbsold", "stage_id": "sbsold",
                             "stereo_layout": "sbs"}).json()["meta"]
    _build_copies()
    _add_legacy_preview(client, meta["path"])
    assert _entry("sbsold", mode="h264")["stereo_url"] == f"/media/{meta['path']}"
