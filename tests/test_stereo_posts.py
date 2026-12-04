from __future__ import annotations

import shutil
import subprocess
import time
from pathlib import Path

import pytest
from argon2 import PasswordHasher
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from verified_signup import register_verified
from server import media
from server.routers import image as image_router
from server.routers import reels, social, uploads
from server.routers import video as video_router
from server.social import auth
from server.social import database
from server.social.database import Base, get_db
from server.social.models import Post
from server.social.services import post_card

PASSWORD = "correct horse battery staple 2026"

needs_ffmpeg = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
    reason="ffmpeg/ffprobe are required to build and probe sample media",
)

LEFT = (220, 30, 30)
RIGHT = (30, 30, 220)


@pytest.fixture
def client(tmp_path, monkeypatch):
    # Serializers resolve media under ./output like the server does.
    monkeypatch.chdir(tmp_path)
    (tmp_path / "output").mkdir()
    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret-for-hmac-cookies")
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setattr(uploads, "OUTPUT_DIR", Path("output"))
    monkeypatch.setattr(uploads, "UPLOAD_DIR", Path("output") / "uploads")
    # Video assets build in the background; run that job inline here.
    monkeypatch.setattr(uploads, "_submit_derived_assets", lambda fn: fn())
    engine = create_engine("sqlite:///" + str(tmp_path / "stereo.db"), connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr(database, "SessionLocal", Session)
    application = FastAPI()
    for router in (social.router, uploads.router, image_router.router, video_router.router):
        application.include_router(router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    with TestClient(application) as test_client:
        test_client.testing_session = Session
        yield test_client
    engine.dispose()


def _register(client, username):
    response = register_verified(client, json={
        "email": f"{username}@example.com", "username": username,
        "password": PASSWORD, "accept_terms": True, "display_name": username,
    })
    assert response.status_code == 200, response.text
    return response.json()["user"]


def _publish(client, body):
    return client.post("/api/uploads/publish", json=body, headers={"x-csrf-token": client.cookies.get("echo_csrf")})


def _stereo_still(layout: str, eye: int = 64) -> Image.Image:
    size = (eye * 2, eye) if layout == "sbs" else (eye, eye * 2)
    img = Image.new("RGB", size, RIGHT)
    img.paste(Image.new("RGB", (eye, eye), LEFT), (0, 0))
    return img


def _stage_image(tmp_path, user, name, img: Image.Image):
    path = tmp_path / f"{name}.png"
    img.save(path, "PNG")
    image_router.STAGED_UPLOADS[name] = (str(path), time.time(), f"user:{user['id']}")
    return name


@pytest.fixture(autouse=True)
def _clear_stages():
    yield
    image_router.STAGED_UPLOADS.clear()
    video_router.STAGED_UPLOADS.clear()


@pytest.mark.parametrize("layout", ["sbs", "tb"])
def test_stereo_image_post_gets_left_eye_mono_rendition(client, tmp_path, layout):
    user = _register(client, f"stereo_img_{layout}")
    stage = _stage_image(tmp_path, user, f"img-{layout}", _stereo_still(layout))
    response = _publish(client, {"kind": "image", "title": "Stereo still", "stage_id": stage, "stereo_layout": layout})
    assert response.status_code == 200, response.text
    meta = response.json()["meta"]
    assert meta["stereo_layout"] == layout
    assert meta["stereo_crop"] is False
    assert meta["url"].endswith("-mono.png")
    assert meta["stereo_url"] == f"/media/{meta['path']}"
    # The tile is the WebP tile of the left eye; 2D shows its 2D WebP.
    assert meta["poster_url"].endswith("-mono-tile.webp")
    assert meta["images"][0]["display_url"].endswith("-mono-2d.webp")
    assert meta["images"][0]["stereo_layout"] == layout
    assert meta["images"][0]["url"] == meta["url"]

    mono = Path("output") / meta["url"].removeprefix("/media/")
    with Image.open(mono) as eye:
        assert eye.size == (64, 64)
        assert eye.convert("RGB").getpixel((32, 32)) == LEFT
    with client.testing_session() as db:
        assert db.query(Post).one().stereo_layout == layout


def test_stereo_slideshow_requires_every_image_to_match(client, tmp_path):
    user = _register(client, "stereo_slides")
    cover = _stage_image(tmp_path, user, "slide-a", _stereo_still("sbs"))
    second = _stage_image(tmp_path, user, "slide-b", _stereo_still("sbs"))
    flat = _stage_image(tmp_path, user, "slide-flat", Image.new("RGB", (64, 64), LEFT))

    mixed = _publish(client, {
        "kind": "image", "title": "Mixed", "stage_id": cover,
        "extra_stage_ids": [flat], "stereo_layout": "sbs",
    })
    assert mixed.status_code == 422
    assert not list(Path("output").rglob("*.png"))

    ok = _publish(client, {
        "kind": "image", "title": "Pair", "stage_id": cover,
        "extra_stage_ids": [second], "stereo_layout": "sbs",
    })
    assert ok.status_code == 200, ok.text
    images = ok.json()["meta"]["images"]
    assert [image["stereo_layout"] for image in images] == ["sbs", "sbs"]
    assert all(image["url"].endswith("-mono.png") for image in images)
    assert all(image["stereo_url"] == f"/media/{image['path']}" for image in images)


def test_stereo_publish_rejects_wrong_geometry_and_extended_renders(client, tmp_path):
    user = _register(client, "stereo_reject")
    square = _stage_image(tmp_path, user, "square", Image.new("RGB", (64, 64), LEFT))
    wide = _stage_image(tmp_path, user, "wide", _stereo_still("sbs"))

    assert _publish(client, {"kind": "image", "title": "Sq", "stage_id": square, "stereo_layout": "sbs"}).status_code == 422
    assert _publish(client, {"kind": "image", "title": "Wrong", "stage_id": wide, "stereo_layout": "tb"}).status_code == 422
    extended = _publish(client, {"kind": "video", "title": "Ext", "job_id": "abc123", "stereo_layout": "sbs"})
    assert extended.status_code == 422
    assert "as-is" in extended.text
    assert _publish(client, {"kind": "image", "title": "Bad", "stage_id": wide, "stereo_layout": "half"}).status_code == 422
    with client.testing_session() as db:
        assert db.query(Post).count() == 0


def test_posts_default_to_mono(client, tmp_path):
    user = _register(client, "stereo_mono")
    stage = _stage_image(tmp_path, user, "plain", Image.new("RGB", (64, 64), LEFT))
    response = _publish(client, {"kind": "image", "title": "Plain", "stage_id": stage})
    assert response.status_code == 200, response.text
    meta = response.json()["meta"]
    assert meta["stereo_layout"] == "mono"
    assert meta["stereo_url"] is None
    assert meta["url"] == f"/media/{meta['path']}"
    assert meta["images"][0]["stereo_layout"] == "mono"


def test_mono_renditions_never_surface_as_tiles(tmp_path):
    root = tmp_path / "output"
    (root / "uploads").mkdir(parents=True)
    for name in ("clip.mp4", "clip-mono.mp4", "clip-mono-explore.mp4", "still.png", "still-mono.png", "still-mono-poster.jpg"):
        (root / "uploads" / name).write_bytes(b"x")
    names = sorted(item["filename"] for item in media.scan_output_media(str(root)))
    assert names == ["clip.mp4", "still.png"]


def test_legacy_folder_rule(tmp_path):
    assert media.legacy_stereo_layout("testpipeline-3d/clip.mp4", 3840, 1920) == "sbs"
    assert media.legacy_stereo_layout("testpipeline/clip.mp4", 3840, 1920) == "mono"
    assert media.legacy_stereo_layout("uploads/my-3d-trip-1.mp4", 3840, 1920) == "mono"
    # Same rule as migration 0013: the folder alone is not enough.
    assert media.legacy_stereo_layout("testpipeline-3d/clip.mp4", 1920, 1080) == "mono"
    assert media.legacy_stereo_layout("testpipeline-3d/clip.mp4", 3840, 1080) == "mono"
    # Unknown size: probe under root; unreadable stays mono.
    folder = tmp_path / "testpipeline-3d"
    folder.mkdir()
    _stereo_still("sbs").save(folder / "still.png")
    Image.new("RGB", (160, 90)).save(folder / "wide.png")
    assert media.legacy_stereo_layout("testpipeline-3d/still.png", root=str(tmp_path)) == "sbs"
    assert media.legacy_stereo_layout("testpipeline-3d/wide.png", root=str(tmp_path)) == "mono"
    assert media.legacy_stereo_layout("testpipeline-3d/missing.mp4", root=str(tmp_path)) == "mono"


def test_stereo_post_without_rendition_falls_back_to_crop(client, tmp_path):
    """Legacy SBS rows have no mono file yet: 2D plays the raw file cropped."""
    user = _register(client, "stereo_legacy")
    stage = _stage_image(tmp_path, user, "legacy", _stereo_still("sbs"))
    meta = _publish(client, {"kind": "image", "title": "L", "stage_id": stage, "stereo_layout": "sbs"}).json()["meta"]
    mono_rel = meta["url"].removeprefix("/media/")
    (Path("output") / mono_rel).unlink()
    with client.testing_session() as db:
        post = db.query(Post).one()
        # The record wins over the disk: a legacy row lists no rendition.
        assert post_card(post, db)["stereo_crop"] is False
        post.media_files = {rel: entry for rel, entry in post.media_files.items() if rel != mono_rel}
        card = post_card(post, db)
    assert card["stereo_crop"] is True
    assert card["url"] == card["stereo_url"] == f"/media/{meta['path']}"


# ─── Video (ffmpeg) ─────────────────────────────────────────────────────

def _stereo_video(path: Path, layout: str, eye: int = 128) -> None:
    stack = "hstack" if layout == "sbs" else "vstack"
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-f", "lavfi", "-i", f"color=c=0xDC1E1E:s={eye}x{eye}:d=1:r=10",
            "-f", "lavfi", "-i", f"color=c=0x1E1EDC:s={eye}x{eye}:d=1:r=10",
            "-filter_complex", f"[0][1]{stack}",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path),
        ],
        check=True,
    )


