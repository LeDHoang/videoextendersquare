"""Upload and publish keep the file and save geometry labels; no geometry encode runs."""
from __future__ import annotations

import shutil
import subprocess
import time
from pathlib import Path

import pytest
from argon2 import PasswordHasher
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from server import fisheye, insta360, mvhevc, stage_convert, stage_labels
from server.routers import image as image_router
from server.routers import social, uploads
from server.routers import video as video_router
from server.social import auth
from server.social.database import Base, get_db
from server.social.models import Post
from verified_signup import register_verified

HAS_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
needs_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg/ffprobe not on PATH")
MVHEVC = Path(__file__).parent / "fixtures" / "spatial_mvhevc.mov"
needs_mvhevc = pytest.mark.skipif(
    not HAS_FFMPEG or mvhevc.spatial_probe(str(MVHEVC)) is None, reason="ffmpeg cannot read MV-HEVC views (needs 7.1+)",
)
NO_META = {"layout": None, "inverted": False, "spherical": False, "projection": None, "swapped": None, "cubemap": False}
FLAT = {"candidate": None, "detected": False, "method": None, "score": None}


def _clip(path: Path, vf: str = "null", size: str = "128x64", codec: str = "libx264") -> Path:
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc=s={size}:d=0.4:r=10", "-vf", vf,
         "-c:v", codec, *(["-pix_fmt", "yuv420p"] if codec == "libx264" else []), str(path)],
        check=True,
    )
    return path


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.setattr(auth, "PASSWORD_HASHER", PasswordHasher(time_cost=1, memory_cost=1024, parallelism=1))
    monkeypatch.setenv("SX_SECURITY_SECRET", "test-only-security-secret")
    monkeypatch.setattr("tempfile.tempdir", str(tmp_path))
    monkeypatch.setattr(uploads, "OUTPUT_DIR", tmp_path / "output")
    monkeypatch.setattr(uploads, "UPLOAD_DIR", tmp_path / "output" / "uploads")
    encodes = []
    monkeypatch.setattr(uploads, "_submit_derived_assets", lambda fn: encodes.append(fn))
    captions = []
    monkeypatch.setattr(uploads, "_submit_captions", lambda dest: captions.append(Path(dest).name))
    engine = create_engine("sqlite:///" + str(tmp_path / "labels.db"), connect_args={"check_same_thread": False})
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    Base.metadata.create_all(engine)
    application = FastAPI()
    for router in (social.router, video_router.router, image_router.router, uploads.router):
        application.include_router(router)

    def override_get_db():
        with Session() as db:
            yield db

    application.dependency_overrides[get_db] = override_get_db
    before = set(video_router.STAGED_UPLOADS), set(image_router.STAGED_UPLOADS)
    with TestClient(application) as client:
        response = register_verified(client, json={
            "email": "labels@example.com", "username": "labels", "password": "correct-horse-battery",
            "accept_terms": True, "display_name": "labels",
        })
        assert response.status_code == 200, response.text
        client.user_id = response.json()["user"]["id"]
        yield client, Session, encodes, captions
    for stage_id in set(video_router.STAGED_UPLOADS) - before[0]:
        video_router.STAGED_UPLOADS.pop(stage_id, None)
    for stage_id in set(image_router.STAGED_UPLOADS) - before[1]:
        image_router.STAGED_UPLOADS.pop(stage_id, None)
    engine.dispose()


def _csrf(client) -> dict:
    return {"x-csrf-token": client.cookies.get("echo_csrf")}


def _upload(client, path: Path, name: str | None = None, pair: Path | None = None):
    files = {"file": (name or path.name, path.read_bytes())}
    if pair is not None:
        files["pair"] = (pair.name, pair.read_bytes())
    return client.post("/api/video/upload", files=files, headers=_csrf(client))


def _stage(client, path: Path, labels: dict | None, kind: str = "video") -> str:
    stage_id = f"lbl{len(video_router.STAGED_UPLOADS) + len(image_router.STAGED_UPLOADS)}"
    staged = video_router.STAGED_UPLOADS if kind == "video" else image_router.STAGED_UPLOADS
    staged[stage_id] = (str(path), time.time(), f"user:{client.user_id}", path.name, None, labels)
    return stage_id


