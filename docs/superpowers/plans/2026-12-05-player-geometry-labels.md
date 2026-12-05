# Player Geometry From Labels — Implementation Plan (rollout step 1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Posts can carry geometry labels (eye order, pixel aspect, tilt, lens: fisheye / EAC), and the player draws fisheye, back-to-back 360, EAC, swapped eyes, tilt and non-square pixels from those labels, while every existing post stays neutral and plays exactly as today.

**Architecture:** One nullable JSON column `posts.geometry` (NULL = neutral) set only through the owner's post-edit endpoint and served in the feed and post cards. A new pure player module `ui/assets/vr_lens.js` (`window.VRLens`) turns labels into sphere meshes with per-vertex UVs; the VR engine (`webxr_vr.js`) and the 2D LOOK AROUND canvas (`reels.html`) both use it. Ground truth for the UV maths is the server's own bake (`server/fisheye.py`, `server/stage_convert.py`), captured once into a committed fixture.

**Tech Stack:** FastAPI + SQLAlchemy + Alembic (Python 3), pytest; three.js r186 in plain browser JS; `node --test` with `vm` for player tests; ffmpeg `v360` for the fixture.

**Spec:** `docs/superpowers/specs/2026-12-05-media-pipeline-rethink-design.md` (§1 Labels, §4 Player, §6 step 1).

## Global Constraints

- Step 1 only. No upload, stage or publish path writes labels; the server keeps baking geometry. Every post's `geometry` stays NULL unless its owner edits it.
- A label edit never encodes and never queues derived assets. It only invalidates reel records.
- NULL / neutral labels must give the same player output as today: same sphere geometry, same eye UVs, same screen aspect.
- Label meaning matches the server bake exactly:
  - `tilt.pitch` / `tilt.roll` are the v360 `pitch` / `roll` (rorder `rpy`) that set the picture level, as `fisheye.filter_graph(level=...)` uses them (`insta360.level_angles` output).
  - `lens.fov` is degrees across the circle diameter. `lens.circle` is the circle diameter as `fisheye._geometry` defines it: share of the half's width (sbs), of the half's height (tb), of the shorter side (mono), of the half (360).
  - Defaults come from `server/fisheye.py`: `FOV = 190`, `FOV_SINGLE = 180`, `FOV_360 = 190`, `CIRCLE = 0.979`, `CIRCLE_TB = 1.021`, circle `1.0` for mono and 360. `SEAM_BLEND = 4`, `ROLL_TOP = -90`.
- Python tests in this worktree run with `PYTHON_DOTENV_DISABLED=1`. Full suites: `PYTHON_DOTENV_DISABLED=1 make test` and `cd web && npm test`.
- Commits: plain messages, no `Co-Authored-By` or "Generated with" lines. Commit on `check/vr-both`. Push `dev` only when no SIT upload of the user's is in flight or staged.
- The owner upload / edit UI does not change in step 1 (lens and eye-order controls arrive with step 3, when baking stops).

## Review Focus

1. **Lens labels on a post the server already baked** (any existing fisheye or EAC post) double-apply the geometry. Expected: `geometry: {}` restores the post to exactly its neutral playback. Test in Task 2 (`test_geometry_reset_restores_neutral`) and Task 6 (`neutral after labelled`).
2. **Frame size unknown at load** (`videoWidth` 0 until the first frame). Expected: the neutral sphere until the size is known, then the labelled one; never NaN UVs. Test in Task 6.
3. **A labelled post followed by a neutral one** reuses stale UVs or a stale tilt. Expected: the next post gets neutral geometry and identity orientation. Test in Task 6.
4. **SCREEN override** (FLAT / SBS / TB picker) on a labelled post shows the raw frame. Expected: labels dropped (`null`) while the override holds. Test in Task 7.
5. **A view edit that makes stored labels invalid** (e.g. 180 SBS fisheye post edited to 360). Expected: 422 unless the same request also sends `geometry`. Test in Task 2.

---

## File Structure

| File | Responsibility |
|---|---|
| `migrations/versions/20261205_0032_post_geometry.py` (new) | Adds nullable JSON `posts.geometry`. |
| `server/social/models.py` | `Post.geometry` column. |
| `server/social/geometry.py` (new) | `normalize_geometry`, `check_geometry`, `GeometryError`: label rules, defaults, neutral → `None`. |
| `server/routers/social.py` | `GeometryLabels` request model; edit handler stores labels. |
| `server/social/services.py`, `server/routers/reels.py` | Serve `geometry` in post cards and feed items. |
| `scripts/make_lens_uv_vectors.py` (new) | Measures the server bake into `tests/fixtures/lens_uv_vectors.json`. |
| `ui/assets/vr_lens.js` (new) | `window.VRLens`: label maths and sphere meshes. Pure; no DOM, no engine state. |
| `ui/assets/webxr_vr.js` | `setSourceGeometry`; sphere via `VRLens`; eye swap; tilt; pixel aspect. |
| `ui/assets/reels.html` | Script tag; passes `item.geometry`; LOOK AROUND via `VRLens`. |
| `server/routers/reels.py` `PLAYER_SCRIPTS` | Serves `vr_lens.js`. |