@needs_ffmpeg
@pytest.mark.parametrize("layout", ["sbs", "tb"])
def test_stereo_video_post_and_feed_payload(client, tmp_path, layout):
    user = _register(client, f"stereo_vid_{layout}")
    source = tmp_path / f"clip-{layout}.mp4"
    _stereo_video(source, layout)
    video_router.STAGED_UPLOADS["vid"] = (str(source), time.time(), f"user:{user['id']}")

    response = _publish(client, {"kind": "video", "title": "Stereo clip", "stage_id": "vid", "stereo_layout": layout})
    assert response.status_code == 200, response.text
    body = response.json()
    meta = body["meta"]
    assert meta["stereo_layout"] == layout
    assert meta["url"].endswith("-mono.mp4")
    # H.264 within the proxy cap plays as-is in VR.
    assert meta["stereo_url"] == f"/media/{meta['path']}"
    # The response poster is the left eye of the original, made before the
    # background job; the feed then serves the rendition's grid assets.
    poster = Path("output") / body["poster_url"].removeprefix("/media/")
    poster_info = media.probe_media_info(str(poster))
    assert poster_info["width"] == poster_info["height"]
    assert media.explore_poster_path(str(Path("output") / meta["url"].removeprefix("/media/"))).is_file()
    assert media.explore_preview_path(str(Path("output") / meta["url"].removeprefix("/media/"))).is_file()

    mono = Path("output") / meta["url"].removeprefix("/media/")
    info = media.probe_media_info(str(mono))
    assert (info["width"], info["height"]) == (128, 128)
    frame = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(mono), "-frames:v", "1", "-vf", "scale=1:1",
         "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        capture_output=True, check=True,
    ).stdout
    red, _green, blue = frame[:3]
    assert red > 150 and blue < 100  # left eye (red), not the right (blue)

    # The reels feed: 2D url is the mono rendition, VR gets stereo_url.
    scanned = [item for item in media.scan_output_media("output")]
    assert [item["filename"] for item in scanned] == [Path(meta["path"]).name]
    payload = reels._build_payload(scanned, "h264")
    assert len(payload) == 1
    item = payload[0]
    assert item["stereo_layout"] == layout
    assert item["url"] == meta["url"]
    assert item["stereo_url"] == meta["stereo_url"]
    assert item["stereo_crop"] is False
    assert item["poster_url"].endswith("-mono-poster.jpg")


@needs_ffmpeg
def test_oversized_h264_stereo_gets_capped_proxy(tmp_path, monkeypatch):
    monkeypatch.setattr(media, "STEREO_PROXY_LONG_SIDE", 128)
    source = tmp_path / "big.mp4"
    _stereo_video(source, "sbs", eye=128)  # 256x128 > cap of 128
    proxy = media.make_web_preview(str(source), stereo="sbs")
    assert proxy and proxy.endswith("-preview.mp4")
    info = media.probe_media_info(proxy)
    assert (info["width"], info["height"]) == (128, 64)
    mono_path, stereo_path = media.stereo_paths(str(source))
    assert mono_path is None and str(stereo_path) == proxy
    # Mono uploads keep the old rule: H.264 plays as-is.
    assert media.make_web_preview(str(tmp_path / "big.mp4")) == str(source)


@needs_ffmpeg
def test_grid_assets_of_stereo_video_come_from_the_left_eye(client, tmp_path):
    """Profile/feed cards and the lazy grid generator never build 2:1 tiles."""
    user = _register(client, "stereo_grid")
    source = tmp_path / "grid-sbs.mp4"
    _stereo_video(source, "sbs")
    video_router.STAGED_UPLOADS["grid"] = (str(source), time.time(), f"user:{user['id']}")
    meta = _publish(client, {"kind": "video", "title": "Grid", "stage_id": "grid", "stereo_layout": "sbs"}).json()["meta"]
    mono = Path("output") / meta["url"].removeprefix("/media/")
    # Drop the grid assets publish made, as if they had never been built.
    media.explore_preview_path(str(mono)).unlink()
    media.explore_poster_path(str(mono)).unlink()

    rel, preview_url, poster_url, err = reels._gen_explore_assets(meta["path"])
    assert err is None
    assert preview_url.endswith("-mono-explore.mp4")
    assert poster_url.endswith("-mono-poster.jpg")
    info = media.probe_media_info(str(Path("output") / poster_url.removeprefix("/media/")))
    assert info["width"] == info["height"]
    assert not media.explore_preview_path(str(Path("output") / meta["path"])).exists()

    with client.testing_session() as db:
        card = social.media_card(db.query(Post).one(), db)
    assert card["preview_url"] == preview_url
    assert card["poster_url"] == poster_url
    assert card["url"] == meta["url"]


def test_profile_card_of_stereo_still_keeps_left_eye_poster(client, tmp_path):
    user = _register(client, "stereo_card")
    stage = _stage_image(tmp_path, user, "card", _stereo_still("sbs"))
    meta = _publish(client, {"kind": "image", "title": "Card", "stage_id": stage, "stereo_layout": "sbs"}).json()["meta"]
    with client.testing_session() as db:
        card = social.media_card(db.query(Post).one(), db)
    assert card["url"].endswith("-mono.png")
    assert card["preview_url"] == card["poster_url"]
    assert card["poster_url"].endswith("-mono-tile.webp")
    rel, preview_url, poster_url, err = reels._gen_explore_assets(meta["path"])
    assert err is None and preview_url.endswith("-mono.png") and poster_url.endswith("-mono-poster.jpg")


# ─── Rotated sources: stereo layout follows the frame as shown ──────────────


def rotated_video(path: Path, coded: str, rotation: int) -> Path:
    """A clip stored at `coded` size whose display matrix turns it `rotation` degrees."""
    raw = path.with_name(path.stem + "-coded.mp4")
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"testsrc=s={coded}:d=0.4:r=10",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", str(raw)],
        check=True,
    )
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-display_rotation", str(rotation), "-i", str(raw),
         "-c", "copy", str(path)],
        check=True,
    )
    return path