def _publish(client, stage_id: str, kind: str = "video", **fields):
    body = {"kind": kind, "title": "Labels", "stage_id": stage_id, **fields}
    return client.post("/api/uploads/publish", json=body, headers=_csrf(client))


# Upload ---------------------------------------------------------------------


@needs_ffmpeg
def test_swapped_file_gets_rl_label_and_is_not_reencoded(app, tmp_path, monkeypatch):
    client, *_ = app
    src = _clip(tmp_path / "rl.mp4", size="128x64")
    monkeypatch.setattr(video_router, "probe_metadata", lambda path: {**NO_META, "layout": "sbs", "inverted": True, "swapped": "sbs"})
    response = _upload(client, src)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["geometry"] == {"eye_order": "rl"}
    staged = Path(video_router.STAGED_UPLOADS[body["stage_id"]][0])
    assert staged.read_bytes() == src.read_bytes()
    assert body["size_bytes"] == src.stat().st_size
    assert "preview_url" not in body


@needs_ffmpeg
def test_cubemap_gets_eac_label_and_keeps_3x2_frame(app, tmp_path, monkeypatch):
    client, *_ = app
    src = _clip(tmp_path / "eac.mp4", vf="v360=input=e:output=eac:w=384:h=256", size="512x256")
    monkeypatch.setattr(video_router, "probe_metadata", lambda path: {**NO_META, "spherical": True, "cubemap": True})
    body = _upload(client, src).json()
    assert body["geometry"] == {"lens": {"kind": "eac"}}
    assert body["projection"]["projection"] == "equirect360"
    assert (body["width"], body["height"]) == (384, 256)
    assert Path(video_router.STAGED_UPLOADS[body["stage_id"]][0]).read_bytes() == src.read_bytes()


@needs_ffmpeg
def test_non_square_pixels_get_pixel_aspect_label(app, tmp_path):
    client, *_ = app
    src = _clip(tmp_path / "dv.mp4", vf="setsar=32/27", size="64x64")
    body = _upload(client, src).json()
    assert body["geometry"]["pixel_aspect"] == pytest.approx(32 / 27, abs=1e-3)
    assert Path(video_router.STAGED_UPLOADS[body["stage_id"]][0]).read_bytes() == src.read_bytes()


def test_fisheye_verdict_gets_lens_label_with_fov_and_circle(tmp_path):
    frame = tmp_path / "pair.png"
    Image.new("RGB", (256, 128)).save(frame)
    stereo = {"candidate": "sbs", "detected": True, "method": "content", "score": 0.9}
    labels = stage_labels.detect_labels(str(frame), {}, stereo, "flat", "sbs", "image")
    assert labels == {"lens": {"kind": "fisheye", "arrangement": "sbs", "fov": fisheye.FOV, "circle": fisheye.CIRCLE}}


def test_insv_gravity_becomes_tilt_label(tmp_path, monkeypatch):
    clip = tmp_path / "b2b.mp4"
    clip.write_bytes(b"x")
    up = (0.1, 0.98, 0.17)
    monkeypatch.setattr(insta360, "gravity_up", lambda path: up)
    monkeypatch.setattr(fisheye, "_middle_frame", lambda path, duration_ms: None)
    labels = stage_labels.detect_labels(str(clip), NO_META, FLAT, "flat", "360", "video")
    pitch, roll = insta360.level_angles(up)
    assert labels["tilt"] == {"pitch": pytest.approx(pitch, abs=0.01), "roll": pytest.approx(roll, abs=0.01)}
    assert labels["lens"]["arrangement"] == "360"


