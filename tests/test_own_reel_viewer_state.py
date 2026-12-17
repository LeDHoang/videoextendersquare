"""Every way a reel reaches the player marks the viewer's own post as theirs.

The player hides FOLLOW (and REPORT, HIDE CREATOR) when ``viewer_state.can_edit``
is true or the creator is the signed-in user (ui/assets/reels.html), so each
surface must carry both for the owner and neither for anyone else. Found in the
2026-12-14 two-browser pass (bug 1).
"""

from __future__ import annotations

import pytest

from test_private_posts import HANOI_KEY, app, csrf_headers, make_post, world  # noqa: F401


def _pack_id(world) -> str:
    extra = [
        make_post(world.app, world.alice_id, f"pack-{n}", media_type="image", title=f"pack {n}")
        for n in range(4)
    ]
    body = {
        "title": "Own pack",
        "description": "",
        "visibility": "public",
        "tags": [],
        "post_ids": [world.pub.id, *[post.id for post in extra]],
        "cover_post_id": world.pub.id,
    }
    response = world.alice.post("/api/packs", json=body, headers=csrf_headers(world.alice))
    assert response.status_code == 200, response.text
    return response.json()["pack"]["id"]


def _reels(response) -> list[dict]:
    assert response.status_code == 200, response.text
    body = response.json()
    return body.get("videos") or body.get("items") or []


SURFACES = {
    "permalink": lambda w: w.alice.get(f"/api/reels?post={w.pub.id}"),
    "grid newest": lambda w: w.alice.get("/api/reels?limit=50"),
    "grid for you": lambda w: w.alice.get("/api/reels?limit=50&sort=for_you"),
    "tag": lambda w: w.alice.get("/api/reels?limit=50&tag=sweep"),
    "location": lambda w: w.alice.get(f"/api/reels?limit=50&location={HANOI_KEY}"),
    "author": lambda w: w.alice.get("/api/reels?limit=50&author=alice"),
    "feed for you": lambda w: w.alice.get("/api/reels/feed?limit=50"),
    "feed related": lambda w: w.alice.get(f"/api/reels/feed?surface=related&post={w.pub.id}&limit=5"),
    "feed tag": lambda w: w.alice.get("/api/reels/feed?limit=50&tag=sweep"),
    "feed location": lambda w: w.alice.get(f"/api/reels/feed?limit=50&location={HANOI_KEY}"),
    "pack": lambda w: w.alice.get(f"/api/reels/feed?pack_id={_pack_id(w)}"),
}


@pytest.mark.parametrize("surface", sorted(SURFACES))
def test_own_reel_is_marked_on_every_surface(world, surface):
    reels = _reels(SURFACES[surface](world))
    own = [reel for reel in reels if reel.get("post_id") == world.pub.id]
    assert own, f"{surface}: alice's public post is missing"
    for reel in own:
        assert reel["viewer_state"]["can_edit"] is True, surface
        assert reel["creator"]["id"] == world.alice_id, surface
        assert reel["creator"]["is_me"] is True, surface


@pytest.mark.parametrize("surface", ["permalink", "grid newest", "feed for you", "feed related"])
def test_other_viewers_never_see_it_as_theirs(world, surface):
    path = {
        "permalink": f"/api/reels?post={world.pub.id}",
        "grid newest": "/api/reels?limit=50",
        "feed for you": "/api/reels/feed?limit=50",
        "feed related": f"/api/reels/feed?surface=related&post={world.pub.id}&limit=5",
    }[surface]
    for client in (world.bob, world.anon):
        for reel in _reels(client.get(path)):
            if reel.get("post_id") == world.pub.id:
                assert reel["viewer_state"]["can_edit"] is False, surface
                assert not reel["creator"].get("is_me"), surface