def exif_rotated_still(path: Path, shown: Image.Image) -> Path:
    """Store `shown` turned a quarter, tagged EXIF orientation 6 (shown upright)."""
    stored = shown.rotate(90, expand=True)
    exif = stored.getexif()
    exif[0x0112] = 6
    stored.save(path, exif=exif)
    return path


def test_stream_rotation_reads_display_matrix_and_rotate_tag():
    from pipeline.utils import display_size, stream_rotation

    assert stream_rotation({"side_data_list": [{"side_data_type": "Display Matrix", "rotation": 90}]}) == 90
    assert stream_rotation({"side_data_list": [{"rotation": -90}]}) == 270
    assert stream_rotation({"tags": {"rotate": "180"}}) == 180
    assert stream_rotation({}) == 0
    assert display_size(1920, 3840, 90) == (3840, 1920)
    assert display_size(1920, 3840, 270) == (3840, 1920)
    assert display_size(1920, 3840, 180) == (1920, 3840)


@needs_ffmpeg
@pytest.mark.parametrize("rotation", [90, -90])
def test_rotated_video_probes_and_validates_as_shown(tmp_path, rotation):
    from types import SimpleNamespace

    from fastapi import HTTPException

    from pipeline.utils import get_video_dimensions_and_duration

    # Coded 128x256 (1:2), shown 256x128 (2:1): a side-by-side pair on screen.
    video = rotated_video(tmp_path / "turned.mp4", "128x256", rotation)
    info = media.probe_media_info(str(video))
    assert (info["width"], info["height"]) == (256, 128)
    assert get_video_dimensions_and_duration(str(video))[:2] == (128, 256)
    assert get_video_dimensions_and_duration(str(video), display=True)[:2] == (256, 128)

    uploads._check_stereo_sources(SimpleNamespace(stereo_layout="sbs", projection="flat"), [str(video)])
    # Coded 64x200, shown 200x64: as shown an SBS eye is 100x64 and a TB eye 200x32
    # (as coded it would be the other way round: 32x200 and 64x100).
    thin = rotated_video(tmp_path / "thin.mp4", "64x200", rotation)
    uploads._check_stereo_sources(SimpleNamespace(stereo_layout="sbs", projection="flat"), [str(thin)])
    with pytest.raises(HTTPException) as err:
        uploads._check_stereo_sources(SimpleNamespace(stereo_layout="tb", projection="flat"), [str(thin)])
    assert err.value.status_code == 422

    # ffmpeg decodes rotated, so the left-eye crop of the shown frame is square.
    mono = media.make_left_eye_rendition(str(video), "sbs")
    assert mono
    mono_info = media.probe_media_info(mono)
    assert (mono_info["width"], mono_info["height"]) == (128, 128)


@needs_ffmpeg
def test_exif_rotated_still_probes_detects_and_crops_as_shown(tmp_path):
    from pipeline import stereo_detect as sd
    from pipeline.utils import get_image_dimensions, shown_image_size

    from tests.test_stereo_detect import pack, stereo_pair

    left, right = stereo_pair(240, 12)
    still = exif_rotated_still(tmp_path / "turned.jpg", pack("sbs", left, right))
    assert get_image_dimensions(str(still)) == (240, 480)
    assert shown_image_size(str(still), 240, 480) == (480, 240)
    info = media.probe_media_info(str(still))
    assert (info["width"], info["height"]) == (480, 240)

    result = sd.detect_stereo(str(still), 480, 240, kind="image")
    assert result["candidate"] == "sbs"
    assert result["detected"] is True and result["method"] == "content"

    mono = media.make_left_eye_rendition(str(still), "sbs")
    assert mono and Image.open(mono).size == (240, 240)


@needs_ffmpeg
def test_stereo_video_publish_returns_before_the_encode(client, tmp_path, monkeypatch):
    """Publishing does not wait for ffmpeg: 2D crops until the job lands."""
    queued = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "stereo_async")
    source = tmp_path / "async-sbs.mp4"
    _stereo_video(source, "sbs")
    video_router.STAGED_UPLOADS["async"] = (str(source), time.time(), f"user:{user['id']}")

    response = _publish(client, {"kind": "video", "title": "Async", "stage_id": "async", "stereo_layout": "sbs"})
    assert response.status_code == 200, response.text
    meta = response.json()["meta"]
    stored = Path("output") / meta["path"]
    assert len(queued) == 1
    assert not media.mono_sibling_path(str(stored)).exists()
    assert meta["stereo_crop"] is True
    assert meta["url"] == meta["stereo_url"] == f"/media/{meta['path']}"
    poster = media.probe_media_info(str(Path("output") / response.json()["poster_url"].removeprefix("/media/")))
    assert poster["width"] == poster["height"]

    queued[0]()
    with client.testing_session() as db:
        card = post_card(db.query(Post).one(), db)
    assert card["stereo_crop"] is False
    assert card["url"].endswith("-mono.mp4")
    assert card["poster_url"].endswith("-mono-poster.jpg")


@needs_ffmpeg
def test_oversized_cached_proxy_is_not_served_and_batch_rebuilds_it(tmp_path, monkeypatch):
    source = tmp_path / "old.mp4"
    _stereo_video(source, "sbs", eye=128)  # 256x128
    # A proxy built before the cap existed: same size as the source.
    shutil.copy(source, tmp_path / "old-preview.mp4")
    monkeypatch.setattr(media, "STEREO_PROXY_LONG_SIDE", 128)
    _mono, stereo_path = media.stereo_paths(str(source))
    assert stereo_path == source

    batch = _batch_module()
    assert "VR proxy (over the cap)" in batch.missing_assets(source, "sbs", "video")
    assert batch.build(source, "sbs", "video")
    assert batch.missing_assets(source, "sbs", "video") == []
    _mono, stereo_path = media.stereo_paths(str(source))
    assert stereo_path == tmp_path / "old-preview.mp4"
    assert media.probe_media_info(str(stereo_path))["width"] == 128


def _batch_module():
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "batch_stereo_mono", Path(__file__).resolve().parents[1] / "scripts" / "batch_stereo_mono.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@needs_ffmpeg
def test_batch_rebuilds_only_the_missing_asset(tmp_path):
    source = tmp_path / "clip.mp4"
    _stereo_video(source, "sbs")
    batch = _batch_module()
    assert set(batch.missing_assets(source, "sbs", "video")) == {"2D view", "grid preview", "grid poster"}
    assert batch.build(source, "sbs", "video")
    assert batch.missing_assets(source, "sbs", "video") == []

    mono = media.mono_sibling_path(str(source))
    preview = media.explore_preview_path(str(mono))
    poster = media.explore_poster_path(str(mono))
    before = {path: path.stat().st_mtime_ns for path in (mono, preview)}
    poster.unlink()
    assert batch.missing_assets(source, "sbs", "video") == ["grid poster"]
    time.sleep(0.01)
    assert batch.build(source, "sbs", "video")
    assert poster.is_file()
    assert {path: path.stat().st_mtime_ns for path in (mono, preview)} == before


@needs_ffmpeg
def test_batch_keeps_a_sphere_left_eye_at_its_shown_shape(tmp_path):
    source = tmp_path / "clip.mp4"
    _stereo_video(source, "sbs")
    batch = _batch_module()
    assert batch.build(source, "sbs", "video", "equirect360")
    mono = media.mono_sibling_path(str(source))
    info = media.probe_media_info(str(mono))
    assert (info["width"], info["height"]) == (256, 128)
    before = mono.stat().st_mtime_ns
    media.explore_poster_path(str(mono)).unlink()
    time.sleep(0.01)
    assert batch.build(source, "sbs", "video", "equirect360")
    assert mono.stat().st_mtime_ns == before


