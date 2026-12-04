"""Cloud AI upscale of a 3D file: one fal call per eye, the eyes rejoined in
their layout and checked to still match, and a price for both eyes.

fal is never called: a fake client "upscales" each eye locally.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import fal_client
import pytest
from PIL import Image, ImageChops, ImageFilter

from core import tooling
from core.pricing import quote_image, quote_video
from pipeline import image_worker, stereo_eyes, video_worker

RED, BLUE = (255, 0, 0), (0, 0, 255)
BYTEDANCE = "fal-ai/bytedance-upscaler/upscale/video"
SEEDVR = "fal-ai/seedvr/upscale/video"

needs_ffmpeg = pytest.mark.skipif(
    not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
    reason="ffmpeg/ffprobe not on PATH",
)


def _pair(layout: str, eye: tuple[int, int], left=RED, right=BLUE) -> Image.Image:
    """A 3D frame of two solid eyes of *eye* size."""
    return stereo_eyes.join(Image.new("RGB", eye, left), Image.new("RGB", eye, right), layout, eye)


def _textured(size=(128, 128), seed=3) -> Image.Image:
    """A photo-like eye: smooth shapes over soft grain."""
    image = Image.effect_noise(size, 40).convert("RGB").filter(ImageFilter.GaussianBlur(2))
    shapes = Image.radial_gradient("L").resize(size).convert("RGB")
    return Image.blend(image, shapes, 0.6).rotate(seed * 7)


# ─── The eyes-match check ────────────────────────────────────────────────────


def _upscaled(eye: Image.Image) -> Image.Image:
    return eye.resize((eye.width * 2, eye.height * 2), Image.Resampling.LANCZOS)


def _brighter(eye: Image.Image, levels: int) -> Image.Image:
    return eye.point(lambda value: min(255, value + levels))


@pytest.mark.parametrize("layout", ["sbs", "tb"])
def test_split_and_join_keep_the_left_eye_first(layout):
    frame = _pair(layout, (40, 30))
    assert frame.size == ((80, 30) if layout == "sbs" else (40, 60))
    left, right = stereo_eyes.split(frame, layout)
    assert left.getpixel((5, 5)) == RED and right.getpixel((5, 5)) == BLUE
    assert left.size == right.size == (40, 30)


def test_a_faithful_upscale_barely_moves_the_eyes():
    left, right = _textured(seed=1), _textured(seed=2)
    source = stereo_eyes.join(left, right, "sbs", left.size)
    upscaled = stereo_eyes.join(_upscaled(left), _upscaled(right), "sbs", (256, 256))
    assert max(stereo_eyes.eye_drift(source, upscaled, "sbs").values()) < 2
    stereo_eyes.check_eyes(source, upscaled, "sbs")


@pytest.mark.parametrize(("levels", "passes"), [(10, True), (25, False)])
def test_one_eye_brightened_past_the_limit_fails(levels, passes):
    left, right = _textured(seed=1), _textured(seed=2)
    source = stereo_eyes.join(left, right, "tb", left.size)
    upscaled = stereo_eyes.join(_upscaled(left), _brighter(_upscaled(right), levels), "tb", (256, 256))
    if passes:
        stereo_eyes.check_eyes(source, upscaled, "tb")
    else:
        with pytest.raises(stereo_eyes.EyesDrift, match="right eye"):
            stereo_eyes.check_eyes(source, upscaled, "tb")


def test_swapped_or_repeated_eyes_fail():
    source = _pair("sbs", (64, 64))
    for left, right in ((BLUE, RED), (RED, RED)):
        with pytest.raises(stereo_eyes.EyesDrift):
            stereo_eyes.check_eyes(source, _pair("sbs", (128, 128), left, right), "sbs")


def test_opposite_small_drifts_add_up_between_the_eyes():
    left, right = _textured(seed=1), _textured(seed=2)
    source = stereo_eyes.join(left, right, "sbs", left.size)
    # Each eye moves 12 levels, under the limit; apart they move 24.
    upscaled = stereo_eyes.join(_brighter(_upscaled(left), 12), _upscaled(right).point(lambda v: max(0, v - 12)), "sbs", (256, 256))
    drift = stereo_eyes.eye_drift(source, upscaled, "sbs")
    assert drift["left"] < stereo_eyes.EYE_DRIFT_LIMIT and drift["right"] < stereo_eyes.EYE_DRIFT_LIMIT
    with pytest.raises(stereo_eyes.EyesDrift, match="between the eyes"):
        stereo_eyes.check_eyes(source, upscaled, "sbs")


# ─── Workers ─────────────────────────────────────────────────────────────────


class _Handler:
    def __init__(self, result, request_id):
        self.result, self.request_id = result, request_id

    def status(self, with_logs=False):
        return fal_client.Completed(logs=None, metrics={})

    def get(self):
        return self.result


def _fake_fal(monkeypatch, worker, upscale):
    """A fal client whose upscale of each uploaded eye file is upscale(path, call_index)."""
    calls = []

    class _FakeFal:
        def __init__(self, *_a, **_k):
            pass

        def upload_file(self, path):
            return str(path)

        def submit(self, model, arguments):
            source = arguments.get("image_url") or arguments.get("video_url")
            calls.append((model, arguments))
            out = upscale(source, len(calls) - 1)
            key = "image" if "image_url" in arguments else "video"
            return _Handler({key: {"url": out}}, f"req-{len(calls)}")

    monkeypatch.setattr(worker.fal_client, "SyncClient", _FakeFal)
    monkeypatch.setattr(worker, "fetch_fal_result", lambda url, dest, **_k: shutil.copyfile(url, dest))
    return calls


def _image_upscale(tmp_path, drift_right=0, seen=None):
    def upscale(path, index):
        with Image.open(path) as eye:
            out = _upscaled(eye.convert("RGB"))
            if seen is not None:
                seen.append((eye.size, eye.convert("RGB").getpixel((10, 10))))
        if index == 1 and drift_right:
            out = _brighter(out, drift_right)
        dest = tmp_path / f"up-{index}.png"
        out.save(dest)
        return str(dest)
    return upscale


def _events():
    events = []
    return events, lambda event, stage, request_id=None: events.append((event, stage))


@pytest.mark.parametrize(("layout", "master", "right_at"), [("sbs", (4096, 2048), (3072, 1024)), ("tb", (2048, 4096), (1024, 3072))])
def test_image_cloud_upscale_runs_per_eye_and_rejoins_in_layout(tmp_path, monkeypatch, layout, master, right_at):
    src = tmp_path / "pair.png"
    _pair(layout, (64, 64)).save(src)
    seen = []
    calls = _fake_fal(monkeypatch, image_worker, _image_upscale(tmp_path, seen=seen))
    events, billing = _events()
    _url, out = image_worker.process_image(
        str(src), "", fal_key="key", upscale_only=True, upscale_engine="fal", target_aspect="16:9",
        stereo_layout=layout, billing_callback=billing, custom_upscale_args='{"creativity": 0.1}',
        upscale_model="someone/custom-upscaler",
    )
    try:
        # One call per eye, same model and arguments, left eye first.
        assert [model for model, _a in calls] == ["someone/custom-upscaler"] * 2
        assert [{k: v for k, v in a.items() if k != "image_url"} for _m, a in calls] == [{"creativity": 0.1}] * 2
        assert seen == [((64, 64), RED), ((64, 64), BLUE)]
        with Image.open(out) as img:
            assert img.size == master
            assert img.getpixel((1024, 1024)) == RED and img.getpixel(right_at) == BLUE
    finally:
        Path(out).unlink(missing_ok=True)
    # The one upscale stage is captured once, after both eyes and the check.
    assert events == [("submitted", "upscale"), ("submitted", "upscale"), ("completed", "upscale")]


def test_image_cloud_upscale_whose_eyes_drift_fails_and_releases_the_stage(tmp_path, monkeypatch):
    src = tmp_path / "pair.png"
    stereo_eyes.join(_textured(seed=1), _textured(seed=2), "sbs", (128, 128)).save(src)
    _fake_fal(monkeypatch, image_worker, _image_upscale(tmp_path, drift_right=40))
    events, billing = _events()
    with pytest.raises(stereo_eyes.EyesDrift, match="3D eyes"):
        image_worker.process_image(
            str(src), "", fal_key="key", upscale_only=True, upscale_engine="fal", target_aspect="16:9",
            stereo_layout="sbs", billing_callback=billing,
        )
    assert events == [("submitted", "upscale"), ("submitted", "upscale"), ("failed", "upscale")]


def _clip(path: Path, layout: str) -> Path:
    stack = "hstack" if layout == "sbs" else "vstack"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:d=0.5:r=10",
         "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.5:r=10",
         "-filter_complex", f"[0:v][1:v]{stack}=inputs=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)],
        check=True,
    )
    return path


def _video_upscale(tmp_path, drift_right=False, seen=None):
    def upscale(path, index):
        if seen is not None:
            eye = video_worker._frame_at(path, 0.25)
            seen.append((eye.size, _near(eye.getpixel((10, 10)), RED), _near(eye.getpixel((10, 10)), BLUE)))
        dest = tmp_path / f"up-{index}.mp4"
        vf = "scale=iw*2:ih*2" + (",negate" if index == 1 and drift_right else "")
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", path, "-vf", vf, "-c:v", "libx264", "-pix_fmt", "yuv420p", str(dest)], check=True)
        return str(dest)
    return upscale


def _frame(path, at=0.25) -> Image.Image:
    return video_worker._frame_at(str(path), at)


def _near(pixel, color):
    return all(abs(a - b) < 40 for a, b in zip(pixel, color))


@needs_ffmpeg
@pytest.mark.parametrize(("layout", "master", "right_at"), [("sbs", (4096, 2048), (3072, 1024)), ("tb", (2048, 4096), (1024, 3072))])
def test_video_cloud_upscale_runs_per_eye_and_rejoins_in_layout(tmp_path, monkeypatch, layout, master, right_at):
    src = _clip(tmp_path / "pair.mp4", layout)
    seen = []
    calls = _fake_fal(monkeypatch, video_worker, _video_upscale(tmp_path, seen=seen))
    events, billing = _events()
    (_url, out), _metrics = video_worker.process_video(
        str(src), "", fal_key="key", upscale_only=True, upscale_engine="fal", upscale_model=SEEDVR,
        target_aspect="16:9", stereo_layout=layout, billing_callback=billing,
    )
    try:
        # One call per eye, same arguments, left eye (red) first.
        assert seen == [((64, 64), True, False), ((64, 64), False, True)]
        assert {k: v for k, v in calls[0][1].items() if k != "video_url"} == {k: v for k, v in calls[1][1].items() if k != "video_url"}
        frame = _frame(out)
        assert frame.size == master
        assert _near(frame.getpixel((1024, 1024)), RED) and _near(frame.getpixel(right_at), BLUE)
    finally:
        Path(out).unlink(missing_ok=True)
    assert events == [("submitted", "upscale"), ("submitted", "upscale"), ("completed", "upscale")]


@needs_ffmpeg
def test_video_cloud_upscale_whose_eyes_drift_fails_and_releases_the_stage(tmp_path, monkeypatch):
    src = _clip(tmp_path / "pair.mp4", "sbs")
    _fake_fal(monkeypatch, video_worker, _video_upscale(tmp_path, drift_right=True))
    events, billing = _events()
    with pytest.raises(stereo_eyes.EyesDrift, match="right eye"):
        video_worker.process_video(
            str(src), "", fal_key="key", upscale_only=True, upscale_engine="fal", upscale_model=SEEDVR,
            target_aspect="16:9", stereo_layout="sbs", billing_callback=billing,
        )
    assert events == [("submitted", "upscale"), ("submitted", "upscale"), ("failed", "upscale")]


def _studio_ready() -> bool:
    try:
        tooling.find_vspipe()
    except RuntimeError:
        return False
    return tooling.vapoursynth_available()


needs_studio = pytest.mark.skipif(not (shutil.which("ffmpeg") and _studio_ready()), reason="VapourSynth (vspipe) not installed")


@needs_studio
@pytest.mark.parametrize(("layout", "kept", "master", "right_at"), [
    ("sbs", "sbs", (4096, 2048), (3072, 1024)),
    ("tb", "tb", (2048, 4096), (1024, 3072)),
    # A 2:1 360 sphere is one picture: upscaled whole, edge to edge, no bars.
    ("sbs", "mono", (4096, 2048), (4090, 1024)),
])
def test_studio_upscale_keeps_3d_eyes_and_sphere_edges_in_place(tmp_path, layout, kept, master, right_at):
    src = _clip(tmp_path / "pair.mp4", layout)
    (_url, out), _metrics = video_worker.process_video(
        str(src), "", upscale_only=True, upscale_engine="studio", target_aspect="16:9", stereo_layout=kept,
    )
    try:
        frame = _frame(out)
        assert frame.size == master
        left_at = (5, 1024) if kept == "mono" else (1024, 1024)
        assert _near(frame.getpixel(left_at), RED) and _near(frame.getpixel(right_at), BLUE)
        assert _near(frame.getpixel((master[0] // 4, 3)), RED)  # top row filled, not padded
    finally:
        Path(out).unlink(missing_ok=True)


# ─── Price: both eyes ────────────────────────────────────────────────────────


def _doubles(stereo: dict, one_eye: dict) -> None:
    assert stereo["credits"] == 2 * one_eye["credits"]
    assert stereo["provider_cost_microusd"] >= 2 * one_eye["provider_cost_microusd"] - 1
    assert stereo["stages"][0]["details"]["eyes"] == 2


@pytest.mark.parametrize(("layout", "frame", "eye"), [("sbs", (3840, 1080), (1920, 1080)), ("tb", (1920, 2160), (1920, 1080))])
@pytest.mark.parametrize("model", [BYTEDANCE, SEEDVR])
def test_3d_video_cloud_quote_is_one_eye_twice(layout, frame, eye, model):
    params = {"upscale_only": True, "upscale_engine": "fal", "upscale_model": model, "target_aspect": "16:9"}
    meta = {"duration": 4.0, "source_fps": 30.0, "source_frames": 120}
    stereo = quote_video(width=frame[0], height=frame[1], params={**params, "stereo_layout": layout}, **meta)
    _doubles(stereo, quote_video(width=eye[0], height=eye[1], params=params, **meta))


@pytest.mark.parametrize(("layout", "frame"), [("sbs", (2048, 1024)), ("tb", (1024, 2048))])
def test_3d_image_cloud_quote_is_one_eye_twice(layout, frame):
    params = {"upscale_only": True, "upscale_engine": "fal", "target_aspect": "1:1"}
    stereo = quote_image(width=frame[0], height=frame[1], params={**params, "stereo_layout": layout})
    _doubles(stereo, quote_image(width=1024, height=1024, params=params))
    details = stereo["stages"][0]["details"]
    assert (details["input_width"], details["input_height"]) == (1024, 1024)


def test_flat_and_fast_quotes_are_unchanged_by_a_layout():
    params = {"upscale_only": True, "upscale_engine": "fal", "upscale_model": BYTEDANCE, "target_aspect": "16:9"}
    flat = quote_video(width=1920, height=1080, duration=4.0, params=params)
    assert quote_video(width=1920, height=1080, duration=4.0, params={**params, "stereo_layout": "mono"}) == flat
    assert "eyes" not in flat["stages"][0]["details"]