---

### Task 1: Label storage

**Files:**
- Create: `migrations/versions/20261205_0032_post_geometry.py`, `server/social/geometry.py`
- Modify: `server/social/models.py:141-165`
- Test: `tests/test_migration_post_geometry.py`, `tests/test_post_geometry.py`

**Interfaces:**
- Produces:
  - `Post.geometry = Column(JSON, nullable=True)`.
  - `normalize_geometry(labels: dict) -> dict | None`: fills lens defaults; drops default fields (`eye_order "lr"`, `pixel_aspect 1`, `tilt 0/0`, `lens None`, `top False`); returns `None` when nothing is left.
  - `check_geometry(geometry: dict | None, projection: str, layout: str) -> None`; raises `GeometryError(code: str, message: str)`.
  - Stored shape: `{"eye_order": "rl", "pixel_aspect": float, "tilt": {"pitch": float, "roll": float}, "lens": {"kind": "fisheye", "fov": float, "circle": float, "arrangement": "sbs"|"tb"|"mono"|"360", "top": true} | {"kind": "eac"}}`, any subset.

- [ ] **Step 1: Write the failing migration test.** Copy `tests/test_migration_post_stereo_half.py`; upgrade to head, assert `posts.geometry` exists and is nullable; downgrade to `20261204_0031` and assert it is gone; upgrade again.
- [ ] **Step 2: Write the failing rule tests** in `tests/test_post_geometry.py`:

```python
def test_neutral_labels_store_nothing():
    assert normalize_geometry({}) is None
    assert normalize_geometry({"eye_order": "lr", "pixel_aspect": 1, "tilt": {"pitch": 0, "roll": 0}}) is None

def test_fisheye_defaults_follow_the_bake():
    assert normalize_geometry({"lens": {"kind": "fisheye", "arrangement": "sbs"}})["lens"] == {"kind": "fisheye", "arrangement": "sbs", "fov": 190, "circle": 0.979}
    assert normalize_geometry({"lens": {"kind": "fisheye", "arrangement": "tb"}})["lens"]["circle"] == 1.021
    assert normalize_geometry({"lens": {"kind": "fisheye", "arrangement": "mono"}})["lens"] == {"kind": "fisheye", "arrangement": "mono", "fov": 180, "circle": 1.0}
    assert normalize_geometry({"lens": {"kind": "fisheye", "arrangement": "360"}})["lens"]["fov"] == 190

@pytest.mark.parametrize("lens,projection,layout,code", [
    ({"kind": "fisheye", "arrangement": "sbs"}, "flat", "sbs", "GEOMETRY_NEEDS_SPHERE"),
    ({"kind": "fisheye", "arrangement": "sbs"}, "equirect180", "tb", "GEOMETRY_LAYOUT"),
    ({"kind": "fisheye", "arrangement": "360"}, "equirect180", "mono", "GEOMETRY_LAYOUT"),
    ({"kind": "fisheye", "arrangement": "mono"}, "equirect180", "sbs", "GEOMETRY_LAYOUT"),
    ({"kind": "eac"}, "equirect180", "mono", "GEOMETRY_LAYOUT"),
])
def test_lens_must_fit_the_view(lens, projection, layout, code): ...  # GeometryError.code == code

def test_tilt_needs_a_sphere(): ...  # tilt on "flat" -> GEOMETRY_NEEDS_SPHERE
def test_valid_views_pass(): ...  # fisheye sbs/tb on equirect180 + same layout; mono -> equirect180 mono; 360 -> equirect360 mono; eac -> equirect360 any layout; eye_order / pixel_aspect on flat
```

- [ ] **Step 3: Run both; expect FAIL** (`PYTHON_DOTENV_DISABLED=1 pytest tests/test_migration_post_geometry.py tests/test_post_geometry.py -v`: no column, no module).
- [ ] **Step 4: Implement** the migration (revision `20261205_0032`, down_revision `20261204_0031`, `batch_alter_table` as in `20261204_0030`), the column, and `server/social/geometry.py`. Defaults import the `server/fisheye.py` constants; do not copy the numbers.
- [ ] **Step 5: Run; expect PASS.**
- [ ] **Step 6: Commit** `feat(posts): store geometry labels on a post`.