@needs_ffmpeg
def test_grid_assets_crop_the_left_eye_before_the_rendition_exists(client, tmp_path, monkeypatch):
    monkeypatch.setattr(reels, "OUTPUT_DIR", Path("output"))
    folder = Path("output") / "uploads"
    folder.mkdir(parents=True, exist_ok=True)
    _stereo_video(folder / "raw-sbs.mp4", "sbs")
    rel, preview_url, poster_url, err = reels._gen_explore_assets("uploads/raw-sbs.mp4", "sbs")
    assert err is None
    for url in (preview_url, poster_url):
        info = media.probe_media_info(str(Path("output") / url.removeprefix("/media/")))
        assert info["width"] == info["height"]
    # Video renditions are left to the publish job / batch (a full encode).
    assert not media.mono_sibling_path(str(folder / "raw-sbs.mp4")).exists()

    # Stills: the left eye is a cheap crop, so the rendition is made now.
    _stereo_still("tb").save(folder / "raw-tb.png")
    rel, preview_url, poster_url, err = reels._gen_explore_assets("uploads/raw-tb.png", "tb")
    assert err is None and preview_url.endswith("raw-tb-mono.png")

    # Mono tiles keep the full frame.
    rel, preview_url, poster_url, err = reels._gen_explore_assets("uploads/raw-sbs.mp4")
    assert err is None


def test_stereo_layouts_cover_slides(client, tmp_path):
    user = _register(client, "stereo_lookup")
    stage = _stage_image(tmp_path, user, "cover", _stereo_still("sbs"))
    extra = _stage_image(tmp_path, user, "slide", _stereo_still("sbs"))
    meta = _publish(
        client,
        {"kind": "image", "title": "S", "stage_id": stage, "extra_stage_ids": [extra], "stereo_layout": "sbs"},
    ).json()["meta"]
    paths = [image["path"] for image in meta["images"]]
    assert len(paths) == 2
    with client.testing_session() as db:
        assert reels._stereo_layouts(db, [*paths, "uploads/other.png"]) == {path: "sbs" for path in paths}


def test_stereo_media_filter_keeps_only_3d_reels(client, tmp_path):
    """`media=stereo` (Reels page 3D testing filter): stereo posts plus loose
    2:1 files in the legacy 3D folder; mono posts and 2:1 mono posts drop out."""
    user = _register(client, "stereo_filter")
    sbs = _stage_image(tmp_path, user, "filter-sbs", _stereo_still("sbs"))
    flat = _stage_image(tmp_path, user, "filter-flat", Image.new("RGB", (64, 64), LEFT))
    wide = _stage_image(tmp_path, user, "filter-wide", _stereo_still("sbs"))
    stereo_meta = _publish(client, {"kind": "image", "title": "3D", "stage_id": sbs, "stereo_layout": "sbs"}).json()["meta"]
    _publish(client, {"kind": "image", "title": "Flat", "stage_id": flat})
    # Exactly 2:1 but published as mono: stays out.
    wide_meta = _publish(client, {"kind": "image", "title": "Wide", "stage_id": wide}).json()["meta"]
    legacy = Path("output") / "testpipeline-3d"
    legacy.mkdir()
    _stereo_still("sbs").save(legacy / "loose.png")
    Image.new("RGB", (64, 64), LEFT).save(legacy / "square.png")

    raw = media.scan_output_media("output")
    with client.testing_session() as db:
        kept = reels._apply_filters(raw, "ALL FOLDERS", "", "newest", "stereo", db=db)
        everything = reels._apply_filters(raw, "ALL FOLDERS", "", "newest", None, db=db)
    kept_paths = {item["rel_path"] for item in kept}
    assert kept_paths == {stereo_meta["path"], "testpipeline-3d/loose.png"}
    assert wide_meta["path"] in {item["rel_path"] for item in everything}
    assert len(everything) > len(kept)


def _plain_video(path: Path, size: str) -> None:
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"color=c=gray:s={size}:d=1:r=10",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)],
        check=True,
    )


@needs_ffmpeg
def test_projection_is_stored_and_reaches_the_feed(client, tmp_path):
    user = _register(client, "sphere_vid")
    pano = tmp_path / "pano.mp4"
    _plain_video(pano, "256x128")
    flat = tmp_path / "flat.mp4"
    _plain_video(flat, "128x128")
    video_router.STAGED_UPLOADS["pano"] = (str(pano), time.time(), f"user:{user['id']}")
    video_router.STAGED_UPLOADS["flat"] = (str(flat), time.time(), f"user:{user['id']}")

    response = _publish(client, {"kind": "video", "title": "Pano", "stage_id": "pano", "projection": "equirect360"})
    assert response.status_code == 200, response.text
    assert response.json()["meta"]["projection"] == "equirect360"
    response = _publish(client, {"kind": "video", "title": "Flat", "stage_id": "flat"})
    assert response.status_code == 200, response.text
    assert response.json()["meta"]["projection"] == "flat"
    with client.testing_session() as db:
        assert {post.title: post.projection for post in db.query(Post)} == {"Pano": "equirect360", "Flat": "flat"}

    payload = reels._build_payload(list(media.scan_output_media("output")), "h264")
    assert {item["title"]: item["projection"] for item in payload} == {"Pano": "equirect360", "Flat": "flat"}


def test_projection_is_for_videos_and_photos_only():
    uploads.check_projection_kind("equirect360", "video")
    uploads.check_projection_kind("equirect180", "image")
    uploads.check_projection_kind("flat", "static")
    with pytest.raises(HTTPException) as caught:
        uploads.check_projection_kind("equirect360", "static")
    assert caught.value.status_code == 422


