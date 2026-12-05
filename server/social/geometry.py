"""Geometry labels of a post: what the player needs to draw it right.

Stored shape (any subset, see Post.geometry):
  {"eye_order": "rl", "pixel_aspect": float, "tilt": {"pitch": float, "roll": float},
   "lens": {"kind": "fisheye", "fov": float, "circle": float,
            "arrangement": "sbs" | "tb" | "mono" | "360", "top": true}
         | {"kind": "eac"}}
Meaning matches the server bake in server/fisheye.py.
"""
from __future__ import annotations

from server import fisheye


class GeometryError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


# arrangement -> (fov, circle) the bake assumes when a label leaves them out
_FISHEYE_DEFAULTS = {
    "sbs": (fisheye.FOV, fisheye.CIRCLE),
    "tb": (fisheye.FOV, fisheye.CIRCLE_TB),
    "mono": (fisheye.FOV_SINGLE, 1.0),
    "360": (fisheye.FOV_360, 1.0),
}


def _normalize_lens(lens: dict) -> dict:
    if lens.get("kind") != "fisheye":
        return {"kind": lens["kind"]}
    fov, circle = _FISHEYE_DEFAULTS[lens["arrangement"]]
    out = {
        "kind": "fisheye",
        "arrangement": lens["arrangement"],
        "fov": lens.get("fov", fov),
        "circle": lens.get("circle", circle),
    }
    if lens.get("top"):
        out["top"] = True
    return out


def normalize_geometry(labels: dict) -> dict | None:
    """Fill lens defaults, drop fields at their default; None when nothing is left."""
    out: dict = {}
    if labels.get("eye_order", "lr") != "lr":
        out["eye_order"] = labels["eye_order"]
    if labels.get("pixel_aspect", 1) != 1:
        out["pixel_aspect"] = labels["pixel_aspect"]
    tilt = labels.get("tilt")
    if tilt and (tilt.get("pitch", 0) or tilt.get("roll", 0)):
        out["tilt"] = {"pitch": tilt.get("pitch", 0), "roll": tilt.get("roll", 0)}
    if labels.get("lens"):
        out["lens"] = _normalize_lens(labels["lens"])
    return out or None


def check_geometry(geometry: dict | None, projection: str, layout: str) -> None:
    """Raise GeometryError when the labels cannot apply to this projection and layout."""
    if not geometry:
        return
    lens = geometry.get("lens")
    tilt = geometry.get("tilt") or {}
    tilted = bool(tilt.get("pitch") or tilt.get("roll"))
    if projection == "flat" and (lens or tilted):
        raise GeometryError("GEOMETRY_NEEDS_SPHERE", "A lens or tilt label needs a 180 or 360 projection.")
    if not lens:
        return
    if lens["kind"] == "eac":
        projection_ok, layout_ok = projection == "equirect360", True
    elif lens["arrangement"] == "360":
        projection_ok, layout_ok = projection == "equirect360", layout == "mono"
    elif lens["arrangement"] == "mono":
        projection_ok, layout_ok = projection == "equirect180", layout == "mono"
    else:
        projection_ok, layout_ok = projection == "equirect180", layout == lens["arrangement"]
    if not (projection_ok and layout_ok):
        raise GeometryError("GEOMETRY_LAYOUT", "The lens label does not fit this projection and layout.")


def effective_eye_order(geometry: dict | None, projection: str, layout: str) -> str:
    """Which half of a stereo frame the left eye sees: "lr" (first half) or "rl".

    Mirrors VRLens.labels().eyeOrder (ui/assets/vr_lens.js): a two-circle
    fisheye SBS frame holds the eyes crossed (fisheye.py), so its order is
    the label's inverted.
    """
    geometry = geometry or {}
    order = geometry.get("eye_order") or "lr"
    lens = geometry.get("lens") or {}
    if lens.get("kind") == "fisheye" and lens.get("arrangement") == "sbs":
        order = "lr" if order == "rl" else "rl"
    return order
