"""tests/fixtures/lens_uv_vectors.json still says where today's server bake
puts a dot (scripts/make_lens_uv_vectors.py measures it)."""

from __future__ import annotations

import importlib.util
import json
import shutil
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "tests" / "fixtures" / "lens_uv_vectors.json"

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")


def _script():
    spec = importlib.util.spec_from_file_location("make_lens_uv_vectors", ROOT / "scripts" / "make_lens_uv_vectors.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@needs_ffmpeg
@pytest.mark.parametrize("name", ["fisheye-sbs", "fisheye-sbs-wide"])
def test_fixture_matches_the_bake(name):
    case = next(c for c in json.loads(FIXTURE.read_text())["cases"] if c["name"] == name)
    # Four dots off centre, from different rings and sides of the circle.
    off_centre = sorted(case["points"], key=lambda p: -abs(p["u"] - 0.5) - abs(p["v"] - 0.5))
    picked = off_centre[:2] + off_centre[len(off_centre) // 2:len(off_centre) // 2 + 2]
    measured = _script().measure({**case, "points": [{"u": p["u"], "v": p["v"], "lens": p["lens"]} for p in picked]})
    assert len(measured) == 4
    for want, got in zip(picked, measured):
        assert (got["u"], got["v"]) == (want["u"], want["v"])
        assert got["eye"] == case["eye_out"] == "R"  # the bake swaps the eyes
        assert got["lon"] == pytest.approx(want["lon"], abs=0.3)
        assert got["lat"] == pytest.approx(want["lat"], abs=0.3)