def _tb_sphere_still(eye_w: int = 128) -> Image.Image:
    """A square top-bottom 360 still: one 2:1 panorama per eye."""
    img = Image.new("RGB", (eye_w, eye_w), RIGHT)
    img.paste(Image.new("RGB", (eye_w, eye_w // 2), LEFT), (0, 0))
    return img


def test_photo_posts_take_a_projection(client, tmp_path):
    user = _register(client, "sphere_img")
    stage = _stage_image(tmp_path, user, "still", Image.new("RGB", (128, 64), LEFT))
    response = _publish(client, {"kind": "image", "title": "Still", "stage_id": stage, "projection": "fisheye"})
    assert response.status_code == 422
    response = _publish(client, {"kind": "image", "title": "Still", "stage_id": stage, "projection": "equirect360"})
    assert response.status_code == 200, response.text
    assert response.json()["meta"]["projection"] == "equirect360"

    # A 3D slideshow: every slide shares the post's 360 top-bottom view.
    cover = _stage_image(tmp_path, user, "tb-cover", _tb_sphere_still())
    slide = _stage_image(tmp_path, user, "tb-slide", _tb_sphere_still())
    # A frame with too short an eye (128x100 top-bottom) is no 3D photo.
    short = _stage_image(tmp_path, user, "tb-short", Image.new("RGB", (128, 100), LEFT))
    body = {"kind": "image", "title": "Pano 3D", "stage_id": cover, "extra_stage_ids": [slide], "stereo_layout": "tb"}
    rejected = {**body, "stage_id": short, "extra_stage_ids": [], "projection": "equirect360"}
    assert _publish(client, rejected).status_code == 422
    response = _publish(client, {**body, "projection": "equirect360"})
    assert response.status_code == 200, response.text
    with client.testing_session() as db:
        assert {post.title: (post.projection, post.stereo_layout) for post in db.query(Post)} == {
            "Still": ("equirect360", "mono"),
            "Pano 3D": ("equirect360", "tb"),
        }

    item = _feed_item("Pano 3D")
    assert (item["projection"], item["stereo_layout"]) == ("equirect360", "tb")
    assert len(item["images"]) == 2
    assert all(image["stereo_layout"] == "tb" and image["stereo_url"] for image in item["images"])
    assert _feed_item("Still")["projection"] == "equirect360"


@needs_ffmpeg
@pytest.mark.parametrize("layout, size", [("tb", "256x256"), ("sbs", "512x128")])
def test_360_stereo_takes_one_2_1_panorama_per_eye(client, tmp_path, layout, size):
    user = _register(client, f"sphere_{layout}")
    source = tmp_path / f"{layout}360.mp4"
    _plain_video(source, size)
    video_router.STAGED_UPLOADS[layout] = (str(source), time.time(), f"user:{user['id']}")

    body = {"kind": "video", "title": f"{layout} 360", "stage_id": layout, "stereo_layout": layout}
    response = _publish(client, {**body, "projection": "equirect360"})
    assert response.status_code == 200, response.text
    meta = response.json()["meta"]
    assert (meta["stereo_layout"], meta["projection"]) == (layout, "equirect360")


# ─── Owner edits of the VR view and 3D layout ───────────────────────────

def _patch_post(client, post_id, body):
    return client.patch(f"/api/posts/{post_id}", json=body, headers={"x-csrf-token": client.cookies.get("echo_csrf")})


def _feed_item(title):
    payload = reels._build_payload(list(media.scan_output_media("output")), "h264")
    return next(item for item in payload if item["title"] == title)


@needs_ffmpeg
def test_owner_switches_a_video_to_3d_and_back(client, tmp_path, monkeypatch):
    queued = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "view_owner")
    source = tmp_path / "wide.mp4"
    _stereo_video(source, "sbs")
    video_router.STAGED_UPLOADS["wide"] = (str(source), time.time(), f"user:{user['id']}")
    meta = _publish(client, {"kind": "video", "title": "Wide", "stage_id": "wide"}).json()["meta"]
    for job in queued:
        job()
    queued.clear()
    with client.testing_session() as db:
        post_id = db.query(Post).one().id
    before = _feed_item("Wide")
    assert (before["projection"], before["stereo_layout"], before["aspect"]) == ("flat", "mono", 2.0)

    response = _patch_post(client, post_id, {"projection": "equirect180", "stereo_layout": "sbs"})
    assert response.status_code == 200, response.text
    card = response.json()["post"]
    assert (card["projection"], card["stereo_layout"]) == ("equirect180", "sbs")
    # No left-eye rendition yet: 2D crops the full frame until the job lands.
    assert card["stereo_crop"] is True
    item = _feed_item("Wide")
    assert (item["projection"], item["stereo_layout"], item["aspect"]) == ("equirect180", "sbs", 1.0)
    assert item["stereo_crop"] is True
    assert item["stereo_url"] == f"/media/{meta['path']}"
    assert item["depth_url"] is None
    assert len(queued) == 1

    queued.pop()()
    item = _feed_item("Wide")
    assert item["stereo_crop"] is False
    assert item["url"].endswith("-mono.mp4")
    assert item["stereo_url"] == f"/media/{meta['path']}"

    response = _patch_post(client, post_id, {"stereo_layout": "mono"})
    assert response.status_code == 200, response.text
    item = _feed_item("Wide")
    assert (item["projection"], item["stereo_layout"], item["aspect"]) == ("equirect180", "mono", 2.0)
    assert item["stereo_url"] is None
    assert not item["url"].endswith("-mono.mp4")
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert (post.projection, post.stereo_layout) == ("equirect180", "mono")


@needs_ffmpeg
def test_view_edits_follow_the_publish_rules(client, tmp_path, monkeypatch):
    monkeypatch.setattr(uploads, "_submit_derived_assets", lambda fn: None)
    user = _register(client, "view_rules")
    tall = tmp_path / "tall.mp4"
    _plain_video(tall, "100x256")
    video_router.STAGED_UPLOADS["tall"] = (str(tall), time.time(), f"user:{user['id']}")
    _publish(client, {"kind": "video", "title": "Tall", "stage_id": "tall"})
    with client.testing_session() as db:
        post_id = db.query(Post).one().id

    # Any frame shape holds a pair in any projection; each eye needs 64x64.
    response = _patch_post(client, post_id, {"stereo_layout": "sbs"})
    assert response.status_code == 422
    assert "64x64 per eye" in response.text
    assert _patch_post(client, post_id, {"stereo_layout": "tb"}).status_code == 200
    assert _patch_post(client, post_id, {"projection": "equirect360"}).status_code == 200
    assert _patch_post(client, post_id, {"projection": "equirect180"}).status_code == 200
    # Unrelated edits do not re-check the view.
    assert _patch_post(client, post_id, {"title": "Sphere"}).status_code == 200
    response = _patch_post(client, post_id, {"projection": "flat", "stereo_layout": "mono"})
    assert response.status_code == 200, response.text
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert (post.title, post.projection, post.stereo_layout) == ("Sphere", "flat", "mono")


@needs_ffmpeg
def test_a_stereo_view_edit_rebuilds_a_left_eye_of_the_old_shape(client, tmp_path, monkeypatch):
    queued = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "view_reshape")
    source = tmp_path / "half.mp4"
    _plain_video(source, "256x144")
    video_router.STAGED_UPLOADS["half"] = (str(source), time.time(), f"user:{user['id']}")
    meta = _publish(client, {"kind": "video", "title": "Half", "stage_id": "half", "stereo_layout": "sbs"}).json()["meta"]
    for job in queued:
        job()
    queued.clear()
    mono = media.mono_sibling_path(str(Path("output") / meta["path"]))
    # A 16:9 side-by-side file is half-width: the 128x144 eye is shown 16:9.
    info = media.probe_media_info(str(mono))
    assert (info["width"], info["height"]) == (256, 144)
    poster = media.probe_media_info(str(media.explore_poster_path(str(mono))))
    assert abs(poster["width"] / poster["height"] / (16 / 9) - 1) <= 0.01
    assert _feed_item("Half")["aspect"] == round(16 / 9, 4)
    with client.testing_session() as db:
        post_id = db.query(Post).one().id

    # Same layout, new projection: every file exists, but the eye is now shown 1:1.
    assert _patch_post(client, post_id, {"projection": "equirect180"}).status_code == 200
    assert len(queued) == 1
    queued.pop()()
    info = media.probe_media_info(str(mono))
    assert (info["width"], info["height"]) == (144, 144)
    poster = media.probe_media_info(str(media.explore_poster_path(str(mono))))
    assert poster["width"] == poster["height"]
    assert _feed_item("Half")["aspect"] == 1.0


def test_view_edits_of_images_and_by_others(client, tmp_path):
    owner = _register(client, "view_img")
    stage = _stage_image(tmp_path, owner, "wide-still", _stereo_still("sbs"))
    _publish(client, {"kind": "image", "title": "Still", "stage_id": stage})
    with client.testing_session() as db:
        post_id = db.query(Post).one().id

    response = _patch_post(client, post_id, {"projection": "equirect180"})
    assert response.status_code == 200, response.text
    assert response.json()["post"]["projection"] == "equirect180"
    response = _patch_post(client, post_id, {"stereo_layout": "sbs"})
    assert response.status_code == 200, response.text
    assert response.json()["post"]["stereo_layout"] == "sbs"

    _register(client, "view_intruder")
    response = _patch_post(client, post_id, {"stereo_layout": "mono"})
    assert response.status_code == 403
    with client.testing_session() as db:
        assert db.query(Post).one().stereo_layout == "sbs"


# ─── View edits rebuild the 2D left eye (SBS and TB can share a shape) ─────


def _halves_video(path: Path, width: int, height: int) -> None:
    """A clip whose left half is LEFT red and right half RIGHT blue."""
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-f", "lavfi", "-i", f"color=c=0xDC1E1E:s={width // 2}x{height}:d=1:r=10",
            "-f", "lavfi", "-i", f"color=c=0x1E1EDC:s={width // 2}x{height}:d=1:r=10",
            "-filter_complex", "[0][1]hstack",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path),
        ],
        check=True,
    )