### Task 2: Edit and serve labels

**Files:**
- Modify: `server/routers/social.py:421-432` (request), `:1195-1245` (handler); `server/social/services.py:310-326` (`_RECORD`), `:422-424`, `:1098-1099` (cards); `server/routers/reels.py:1569-1591` (feed item)
- Test: `tests/test_post_geometry.py` (reuse `client`, `_register`, `_publish`, `_stage_image`, `_patch_post` from `tests/test_stereo_posts.py`)

**Interfaces:**
- Consumes: Task 1 `normalize_geometry`, `check_geometry`, `GeometryError`.
- Produces:
  - `PostUpdateRequest.geometry: GeometryLabels | None = None`. Present = replace the stored labels whole; `{}` = reset to neutral.
  - Pydantic models: `LensLabel(kind: Literal["fisheye","eac"], fov: float | None [180, 230], circle: float | None [0.5, 1.2], arrangement: Literal["sbs","tb","mono","360"] | None, top: bool = False)`, with fisheye requiring `arrangement`. `TiltLabel(pitch [-90, 90] = 0, roll [-180, 180] = 0)`. `GeometryLabels(eye_order: Literal["lr","rl"] = "lr", pixel_aspect [0.25, 4] = 1, tilt: TiltLabel | None, lens: LensLabel | None)`.
  - Feed items and post cards carry `"geometry": dict | None`.

- [ ] **Step 1: Write the failing tests:**
  - `test_owner_sets_and_feed_serves_geometry`: publish a 180° SBS still; PATCH `{"geometry": {"lens": {"kind": "fisheye", "arrangement": "sbs"}, "eye_order": "rl"}}` returns 200; the card and the `/api/reels` feed item carry `geometry == {"eye_order": "rl", "lens": {"kind": "fisheye", "arrangement": "sbs", "fov": 190, "circle": 0.979}}`.
  - `test_geometry_edit_never_encodes`: monkeypatch `uploads.queue_missing_derived` and `uploads.rebuild_image_views` to fail the test if called; the PATCH still returns 200.
  - `test_geometry_reset_restores_neutral`: set labels, PATCH `{"geometry": {}}`; DB column is NULL and the feed item's `geometry` is `None`.
  - `test_bad_geometry_is_422`: lens on a flat post gives 422 `GEOMETRY_NEEDS_SPHERE`.
  - `test_view_edit_must_keep_labels_valid`: a labelled 180° SBS fisheye post; PATCH `{"projection": "equirect360"}` gives 422 `GEOMETRY_LAYOUT`; PATCH `{"projection": "equirect360", "stereo_layout": "mono", "geometry": {}}` gives 200.
  - `test_existing_posts_are_neutral`: a freshly published post's card has `geometry is None`.
- [ ] **Step 2: Run; expect FAIL** (unknown field / missing key).
- [ ] **Step 3: Implement.** In the handler, compute the final `(projection, layout)` first, then `geometry = normalize_geometry(req.geometry.model_dump(exclude_none=True)) if req.geometry is not None else post.geometry`. Call `check_geometry(geometry, projection, layout)` before the existing view checks and any write; map `GeometryError` to `error(422, e.code, e.message)`. Set `post.geometry` and call `invalidate_reel_records()` when it changed. Add `Post.geometry` to `_RECORD`, and `geometry` next to `stereo_half` in both card builders and the feed item.
- [ ] **Step 4: Run** `PYTHON_DOTENV_DISABLED=1 pytest tests/test_post_geometry.py tests/test_stereo_posts.py -v`; **expect PASS.**
- [ ] **Step 5: Commit** `feat(posts): owner edits geometry labels; feed serves them`.

### Task 3: Ground-truth fixture from the server bake

**Files:**
- Create: `scripts/make_lens_uv_vectors.py`, `tests/fixtures/lens_uv_vectors.json`, `tests/test_lens_uv_vectors.py`

**Interfaces:**
- Produces: `tests/fixtures/lens_uv_vectors.json`:

```json
{"cases": [{"name": "fisheye-sbs", "projection": "equirect180", "layout": "sbs",
            "geometry": {"lens": {"kind": "fisheye", "arrangement": "sbs", "fov": 190, "circle": 0.979}},
            "window_aspect": 1.0,
            "points": [{"lon": -12.3, "lat": 4.1, "u": 0.41, "v": 0.55, "lens": "ahead"}]}]}
```

  - `lon` / `lat` are degrees in the baked output: lon 0 ahead, positive right; lat positive up.
  - `u` / `v` are the source point in its eye window, 0..1, with `v = 1` the top row (CanvasTexture flipY).
  - `lens` is `"ahead"` or `"behind"`; only the 360 cases use `"behind"`.
