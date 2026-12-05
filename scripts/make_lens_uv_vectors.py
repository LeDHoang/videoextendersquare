"""Measure where today's server bake puts a dot: tests/fixtures/lens_uv_vectors.json.

The player is to draw fisheye, back-to-back 360, EAC and tilted posts from
geometry labels instead of the server baking them (docs/superpowers/plans/
2026-12-05-player-geometry-labels.md). Its maths must agree with the bake, so
this runs the bake's own filters (server/fisheye.py filter_graph,
server/stage_convert.py _cubemap_filter, the tilt v360) on frames holding one
small white disc each and records, per dot:

  u, v      the disc's centre in its eye window, 0..1, v = 1 the top row
  lon, lat  the centroid of the disc in the baked picture, degrees: lon 0
            ahead (the eye's centre column), positive right; lat positive up
  lens      "ahead" (a back-to-back pair's first circle) or "behind"

Dots whose output lies past |lat| 70 or |lon| 150 are dropped: there the
centroid of lon breaks (near the poles, across the ±180 wrap). The EAC case
keeps them out to |lon| 178, so its back face holds dots too; a blob that
straddles the wrap is dropped anyway.

The stereo fisheye cases also record eye_out: the output eye ("L" or "R")
their source window lands in. The bake swaps side-by-side circles (the right
circle is the left eye), so the left half lands in the right eye.

Run from the repo root (ffmpeg on PATH):

    PYTHON_DOTENV_DISABLED=1 .venv/bin/python scripts/make_lens_uv_vectors.py
"""
from __future__ import annotations

import json
import math
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))  # repo root

from server import fisheye, stage_convert  # noqa: E402
from server.social.geometry import normalize_geometry  # noqa: E402

FIXTURE = ROOT / "tests" / "fixtures" / "lens_uv_vectors.json"
RADIUS = 3
"""Disc radius, source px."""
THRESHOLD = 64
"""Pixels brighter than this count toward a centroid."""
MAX_LAT, MAX_LON = 70, 150
"""Output dots past these are dropped (see the module docstring)."""
MAX_LON_EAC = 178
"""MAX_LON for the EAC case, whose back face lies wholly past 150."""
LENS_MAX = 80
"""Largest angle of a fisheye dot from its lens axis, degrees: clear of the 86-94° seam blend."""
EAC_SPOTS = ((0.3, 0.5), (-0.5, 0.2), (0.1, -0.4), (-0.25, -0.6))
"""Dots per cubemap face, (right, up) in -1..1 across the face: off centre and
asymmetric, so a face drawn turned or mirrored moves them."""

# name, projection, layout, labels, source size, eye window (x, y, w, h)
CASES = [
    ("fisheye-sbs", "equirect180", "sbs", {"lens": {"kind": "fisheye", "arrangement": "sbs"}}, (1024, 512), (0, 0, 512, 512)),
    # A camera frame taller than two squares (Canon 8192x4320): each eye window is narrower than 1:1.
    ("fisheye-sbs-wide", "equirect180", "sbs", {"lens": {"kind": "fisheye", "arrangement": "sbs", "fov": 190, "circle": 0.979}},
     (1024, 540), (0, 0, 512, 540)),
    ("fisheye-tb", "equirect180", "tb", {"lens": {"kind": "fisheye", "arrangement": "tb"}}, (512, 1024), (0, 0, 512, 512)),
    ("fisheye-mono", "equirect180", "mono", {"lens": {"kind": "fisheye", "arrangement": "mono"}}, (910, 512), None),
    ("b2b-sbs", "equirect360", "mono", {"lens": {"kind": "fisheye", "arrangement": "360"}}, (1024, 512), None),
    ("b2b-tb", "equirect360", "mono", {"lens": {"kind": "fisheye", "arrangement": "360"}}, (512, 1024), None),
    ("b2b-sbs-top", "equirect360", "mono", {"lens": {"kind": "fisheye", "arrangement": "360", "top": True}}, (1024, 576), None),
    ("b2b-level", "equirect360", "mono",
     {"lens": {"kind": "fisheye", "arrangement": "360"}, "tilt": {"pitch": 8, "roll": -5}}, (1024, 512), None),
    ("eac", "equirect360", "mono", {"lens": {"kind": "eac"}}, (768, 512), None),
    ("tilt", "equirect360", "mono", {"tilt": {"pitch": 10, "roll": -5}}, (1024, 512), None),
]
_CASES = {name: (size, window) for name, _, _, _, size, window in CASES}