def _halves_still(width: int, height: int) -> Image.Image:
    img = Image.new("RGB", (width, height), RIGHT)
    img.paste(Image.new("RGB", (width // 2, height), LEFT), (0, 0))
    return img


def _right_edge_is_blue(path: Path, tmp_path: Path) -> bool:
    """True when the right edge of *path* (a still, or a video's first frame) is RIGHT blue."""
    still = path
    if path.suffix == ".mp4":
        still = tmp_path / f"{path.stem}-frame.png"
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(path), "-frames:v", "1", str(still)], check=True)
    with Image.open(still) as img:
        red, _green, blue = img.convert("RGB").getpixel((img.width - 4, img.height // 2))
    return blue > red


@needs_ffmpeg
@pytest.mark.parametrize(("size", "projection"), [((256, 144), "flat"), ((512, 256), "equirect360")])
def test_an_sbs_to_tb_edit_rebuilds_a_video_left_eye_of_the_same_shape(client, tmp_path, monkeypatch, size, projection):
    queued = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, f"swap_{projection}")
    source = tmp_path / "pair.mp4"
    _halves_video(source, *size)
    video_router.STAGED_UPLOADS["pair"] = (str(source), time.time(), f"user:{user['id']}")
    body = {"kind": "video", "title": "Pair", "stage_id": "pair", "stereo_layout": "sbs", "projection": projection}
    meta = _publish(client, body).json()["meta"]
    for job in queued:
        job()
    queued.clear()
    mono = media.mono_sibling_path(str(Path("output") / meta["path"]))
    poster = media.explore_poster_path(str(mono))
    shape = media.probe_media_info(str(mono))["width"], media.probe_media_info(str(mono))["height"]
    assert not _right_edge_is_blue(mono, tmp_path) and not _right_edge_is_blue(poster, tmp_path)
    with client.testing_session() as db:
        post_id = db.query(Post).one().id

    # SBS and TB eyes of this frame are shown at the same shape: only the crop differs.
    assert _patch_post(client, post_id, {"stereo_layout": "tb"}).status_code == 200
    assert len(queued) == 1
    queued.pop()()
    info = media.probe_media_info(str(mono))
    assert (info["width"], info["height"]) == shape
    assert _right_edge_is_blue(mono, tmp_path) and _right_edge_is_blue(poster, tmp_path)


@needs_ffmpeg
def test_a_view_edit_during_the_publish_job_rebuilds_after_it(client, tmp_path, monkeypatch):
    queued = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", queued.append)
    user = _register(client, "edit_while_pending")
    source = tmp_path / "half.mp4"
    _halves_video(source, 256, 144)
    video_router.STAGED_UPLOADS["half"] = (str(source), time.time(), f"user:{user['id']}")
    meta = _publish(client, {"kind": "video", "title": "Half", "stage_id": "half", "stereo_layout": "sbs"}).json()["meta"]
    assert len(queued) == 1  # the publish job, not run yet
    with client.testing_session() as db:
        post_id = db.query(Post).one().id
    assert _patch_post(client, post_id, {"projection": "equirect180"}).status_code == 200
    assert len(queued) == 1  # nothing runs beside the publish job

    queued.pop()()  # the publish job builds the old (flat) view, then queues the edit
    mono = media.mono_sibling_path(str(Path("output") / meta["path"]))
    info = media.probe_media_info(str(mono))
    assert (info["width"], info["height"]) == (256, 144)
    assert len(queued) == 1
    queued.pop()()
    info = media.probe_media_info(str(mono))
    assert (info["width"], info["height"]) == (144, 144)
    assert not queued


@needs_ffmpeg
def test_a_layout_edit_rebuilds_the_2d_view_of_a_still(client, tmp_path):
    user = _register(client, "swap_still")
    stage = _stage_image(tmp_path, user, "pair-still", _halves_still(256, 144))
    meta = _publish(client, {"kind": "image", "title": "Pair", "stage_id": stage, "stereo_layout": "sbs"}).json()["meta"]
    original = Path("output") / meta["path"]
    mono = media.mono_sibling_path(str(original))
    derived = [mono, media.explore_poster_path(str(mono)), media.image_rendition_path(str(mono), "tile")]
    assert all(path.is_file() and not _right_edge_is_blue(path, tmp_path) for path in derived)
    with client.testing_session() as db:
        post_id = db.query(Post).one().id

    time.sleep(0.01)
    response = _patch_post(client, post_id, {"stereo_layout": "tb"})
    assert response.status_code == 200, response.text
    with Image.open(mono) as eye:
        assert eye.size == (256, 144)  # a half-width 16:9 eye, either way
    assert all(_right_edge_is_blue(path, tmp_path) for path in derived)
    assert response.json()["post"]["url"].endswith("-mono.png")

    # Back to 2D: the full frame gets the poster and renditions publish gives a 2D still.
    response = _patch_post(client, post_id, {"stereo_layout": "mono"})
    assert response.status_code == 200, response.text
    assert media.explore_poster_path(str(original)).is_file()
    assert media.image_rendition_path(str(original), "tile").is_file()


@needs_ffmpeg
def test_grid_assets_crop_the_left_eye_at_the_post_projection(client, tmp_path, monkeypatch):
    monkeypatch.setattr(reels, "OUTPUT_DIR", Path("output"))
    folder = Path("output") / "uploads"
    folder.mkdir(parents=True, exist_ok=True)
    _stereo_video(folder / "raw-pano.mp4", "sbs")  # 256x128: two square eyes
    rel, preview_url, poster_url, err = reels._gen_explore_assets("uploads/raw-pano.mp4", "sbs", None, "equirect360")
    assert err is None
    for url in (preview_url, poster_url):
        info = media.probe_media_info(str(Path("output") / url.removeprefix("/media/")))
        assert abs(info["width"] / info["height"] - 2) <= 0.02


@needs_ffmpeg
def test_post_projections_cover_the_post_cover(client, tmp_path):
    user = _register(client, "proj_map")
    pano = tmp_path / "pano.mp4"
    _plain_video(pano, "256x128")
    video_router.STAGED_UPLOADS["pano"] = (str(pano), time.time(), f"user:{user['id']}")
    meta = _publish(client, {"kind": "video", "title": "Pano", "stage_id": "pano", "projection": "equirect360"}).json()["meta"]
    with client.testing_session() as db:
        assert reels._post_projections(db, [meta["path"], "uploads/none.mp4"]) == {meta["path"]: "equirect360"}


@needs_ffmpeg
def test_batch_reshape_rebuilds_a_left_eye_of_the_old_shape(tmp_path, capsys):
    source = tmp_path / "clip.mp4"
    _stereo_video(source, "sbs")  # 256x128
    batch = _batch_module()
    # A left eye built before the 360 rule: square, as cropped.
    mono = Path(media.make_left_eye_rendition(str(source), "sbs", "flat"))
    assert batch.needs_reshape(source, "sbs", "equirect360")
    assert not batch.needs_reshape(source, "sbs", "flat")
    jobs = [(source, "sbs", "video", "uploads/clip.mp4", "equirect360")]
    batch.reshape(jobs, dry_run=True)
    assert "1 to reshape in 1 post(s)." in capsys.readouterr().out
    info = media.probe_media_info(str(mono))
    assert (info["width"], info["height"]) == (128, 128)  # a dry run builds nothing

    assert batch.build(source, "sbs", "video", "equirect360", reshape=True)
    info = media.probe_media_info(str(mono))
    assert (info["width"], info["height"]) == (256, 128)
    assert not batch.needs_reshape(source, "sbs", "equirect360")


def test_owner_turns_a_slideshow_into_a_sphere(client, tmp_path):
    owner = _register(client, "view_slides")
    cover = _stage_image(tmp_path, owner, "pano-cover", _tb_sphere_still())
    slide = _stage_image(tmp_path, owner, "pano-slide", Image.new("RGB", (128, 100), RIGHT))
    _publish(client, {"kind": "image", "title": "Trip", "stage_id": cover, "extra_stage_ids": [slide]})
    with client.testing_session() as db:
        post_id = db.query(Post).one().id

    response = _patch_post(client, post_id, {"projection": "equirect360"})
    assert response.status_code == 200, response.text
    item = _feed_item("Trip")
    assert (item["projection"], item["stereo_layout"], len(item["images"])) == ("equirect360", "mono", 2)
    # Slides are checked like the cover: a 128x100 slide has too short an eye
    # for top-bottom, though the square cover would pass.
    assert _patch_post(client, post_id, {"stereo_layout": "tb"}).status_code == 422
    with client.testing_session() as db:
        assert (db.query(Post).one().projection, db.query(Post).one().stereo_layout) == ("equirect360", "mono")


def test_photo_sphere_upload_says_its_projection(client, tmp_path):
    _register(client, "sphere_stager")
    xmp = (b'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
           b'<rdf:Description xmlns:GPano="http://ns.google.com/photos/1.0/panorama/" '
           b'GPano:ProjectionType="equirectangular"/></rdf:RDF></x:xmpmeta>')
    sphere, flat = tmp_path / "sphere.jpg", tmp_path / "flat.jpg"
    Image.new("RGB", (256, 128)).save(sphere, xmp=xmp)
    Image.new("RGB", (256, 128)).save(flat)
    found = {}
    for path in (sphere, flat):
        response = client.post(
            "/api/image/upload",
            files={"file": (path.name, path.read_bytes(), "image/jpeg")},
            headers={"x-csrf-token": client.cookies.get("echo_csrf")},
        )
        assert response.status_code == 200, response.text
        found[path.stem] = response.json()["projection"]
    assert found == {
        "sphere": {"projection": "equirect360", "method": "metadata"},
        "flat": {"projection": "flat", "method": None},
    }


def _upload(client, kind, name, data, mime):
    return client.post(
        f"/api/{kind}/upload",
        files={"file": (name, data, mime)},
        headers={"x-csrf-token": client.cookies.get("echo_csrf")},
    )


def test_an_mpo_pair_stages_as_a_detected_sbs_jpeg_and_posts_in_3d(client, tmp_path):
    _register(client, "mpo_stager")
    src = tmp_path / "pair.mpo"
    Image.new("RGB", (64, 64), LEFT).save(src, save_all=True, append_images=[Image.new("RGB", (64, 64), RIGHT)])
    staged = _upload(client, "image", "pair.mpo", src.read_bytes(), "image/mpo")
    assert staged.status_code == 200, staged.text
    meta = staged.json()
    assert (meta["width"], meta["height"]) == (128, 64)
    assert meta["stereo"] == {"candidate": "sbs", "detected": True, "method": "metadata", "score": None}
    assert meta["preview_url"] == f"/api/image/staged/{meta['stage_id']}"
    shown = client.get(meta["preview_url"])
    assert shown.status_code == 200 and shown.content[:2] == b"\xff\xd8"
    published = _publish(client, {"kind": "image", "stage_id": meta["stage_id"], "title": "pair", "stereo_layout": "sbs"})
    assert published.status_code == 200, published.text
    with client.testing_session() as db:
        assert db.query(Post).one().stereo_layout == "sbs"


def test_an_mpo_pair_in_a_16_9_frame_keeps_whole_eyes(client, tmp_path):
    # Two 8:9 photos side by side make a 16:9 frame, the shape of a half SBS;
    # the eyes are whole photos, so the stage says so and the post keeps them.
    _register(client, "mpo_whole")
    src = tmp_path / "chart.mpo"
    Image.new("RGB", (96, 108), LEFT).save(src, save_all=True, append_images=[Image.new("RGB", (96, 108), RIGHT)])
    meta = _upload(client, "image", "chart.mpo", src.read_bytes(), "image/mpo").json()
    assert (meta["width"], meta["height"]) == (192, 108)
    assert meta["stereo_half"] is False
    published = _publish(client, {
        "kind": "image", "stage_id": meta["stage_id"], "title": "chart", "stereo_layout": "sbs", "stereo_half": False,
    })
    assert published.status_code == 200, published.text
    with client.testing_session() as db:
        assert db.query(Post).one().stereo_half is False


def test_a_side_by_side_jpeg_leaves_the_eye_width_to_the_frame(client):
    _register(client, "sbs_frame")
    meta = _upload(client, "image", "pair.png", _png_bytes(Image.new("RGB", (192, 108))), "image/png").json()
    assert "stereo_half" not in meta


def test_a_staged_file_is_shown_only_to_its_uploader(client, tmp_path):
    _register(client, "jps_owner")
    frame = Image.new("RGB", (128, 48))
    staged = _upload(client, "image", "pair.jps", _jpeg_bytes(frame), "image/jpeg").json()
    assert client.get(staged["preview_url"]).status_code == 200
    client.post("/api/auth/logout", headers={"x-csrf-token": client.cookies.get("echo_csrf")})
    client.cookies.clear()
    _register(client, "jps_other")
    assert client.get(staged["preview_url"]).status_code == 404
    assert client.get("/api/image/staged/nope").status_code == 404


def test_a_plain_upload_has_no_preview_copy(client):
    _register(client, "plain_stager")
    staged = _upload(client, "image", "plain.png", _png_bytes(Image.new("RGB", (64, 48))), "image/png").json()
    assert "preview_url" not in staged


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
def test_an_mkv_keeps_its_stereo_mode_through_the_remux(client, tmp_path):
    _register(client, "mkv_stager")
    src = tmp_path / "movie.mkv"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=256x128:d=0.5:r=10",
                    "-c:v", "libx264", "-metadata:s:v:0", "stereo_mode=left_right", str(src)], check=True)
    staged = _upload(client, "video", "movie.mkv", src.read_bytes(), "video/x-matroska")
    assert staged.status_code == 200, staged.text
    meta = staged.json()
    assert meta["stereo"]["detected"] and meta["stereo"]["method"] == "metadata"
    assert meta["preview_url"] == f"/api/video/staged/{meta['stage_id']}"
    assert video_router.STAGED_UPLOADS[meta["stage_id"]][0].endswith(".mp4")


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
def test_a_right_eye_first_mkv_is_staged_left_eye_first(client, tmp_path):
    _register(client, "rl_stager")
    src = tmp_path / "rl.mkv"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=256x128:d=0.5:r=10",
                    "-c:v", "libx264", "-metadata:s:v:0", "stereo_mode=right_left", str(src)], check=True)
    staged = _upload(client, "video", "rl.mkv", src.read_bytes(), "video/x-matroska")
    assert staged.status_code == 200, staged.text
    meta = staged.json()
    assert meta["stereo"] == {"candidate": "sbs", "detected": True, "method": "metadata", "score": None}
    assert meta["preview_url"] == f"/api/video/staged/{meta['stage_id']}"
    assert video_router.STAGED_UPLOADS[meta["stage_id"]][0].endswith("-fixed.mp4")


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
def test_a_video_of_wide_pixels_is_staged_at_its_shown_shape(client, tmp_path):
    _register(client, "sar_stager")
    src = tmp_path / "dv.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=128x96:d=0.5:r=10",
                    "-vf", "setsar=2/1", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src)], check=True)
    staged = _upload(client, "video", "dv.mp4", src.read_bytes(), "video/mp4")
    assert staged.status_code == 200, staged.text
    meta = staged.json()
    assert (meta["width"], meta["height"]) == (256, 96)
    assert meta["preview_url"] == f"/api/video/staged/{meta['stage_id']}"
    assert video_router.STAGED_UPLOADS[meta["stage_id"]][0].endswith("-fixed.mp4")


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
def test_stacked_fisheye_circles_stage_as_fisheye(client, tmp_path):
    from test_stereo_detect import _circled, pack, stereo_pair

    _register(client, "fish_stager")
    # A small offset: the fixed black round each circle weighs against the
    # content match, more so the further the eyes are apart.
    left, right = stereo_pair(256, 6)
    frame = tmp_path / "q360.png"
    pack("tb", _circled(left), _circled(right)).save(frame)
    src = tmp_path / "q360.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-loop", "1", "-i", str(frame), "-t", "1", "-r", "10",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src)], check=True)
    meta = _upload(client, "video", "q360.mp4", src.read_bytes(), "video/mp4").json()
    assert meta["stereo"]["candidate"] == "tb" and meta["stereo"]["detected"]
    assert meta["fisheye"] is True
    # The same eyes without the black round them are plain 3D.
    pack("tb", left, right).save(frame)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-loop", "1", "-i", str(frame), "-t", "1", "-r", "10",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src)], check=True)
    plain = _upload(client, "video", "plain.mp4", src.read_bytes(), "video/mp4").json()
    assert plain["stereo"]["detected"] and plain["fisheye"] is False