def _gpano_jpeg(path: Path, roll: float, pitch: float) -> Path:
    xmp = (
        '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        '<rdf:Description xmlns:GPano="http://ns.google.com/photos/1.0/panorama/" GPano:ProjectionType="equirectangular" '
        'GPano:FullPanoWidthPixels="256" GPano:FullPanoHeightPixels="128" GPano:CroppedAreaImageWidthPixels="256" '
        f'GPano:CroppedAreaImageHeightPixels="128" GPano:PoseRollDegrees="{roll}" GPano:PosePitchDegrees="{pitch}"/>'
        "</rdf:RDF></x:xmpmeta>"
    ).encode()
    Image.new("RGB", (256, 128), (40, 90, 160)).save(path, "JPEG", xmp=xmp)
    return path


def test_tilted_gpano_photo_gets_tilt_label_not_leveled(app, tmp_path):
    client, *_ = app
    src = _gpano_jpeg(tmp_path / "pano.jpg", roll=5, pitch=-3)
    assert not stage_convert.needs_convert(src)
    response = client.post("/api/image/upload", files={"file": ("pano.jpg", src.read_bytes())}, headers=_csrf(client))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["geometry"] == {"tilt": {"pitch": 3.0, "roll": -5.0}}
    assert Path(image_router.STAGED_UPLOADS[body["stage_id"]][0]).read_bytes() == src.read_bytes()


@needs_ffmpeg
def test_lens_pair_upload_is_refused_with_export_message(app, tmp_path):
    client, *_ = app
    lens00 = _clip(tmp_path / "VID_1_00_001.insv.mp4", size="64x64")
    lens10 = _clip(tmp_path / "VID_1_10_001.insv.mp4", size="64x64")
    files = {"file": ("VID_1_00_001.insv", lens00.read_bytes()), "pair": ("VID_1_10_001.insv", lens10.read_bytes())}
    response = client.post("/api/video/upload", files=files, headers=_csrf(client))
    assert response.status_code == 400
    assert response.json()["detail"] == stage_labels.REFUSE_LENS_FILES
    assert stage_labels.REFUSE_LENS_FILES == (
        "This is a raw camera file with one video per lens. Export it as a 360° MP4 from the camera's own app "
        "or editing software, then upload that file."
    )


@needs_ffmpeg
def test_two_track_insv_is_refused_with_export_message(app, tmp_path):
    client, *_ = app
    a, b = _clip(tmp_path / "a.mp4", size="64x64"), _clip(tmp_path / "b.mp4", size="64x64")
    insv = tmp_path / "VID_2.insv"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(a), "-i", str(b), "-map", "0:v", "-map", "1:v",
                    "-c", "copy", "-f", "mp4", str(insv)], check=True)
    response = _upload(client, insv)
    assert response.status_code == 400
    assert response.json()["detail"] == stage_labels.REFUSE_LENS_FILES


@needs_ffmpeg
def test_unplayable_codec_is_remuxed_not_encoded(app, tmp_path, monkeypatch):
    client, *_ = app
    src = _clip(tmp_path / "movie.wmv", size="64x64", codec="wmv2")
    calls = []
    real = subprocess.run
    monkeypatch.setattr(stage_convert.subprocess, "run", lambda cmd, **kw: calls.append(cmd) or real(cmd, **kw))
    body = _upload(client, src).json()
    staged = Path(video_router.STAGED_UPLOADS[body["stage_id"]][0])
    assert staged.suffix.lstrip(".") in ("mp4", "mov", "avi", "webm")
    # Detection decodes frames to a pipe; the only file written is a stream copy.
    writes = [cmd for cmd in calls if cmd[0] == "ffmpeg" and str(cmd[-1]) != "-"]
    assert writes and all(cmd[cmd.index("-c:v") + 1] == "copy" for cmd in writes)


@needs_mvhevc
def test_mvhevc_upload_proposes_sbs_without_an_sbs_copy(app, tmp_path):
    client, *_ = app
    body = _upload(client, MVHEVC, name="IMG_0001.MOV").json()
    assert body["stereo"]["candidate"] == "sbs" and body["stereo"]["detected"] is True
    assert (body["width"], body["height"]) == (640, 180)
    assert body["spatial"]["converted"] is True
    staged = video_router.STAGED_UPLOADS[body["stage_id"]]
    assert Path(staged[0]).read_bytes() == MVHEVC.read_bytes()
    assert staged[4] is None
    assert not list(Path(staged[0]).parent.glob("*-sbs.mp4"))