def _graph(case: dict, width: int, height: int) -> str:
    """The bake's filter for *case*, as a filter_complex from [0:v] to [v]."""
    geometry = case["geometry"]
    lens, tilt = geometry.get("lens"), geometry.get("tilt")
    if lens and lens["kind"] == "fisheye":
        return fisheye.filter_graph(
            width, height, layout=lens["arrangement"], fov=lens["fov"], circle=lens["circle"],
            top=lens.get("top", False), level=(float(tilt["pitch"]), float(tilt["roll"])) if tilt else None,
        )
    if lens:  # eac
        return f"[0:v]{stage_convert._cubemap_filter(height, None)}[v]"
    return f"[0:v]v360=input=equirect:output=equirect:pitch={tilt['pitch']}:roll={tilt['roll']}:rorder=rpy[v]"


def _window(name: str) -> tuple[int, int, int, int]:
    (width, height), window = _CASES[name]
    return window or (0, 0, width, height)


def _disc(width: int, height: int, cx: float, cy: float) -> np.ndarray:
    """A black frame with a white disc of RADIUS centred at (*cx*, *cy*), px
    (pixel i spans [i, i + 1]); its edge pixels are grey by how much the disc
    covers them, so the centre need not sit on a pixel."""
    img = np.zeros((height, width), np.uint8)
    x0, y0 = max(int(cx) - RADIUS - 1, 0), max(int(cy) - RADIUS - 1, 0)
    x1, y1 = min(int(cx) + RADIUS + 2, width), min(int(cy) + RADIUS + 2, height)
    sub = (np.arange(8) + 0.5) / 8
    xs = (np.arange(x0, x1)[:, None] + sub[None, :]).ravel()
    ys = (np.arange(y0, y1)[:, None] + sub[None, :]).ravel()
    inside = ((xs[None, :] - cx) ** 2 + (ys[:, None] - cy) ** 2 <= RADIUS**2).astype(float)
    cover = inside.reshape(y1 - y0, 8, x1 - x0, 8).mean((1, 3))
    img[y0:y1, x0:x1] = np.round(255 * cover).astype(np.uint8)
    return img


def _centroid(img: np.ndarray) -> tuple[float, float, np.ndarray] | None:
    """(x, y) of the intensity-weighted centroid of pixels above THRESHOLD, at
    pixel centres, and the x of those pixels; None when there are none."""
    ys, xs = np.nonzero(img > THRESHOLD)
    if not len(xs):
        return None
    weight = img[ys, xs].astype(float)
    return float((weight * (xs + 0.5)).sum() / weight.sum()), float((weight * (ys + 0.5)).sum() / weight.sum()), xs


