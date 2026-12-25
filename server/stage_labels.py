"""Geometry labels of a staged upload (server/social/geometry.py), read from
its metadata and at most one decoded frame. Nothing is encoded: the player
draws the file as the labels say."""
from __future__ import annotations

from pathlib import Path

from PIL import Image

from pipeline.utils import open_photo
from server import fisheye, insta360, stage_convert
from server.social.geometry import normalize_geometry

# Shown verbatim on the server and in the upload dialog (mediaItems.js).
REFUSE_LENS_FILES = (
    "This is a raw camera file with one video per lens. Export it as a 360° MP4 from the camera's own app "
    "or editing software, then upload that file."
)


def fisheye_arrangement(stereo: dict, fisheye_found: bool, fisheye360_found: bool) -> str | None:
    """The lens arrangement the stage's fisheye verdicts found, or None."""
    if fisheye360_found:
        return "360"
    if not fisheye_found:
        return None
    return stereo["candidate"] if stereo["detected"] and stereo["candidate"] in ("sbs", "tb") else "mono"


def _frame(path: str, kind: str, duration_ms: int | None = None) -> Image.Image | None:
    if kind == "video":
        return fisheye._middle_frame(path, duration_ms)
    try:
        # The fits measure in fractions of the frame, as for fisheye._middle_frame.
        with open_photo(path, 2048) as img:
            return img.convert("RGB")
    except OSError:
        return None


def lens_label(path: str, arrangement: str, kind: str, duration_ms: int | None = None) -> dict:
    """A fisheye lens label measured as the bake measures it (fisheye.convert)."""
    lens: dict = {"kind": "fisheye", "arrangement": arrangement}
    frame = _frame(path, kind, duration_ms) if arrangement in ("mono", "360") else None
    if frame is None:
        return lens
    circle = fisheye.frame_circle(frame, arrangement)
    if circle:
        lens["circle"] = round(circle, 4)
    if arrangement == "360":
        top = fisheye.circles_on_top(frame)
        if top:
            lens["top"] = True
        fov = fisheye.fit_fov(frame, circle, top)
        if fov:
            lens["fov"] = fov
    return lens


def tilt_from_up(up: tuple[float, float, float] | None) -> dict | None:
    """The tilt label that levels a 360° picture whose camera saw *up* as up."""
    if not up:
        return None
    pitch, roll = insta360.level_angles(up)
    return {"pitch": round(pitch, 2), "roll": round(roll, 2)}


def detect_labels(path: str, meta: dict, stereo: dict, projection: str, fisheye: str | None, kind: str) -> dict:
    """The labels of a staged upload, normalized; {} when it needs none.

    *meta* is probe_metadata's (videos; {} for photos), *fisheye* the lens
    arrangement fisheye_arrangement found, or None.
    """
    labels: dict = {}
    if meta.get("swapped"):
        labels["eye_order"] = "rl"
    if meta.get("cubemap"):
        labels["lens"] = {"kind": "eac"}
    if kind == "video":
        aspect = stage_convert.pixel_aspect(path)
        if aspect != 1:
            labels["pixel_aspect"] = round(float(aspect), 4)
    if fisheye:
        labels["lens"] = lens_label(path, fisheye, kind)
        if fisheye == "360":
            labels["tilt"] = tilt_from_up(insta360.gravity_up(path))
    elif kind == "image":
        labels["tilt"] = stage_convert.pano_tilt(Path(path))
    return normalize_geometry({key: value for key, value in labels.items() if value}) or {}
