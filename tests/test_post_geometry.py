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


# ─── Owner edits and the feed ───────────────────────────────────────────

from PIL import Image

from server.routers import uploads
from server.social.models import Post
from test_stereo_posts import (  # noqa: F401  (client is a fixture)
    _clear_stages, _feed_item, _patch_post, _publish, _register, _stage_image, _stereo_still, client,
)

FISHEYE_SBS = {"lens": {"kind": "fisheye", "arrangement": "sbs"}, "eye_order": "rl"}
STORED_SBS = {"eye_order": "rl", "lens": {"kind": "fisheye", "arrangement": "sbs", "fov": 190, "circle": 0.979}}


def _vr_post(client, tmp_path, name, projection="equirect180", layout="sbs"):
    user = _register(client, name)
    stage = _stage_image(tmp_path, user, name, _stereo_still("sbs") if layout == "sbs" else Image.new("RGB", (128, 64)))
    response = _publish(client, {"kind": "image", "title": name, "stage_id": stage,
                                 "projection": projection, "stereo_layout": layout})
    assert response.status_code == 200, response.text
    with client.testing_session() as db:
        return db.query(Post).one().id


def test_owner_sets_and_feed_serves_geometry(client, tmp_path):
    post_id = _vr_post(client, tmp_path, "geo_owner")
    response = _patch_post(client, post_id, {"geometry": FISHEYE_SBS})
    assert response.status_code == 200, response.text
    assert response.json()["post"]["geometry"] == STORED_SBS
    assert _feed_item("geo_owner")["geometry"] == STORED_SBS


def test_geometry_edit_never_encodes(client, tmp_path, monkeypatch):
    post_id = _vr_post(client, tmp_path, "geo_quiet")

    def fail(*args, **kwargs):
        raise AssertionError("a label edit must not encode")

    monkeypatch.setattr(uploads, "_submit_derived_assets", fail)
    monkeypatch.setattr(uploads, "rebuild_image_views", fail)
    assert _patch_post(client, post_id, {"geometry": FISHEYE_SBS}).status_code == 200


def test_geometry_reset_restores_neutral(client, tmp_path):
    post_id = _vr_post(client, tmp_path, "geo_reset")
    assert _patch_post(client, post_id, {"geometry": FISHEYE_SBS}).status_code == 200
    assert _patch_post(client, post_id, {"geometry": {}}).status_code == 200
    with client.testing_session() as db:
        assert db.query(Post).one().geometry is None
    assert _feed_item("geo_reset")["geometry"] is None


def test_bad_geometry_is_422(client, tmp_path):
    post_id = _vr_post(client, tmp_path, "geo_flat", projection="flat", layout="mono")
    response = _patch_post(client, post_id, {"geometry": FISHEYE_SBS})
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "GEOMETRY_NEEDS_SPHERE"


def test_fisheye_lens_without_arrangement_is_422(client, tmp_path):
    post_id = _vr_post(client, tmp_path, "geo_shape")
    assert _patch_post(client, post_id, {"geometry": {"lens": {"kind": "fisheye"}}}).status_code == 422


def test_view_edit_must_keep_labels_valid(client, tmp_path):
    post_id = _vr_post(client, tmp_path, "geo_view")
    assert _patch_post(client, post_id, {"geometry": FISHEYE_SBS}).status_code == 200
    response = _patch_post(client, post_id, {"projection": "equirect360"})
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "GEOMETRY_LAYOUT"
    # An 128x64 frame is a valid mono 360 too.
    response = _patch_post(client, post_id, {"projection": "equirect360", "stereo_layout": "mono", "geometry": {}})
    assert response.status_code == 200, response.text


def test_existing_posts_are_neutral(client, tmp_path):
    user = _register(client, "geo_plain")
    stage = _stage_image(tmp_path, user, "plain", Image.new("RGB", (64, 64)))
    response = _publish(client, {"kind": "image", "title": "plain", "stage_id": stage})
    assert response.status_code == 200, response.text
    assert _feed_item("plain")["geometry"] is None
    with client.testing_session() as db:
        assert db.query(Post).one().geometry is None


def test_unknown_label_field_is_422_and_keeps_the_labels(client, tmp_path):
    post_id = _vr_post(client, tmp_path, "geo_typo")
    assert _patch_post(client, post_id, {"geometry": FISHEYE_SBS}).status_code == 200
    for typo in ({"lense": {"kind": "eac"}}, {"lens": {"kind": "eac", "tops": True}}, {"tilt": {"pich": 5}}):
        assert _patch_post(client, post_id, {"geometry": typo}).status_code == 422, typo
    with client.testing_session() as db:
        assert db.query(Post).one().geometry == STORED_SBS


def test_eac_label_is_stored_bare(client, tmp_path):
    post_id = _vr_post(client, tmp_path, "geo_eac", projection="equirect360", layout="mono")
    response = _patch_post(client, post_id, {"geometry": {"lens": {"kind": "eac"}}})
    assert response.status_code == 200, response.text
    assert response.json()["post"]["geometry"] == {"lens": {"kind": "eac"}}
    with client.testing_session() as db:
        assert db.query(Post).one().geometry == {"lens": {"kind": "eac"}}


def test_caption_edit_never_checks_stored_labels(client, tmp_path, monkeypatch):
    from server.routers import social

    post_id = _vr_post(client, tmp_path, "geo_caption")
    assert _patch_post(client, post_id, {"geometry": FISHEYE_SBS}).status_code == 200

    def fail(*args, **kwargs):
        raise AssertionError("a caption edit must not check the labels")

    monkeypatch.setattr(social, "check_geometry", fail)
    response = _patch_post(client, post_id, {"caption": "new words", "title": "renamed"})
    assert response.status_code == 200, response.text
    assert response.json()["post"]["geometry"] == STORED_SBS


def test_pending_post_refuses_labels(client, tmp_path):
    post_id = _vr_post(client, tmp_path, "geo_pending")
    with client.testing_session() as db:
        db.get(Post, post_id).status = "processing"
        db.commit()
    response = _patch_post(client, post_id, {"geometry": FISHEYE_SBS})
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "POST_NOT_PUBLISHED"
    with client.testing_session() as db:
        assert db.query(Post).one().geometry is None


def test_effective_eye_order():
    from server.social.geometry import effective_eye_order

    assert effective_eye_order(None, "flat", "sbs") == "lr"
    assert effective_eye_order({"eye_order": "rl"}, "flat", "sbs") == "rl"
    fisheye_sbs = {"lens": {"kind": "fisheye", "arrangement": "sbs"}}
    assert effective_eye_order(fisheye_sbs, "equirect180", "sbs") == "rl"
    assert effective_eye_order({**fisheye_sbs, "eye_order": "rl"}, "equirect180", "sbs") == "lr"
    assert effective_eye_order({"lens": {"kind": "fisheye", "arrangement": "tb"}}, "equirect180", "tb") == "lr"
