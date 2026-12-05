import pytest

from server.social.geometry import GeometryError, check_geometry, normalize_geometry


def test_neutral_labels_store_nothing():
    assert normalize_geometry({}) is None
    assert normalize_geometry({"eye_order": "lr", "pixel_aspect": 1, "tilt": {"pitch": 0, "roll": 0}}) is None


def test_fisheye_defaults_follow_the_bake():
    assert normalize_geometry({"lens": {"kind": "fisheye", "arrangement": "sbs"}})["lens"] == {"kind": "fisheye", "arrangement": "sbs", "fov": 190, "circle": 0.979}
    assert normalize_geometry({"lens": {"kind": "fisheye", "arrangement": "tb"}})["lens"]["circle"] == 1.021
    assert normalize_geometry({"lens": {"kind": "fisheye", "arrangement": "mono"}})["lens"] == {"kind": "fisheye", "arrangement": "mono", "fov": 180, "circle": 1.0}
    assert normalize_geometry({"lens": {"kind": "fisheye", "arrangement": "360"}})["lens"]["fov"] == 190


def test_non_default_labels_are_kept():
    labels = {"eye_order": "rl", "pixel_aspect": 2.0, "tilt": {"pitch": 3, "roll": 0},
              "lens": {"kind": "fisheye", "arrangement": "360", "top": True, "fov": 195}}
    out = normalize_geometry(labels)
    assert out["eye_order"] == "rl"
    assert out["pixel_aspect"] == 2.0
    assert out["tilt"] == {"pitch": 3, "roll": 0}
    assert out["lens"] == {"kind": "fisheye", "arrangement": "360", "top": True, "fov": 195, "circle": 1.0}
    assert normalize_geometry({"lens": {"kind": "eac"}}) == {"lens": {"kind": "eac"}}


def _code(geometry, projection, layout):
    with pytest.raises(GeometryError) as caught:
        check_geometry(geometry, projection, layout)
    return caught.value.code


@pytest.mark.parametrize("lens,projection,layout,code", [
    ({"kind": "fisheye", "arrangement": "sbs"}, "flat", "sbs", "GEOMETRY_NEEDS_SPHERE"),
    ({"kind": "fisheye", "arrangement": "sbs"}, "equirect180", "tb", "GEOMETRY_LAYOUT"),
    ({"kind": "fisheye", "arrangement": "360"}, "equirect180", "mono", "GEOMETRY_LAYOUT"),
    ({"kind": "fisheye", "arrangement": "mono"}, "equirect180", "sbs", "GEOMETRY_LAYOUT"),
    ({"kind": "eac"}, "equirect180", "mono", "GEOMETRY_LAYOUT"),
])
def test_lens_must_fit_the_view(lens, projection, layout, code):
    assert _code({"lens": lens}, projection, layout) == code


def test_tilt_needs_a_sphere():
    assert _code({"tilt": {"pitch": 5, "roll": 0}}, "flat", "mono") == "GEOMETRY_NEEDS_SPHERE"


def test_valid_views_pass():
    for arrangement in ("sbs", "tb"):
        check_geometry({"lens": {"kind": "fisheye", "arrangement": arrangement}}, "equirect180", arrangement)
    check_geometry({"lens": {"kind": "fisheye", "arrangement": "mono"}}, "equirect180", "mono")
    check_geometry({"lens": {"kind": "fisheye", "arrangement": "360"}}, "equirect360", "mono")
    for layout in ("mono", "sbs", "tb"):
        check_geometry({"lens": {"kind": "eac"}}, "equirect360", layout)
    check_geometry({"eye_order": "rl", "pixel_aspect": 2.0}, "flat", "sbs")
    check_geometry(None, "flat", "mono")