def _single_circle_frame(size=(384, 256)):
    """One fisheye circle of textured picture in the middle of a 3:2 frame."""
    from test_stereo_detect import _circled, scene

    side = min(size)
    frame = Image.new("RGB", size, (0, 0, 0))
    frame.paste(_circled(scene(side, side, 5)), ((size[0] - side) // 2, (size[1] - side) // 2))
    return frame


def _png(img: Image.Image) -> bytes:
    import io

    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
def test_a_single_fisheye_circle_stages_as_fisheye(client, tmp_path):
    from test_stereo_detect import scene

    _register(client, "single_fish_stager")
    photo = _upload(client, "image", "circle.png", _png(_single_circle_frame()), "image/png").json()
    assert not photo["stereo"]["detected"] and photo["fisheye"] is True
    plain = _upload(client, "image", "plain.png", _png(scene(384, 256, 5)), "image/png").json()
    assert plain["fisheye"] is False
    # A small round picture on black (a moon, a logo) does not fill the frame's height.
    small = Image.new("RGB", (384, 256))
    small.paste(_single_circle_frame((128, 128)), (128, 64))
    assert _upload(client, "image", "small.png", _png(small), "image/png").json()["fisheye"] is False

    frame = tmp_path / "circle.png"
    _single_circle_frame().save(frame)
    src = tmp_path / "circle.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-loop", "1", "-i", str(frame), "-t", "1", "-r", "10",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src)], check=True)
    video = _upload(client, "video", "circle.mp4", src.read_bytes(), "video/mp4").json()
    assert not video["stereo"]["detected"] and video["fisheye"] is True


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
def test_back_to_back_circles_stage_as_360_fisheye(client, tmp_path):
    from test_stereo_detect import _circled, pack, scene

    _register(client, "b2b_stager")
    # Two circles of different scenes: a back-to-back 360° camera.
    frame = pack("sbs", _circled(scene(256, 256, 5)), _circled(scene(256, 256, 11)))
    photo = _upload(client, "image", "b2b.png", _png(frame), "image/png").json()
    assert not photo["stereo"]["detected"]
    assert photo["fisheye360"] is True and photo["fisheye"] is False
    still = tmp_path / "b2b.png"
    pack("tb", _circled(scene(256, 256, 5)), _circled(scene(256, 256, 11))).save(still)
    src = tmp_path / "b2b.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-loop", "1", "-i", str(still), "-t", "1", "-r", "10",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src)], check=True)
    video = _upload(client, "video", "b2b.mp4", src.read_bytes(), "video/mp4").json()
    assert video["fisheye360"] is True and video["fisheye"] is False
    # A plain 2:1 picture is neither.
    plain = _upload(client, "image", "pano.png", _png(scene(512, 256, 5)), "image/png").json()
    assert plain["fisheye360"] is False and plain["fisheye"] is False