- `measure(case: dict) -> list[dict]` in the script; `main()` writes the file.

- [ ] **Step 1: Write the failing test** `test_fixture_matches_the_bake`: run `measure` on the `fisheye-sbs` case with 4 dots. Each point must match the committed entry with the same `u, v` within 0.3° in `lon` and `lat`. Skip if `ffmpeg` is missing, as other ffmpeg tests do.
- [ ] **Step 2: Run; expect FAIL** (no script / no fixture).
- [ ] **Step 3: Implement the script.**
  - For each dot: a black source PNG of the case size with one white disc (radius 3 px) at the source point.
  - Run the case's real filter: `fisheye.filter_graph(...)` through `-filter_complex ... -map [v]`, `stage_convert._cubemap_filter(...)`, or the tilt `v360`.
  - The dot's output position is the intensity-weighted centroid of pixels above 64.
  - Dot placement, per kind:
    - Fisheye: about 24 dots per circle, each at most 80° from its lens axis. The b2b cases place them in both circles, at least 10 per lens; 80° keeps them clear of the 86–94° seam blend.
    - EAC: 4 off-centre, asymmetric dots per face, at face coordinates (0.3, 0.5), (-0.5, 0.2), (0.1, -0.4) and (-0.25, -0.6). A face drawn rotated or mirrored then fails.
    - Equirect (`tilt`): about 24 dots spread over the frame.
  - After measuring, drop any dot whose output |lat| > 70° or |lon| > 150°: the lon centroid breaks near the poles and across the ±180° wrap.
  - Cases:

| name | source size | projection / layout | filter / labels |
|---|---|---|---|
| `fisheye-sbs` | 1024×512 | equirect180 / sbs | `filter_graph(layout="sbs")`, left eye only |
| `fisheye-tb` | 512×1024 | equirect180 / tb | `filter_graph(layout="tb")`, top eye only |
| `fisheye-mono` | 910×512 | equirect180 / mono | `filter_graph(layout="mono")` |
| `b2b-sbs` | 1024×512 | equirect360 / mono | `filter_graph(layout="360", fov=190)` |
| `b2b-tb` | 512×1024 | equirect360 / mono | same, stacked |
| `b2b-sbs-top` | 1024×576 | equirect360 / mono | same with `top=True` (adds `ROLL_TOP`) |
| `b2b-level` | 1024×512 | equirect360 / mono | `filter_graph(layout="360", level=(8.0, -5.0))`, labels `tilt {pitch: 8, roll: -5}` |
| `eac` | 768×512 | equirect360 / mono | `_cubemap_filter(512, None)`, labels `lens {kind: "eac"}` |
| `tilt` | 1024×512 | equirect360 / mono | `v360=input=equirect:output=equirect:pitch=10:roll=-5:rorder=rpy`, labels `tilt {pitch: 10, roll: -5}` |

- [ ] **Step 4: Generate the fixture:**
  - Run `PYTHON_DOTENV_DISABLED=1 python scripts/make_lens_uv_vectors.py`.
  - Expect 9 cases with at least 20 points each.
  - Then run the test; **expect PASS.**
- [ ] **Step 5: Commit** `test(player): lens UV vectors measured from the server bake`.

### Task 4: `VRLens` label maths

**Files:**
- Create: `ui/assets/vr_lens.js`
- Test: `web/tests/vr-lens.test.js` (loads `three.min.js` + `vr_lens.js` in `vm`, as `vr-screen-aspect.test.js` loads the engine)

**Interfaces:**
- Consumes: Task 3 fixture; feed `geometry` (Task 2 shape).
- Produces on `window.VRLens`:
  - `SEAM_BLEND = 4`, `ROLL_TOP = -90`.
  - `labels(geometry: object | null, projection: string, layout: string) -> Labels`, where `Labels = {projection, layout, eyeOrder: 'lr'|'rl', pixelAspect: number, tilt: {pitch, roll}, lens: null | {kind: 'fisheye', fov, circle, arrangement, top} | {kind: 'eac'}}` (degrees).
  - `eyeOrder` in `Labels` is the EFFECTIVE order: the label's `eye_order`, inverted when `lens` is fisheye with arrangement `sbs`. The bake's optics swap those eyes (`server/fisheye.py`: "The optics swap the eyes: the right circle is the left eye"); the fixture's `eye_out` field records it.
  - `isNeutral(L: Labels) -> boolean`.
  - `directionToUv(dir: [x, y, z], L: Labels, windowAspect: number, lens?: 'ahead'|'behind') -> {u, v}`. `dir` is in the sphere's own frame: -Z ahead, +X right, +Y up. `u`/`v` are in the eye window, `v = 1` top.
  - `orientation(THREE, L: Labels) -> THREE.Quaternion`: the tilt, plus `ROLL_TOP` when `lens.top` and arrangement `360` (a back-to-back pair side by side in its frame), in the bake's order.
  - `seamWeight(dir, L) -> number`: weight of the ahead lens, `clip(0.5 + (90 - θ)/(2·blend), 0, 1)` with θ = degrees from straight ahead and `blend = min(SEAM_BLEND, fov/2 - 90)`; a hard step at 90° when `blend <= 0` (as `fisheye._seam_mask`).