# Publish --------------------------------------------------------------------


@needs_ffmpeg
def test_publish_video_is_processing_and_queues_no_encode(app, tmp_path):
    client, Session, encodes, captions = app
    stage_id = _stage(client, _clip(tmp_path / "clip.mp4"), None)
    response = _publish(client, stage_id)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["processing"] is True and body["media_url"] is None
    assert encodes == []
    assert captions == [Path(body["rel_path"]).name]
    with Session() as db:
        post = db.query(Post).one()
        assert (post.status, post.copies_state, post.copies_attempts) == ("processing", "pending", 0)
        assert post.owner.post_count == 0
    stored = uploads.OUTPUT_DIR / body["rel_path"]
    assert [p.name for p in stored.parent.iterdir() if not p.name.startswith(".")] == [stored.name]


@needs_ffmpeg
def test_publish_applies_stage_labels_and_eye_order_override(app, tmp_path):
    client, Session, *_ = app
    labels = {"eye_order": "rl", "pixel_aspect": 1.185}
    stage_id = _stage(client, _clip(tmp_path / "sbs.mp4", size="256x64"), labels)
    response = _publish(client, stage_id, stereo_layout="sbs", eye_order="lr")
    assert response.status_code == 200, response.text
    with Session() as db:
        assert db.query(Post).one().geometry == {"pixel_aspect": 1.185}


@needs_ffmpeg
def test_detected_lens_dropped_when_posted_flat(app, tmp_path):
    client, Session, *_ = app
    labels = {"lens": {"kind": "fisheye", "arrangement": "sbs", "fov": 190, "circle": 0.979}, "tilt": {"pitch": 4, "roll": 0}}
    stage_id = _stage(client, _clip(tmp_path / "pair.mp4", size="256x128"), labels)
    response = _publish(client, stage_id, projection="flat", stereo_layout="sbs")
    assert response.status_code == 200, response.text
    with Session() as db:
        assert db.query(Post).one().geometry is None


@needs_ffmpeg
def test_requested_fisheye_that_does_not_fit_is_422(app, tmp_path, monkeypatch):
    client, *_ = app
    monkeypatch.setattr(uploads, "_check_fisheye_frame", lambda *a, **k: None)
    # A lens that cannot apply to the view asked for (measured as SBS, posted as TB).
    monkeypatch.setattr(stage_labels, "lens_label", lambda path, arrangement, kind: {"kind": "fisheye", "arrangement": "sbs"})
    stage_id = _stage(client, _clip(tmp_path / "pair.mp4", size="256x128"), None)
    response = _publish(client, stage_id, projection="equirect180", stereo_layout="tb", fisheye=True)
    assert response.status_code == 422
    assert "lens label does not fit" in response.text


@needs_ffmpeg
def test_requested_fisheye_is_measured_in_the_chosen_arrangement(app, tmp_path, monkeypatch):
    client, Session, *_ = app
    monkeypatch.setattr(uploads, "_check_fisheye_frame", lambda *a, **k: None)
    labels = {"lens": {"kind": "fisheye", "arrangement": "sbs", "fov": 190, "circle": 0.979}}
    stage_id = _stage(client, _clip(tmp_path / "pair.mp4", size="256x128"), labels)
    response = _publish(client, stage_id, projection="equirect360", stereo_layout="mono", fisheye=True)
    assert response.status_code == 200, response.text
    with Session() as db:
        assert db.query(Post).one().geometry["lens"]["arrangement"] == "360"