def test_dual_fisheye_photo_stages_as_fisheye(client):
    from test_stereo_detect import _circled, pack, stereo_pair

    _register(client, "dual_photo_stager")
    left, right = stereo_pair(256, 6)
    meta = _upload(client, "image", "pair.png", _png(pack("sbs", _circled(left), _circled(right))), "image/png").json()
    assert meta["stereo"]["candidate"] == "sbs" and meta["stereo"]["detected"]
    assert meta["fisheye"] is True
    # A Canon still is 3:2: tall eyes, black above and below each circle.
    side = round(0.979 * 512)
    left, right = stereo_pair(side, 6)
    canon = Image.new("RGB", (1024, 683))
    canon.paste(_circled(left), ((512 - side) // 2, (683 - side) // 2))
    canon.paste(_circled(right), (512 + (512 - side) // 2, (683 - side) // 2))
    meta = _upload(client, "image", "canon.png", _png(canon), "image/png").json()
    assert meta["stereo"]["detected"] and meta["fisheye"] is True
    assert meta["fisheye360"] is False


def test_an_unreadable_heic_is_refused(client):
    _register(client, "heic_stager")
    staged = _upload(client, "image", "broken.heic", b"not a photo", "image/heic")
    assert staged.status_code == 400
    assert "could not be read" in staged.json()["detail"]


def _jpeg_bytes(img):
    import io
    buf = io.BytesIO()
    img.save(buf, "JPEG")
    return buf.getvalue()


def _png_bytes(img):
    import io
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


# ─── Half / full width: the uploader's call beats the frame rule ───────────


def _mono_size(post) -> tuple[int, int]:
    with Image.open(media.mono_sibling_path(str(Path("output") / post.media_path))) as img:
        return img.size


def test_a_scope_half_sbs_still_marked_half_shows_its_eye_at_the_frame_shape(client, tmp_path):
    owner = _register(client, "half_scope")
    stage = _stage_image(tmp_path, owner, "scope", _halves_still(480, 200))
    response = _publish(client, {"kind": "image", "title": "Scope", "stage_id": stage, "stereo_layout": "sbs", "stereo_half": True})
    assert response.status_code == 200, response.text
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert post.stereo_half is True
        width, height = _mono_size(post)
        post_id = post.id
    assert abs(width / height - 2.4) < 0.02
    card = client.get(f"/api/posts/{post_id}").json()
    card = card.get("post", card)
    assert card["aspect"] == 2.4 and card["stereo_half"] is True

    # Back to the frame rule: a 2.4:1 frame is full width, each eye 1.2:1.
    response = _patch_post(client, post_id, {"stereo_half": "auto"})
    assert response.status_code == 200, response.text
    assert response.json()["post"]["aspect"] == 1.2
    with client.testing_session() as db:
        post = db.query(Post).one()
        assert post.stereo_half is None
        width, height = _mono_size(post)
    assert abs(width / height - 1.2) < 0.02


def test_a_16_9_full_sbs_marked_full_keeps_its_narrow_eye(client, tmp_path):
    owner = _register(client, "full_wide")
    stage = _stage_image(tmp_path, owner, "pair", _halves_still(320, 180))
    response = _publish(client, {"kind": "image", "title": "Pair", "stage_id": stage, "stereo_layout": "sbs", "stereo_half": False})
    assert response.status_code == 200, response.text
    with client.testing_session() as db:
        post = db.query(Post).one()
        width, height = _mono_size(post)
    assert (width, height) == (160, 180)


def test_the_half_call_is_dropped_off_flat_stereo(client, tmp_path):
    owner = _register(client, "half_mono")
    stage = _stage_image(tmp_path, owner, "plain", _halves_still(320, 180))
    response = _publish(client, {"kind": "image", "title": "Plain", "stage_id": stage, "stereo_half": True})
    assert response.status_code == 200, response.text
    with client.testing_session() as db:
        post_id = db.query(Post).one().id
        assert db.query(Post).one().stereo_half is None
    response = _patch_post(client, post_id, {"stereo_layout": "sbs", "projection": "equirect180", "stereo_half": "half"})
    assert response.status_code == 200, response.text
    with client.testing_session() as db:
        assert db.query(Post).one().stereo_half is None


def test_the_stage_reads_a_missed_dual_fisheye_pair_and_a_bare_panorama(client):
    # A Canon-style 3:2 dual-fisheye still the content pass misses stages as
    # a 3D pair to convert to 180°; a 2:1 panorama with no metadata, as 360°.
    from test_stereo_detect import _canon_like, _wrapping_panorama, stereo_pair

    _register(client, "content_views")
    canon = _upload(client, "image", "canon.png", _png_bytes(_canon_like(stereo_pair(256, 30))), "image/png").json()
    assert (canon["stereo"]["detected"], canon["stereo"]["candidate"], canon["stereo"]["method"]) == (True, "sbs", "fisheye")
    assert canon["fisheye"] is True and canon["projection"]["projection"] == "flat"
    pano = _upload(client, "image", "pano.png", _png_bytes(_wrapping_panorama()), "image/png").json()
    assert pano["projection"] == {"projection": "equirect360", "method": "content"}
    assert not pano["fisheye"] and not pano["fisheye360"]