def measure(case: dict) -> list[dict]:
    """Bake one frame per point of *case* (its u, v and lens) and return the
    points with lon, lat measured on the output, in order. A point whose dot
    is missing from the output, or split across the ±180 wrap, is left out.
    For an sbs or tb layout each point also names the output eye its dot
    lands in: "eye", "L" or "R"."""
    width, height = _CASES[case["name"]][0]
    wx, wy, ww, wh = _window(case["name"])
    points = case["points"]
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        for k, point in enumerate(points):
            cx, cy = wx + point["u"] * ww, wy + (1 - point["v"]) * wh
            frame = _disc(width, height, cx, cy)
            drawn = _centroid(frame)
            assert abs(drawn[0] - cx) < 0.1 and abs(drawn[1] - cy) < 0.1, (case["name"], point, drawn)
            Image.fromarray(frame).save(tmp / f"in_{k:04d}.png")
        subprocess.run(
            ["ffmpeg", "-v", "error", "-nostdin", "-framerate", "25", "-i", str(tmp / "in_%04d.png"),
             "-filter_complex", _graph(case, width, height), "-map", "[v]", "-frames:v", str(len(points)),
             "-fps_mode", "passthrough", "-pix_fmt", "gray", str(tmp / "out_%04d.png")],
            check=True, timeout=600,
        )
        outs = sorted(tmp.glob("out_*.png"))
        assert len(outs) == len(points), (case["name"], len(outs), len(points))
        frames = [np.asarray(Image.open(path).convert("L")) for path in outs]
    measured = []
    for point, frame in zip(points, frames):
        found = _centroid(frame)
        if found is None:
            continue
        x, y, xs = found
        out_h, out_w = frame.shape
        eye = {}
        if case["projection"] == "equirect360":
            if xs.max() - xs.min() > out_w / 2:  # split across the wrap
                continue
            lon, lat = (x / out_w - 0.5) * 360, (0.5 - y / out_h) * 180
        else:
            # Each eye is a 180° picture; find the eye that holds the dot
            # (the bake swaps side-by-side eyes: the left circle becomes the right eye).
            eye_w, eye_h = (out_w // 2, out_h) if case["layout"] == "sbs" else (out_w, out_h // 2) if case["layout"] == "tb" else (out_w, out_h)
            ex, ey = int(x // eye_w), int(y // eye_h)
            assert (xs // eye_w == ex).all(), (case["name"], point)
            lon, lat = ((x - ex * eye_w) / eye_w - 0.5) * 180, (0.5 - (y - ey * eye_h) / eye_h) * 180
            if case["layout"] in ("sbs", "tb"):
                eye = {"eye": "LR"[ex + ey]}
        measured.append({"lon": round(lon, 3), "lat": round(lat, 3), "u": point["u"], "v": point["v"], "lens": point["lens"], **eye})
    return measured


def _fisheye_points(case: dict) -> list[dict]:
    """About 24 dots per circle, on rings out to LENS_MAX from its centre."""
    width, height = _CASES[case["name"]][0]
    wx, wy, ww, wh = _window(case["name"])
    graph = _graph(case, width, height)
    fov = float(re.search(r"ih_fov=([\d.]+)", graph).group(1))  # across the crop
    crops = [tuple(map(int, c)) for c in re.findall(r"crop=(\d+):(\d+):(\d+):(\d+)", graph)]
    two_lenses = case["geometry"]["lens"]["arrangement"] == "360"
    circles = list(zip(crops, ("ahead", "behind"))) if two_lenses else [(crops[0], "ahead")]
    points = []
    for (side, _, x, y), lens in circles:
        for ring, (angle, count, turn) in enumerate(((0, 1, 0), (20, 5, 11), (40, 6, 23), (60, 6, 7), (LENS_MAX, 6, 37))):
            r = angle / (fov / 2) * side / 2
            for k in range(count):
                az = math.radians(360 * k / count + turn)
                cx, cy = x + side / 2 + r * math.cos(az), y + side / 2 - r * math.sin(az)
                points.append({"u": round((cx - wx) / ww, 4), "v": round(1 - (cy - wy) / wh, 4), "lens": lens})
    return points


def _eac_points(case: dict) -> list[dict]:
    """EAC_SPOTS on each of the six faces of the 3x2 grid."""
    width, height = _CASES[case["name"]][0]
    cell_w, cell_h = width / 3, height / 2
    points = []
    for row in range(2):
        for col in range(3):
            for a, b in EAC_SPOTS:
                cx, cy = (col + (a + 1) / 2) * cell_w, (row + (1 - b) / 2) * cell_h
                points.append({"u": round(cx / width, 4), "v": round(1 - cy / height, 4), "lens": "ahead"})
    return points


def _equirect_points(case: dict) -> list[dict]:
    """24 dots spread over the picture, clear of the poles and the back."""
    points = []
    for row, lat in enumerate((-50, -17, 18, 52)):
        for col, lon in enumerate((-125, -76, -27, 22, 71, 120)):
            lon_, lat_ = lon + 3 * row, lat + 2 * col  # uneven, so no two rows or columns line up
            points.append({"u": round(lon_ / 360 + 0.5, 4), "v": round(lat_ / 180 + 0.5, 4), "lens": "ahead"})
    return points


def build() -> dict:
    cases = []
    for name, projection, layout, labels, _, _ in CASES:
        _, _, ww, wh = _window(name)
        case = {"name": name, "projection": projection, "layout": layout,
                "geometry": normalize_geometry(labels), "window_aspect": round(ww / wh, 6)}
        lens = case["geometry"].get("lens")
        place = _equirect_points if not lens else _eac_points if lens["kind"] == "eac" else _fisheye_points
        measured = measure({**case, "points": place(case)})
        if layout in ("sbs", "tb"):
            (case["eye_out"],) = {p.pop("eye") for p in measured}
        max_lon = MAX_LON_EAC if lens and lens["kind"] == "eac" else MAX_LON
        case["points"] = [p for p in measured if abs(p["lat"]) <= MAX_LAT and abs(p["lon"]) <= max_lon]
        cases.append(case)
    return {"cases": cases}


def main() -> None:
    fixture = build()
    FIXTURE.write_text(json.dumps(fixture, indent=1) + "\n")
    for case in fixture["cases"]:
        lenses = {lens: sum(p["lens"] == lens for p in case["points"]) for lens in ("ahead", "behind")}
        print(f"{case['name']}: {len(case['points'])} points {lenses}")


if __name__ == "__main__":
    main()