def test_fisheye_photo_publish_stores_label_not_converted(app, tmp_path, monkeypatch):
    client, Session, *_ = app
    monkeypatch.setattr(fisheye, "convert_image", lambda *a, **k: pytest.fail("photo was converted"))
    monkeypatch.setattr(uploads, "_check_fisheye_frame", lambda *a, **k: None)
    photo = tmp_path / "pair.jpg"
    Image.new("RGB", (256, 128), (20, 20, 20)).save(photo, "JPEG")
    labels = {"lens": {"kind": "fisheye", "arrangement": "sbs", "fov": 190, "circle": 0.979}}
    stage_id = _stage(client, photo, labels, kind="image")
    response = _publish(client, stage_id, kind="image", projection="equirect180", stereo_layout="sbs", fisheye=True)
    assert response.status_code == 200, response.text
    with Session() as db:
        post = db.query(Post).one()
        assert post.geometry == labels
        assert post.status == "published"
    assert (uploads.OUTPUT_DIR / response.json()["rel_path"]).read_bytes() == photo.read_bytes()


@needs_ffmpeg
def test_video_layout_edit_requeues_copies_without_encoding(app, tmp_path, monkeypatch):
    client, Session, encodes, _ = app
    monkeypatch.setattr(uploads, "_submit_derived_assets", lambda fn: pytest.fail("derived encode queued"))
    stage_id = _stage(client, _clip(tmp_path / "wide.mp4", size="256x64"), None)
    post_id = _publish(client, stage_id).json()["post_id"]
    with Session() as db:
        post = db.get(Post, post_id)
        post.status, post.copies_state, post.copies_attempts = "published", "ready", 2
        post.width, post.height = 256, 64
        db.commit()
    response = client.patch(f"/api/posts/{post_id}", json={"stereo_layout": "sbs"}, headers=_csrf(client))
    assert response.status_code == 200, response.text
    with Session() as db:
        post = db.get(Post, post_id)
        assert (post.stereo_layout, post.copies_state, post.copies_attempts) == ("sbs", "pending", 0)
        post.copies_state = "ready"
        db.commit()
    response = client.patch(f"/api/posts/{post_id}", json={"geometry": {"eye_order": "rl"}}, headers=_csrf(client))
    assert response.status_code == 200, response.text
    with Session() as db:
        assert db.get(Post, post_id).copies_state == "ready"
    assert encodes == []


@needs_ffmpeg
def test_render_input_is_normalized_at_job_start(tmp_path, monkeypatch):
    src = tmp_path / "rl.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64:d=0.4:r=10",
                    "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.4:r=10",
                    "-filter_complex", "[0:v][1:v]hstack", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(src)], check=True)
    kept = src.read_bytes()
    monkeypatch.setattr(video_router, "probe_metadata", lambda path: {**NO_META, "layout": "sbs", "inverted": True, "swapped": "sbs"})
    seen = {}

    def render(video_path, **kwargs):
        frame = tmp_path / "first.png"
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", video_path, "-frames:v", "1", str(frame)], check=True)
        seen["first"] = Image.open(frame).convert("RGB").getpixel((32, 32))
        seen["path"] = video_path
        return "done"

    monkeypatch.setattr(video_router, "process_video", render)
    assert video_router._process_normalized(str(src), prompt="") == "done"
    assert seen["first"][2] > 200 and seen["first"][0] < 60  # blue, the left eye, first
    assert src.read_bytes() == kept
    assert not Path(seen["path"]).exists()
    assert [p.name for p in tmp_path.iterdir() if p.name.startswith(".")] == []


def test_quote_prices_a_wide_pixel_video_at_its_shown_width(monkeypatch):
    from server.routers import billing

    # The render squares the pixels at its start (_process_normalized).
    monkeypatch.setitem(video_router.STAGED_UPLOADS, "dv", ("/x/dv.mp4", time.time(), "user:u", "dv.mp4", None, {"pixel_aspect": 2.0}))
    assert billing._priced_size("video", "dv", {}, 128, 96) == (256, 96)
    monkeypatch.setitem(video_router.STAGED_UPLOADS, "sq", ("/x/sq.mp4", time.time(), "user:u", "sq.mp4", None, {}))
    assert billing._priced_size("video", "sq", {}, 128, 96) == (128, 96)