- [ ] **Step 1: Write the failing tests:**
  - `fixture: every case`: for each point, `R = orientation(L)`, `d = R⁻¹ · dir(lon, lat)`, `directionToUv(d, L, case.window_aspect, point.lens)` is within 0.004 of `(u, v)` on both axes.
  - `neutral equirect`: `directionToUv` of lon 0 / lat 0 is `(0.5, 0.5)` for 180 and 360; 360 lon 90 is `u = 0.75`; 180 lon 45 is `u = 0.75`.
  - `labels fill defaults`: `labels(null, 'equirect360', 'mono')` is neutral; `eyeOrder` `'lr'`, `pixelAspect` 1, tilt 0/0.
  - `fisheye eye order`: for each fixture case with `eye_out`, `labels(case.geometry, ...).eyeOrder` is `'rl'` when `eye_out` is `"R"` and `'lr'` when `"L"`; adding label `eye_order: 'rl'` flips it.
  - `seam`: `seamWeight` at θ = 86°, 90°, 94° with fov 190 is 1, 0.5, 0.
- [ ] **Step 2: Run** `cd web && node --test tests/vr-lens.test.js`; **expect FAIL.**
- [ ] **Step 3: Implement** as an IIFE assigning `window.VRLens`, the style of `vr_ui_canvas.js`. The equations:
  - Equirect: `lon = atan2(x, -z)`, `lat = asin(y)`; `u = 0.5 + lon/span`, `v = 0.5 + lat/π`; span is 2π (360) or π (180).
  - Fisheye, equidistant: θ = angle from the lens axis, φ = angle around it. `u = cu + (θ/(fov/2))·ru·cos φ`, `v = cv + (θ/(fov/2))·rv·sin φ`.
    - Lens axes: ahead is -Z; behind is +Z (the bake's `yaw=180`).
    - Circle centres: middle of the window, or for 360 the middle of each half. The `top` centres follow `fisheye._pair_crops`.
    - Radii from `circle` and `windowAspect`, per the `_geometry` rule in Global Constraints.
  - EAC: the face order, rotations and atan warp of ffmpeg's `xyz_to_eac` (`libavfilter/vf_v360.c`).
  - The fixture is the judge of every sign and orientation.
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit** `feat(player): VRLens maps label geometry to texture coordinates`.

### Task 5: `VRLens` meshes, served to the player

**Files:**
- Modify: `ui/assets/vr_lens.js`, `server/routers/reels.py:78-89` (`PLAYER_SCRIPTS`), `ui/assets/reels.html:2705-2709`, `tests/test_reel_packs.py:986`
- Test: `web/tests/vr-lens.test.js`

**Interfaces:**
- Consumes: Task 4.
- Produces: `VRLens.buildSphere(THREE, {labels: Labels, windowAspect: number, radius: number}) -> {ahead: THREE.BufferGeometry, behind: THREE.BufferGeometry | null}`.
  - Neutral: `ahead` is today's `sphereGeometry(projection)` (moved verbatim from `webxr_vr.js:7944-7950`, 128/64 segments for 360, 64/64 for 180); `behind` is `null`.
  - Fisheye `sbs`/`tb`/`mono`: the same hemisphere, with UVs replaced by `directionToUv` of each final vertex position (after the inside-out `scale(-1, 1, 1)`).
  - Fisheye `360`: two full spheres. `ahead` has UVs from the ahead lens and a 4-component `color` attribute whose alpha is `seamWeight`. `behind` has UVs from the behind lens and no colour.
  - EAC: an inward `BoxGeometry` (16 segments per side) with vertices pushed onto the sphere, and UVs per face from `directionToUv`. Faces stay unshared, so no triangle crosses a face edge.
  - `windowAspect <= 0` with a lens: returns the neutral sphere.
  - Every lens UV is clamped to [0, 1] in the eye window, so a circle larger than its window (`circle` up to 1.2) never samples the other eye.
  - Materials, set by the caller (Tasks 6–7): `behind` uses `depthWrite: false`. `ahead`, when it has the colour attribute, uses `transparent: true`, `vertexColors: true`, `depthWrite: false` and keeps `depthTest`. The two coincident spheres never depend on depth ties, and the opaque scene still covers them.
- The player template gets placeholder `__VR_LENS_JS__` → `vr_lens.js`, loaded after `three.min.js` and before `webxr_vr.js`.

- [ ] **Step 1: Write the failing tests:**
  - `neutral sphere is today's`: for both projections, `buildSphere(...).ahead` has the same `position` and `uv` arrays as `new THREE.SphereGeometry(...)` with today's arguments, then `scale(-1, 1, 1)`. `behind` is `null`.
  - `fisheye uvs stay in the circle`: for `fisheye-sbs` labels, every UV is finite, and those at θ ≤ 90° lie within the circle radius + 0.001.
  - `b2b alpha`: `ahead.attributes.color.itemSize === 4`; alpha is 1 at the vertex nearest straight ahead and 0 nearest straight behind.
  - `eac covers six faces`: every UV is finite and inside [0, 1]; the 6 face centres map to the 6 cell centres of the 3×2 grid.
  - `unknown size stays neutral`: a lens with `windowAspect 0` returns the neutral sphere.
  - `uvs stay in the eye window`: fisheye `tb` with `circle: 1.2` gives every UV inside [0, 1].
  - Python: extend the order check in `tests/test_reel_packs.py:986` to `["vr_ui_canvas.js", "vr_shell_canvas.js", "vr_shell.js", "vr_lens.js", "webxr_vr.js"]`.
- [ ] **Step 2: Run** `cd web && node --test tests/vr-lens.test.js` and `PYTHON_DOTENV_DISABLED=1 pytest tests/test_reel_packs.py -k inline -v`; **expect FAIL.**
- [ ] **Step 3: Implement** `buildSphere`. Register the script in `PLAYER_SCRIPTS`. Add `<script>__VR_LENS_JS__</script>` to `reels.html` just before the `__WEBXR_VR_JS__` tag.
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit** `feat(player): VRLens builds fisheye, back-to-back and EAC spheres`.

### Task 6: Engine draws from labels

**Files:**
- Modify: `ui/assets/webxr_vr.js` (eye UVs `:7667-7696`; sphere `:7918-8004`; `intrinsicEyeAspect` `:8046+`; `__test` and the exports near `:13470`)
- Modify: every `web/tests/*.test.js` that runs `webxr_vr.js` in `vm`: load `vr_lens.js` right before it.
- Test: `web/tests/vr-geometry-engine.test.js` (the `loadEngine` pattern of `vr-screen-aspect.test.js`)

**Interfaces:**
- Consumes: `VRLens.labels`, `buildSphere`, `orientation`.
- Produces:
  - `WebXRVR.setSourceGeometry(geometry: object | null, eyeWindowAspect: number)`, the host call per post, beside `setSourceHalf`. `eyeWindowAspect` comes from the post's own frame (final-review fix I1).
  - Pure seams, because `vm` has no scene (`scene` is made only at XR setup, `webxr_vr.js:7163`):
    - `spherePlan(element) -> {key: string, labels: Labels, windowAspect: number}`: reads the current projection, layout and geometry state. `ensureSphereMeshes` builds from it and rebuilds when `key` changes.
    - `sphereQuaternion(yaw: number, labels: Labels) -> THREE.Quaternion`: `updateSpherePose` uses it.
  - `__test` exports `spherePlan`, `sphereQuaternion`, `stereoEyeUv`, and `resolveScreenAspect` (already pure over state).
- Behaviour:
  - `stereoEyeUv(layout, eyeOrder)` swaps `L` and `R` when `'rl'`; the eye-texture cache key includes the eye order.
  - Sphere key: `projection | JSON(lens) | windowAspect` (rounded to 4 decimals). It is rebuilt when the key changes; the check runs in the existing per-frame sphere update.
  - `windowAspect` comes from `intrinsicSize` of the playing element: `(w/2)/h` for sbs, `w/(h/2)` for tb, `w/h` for mono.
  - For a 360 lens, a mono child `sphereBehind` (renderOrder -6, opaque) shares the yaw. The mono sphere's material becomes `transparent` + `vertexColors` while `ahead` has a colour attribute, and is reset otherwise.
  - Pose: `sphereMesh.quaternion = yaw(headYaw) × VRLens.orientation(labels)`. The yaw angle is kept so a geometry change re-applies orientation without re-facing the head.
  - Flat only: `resolveScreenAspect` multiplies its result by `labels.pixelAspect`, for both the host hint (`sourceAspectHint`, which the host always sets from `item.aspect`) and the measured aspect.

- [ ] **Step 1: Write the failing tests:**
  - `neutral is unchanged`: after `setSourceProjection('equirect360')` with no geometry call, `spherePlan(el)` has neutral labels. `VRLens.buildSphere` of that plan has the same `position` and `uv` arrays as `new THREE.SphereGeometry(25, 128, 64, Math.PI / 2, Math.PI * 2)` scaled `(-1, 1, 1)`. `sphereQuaternion(0, labels)` is identity.
  - `eye swap`: after `setSourceGeometry({eye_order: 'rl'})`, `stereoEyeUv('sbs', 'rl')` gives `L: [0.5, 0], R: [0, 0]`, and `stereoEyeUv('tb', 'rl')` gives `L: [0, 0], R: [0, 0.5]`. `'lr'` gives today's values.
  - `tilt`: with `{tilt: {pitch: 10, roll: -5}}`, `sphereQuaternion(0, plan.labels)` equals `VRLens.orientation(THREE, plan.labels)`. With yaw 0.7 it equals `yaw(0.7) × orientation`.
  - `neutral after labelled` (Review Focus 1, 3): fisheye labels, then `setSourceGeometry(null)`, give a neutral plan and a different `key`.
  - `size unknown` (Review Focus 2): with fisheye labels, a fake element `{videoWidth: 0, videoHeight: 0}` gives `windowAspect 0` and neutral labels. `{videoWidth: 2048, videoHeight: 1024}` under layout `sbs` gives `windowAspect 1` and a new `key`.
  - `pixel aspect`: on flat mono with `{pixel_aspect: 1.333}`, `resolveScreenAspect({kind: 'video', element: {videoWidth: 1440, videoHeight: 1080}}, 'mono')` is within 0.01 of 16/9. The same holds after `setSourceAspect(4 / 3)` (the host path). Under `equirect360` the labels leave the aspect unchanged.
  - The scene wiring itself (`ensureSphereMeshes`, `updateSpherePose`, the `sphereBehind` child) is checked live in Task 8.
- [ ] **Step 2: Run** `cd web && node --test tests/vr-geometry-engine.test.js`; **expect FAIL.**
- [ ] **Step 3: Implement** in `webxr_vr.js`. Delete the local `sphereGeometry` body; keep the `__test.sphereGeometry` export, now delegating to `VRLens.buildSphere(...).ahead`.
- [ ] **Step 4: Run** `cd web && npm test`; **expect PASS** across all suites.
- [ ] **Step 5: Commit** `feat(player): the VR engine draws fisheye, EAC, eye order, tilt and pixel aspect from labels`.

### Task 7: Host passes labels; LOOK AROUND uses them

**Files:**
- Modify: `ui/assets/reels.html` (`applyEntryStereo` `:3159-3188`; `<reels-look-around>` `:3191-3380`, `lookMesh` and its caller)
- Test: `web/tests/reels-stereo.test.js`, `web/tests/reels-look-around.test.js`

**Interfaces:**
- Consumes: `WebXRVR.setSourceGeometry`, `VRLens.labels`, `buildSphere`, `orientation`; feed `item.geometry`.
- Produces:
  - `applyEntryStereo` calls `WebXRVR.setSourceGeometry(playback.projection ? null : (item && item.geometry) || null, eyeWindowAspect(item))`.
  - `lookMesh(projection, geometry, windowAspect)` returns a `THREE.Group` holding the `ahead` mesh, plus `behind` when present. Its quaternion is `orientation(labels)`; radius 10.
  - `windowAspect` follows `look.crop`: `(w/2)/h` for `sbs`, `w/(h/2)` for `tb`, else `w/h`, from the element's intrinsic size.

- [ ] **Step 1: Write the failing tests:**
  - `reels-stereo`: an item with `geometry: {eye_order: 'rl'}` makes the fake engine record `setSourceGeometry({eye_order: 'rl'})`. Under a SCREEN override it records `null` (Review Focus 4). An item without `geometry` records `null`.
  - `reels-look-around`: the harness uses a fake three.js, so add a fake `VRLens` that records its calls. Turning LOOK AROUND on for a 360 item with `{lens: {kind: 'eac'}}` calls `buildSphere` with those labels. With crop `sbs` on a 2048×1024 element it passes `windowAspect` 1. An item without `geometry` passes neutral labels.
- [ ] **Step 2: Run** `cd web && node --test tests/reels-stereo.test.js tests/reels-look-around.test.js`; **expect FAIL.**
- [ ] **Step 3: Implement.** Dispose the group's geometries and materials in `stopLookAround`.
- [ ] **Step 4: Run** `cd web && npm test` and `PYTHON_DOTENV_DISABLED=1 make test`; **expect PASS.**
- [ ] **Step 5: Commit** `feat(player): feed labels reach the VR engine and LOOK AROUND`.

### Task 8: Live check on SIT

No code. This proves the labels on real devices.

- [ ] **Step 1: Make synthetic samples** in the scratchpad, from `ffmpeg -f lavfi -i testsrc2=s=4096x2048:d=10` treated as equirect. Use no personal footage.
  - `fisheye-sbs.mp4`: two `v360=input=e:output=fisheye:h_fov=190:v_fov=190` circles, `hstack`, 4096×2048.
  - `b2b.mp4`: `v360=input=e:output=dfisheye:h_fov=190:v_fov=190`.
  - `eac.mp4`: `v360=input=e:output=eac`.
  - `pitch.mp4`: equirect turned with `pitch=10`. `roll.mp4`: turned with `roll=-5`. One axis each, so the inverse label is exact under `rpy`.
  - `swapped-sbs.mp4`: flat SBS 3840×1080 with the right eye first: "R" drawn in the first half, "L" in the second (`drawtext`).
  - `squeezed.mp4`: 1440×1080 with square pixels, holding a 16:9 testsrc squeezed to 4:3, so circles look like tall ovals.
- [ ] **Step 2: Deploy.** Confirm no SIT upload of the user's is in flight or staged. Then run `git push origin HEAD:dev` from `check/vr-both` (a fast-forward; `dev` is its ancestor) and wait for the SIT deploy job to go green.
- [ ] **Step 3: Upload.**
  - Upload each sample on SIT with the fisheye conversion off: fisheye-sbs as 180° SBS, swapped-sbs as flat SBS, squeezed as flat 2D, the others as 360° 2D.
  - Confirm each stored file kept its source size (ffprobe through the media URL).
  - EAC: if staging converted it anyway, record that; the fixture test is then step 1's evidence, and step 3 checks it live.
- [ ] **Step 4: Label.** PATCH each post's `geometry` from the signed-in browser session (`fetch` with the app's CSRF header): fisheye sbs; `{lens: {kind: 'fisheye', arrangement: '360'}}`; `{lens: {kind: 'eac'}}`; `{tilt: {pitch: -10}}`; `{tilt: {roll: 5}}`; `{eye_order: 'rl'}`; `{pixel_aspect: 1.333}`.
- [ ] **Step 5: Quest check via adb/CDP.** Screenshot each post in VR.
  - Grid lines straight, numbers upright, horizon level.
  - The swapped post's left-eye capture shows "L"; the squeezed post shows round circles on a 16:9 screen.
  - No visible seam on b2b.
  - Then PATCH `{"geometry": {}}` and confirm the raw frame returns.
