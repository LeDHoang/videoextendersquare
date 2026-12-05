"""Upload detection's frame grabs stay small: one decoder thread, keyframes
only, and no frame over 2048 px. When no keyframe follows the seek point,
one thread decoding every frame."""
from __future__ import annotations

import subprocess

import pytest

from pipeline import stereo_detect
from server import fisheye

needs_ffmpeg = pytest.mark.skipif(not __import__("shutil").which("ffmpeg"), reason="ffmpeg not installed")


def _lean(cmd: list[str], keyframes: bool = True) -> None:
    head = cmd[: cmd.index("-i")]
    assert "-threads" in head and head[head.index("-threads") + 1] == "1"
    assert ("-skip_frame" in head and head[head.index("-skip_frame") + 1] == "nokey") is keyframes


def _capture(monkeypatch, module) -> list[list[str]]:
    seen: list[list[str]] = []

    def run(cmd, **kwargs):
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 1, b"", b"")

    monkeypatch.setattr(module.subprocess, "run", run)
    return seen


def test_stereo_grabs_decode_one_keyframe_on_one_thread(monkeypatch):
    seen = _capture(monkeypatch, stereo_detect)
    stereo_detect._video_frames("clip.mp4", 10.0, "sbs")
    assert len(seen) == 6
    for keyframe_grab, full_grab in zip(seen[0::2], seen[1::2]):
        _lean(keyframe_grab)
        _lean(full_grab, keyframes=False)


def test_middle_frame_is_one_small_keyframe(monkeypatch):
    seen = _capture(monkeypatch, fisheye)
    fisheye._middle_frame("clip.mp4", 10_000)
    cmd, full = seen
    _lean(cmd)
    _lean(full, keyframes=False)
    vf = cmd[cmd.index("-vf") + 1]
    assert "2048" in vf
    assert cmd[cmd.index("-pix_fmt") + 1] == "rgb24"


@needs_ffmpeg
def test_middle_frame_of_a_tall_clip_is_capped_and_keeps_its_shape(tmp_path):
    clip = tmp_path / "tall.mp4"
    # One keyframe, before the middle: the grab falls back to a full decode.
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1080x4320:d=2:r=10",
         "-c:v", "libx264", "-g", "100", "-pix_fmt", "yuv420p", str(clip)],
        check=True,
    )
    frame = fisheye._middle_frame(str(clip), 2000)
    assert frame is not None and frame.size == (512, 2048)
