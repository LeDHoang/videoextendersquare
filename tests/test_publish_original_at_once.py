"""A video whose original every browser can play goes live at publish.

Other viewers see it at once, playing the original, and the media worker's
copies and poster take over once they exist. Any other video (HEVC, MV-HEVC,
3D, 180/360, fisheye, very large, high bitrate) stays hidden until its copies
exist, as before (tests/test_publish_background.py). Owner's decision
2026-12-17, after the two-browser pass of 2026-12-14 (bug 3).
"""

from __future__ import annotations

import json
import subprocess

import pytest
from fastapi.testclient import TestClient

from server import copy_queue
from server import media as SM
from server.routers import reels
from server.social.models import Post, User
from server.social.services import post_media_items
from test_media_store import register
from test_publish_background import publish_video, setup  # noqa: F401


class ProbedFfmpeg:
    """The fake ffmpeg of test_publish_background, with a probe that reports *codec* and a size."""

    def __init__(self, inner, codec="h264", width=1920, height=1080, duration="10.0"):
        self.inner, self.codec, self.width, self.height, self.duration = inner, codec, width, height, duration

    def __call__(self, cmd, **kwargs):
        if cmd[0] == "ffprobe" and "stream=codec_name" in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout=f"{self.codec}\n", stderr="")
        if cmd[0] == "ffprobe" and "format=duration" in cmd:
            body = {"streams": [{"width": self.width, "height": self.height}], "format": {"duration": self.duration}}
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(body), stderr="")
        return self.inner(cmd, **kwargs)


def probe(monkeypatch, setup, **kwargs):  # noqa: F811
    monkeypatch.setattr(SM.subprocess, "run", ProbedFfmpeg(setup[3], **kwargs))


def owner_count(Session) -> int:
    with Session() as db:
        return db.query(User).filter(User.username_norm == "bg_publisher").one().post_count


def test_an_h264_original_goes_live_at_publish(setup, tmp_path, monkeypatch):  # noqa: F811
    client, Session, s3, ffmpeg, futures = setup
    probe(monkeypatch, setup)
    body = publish_video(client, tmp_path)
    original = f"https://media.example.com/{body['rel_path']}"
    assert body["processing"] is False
    assert body["media_url"] == original
    assert (body["preview_url"], body["poster_url"]) == (None, None)
    with Session() as db:
        post = db.query(Post).one()
        assert (post.status, post.copies_state) == ("published", "pending")
        payload = reels._build_payload(post_media_items(db), "h264", db=db)
    assert owner_count(Session) == 1
    # The player plays `url` while there is no 2D copy (display_url).
    [item] = payload
    assert item["url"] == original
    assert (item["display_url"], item["preview_url"], item["poster_url"]) == (None, None, None)
    assert item["master_codec"] == "h264"

    with TestClient(client.app) as other:
        register(other, "bg_viewer")
        listed = other.get("/api/users/bg_publisher/posts").json()
        assert [card["id"] for card in listed["items"]] == [body["post_id"]]
        assert listed["pending"] == []
        card = other.get(f"/api/posts/{body['post_id']}")
        assert card.status_code == 200, card.text
        assert card.json()["post"].get("status") in (None, "published")


def test_the_copies_take_over_without_counting_the_post_twice(setup, tmp_path, monkeypatch):  # noqa: F811
    client, Session, s3, ffmpeg, futures = setup
    probe(monkeypatch, setup)
    publish_video(client, tmp_path)
    with Session() as db:
        copy_queue.finish(db, db.query(Post).one())
        db.commit()
    with Session() as db:
        post = db.query(Post).one()
        assert (post.status, post.copies_state) == ("published", "ready")
    assert owner_count(Session) == 1


def test_a_post_whose_copies_fail_stays_live_on_its_original(setup, tmp_path, monkeypatch):  # noqa: F811
    client, Session, s3, ffmpeg, futures = setup
    probe(monkeypatch, setup)
    publish_video(client, tmp_path)
    with Session() as db:
        copy_queue.fail(db, db.query(Post).one())
        db.commit()
    with Session() as db:
        post = db.query(Post).one()
        assert (post.status, post.copies_state) == ("published", "failed")
    assert owner_count(Session) == 1


@pytest.mark.parametrize(
    ("probed", "request_extra"),
    [
        ({"codec": "hevc"}, {}),
        ({"codec": "vp9"}, {}),
        # About 33 Mbps: a 4K phone clip; too heavy to stream while the 2D copy is missing.
        ({"duration": "0.001"}, {}),
        ({"width": 7680, "height": 3840}, {}),
        ({"width": None, "height": None}, {}),
        ({"duration": None}, {}),
        ({}, {"stereo_layout": "sbs"}),
        ({}, {"projection": "equirect360"}),
    ],
)
def test_other_videos_stay_hidden_until_their_copies_exist(setup, tmp_path, monkeypatch, probed, request_extra):  # noqa: F811
    client, Session, s3, ffmpeg, futures = setup
    probe(monkeypatch, setup, **probed)
    body = publish_extra(client, tmp_path, request_extra)
    assert body["processing"] is True
    assert body["media_url"] is None
    with Session() as db:
        assert db.query(Post).one().status == "processing"
    assert owner_count(Session) == 0


def publish_extra(client, tmp_path, extra: dict) -> dict:
    """publish_video with more fields in the request."""
    import time

    from server.routers import video as video_router

    if not extra:
        return publish_video(client, tmp_path)
    user = register(client, "bg_publisher")
    source = tmp_path / "clip.mp4"
    source.write_bytes(b"\x00" * 4096)
    video_router.STAGED_UPLOADS["bg-video"] = (str(source), time.time(), f"user:{user['id']}")
    response = client.post(
        "/api/uploads/publish",
        json={"kind": "video", "title": "Big clip", "stage_id": "bg-video", **extra},
        headers={"x-csrf-token": client.cookies.get("echo_csrf")},
    )
    assert response.status_code == 200, response.text
    return response.json()