- [ ] **Step 6: Desktop check.** LOOK AROUND on the same posts shows the same geometry. A neutral older post plays as before.
- [ ] **Step 7: Report** each check with its screenshot. Clean up: delete the test posts.

---

## Self-review notes

- **Spec coverage, step 1:**
  - Labels `eye_order`, `pixel_aspect`, `tilt`, `lens`: Tasks 1–2.
  - Fisheye single / dual / back-to-back with blend, and EAC: Tasks 3–5.
  - Swap, tilt, aspect: Task 6. LOOK AROUND shares the builder: Task 7.
  - Neutral for existing posts: Global Constraints plus the regression tests in Tasks 5–6.
- **Deferred by the spec to later steps:** detection filling labels, the source choice, MV-HEVC, the copies, and prefetch.
- **My calls, open to change:**
  - No owner UI for labels in step 1, only the edit endpoint. While the server still bakes, a Lens control would let owners double-apply geometry on existing posts. The controls come with step 3.
  - `fov` is limited to 180–230°. A narrower lens would leave a hemisphere's rim outside its circle.
  - Circles are centred as `fisheye._geometry` / `_pair_crops` place them; there is no free circle centre. Detection measures only the diameter (`frame_circle`), so a centre field would have nothing to fill it. The centres are fixed: when step 3's detection fills labels it must revisit off-centre lenses.
  - `pixel_aspect` is VR-only in step 1. The 2D player and the grid show a squeezed frame until step 2's square-pixel copies.
  - Lens defaults are filled server-side, so the player holds no copy of the `fisheye.py` numbers except `SEAM_BLEND` and `ROLL_TOP`.
