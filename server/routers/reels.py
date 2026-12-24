"""Reels router — output scan, filtering, H.264 proxy generation, time-synced comments,
and the full Reels/VR player page (replaces the Streamlit reels_view iframe)."""

import base64
import gzip
import hashlib
import json
import math
import os
import random
import re
import threading
import time
import unicodedata
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from server import media_store
from server.media_store import public_url
from server.security_headers import nonce_request_html
from server import media as SM
from server import kill_switch, metrics, quotas
from server.jobs import job_manager
from server.read_limit import HEAVY_READ
from server.settings import is_production
from server.social.auth import AuthContext, ensure_anonymous_cookie, get_optional_auth, has_anonymous_cookie, rate_limiter, request_identity, require_admin_csrf, require_auth_csrf, validate_origin
from server.social.safety import unavailable_media_paths_for_viewer
from server.social.database import get_db
from server.social.geo import (
    CITY_COORDS,
    haversine_km as _haversine_km,
    location_coords as _location_coords,
    location_key as _location_key,
)
from server.social.models import Comment, EngagementEvent, Post, PostLike, PostSave, PostSlide, ViewDedup
from server.social.recommendations import RecommendationCursorError, actor_identity, get_reel_page, rank_grid
from server.social.recommendations.types import ActorIdentity
from server.social.services import (
    COMMENTS_PAGE,
    comments_cursor,
    post_media_items,
    published_media_paths,
    IMAGE_POST_DWELL_MS,
    _image_entry,
    get_post_by_reference,
    metadata_for_paths,
    reel_records,
    reel_records_version,
    rerecord_media_files,
    scoped_media_paths,
    slide_media_paths,
    post_aspect,
    stereo_fields,
)

router = APIRouter(prefix="/api/reels", tags=["reels"])

OUTPUT_DIR = Path("output")
COMMENTS_FILE = OUTPUT_DIR / "reels_comments.json"
META_FILE = OUTPUT_DIR / "reels_meta.json"
ASSETS_DIR = Path(__file__).resolve().parent.parent.parent / "ui" / "assets"
# Canonical frontend icon artwork — single source for both the React app
# (imported as components) and this player template (injected below).
ICON_DIR = (
    Path(__file__).resolve().parent.parent.parent
    / "web" / "src" / "components" / "icons" / "svg"
)

# Vendored player scripts (three.js, the VR renderer, controller art: ~2.2 MB).
# The player template marks each with a placeholder <script>; the player
# routes point it at /player-assets/<file>?v=<hash> instead of inlining it,
# so browsers fetch them once and reuse them on every later player load. The
# path is outside /api/ on purpose: the zone's Cache Rule bypasses the edge for
# /api/, while Cloudflare caches .js elsewhere by default, so a first visit is
# answered by the nearest colo instead of the writer (docs/perf-probes/
# 2026-12-15-scale-plan.md). /api/reels/player-script/<file> stays for the QR
# scan's on-demand loads and for pages built before the move.
PLAYER_SCRIPTS = {
    "__QUEST_CONTROLLER_IMG_JS__": "quest_controller_img.js",
    "__REELS_FEED_STATE_JS__": "reels_feed_state.js",
    "__REELS_REWARDS_JS__": "reels_rewards.js",
    "__REELS_PACK_STATE_JS__": "reels_pack_state.js",
    "__REELS_PACK_CANVAS_JS__": "reels_pack_canvas.js",
    "__THREE_JS__": "three.min.js",
    "__VR_UI_CANVAS_JS__": "vr_ui_canvas.js",
    "__VR_SHELL_CANVAS_JS__": "vr_shell_canvas.js",
    "__VR_SHELL_JS__": "vr_shell.js",
    "__VR_QR_SCAN_JS__": "vr_qr_scan.js",
    "__VR_LENS_JS__": "vr_lens.js",
    "__WEBXR_VR_JS__": "webxr_vr.js",
}
# Loaded by /player-inline after the others have run: the controller photo
# (about 650 KB) is read only when the VR guide panel is drawn.
LAZY_PLAYER_SCRIPTS = {"quest_controller_img.js"}
# Not in the template at all: the in-VR QR scan fetches the jsQR decoder, and
# the worker that runs it, only when a scan starts on a browser without a
# BarcodeDetector that reads QR codes.
ON_DEMAND_PLAYER_SCRIPTS = {"jsqr.min.js", "vr_qr_worker.js"}
_player_script_hashes: dict = {}
PLAYER_ASSET_PREFIX = "/player-assets/"

# Tiny mtime-checked cache for icon snippets (14 one-KB files; re-read only
# when something on disk actually changed).
_icon_cache: dict = {"sigs": {}, "snippets": {}}
# The icons ship in the image, so in production they only change with a
# deploy: scanning the folder (about 0.9 ms) once every few seconds is enough.
_ICON_RECHECK_S = 5.0


def _icon_snippets() -> dict[str, str]:
    """Load {TOKEN_NAME: svg_markup} from the shared icons folder."""
    now = time.monotonic()
    if is_production() and now - _icon_cache.get("checked", float("-inf")) < _ICON_RECHECK_S:
        return _icon_cache["snippets"]
    try:
        files = sorted(ICON_DIR.glob("*.svg"))
    except OSError:
        return {}
    sigs = {}
    for f in files:
        try:
            sigs[f.name] = f.stat().st_mtime
        except OSError:
            continue
    if sigs != _icon_cache["sigs"]:
        snippets = {}
        for f in files:
            try:
                # Collapse to one line: tokens also land inside single-quoted
                # JS strings (e.g. VIEW_SVG), where raw newlines would be a
                # syntax error. SVG is whitespace-insensitive.
                one_line = " ".join(f.read_text(encoding="utf-8").split())
                snippets[f.stem.upper().replace("-", "_")] = one_line
            except OSError:
                continue
        _icon_cache.update(sigs=sigs, snippets=snippets)
    _icon_cache["checked"] = now
    return _icon_cache["snippets"]


def _player_script_url(name: str) -> str | None:
    """Versioned URL of a vendored player script, or None when it is missing.
    The content hash is recomputed only when the file's mtime changes."""
    path = ASSETS_DIR / name
    try:
        mtime = path.stat().st_mtime_ns
    except OSError:
        return None
    cached = _player_script_hashes.get(name)
    if not cached or cached[0] != mtime:
        cached = (mtime, hashlib.sha256(path.read_bytes()).hexdigest()[:12])
        _player_script_hashes[name] = cached
    return f"{PLAYER_ASSET_PREFIX}{name}?v={cached[1]}"


def _inject_icons(html: str) -> str:
    """Replace __ICON_<NAME>__ tokens with shared SVG artwork.

    Runs on the raw template before script extraction so tokens in both the
    markup and the inline player JS resolve from the one icons folder.
    Unknown tokens are left untouched (fail-soft, never break the player).
    """
    for name, svg in _icon_snippets().items():
        html = html.replace(f"__ICON_{name}__", svg)
    return html

# Tiny in-process TTL cache for the output scan (rglob over output/ is cheap
# enough to re-run, but not on every keystroke of a search box).
_scan_cache: dict = {"at": 0.0, "data": []}
_SCAN_TTL = 10.0
# One rescan at a time: a request arriving mid-rescan waits for it instead of
# reading the list from before (a new post's link would 404 meanwhile).
_scan_lock = threading.Lock()

RECENT_ACTIVITY_DEFAULT_DAYS = 7
RECENT_ACTIVITY_MAX_DAYS = 30
RECENT_ACTIVITY_HALF_LIFE_HOURS = 48.0
RECENT_ACTIVITY_POST_WEIGHT = 2.0
RECENT_ACTIVITY_VIEW_WEIGHT = 1.0
RECENT_ACTIVITY_COMMENT_WEIGHT = 3.0
RECENT_ACTIVITY_LIKE_WEIGHT = 3.0
RECENT_ACTIVITY_SAVE_WEIGHT = 4.0
RECENT_ACTIVITY_SHARE_WEIGHTS = {"share": 2.0, "share_sent": 5.0}

# Latest VR telemetry snapshot pushed by the in-headset WebXR render loop.
# CDP can't see the Quest tab during immersive VR, so the page POSTs here ~1Hz.
_diag: dict = {}


# ─── COMMENTS PERSISTENCE & SEED ENGINE ─────────────────────────────────

def _load_comments_raw() -> dict[str, list[dict]]:
    """Load all comments from output/reels_comments.json."""
    if not COMMENTS_FILE.exists():
        return {}
    try:
        data = json.loads(COMMENTS_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {}


def _save_comments_raw(data: dict[str, list[dict]]) -> None:
    """Save all comments to output/reels_comments.json."""
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    COMMENTS_FILE.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    _payload_cache.update(entries={})  # entries carry this file's data


def _generate_seed_comments(rel_path: str, filename: str) -> list[dict]:
    """Generate realistic seed comments covering:
    - Time-synced comments
    - Multiple concurrent comments at the exact same timestamp (e.g. t=3.0s)
    - Non-time-synced (general) comments
    """
    now_iso = datetime.now(timezone.utc).isoformat()
    return [
        {
            "id": f"seed_{uuid.uuid4().hex[:8]}",
            "video_path": rel_path,
            "timestamp": 1.2,
            "author_name": "Kira_VR",
            "author_avatar": "🦊",
            "avatar_color": "#FF3B1F",
            "text": "The 4K spatial outpaint is super crisp! 🌟",
            "likes": 14,
            "created_at": now_iso,
        },
        {
            "id": f"seed_{uuid.uuid4().hex[:8]}",
            "video_path": rel_path,
            "timestamp": 3.0,
            "author_name": "CyberSamurai",
            "author_avatar": "⚡",
            "avatar_color": "#00FF88",
            "text": "Look at the lighting transition here 🔥",
            "likes": 28,
            "created_at": now_iso,
        },
        {
            "id": f"seed_{uuid.uuid4().hex[:8]}",
            "video_path": rel_path,
            "timestamp": 3.0,
            "author_name": "NeonRider",
            "author_avatar": "🚀",
            "avatar_color": "#00E5FF",
            "text": "Whoa that depth curvature is crazy in VR",
            "likes": 19,
            "created_at": now_iso,
        },
        {
            "id": f"seed_{uuid.uuid4().hex[:8]}",
            "video_path": rel_path,
            "timestamp": 6.5,
            "author_name": "AuraVibe",
            "author_avatar": "🌌",
            "avatar_color": "#A855F7",
            "text": "Quest 3 90fps feels like IMAX 🥽",
            "likes": 32,
            "created_at": now_iso,
        },
        {
            "id": f"seed_{uuid.uuid4().hex[:8]}",
            "video_path": rel_path,
            "timestamp": None,
            "author_name": "PixelNomad",
            "author_avatar": "👾",
            "avatar_color": "#FF9900",
            "text": "Master render quality is next level. Loving this player.",
            "likes": 9,
            "created_at": now_iso,
        },
        {
            "id": f"seed_{uuid.uuid4().hex[:8]}",
            "video_path": rel_path,
            "timestamp": None,
            "author_name": "EchoDev",
            "author_avatar": "💎",
            "avatar_color": "#FF0055",
            "text": "Spatial video extending algorithm v2.0 tested & verified.",
            "likes": 41,
            "created_at": now_iso,
        },
    ]


def _get_comments_for_video(rel_path: str, filename: str = "") -> list[dict]:
    """Read-only legacy JSON comments for a path the batched reel_records
    lookup in _build_payload did not return.

    Deliberately no per-item database retry: the batch succeeded, so the path
    simply has no published post (a failed batch raises a 503 in
    _build_payload and never reaches this fallback).
    """
    key = rel_path.strip().replace(chr(92), "/")
    all_comments = _load_comments_raw()
    if key in all_comments and isinstance(all_comments[key], list):
        return all_comments[key]
    for legacy_path, rows in all_comments.items():
        if Path(legacy_path).name == Path(rel_path).name and isinstance(rows, list):
            return rows
    return []


# ─── REEL METADATA (fake tags / location / engagement for future recsys) ──

META_FILE = OUTPUT_DIR / "reels_meta.json"

TAG_POOL = [
    "sci-fi", "music-video", "cyberpunk", "gaming", "concert", "anime",
    "cityscape", "lyric-video", "sports", "comedy", "nature", "tech",
    "dance", "cinematic", "retro", "neon", "live", "remix", "chill", "viral",
]

# Filename keyword hints → tags, applied before random fill.
TAG_HINTS = [
    ("tron", ["sci-fi", "neon"]),
    ("cyberpunk", ["cyberpunk", "neon"]),
    ("travis", ["concert", "music-video"]),
    ("lyric", ["lyric-video", "music-video"]),
    ("music", ["music-video"]),
    ("concert", ["concert", "live"]),
    ("weeknd", ["music-video", "cinematic"]),
    ("madonna", ["music-video", "retro"]),
    ("carti", ["music-video", "viral"]),
    ("king von", ["music-video", "viral"]),
    ("durk", ["music-video"]),
    ("drone", ["tech", "cinematic"]),
    ("ukraine", ["tech"]),
    ("game", ["gaming"]),
    ("anime", ["anime"]),
    ("dance", ["dance", "viral"]),
    ("sport", ["sports"]),
    ("comedy", ["comedy"]),
    ("funny", ["comedy", "viral"]),
    ("nature", ["nature", "chill"]),
    ("city", ["cityscape", "neon"]),
    ("retro", ["retro"]),
    ("live", ["live"]),
    ("remix", ["remix", "music-video"]),
]

# Global city/country pool.
LOCATION_POOL = [
    {"city": "Austin", "country": "USA"},
    {"city": "Los Angeles", "country": "USA"},
    {"city": "New York", "country": "USA"},
    {"city": "Miami", "country": "USA"},
    {"city": "Chicago", "country": "USA"},
    {"city": "Seattle", "country": "USA"},
    {"city": "London", "country": "UK"},
    {"city": "Manchester", "country": "UK"},
    {"city": "Paris", "country": "France"},
    {"city": "Berlin", "country": "Germany"},
    {"city": "Tokyo", "country": "Japan"},
    {"city": "Osaka", "country": "Japan"},
    {"city": "Seoul", "country": "South Korea"},
    {"city": "Bangkok", "country": "Thailand"},
    {"city": "Singapore", "country": "Singapore"},
    {"city": "Mumbai", "country": "India"},
    {"city": "Sydney", "country": "Australia"},
    {"city": "Toronto", "country": "Canada"},
    {"city": "Mexico City", "country": "Mexico"},
    {"city": "São Paulo", "country": "Brazil"},
    {"city": "Lagos", "country": "Nigeria"},
    {"city": "Cairo", "country": "Egypt"},
    {"city": "Nairobi", "country": "Kenya"},
    {"city": "Auckland", "country": "New Zealand"},
]

_CITY_TO_COUNTRY = {loc["city"]: loc["country"] for loc in LOCATION_POOL}


def _tag_slug(value: str) -> str:
    """Return the stable URL/search key for a user-facing tag."""
    cleaned = str(value or "").casefold().lstrip("#")
    return re.sub(r"[^\w]+|_+", "-", cleaned, flags=re.UNICODE).strip("-")


def _search_key(value: str) -> str:
    """Collapse punctuation so queries like sci fi match sci-fi.

    NFKD splits accents off as combining marks, which are not alnum, so
    "sao paulo" matches "São Paulo" and "zurich" matches "Zürich".
    """
    folded = unicodedata.normalize("NFKD", str(value or "").casefold())
    return "".join(character for character in folded if character.isalnum())


def _safe_int(value) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


REEL_DATA_RETRY_AFTER_SECONDS = 5


def _reel_data_unavailable() -> HTTPException:
    """503 for a failed batched social-database lookup.

    The legacy JSON / ``_seed_meta`` fallbacks are only for paths the
    database *answered* has no published post (local, unpublished
    ``output/`` files). When the lookup itself fails we cannot tell a
    published post from a local file, so serving either fallback would show
    a real post with invented (or zeroed) likes/views, no ``post_id`` and
    no viewer state — and could hide an outage behind plausible data.
    """
    metrics.incr("reel_data_unavailable")
    return HTTPException(
        status_code=503,
        detail="Reel data is temporarily unavailable. Retry shortly.",
        headers={"Retry-After": str(REEL_DATA_RETRY_AFTER_SECONDS)},
    )


def _metadata_snapshot(raw: list[dict], db: Session | None = None) -> dict[str, dict]:
    """Build metadata from the social database with legacy fallback.

    Routes pass their request ``db`` (here and in every helper below that
    takes one) so a request never holds one pooled connection while waiting
    for a second.

    The legacy fallback covers only paths without a published post; a
    database failure raises a 503 instead (see _reel_data_unavailable).
    """
    persisted = _load_meta_raw()
    keys = [str(item.get("rel_path", "")).strip().replace(chr(92), "/") for item in raw]
    try:
        database_rows = metadata_for_paths(keys, db=db)
    except SQLAlchemyError as exc:
        raise _reel_data_unavailable() from exc
    snapshot: dict[str, dict] = {}
    for item in raw:
        key = str(item.get("rel_path", "")).strip().replace(chr(92), "/")
        entry = database_rows.get(key) or persisted.get(key)
        if not isinstance(entry, dict):
            seed = int(hashlib.md5(key.encode("utf-8")).hexdigest()[:8], 16)
            entry = _seed_meta(key, item.get("filename", ""), random.Random(seed))
        snapshot[key] = entry
    return snapshot


def _item_meta(item: dict, snapshot: dict[str, dict]) -> dict:
    key = str(item.get("rel_path", "")).strip().replace("\\", "/")
    return snapshot.get(key, {})


def _item_search_text(item: dict, meta: dict, include_tags: bool = True) -> str:
    location = meta.get("location") if isinstance(meta.get("location"), dict) else {}
    values = [
        item.get("filename", ""),
        item.get("folder", ""),
        meta.get("title", ""),
        meta.get("caption", ""),
        meta.get("author_name", ""),
        location.get("city", ""),
        location.get("country", ""),
        location.get("display_name", ""),
    ]
    if include_tags:
        values.extend(meta.get("tags", []))
    return " ".join(str(value) for value in values if value).casefold()


def _tag_catalog(
    raw: list[dict], db: Session | None = None
) -> tuple[dict[str, dict], list[tuple[str, str, list[str]]]]:
    """Aggregate tag stats, co-occurrence, and searchable reel context."""
    snapshot = _metadata_snapshot(raw, db)
    catalog: dict[str, dict] = {}
    contexts: list[tuple[str, str, list[str]]] = []

    for item in raw:
        meta = _item_meta(item, snapshot)
        tag_pairs = []
        seen = set()
        for raw_tag in meta.get("tags", []):
            slug = _tag_slug(raw_tag)
            if not slug or slug in seen:
                continue
            seen.add(slug)
            name = str(raw_tag).strip().lstrip("#").casefold() or slug
            tag_pairs.append((slug, name))

        if not tag_pairs:
            continue

        views = _safe_int(meta.get("views"))
        likes = _safe_int(meta.get("likes"))
        is_image = _is_image_item(item)
        slugs = [slug for slug, _ in tag_pairs]
        context_text = _item_search_text(item, meta, include_tags=False)
        contexts.append((context_text, _search_key(context_text), slugs))

        for slug, name in tag_pairs:
            row = catalog.setdefault(slug, {
                "name": name,
                "slug": slug,
                "reel_count": 0,
                "views": 0,
                "likes": 0,
                "image_count": 0,
                "video_count": 0,
                "related": {},
            })
            row["reel_count"] += 1
            row["views"] += views
            row["likes"] += likes
            row["image_count" if is_image else "video_count"] += 1
            for other in slugs:
                if other != slug:
                    row["related"][other] = row["related"].get(other, 0) + 1

    return catalog, contexts


def _related_tag_rows(slug: str, catalog: dict[str, dict], limit: int = 5) -> list[dict]:
    row = catalog.get(slug, {})
    related = row.get("related", {})
    ranked = sorted(
        related.items(),
        key=lambda pair: (
            -pair[1],
            -catalog.get(pair[0], {}).get("reel_count", 0),
            pair[0],
        ),
    )[:limit]
    return [
        {
            "name": catalog[other]["name"],
            "slug": other,
            "shared_reels": shared,
            "reel_count": catalog[other]["reel_count"],
        }
        for other, shared in ranked
        if other in catalog
    ]


# ─── LOCATION EXPLORE ───────────────────────────────────────────────────

def _location_with_coords(loc):
    """A reel location with lat/lon filled from the city table when the reel has none.

    Returns a copy, so the stored meta keeps what the creator gave; unknown
    cities come back unchanged.
    """
    if not isinstance(loc, dict):
        return loc
    coords = _location_coords(loc.get("city", ""), loc.get("country", ""), loc.get("lat"), loc.get("lon"))
    if coords is None:
        return loc
    return {**loc, "lat": coords[0], "lon": coords[1]}


def _split_location_key(value: str) -> tuple[str, str]:
    """Split a location slug back into (city, country) for key comparison."""
    text = str(value or "")
    if "--" in text:
        city_part, _, country_part = text.rpartition("--")
        return (city_part.replace("-", " "), country_part.replace("-", " "))
    return (text.replace("-", " "), "")


def _item_location_key(video: dict, metadata: dict) -> str:
    meta = _item_meta(video, metadata)
    location = meta.get("location") if isinstance(meta.get("location"), dict) else {}
    return _location_key(location.get("city", ""), location.get("country", ""))


def _location_catalog(raw: list[dict], db: Session | None = None) -> dict[str, dict]:
    """Aggregate reel stats per city+country place."""
    snapshot = _metadata_snapshot(raw, db)
    catalog: dict[str, dict] = {}
    for item in raw:
        meta = _item_meta(item, snapshot)
        location = meta.get("location") if isinstance(meta.get("location"), dict) else {}
        city = str(location.get("city") or "").strip()
        country = str(location.get("country") or "").strip()
        key = _location_key(city, country)
        if not key:
            continue
        row = catalog.setdefault(key, {
            "name": (city + (", " + country if country else "")),
            "slug": key,
            "city": city,
            "country": country,
            "reel_count": 0,
            "views": 0,
            "likes": 0,
            "image_count": 0,
            "video_count": 0,
            "lat": None,
            "lon": None,
            "_lat_sum": 0.0,
            "_lon_sum": 0.0,
            "_coord_count": 0,
        })
        row["reel_count"] += 1
        row["views"] += _safe_int(meta.get("views"))
        row["likes"] += _safe_int(meta.get("likes"))
        row["image_count" if _is_image_item(item) else "video_count"] += 1
        coords = _location_coords(city, country, location.get("lat"), location.get("lon"))
        if coords:
            row["_lat_sum"] += coords[0]
            row["_lon_sum"] += coords[1]
            row["_coord_count"] += 1
    for row in catalog.values():
        if row["_coord_count"]:
            row["lat"] = row["_lat_sum"] / row["_coord_count"]
            row["lon"] = row["_lon_sum"] / row["_coord_count"]
        del row["_lat_sum"]
        del row["_lon_sum"]
        del row["_coord_count"]
    return catalog


def _related_location_rows(slug: str, catalog: dict[str, dict], limit: int = 5) -> list[dict]:
    current = catalog.get(slug, {})
    current_country = (current.get("country") or "").casefold()
    current_coords = (current.get("lat"), current.get("lon")) if current.get("lat") is not None else None

    def distance_to(other: dict) -> float | None:
        if not current_coords or other.get("lat") is None:
            return None
        return _haversine_km(current_coords, (other["lat"], other["lon"]))

    ranked = sorted(
        (row for key, row in catalog.items() if key != slug),
        key=lambda row: (
            0 if (row.get("country") or "").casefold() == current_country and current_country else 1,
            distance_to(row) if distance_to(row) is not None else float("inf"),
            -row.get("reel_count", 0),
            row.get("slug", ""),
        ),
    )[:limit]
    results = []
    for row in ranked:
        entry = {
            "name": row["name"],
            "slug": row["slug"],
            "reel_count": row["reel_count"],
            "same_country": bool(current_country and (row.get("country") or "").casefold() == current_country),
        }
        dist = distance_to(row)
        if dist is not None:
            entry["distance_km"] = round(dist)
        results.append(entry)
    return results


def _rank_location_catalog(catalog: dict[str, dict], q: str = "", limit: int = 8) -> list[dict]:
    query = _search_key(q)
    rows = list(catalog.values())
    if query:
        rows = [row for row in rows if query in _search_key(row["name"])]
    rows.sort(key=lambda row: (-row["reel_count"], row["name"]))
    return [
        {key: row[key] for key in ("name", "slug", "city", "country", "reel_count", "views", "likes")}
        for row in rows[:max(1, min(int(limit), 20))]
    ]


def _bounded_activity_window(window_days: int | str | None) -> int:
    """Clamp public activity queries to a small, predictable time window."""
    try:
        requested = int(window_days or RECENT_ACTIVITY_DEFAULT_DAYS)
    except (TypeError, ValueError):
        requested = RECENT_ACTIVITY_DEFAULT_DAYS
    return max(1, min(requested, RECENT_ACTIVITY_MAX_DAYS))


def _as_utc_datetime(value) -> datetime | None:
    """Normalize database, ISO, and epoch timestamps for decay calculations."""
    if value is None:
        return None
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)
    if isinstance(value, (int, float)):
        try:
            return datetime.fromtimestamp(float(value), tz=timezone.utc)
        except (OverflowError, OSError, TypeError, ValueError):
            return None
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except (TypeError, ValueError):
            return None
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    return None


def _activity_decay(occurred_at, now: datetime | None = None) -> float:
    """Return a 48-hour half-life multiplier, capped at one for future clocks."""
    timestamp = _as_utc_datetime(occurred_at)
    current = _as_utc_datetime(now) or datetime.now(timezone.utc)
    if timestamp is None:
        return 0.0
    age_hours = max(0.0, (current - timestamp).total_seconds() / 3600.0)
    return math.pow(0.5, age_hours / RECENT_ACTIVITY_HALF_LIFE_HOURS)


def _recent_activity_by_path(
    db: Session,
    raw: list[dict],
    window_days: int | str | None = RECENT_ACTIVITY_DEFAULT_DAYS,
    now: datetime | None = None,
) -> dict[str, dict]:
    """Score recent positive activity per media path without exposing actors."""
    days = _bounded_activity_window(window_days)
    current = _as_utc_datetime(now) or datetime.now(timezone.utc)
    cutoff = current - timedelta(days=days)
    paths = [str(item.get("rel_path") or "").strip().replace("\\", "/") for item in raw]
    paths = [path for path in paths if path]
    result = {
        path: {"score": 0.0, "is_new": False, "active": False, "last_activity_at": None}
        for path in paths
    }
    if not paths:
        return result

    posts = (
        db.query(Post)
        .filter(
            Post.media_path.in_(paths),
            Post.status == "published",
            Post.deleted_at.is_(None),
        )
        .all()
    )
    posts_by_path = {post.media_path: post for post in posts}
    paths_by_post = {post.id: post.media_path for post in posts}

    def add(path: str | None, weight: float, occurred_at) -> None:
        if not path or path not in result:
            return
        timestamp = _as_utc_datetime(occurred_at)
        if timestamp is None or timestamp < cutoff:
            return
        contribution = float(weight) * _activity_decay(timestamp, current)
        if contribution <= 0.0:
            return
        entry = result[path]
        entry["score"] += contribution
        entry["active"] = True
        previous = entry["last_activity_at"]
        if previous is None or timestamp > previous:
            entry["last_activity_at"] = timestamp

    for item in raw:
        path = str(item.get("rel_path") or "").strip().replace("\\", "/")
        post = posts_by_path.get(path)
        published_at = _as_utc_datetime(post.created_at if post is not None else None)
        if published_at is None:
            published_at = _as_utc_datetime(item.get("mtime"))
        if published_at is not None and published_at >= cutoff:
            add(path, RECENT_ACTIVITY_POST_WEIGHT, published_at)
            result[path]["is_new"] = True

    post_ids = list(paths_by_post)
    if not post_ids:
        return result

    for row in db.query(ViewDedup).filter(
        ViewDedup.post_id.in_(post_ids), ViewDedup.created_at >= cutoff
    ).all():
        add(paths_by_post.get(row.post_id), RECENT_ACTIVITY_VIEW_WEIGHT, row.created_at)
    for row in db.query(PostLike).filter(
        PostLike.post_id.in_(post_ids), PostLike.created_at >= cutoff
    ).all():
        add(paths_by_post.get(row.post_id), RECENT_ACTIVITY_LIKE_WEIGHT, row.created_at)
    for row in db.query(Comment).filter(
        Comment.post_id.in_(post_ids),
        Comment.created_at >= cutoff,
        Comment.deleted_at.is_(None),
    ).all():
        add(paths_by_post.get(row.post_id), RECENT_ACTIVITY_COMMENT_WEIGHT, row.created_at)
    for row in db.query(PostSave).filter(
        PostSave.post_id.in_(post_ids), PostSave.created_at >= cutoff
    ).all():
        add(paths_by_post.get(row.post_id), RECENT_ACTIVITY_SAVE_WEIGHT, row.created_at)
    for row in db.query(EngagementEvent).filter(
        EngagementEvent.post_id.in_(post_ids),
        EngagementEvent.event_type.in_(tuple(RECENT_ACTIVITY_SHARE_WEIGHTS)),
        EngagementEvent.created_at >= cutoff,
    ).all():
        occurred_at = row.client_occurred_at or row.created_at
        weight = RECENT_ACTIVITY_SHARE_WEIGHTS.get(str(row.event_type or "").casefold())
        if weight is not None:
            add(paths_by_post.get(row.post_id), weight, occurred_at)
    return result


def _location_activity_rows(
    raw: list[dict],
    activity_by_path: dict[str, dict],
    metadata: dict[str, dict] | None = None,
    limit: int = 128,
    db: Session | None = None,
) -> list[dict]:
    """Aggregate activity into privacy-safe city centroids and normalized heat."""
    snapshot = metadata if metadata is not None else _metadata_snapshot(raw, db)
    catalog: dict[str, dict] = {}
    for item in raw:
        path = str(item.get("rel_path") or "").strip().replace("\\", "/")
        activity = activity_by_path.get(path) or {}
        score = max(0.0, float(activity.get("score") or 0.0))
        if score <= 0.0:
            continue
        meta = _item_meta(item, snapshot)
        location = meta.get("location") if isinstance(meta.get("location"), dict) else {}
        city = str(location.get("city") or "").strip()
        country = str(location.get("country") or "").strip()
        slug = _location_key(city, country)
        coords = _location_coords(city, country, location.get("lat"), location.get("lon"))
        if not slug or coords is None:
            continue
        row = catalog.setdefault(slug, {
            "slug": slug,
            "name": city + ((", " + country) if country else ""),
            "city": city,
            "country": country,
            "active_reel_count": 0,
            "new_reel_count": 0,
            "score": 0.0,
            "_lat_sum": 0.0,
            "_lon_sum": 0.0,
            "_coord_count": 0,
        })
        row["active_reel_count"] += 1
        row["new_reel_count"] += 1 if activity.get("is_new") else 0
        row["score"] += score
        row["_lat_sum"] += coords[0]
        row["_lon_sum"] += coords[1]
        row["_coord_count"] += 1

    rows = list(catalog.values())
    _normalize_row_heat(rows)
    for row in rows:
        count = max(1, row.pop("_coord_count"))
        row["lat"] = round(row.pop("_lat_sum") / count, 6)
        row["lon"] = round(row.pop("_lon_sum") / count, 6)
    rows.sort(key=lambda row: (-row["score"], row["name"]))
    return rows[:max(1, min(int(limit), 128))]


def _normalize_row_heat(rows: list[dict]) -> None:
    """In-place log1p/p95 heat normalization over one result set.

    Snap Map renormalizes heat per zoom window (what is on screen defines the
    'hot' ceiling); clustering re-runs this over the clustered rows so deep
    zooms always span the full ramp.
    """
    scores = sorted(row["score"] for row in rows if row["score"] > 0.0)
    p95 = scores[max(0, math.ceil(len(scores) * 0.95) - 1)] if scores else 0.0
    heat_denominator = math.log1p(p95) if p95 > 0.0 else 1.0
    for row in rows:
        row["score"] = round(row["score"], 6)
        row["heat"] = round(min(1.0, math.log1p(row["score"]) / heat_denominator), 6)


# ─── Z3 zoom-aware heat clustering (docs/earth-zoom-map-plan.md §8) ─────
GEOHASH_BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"
# K-anonymity floor for true sub-city cells (geohash length ≥ 6). City-level
# cells (≤ 5 chars, built from published city centroids) need no extra
# suppression: they are never finer than the shipped city unit.
MAP_MIN_CELL_REELS = max(1, int(os.environ.get("SX_MAP_MIN_CELL_REELS", "3")))


def _geohash_encode(lat: float, lon: float, precision: int) -> str:
    """Standard base-32 geohash (bit interleave: lon first, then lat)."""
    lat = max(-90.0, min(90.0, float(lat)))
    lon = max(-180.0, min(180.0, float(lon)))
    precision = max(1, min(12, int(precision)))
    lat_lo, lat_hi = -90.0, 90.0
    lon_lo, lon_hi = -180.0, 180.0
    bits = (16, 8, 4, 2, 1)
    bit = 0
    ch = 0
    even = True
    out: list[str] = []
    while len(out) < precision:
        if even:
            mid = (lon_lo + lon_hi) / 2
            if lon >= mid:
                ch |= bits[bit]
                lon_lo = mid
            else:
                lon_hi = mid
        else:
            mid = (lat_lo + lat_hi) / 2
            if lat >= mid:
                ch |= bits[bit]
                lat_lo = mid
            else:
                lat_hi = mid
        even = not even
        if bit < 4:
            bit += 1
        else:
            out.append(GEOHASH_BASE32[ch])
            bit = 0
            ch = 0
    return "".join(out)


def _geohash_cell_center(geohash: str) -> tuple[float, float]:
    """Decode a geohash back to its cell center (lat, lon).

    Cluster centroids are cell centers, never raw means — the privacy-safe
    quantization the plan requires (§8.2).
    """
    lat_lo, lat_hi = -90.0, 90.0
    lon_lo, lon_hi = -180.0, 180.0
    even = True
    for char in str(geohash):
        idx = GEOHASH_BASE32.find(char)
        if idx < 0:
            continue
        for mask in (16, 8, 4, 2, 1):
            if even:
                mid = (lon_lo + lon_hi) / 2
                if idx & mask:
                    lon_lo = mid
                else:
                    lon_hi = mid
            else:
                mid = (lat_lo + lat_hi) / 2
                if idx & mask:
                    lat_lo = mid
                else:
                    lat_hi = mid
            even = not even
    return ((lat_lo + lat_hi) / 2, (lon_lo + lon_hi) / 2)


def _cluster_precision(zoom: int) -> int:
    """Geohash precision per zoom band (continent → country → region → city)."""
    z = max(0, min(17, int(zoom)))
    if z <= 2:
        return 2
    if z <= 5:
        return 3
    if z <= 8:
        return 4
    return 5


def _parse_bbox(value) -> tuple[float, float, float, float] | None:
    """Parse 'west,south,east,north' — malformed input degrades to None.

    R4 dateline wrap: west > east is a valid *crossing* box meaning
    lon >= west OR lon <= east (emitted by earthVisibleBbox for Pacific
    views). Only south > north is malformed.
    """
    if not value:
        return None
    try:
        parts = [float(part) for part in str(value).split(",")]
    except (TypeError, ValueError):
        return None
    if len(parts) != 4:
        return None
    west, south, east, north = parts
    if not (-180.0 <= west <= 180.0 and -180.0 <= east <= 180.0):
        return None
    if not (-90.0 <= south <= 90.0 and -90.0 <= north <= 90.0):
        return None
    if south > north:
        return None
    return (west, south, east, north)


def _in_bbox(lat: float, lon: float, bbox) -> bool:
    if not bbox:
        return True
    west, south, east, north = bbox
    lon = float(lon)
    in_lon = (lon >= west or lon <= east) if west > east else (west <= lon <= east)
    return in_lon and south <= float(lat) <= north


def _cluster_activity_rows(
    rows: list[dict],
    precision: int,
    bbox=None,
    min_reels: int = MAP_MIN_CELL_REELS,
) -> list[dict]:
    """Aggregate city rows into geohash cells for one zoom band.

    Privacy contract (§8.2): cluster coordinates are geohash CELL CENTERS
    (quantized, never raw means); cells finer than city level (length ≥ 6)
    are suppressed below the k-anonymity floor; no media paths or actor
    fields are ever copied into the rows.
    """
    cells: dict[str, dict] = {}
    top_scores: dict[str, float] = {}
    for row in rows:
        lat = float(row.get("lat") or 0.0)
        lon = float(row.get("lon") or 0.0)
        if not _in_bbox(lat, lon, bbox):
            continue
        gh = _geohash_encode(lat, lon, precision)
        cell = cells.get(gh)
        if cell is None:
            cell = {
                "kind": "cluster",
                "geohash": gh,
                "name": str(row.get("name") or ""),
                "primary_slug": str(row.get("slug") or ""),
                "location_count": 0,
                "active_reel_count": 0,
                "new_reel_count": 0,
                "score": 0.0,
                "sample_names": [],
            }
            cells[gh] = cell
        cell["location_count"] += 1
        cell["active_reel_count"] += int(row.get("active_reel_count") or 0)
        cell["new_reel_count"] += int(row.get("new_reel_count") or 0)
        cell["score"] += float(row.get("score") or 0.0)
        if str(row.get("name") or "") and len(cell["sample_names"]) < 3:
            cell["sample_names"].append(str(row.get("name")))
        # The label name follows the hottest member city.
        member_score = float(row.get("score") or 0.0)
        if member_score >= top_scores.get(gh, 0.0):
            top_scores[gh] = member_score
            cell["name"] = str(row.get("name") or cell["name"])
            cell["primary_slug"] = str(row.get("slug") or cell["primary_slug"])

    out: list[dict] = []
    floor = max(1, int(min_reels))
    for cell in cells.values():
        if len(cell["geohash"]) >= 6 and int(cell["active_reel_count"]) < floor:
            continue  # sub-city cell below the k-anonymity floor
        clat, clon = _geohash_cell_center(cell["geohash"])
        cell["lat"] = round(clat, 6)
        cell["lon"] = round(clon, 6)
        # Slug alias: every downstream consumer (hover preview, feed select,
        # label repaint keys) addresses rows by slug. Clusters expose the
        # hottest member city's slug so previews/feeds resolve to real
        # content; multi-city clusters still drill down on tap via
        # kind/location_count and never select.
        cell["slug"] = cell["primary_slug"]
        out.append(cell)
    _normalize_row_heat(out)
    out.sort(key=lambda row: (-row["score"], row["name"]))
    return out


def _rank_tag_catalog(
    catalog: dict[str, dict],
    contexts: list[tuple[str, str, list[str]]],
    query: str,
    limit: int,
) -> list[dict]:
    """Rank direct tag matches plus tags attached to matching reel names.

    This deliberately exposes simple, inspectable signals. It is the baseline
    that a later recommendation model can replace without changing the UI/API
    contract.
    """
    query_text = str(query or "").strip().casefold().lstrip("#")
    query_key = _search_key(query_text)
    scores: dict[str, int] = {}
    reasons: dict[str, str] = {}

    if query_key:
        for slug, row in catalog.items():
            tag_key = _search_key(row["name"])
            if query_key == tag_key:
                scores[slug] = 1000
                reasons[slug] = "EXACT TAG"
            elif tag_key.startswith(query_key):
                scores[slug] = 760
                reasons[slug] = "TAG PREFIX"
            elif query_key in tag_key:
                scores[slug] = 560
                reasons[slug] = "TAG MATCH"

        if len(query_key) >= 2:
            # Existing filename hints double as transparent name-to-tag aliases.
            for keyword, hinted_tags in TAG_HINTS:
                keyword_key = _search_key(keyword)
                if query_key in keyword_key or keyword_key in query_key:
                    for hinted in hinted_tags:
                        slug = _tag_slug(hinted)
                        if slug in catalog:
                            scores[slug] = max(scores.get(slug, 0), 680)
                            reasons.setdefault(slug, "RELATED NAME")

            # A query that matches a reel title, filename, creator, or place
            # lends relevance to every tag attached to that reel.
            for context_text, context_key, slugs in contexts:
                if query_text in context_text or query_key in context_key:
                    for slug in slugs:
                        scores[slug] = scores.get(slug, 0) + 120
                        reasons.setdefault(slug, "RELATED CONTENT")
    else:
        for slug, row in catalog.items():
            scores[slug] = row["reel_count"] * 20 + min(row["views"] // 1000, 200)
            reasons[slug] = "POPULAR"

    ranked_slugs = sorted(
        (slug for slug, score in scores.items() if score > 0),
        key=lambda slug: (
            -scores[slug],
            -catalog[slug]["reel_count"],
            -catalog[slug]["views"],
            slug,
        ),
    )[:limit]

    results = []
    for slug in ranked_slugs:
        row = catalog[slug]
        results.append({
            **{key: value for key, value in row.items() if key != "related"},
            "score": scores[slug],
            "reason": reasons[slug],
            "related_tags": _related_tag_rows(slug, catalog, limit=3),
        })
    return results


def _load_meta_raw() -> dict[str, dict]:
    """Load all reel metadata from output/reels_meta.json."""
    if not META_FILE.exists():
        return {}
    try:
        data = json.loads(META_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {}


def _save_meta_raw(data: dict[str, dict]) -> None:
    """Save all reel metadata to output/reels_meta.json."""
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    META_FILE.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    _payload_cache.update(entries={})  # entries carry this file's data


def _seed_meta(rel_path: str, filename: str, rng: random.Random) -> dict:
    """Generate fake metadata: 2–4 tags (filename hints + random fill),
    one global city/country location, and plausible engagement numbers."""
    lowered = (filename or "").lower()
    tags: list[str] = []
    for keyword, hinted in TAG_HINTS:
        if keyword in lowered:
            for t in hinted:
                if t not in tags:
                    tags.append(t)
        if len(tags) >= 4:
            break
    pool = [t for t in TAG_POOL if t not in tags]
    rng.shuffle(pool)
    while len(tags) < 2 and pool:
        tags.append(pool.pop())
    while len(tags) < 4 and pool and rng.random() < 0.6:
        tags.append(pool.pop())
    likes = rng.randint(50, 5000)
    views = likes * rng.randint(8, 25)
    loc = rng.choice(LOCATION_POOL)
    return {
        "tags": tags[:4],
        "location": {"city": loc["city"], "country": loc["country"]},
        "likes": likes,
        "views": views,
        "liked_by_me": False,
    }


def _get_meta_for_video(rel_path: str, filename: str = "") -> dict:
    """Read-only legacy JSON metadata for a path the batched reel_records
    lookup in _build_payload did not return (no per-item database retry;
    see _get_comments_for_video). Seeded metadata is for local, unpublished
    files only: callers must not reach this after a failed lookup."""
    key = rel_path.strip().replace(chr(92), "/")
    all_meta = _load_meta_raw()
    if key in all_meta and isinstance(all_meta[key], dict):
        entry = dict(all_meta[key])
        entry.setdefault("tags", [])
        entry.setdefault("title", "")
        entry.setdefault("caption", "")
        entry.setdefault("author_name", "")
        entry.setdefault("source", "")
        entry.setdefault("created_at", "")
        loc = entry.get("location")
        if not isinstance(loc, dict):
            loc = {}
            entry["location"] = loc
        loc.setdefault("city", "")
        if not loc.get("country"):
            loc["country"] = _CITY_TO_COUNTRY.get(loc.get("city", ""), "")
        loc.pop("county", None)
        loc.setdefault("display_name", "")
        loc.setdefault("lat", None)
        loc.setdefault("lon", None)
        loc.setdefault("osm_id", None)
        entry.setdefault("likes", 0)
        entry.setdefault("views", 0)
        entry["liked_by_me"] = False
        return entry
    seed = int(hashlib.md5(key.encode("utf-8")).hexdigest()[:8], 16)
    return _seed_meta(key, filename, random.Random(seed))


def upsert_upload_meta(rel_path: str, meta: dict) -> dict:
    """Persist real user-supplied metadata for an uploaded reel.

    Unlike the fake seeding in _get_meta_for_video, this writes the user's
    title/caption/tags/location verbatim (plus zeroed engagement counters)
    so the new item never gets random likes/views/tags. Invalidates the
    output scan cache so the item appears in feeds immediately.
    """
    key = rel_path.strip().replace("\\", "/")
    all_meta = _load_meta_raw()
    entry = {
        "title": str(meta.get("title", ""))[:100],
        "caption": str(meta.get("caption", ""))[:2200],
        "tags": list(meta.get("tags", []))[:5],
        "location": {
            "city": str((meta.get("location") or {}).get("city", ""))[:120],
            "country": str((meta.get("location") or {}).get("country", ""))[:120],
            "display_name": str((meta.get("location") or {}).get("display_name", ""))[:300],
            "lat": (meta.get("location") or {}).get("lat"),
            "lon": (meta.get("location") or {}).get("lon"),
            "osm_id": (meta.get("location") or {}).get("osm_id"),
        },
        "author_name": str(meta.get("author_name", "local_user"))[:60] or "local_user",
        "source": str(meta.get("source", "upload"))[:20],
        "created_at": datetime.now(timezone.utc).isoformat(),
        "likes": 0,
        "views": 0,
        "liked_by_me": False,
    }
    all_meta[key] = entry
    _save_meta_raw(all_meta)
    invalidate_scan_cache()
    return entry


def invalidate_scan_cache() -> None:
    """Force the next reels query to re-scan output/ from disk."""
    _scan_cache["at"] = 0.0


def _admin_refresh(refresh: bool, viewer: AuthContext | None) -> bool:
    """`?refresh=true` re-scans only for an admin. Anyone else is ignored
    silently, as /api/health does: a re-scan reads every post and slide."""
    return bool(refresh) and isinstance(viewer, AuthContext) and viewer.user.role == "admin"


def _hidden_paths(
    db: Session,
    viewer: AuthContext | None,
    *,
    post: str | None = None,
    author: str | None = None,
) -> set[str]:
    """Paths this viewer may not list. A direct link reveals its one private
    post; a creator's own author scope reveals all of their private posts."""
    viewer_id = viewer.user.id if isinstance(viewer, AuthContext) else None
    own_scope = bool(viewer_id and author and str(author).strip().casefold() == viewer.user.username_norm)
    return unavailable_media_paths_for_viewer(
        viewer_id, db=db, reveal_post_id=post, reveal_owner_id=viewer_id if own_scope else None,
    )


# ─── Pydantic Models for Comments API ────────────────────────────────────

class CommentCreate(BaseModel):
    video_path: str
    timestamp: float | None = None
    text: str
    # Retained only for wire compatibility. Identity comes from the session.
    author_name: str | None = None
    author_avatar: str | None = None
    avatar_color: str | None = None


# ─── SCAN & FILTER ───────────────────────────────────────────────────────

def _scan_cached(db: Session | None = None) -> list[dict]:
    """Every post's media (cached for _SCAN_TTL) minus the extra slides of posts.

    Posts come from their media records (post_media_items), so a post plays
    whether or not its files are on this disk. Production lists nothing
    else: loose folders under output/ (pipeline tests, captures) are never
    discoverable there, which closes the feed, tags, locations, packs and
    recommendations at once. Dev also scans output/ for those loose files.

    A failed post or slide lookup raises a 503 (see _reel_data_unavailable)
    and leaves the cache stale, so the next request retries the lookup.
    """
    with _scan_lock:
        return _scan_locked(db)


def _scan_locked(db: Session | None) -> list[dict]:
    now = time.monotonic()
    if now - _scan_cache["at"] > _SCAN_TTL or not _scan_cache["data"]:
        # Stamped before the scan, so an invalidation landing mid-scan wins.
        _scan_cache["at"] = now
        # Extra images of a multi-image post play inside that post, so they
        # never surface as tiles of their own.
        try:
            slides = slide_media_paths(db)
            items = post_media_items(db)
        except SQLAlchemyError as exc:
            # Never cache or serve a scan without the slide filter: a slide
            # is not any post's media_path, so _build_payload would seed it
            # with fabricated metadata until the cache expired.
            invalidate_scan_cache()
            raise _reel_data_unavailable() from exc
        if not is_production():
            listed = {item["rel_path"] for item in items}
            items += [item for item in SM.scan_output_media(str(OUTPUT_DIR)) if item["rel_path"] not in listed]
            items.sort(key=lambda item: item["mtime"], reverse=True)
        _scan_cache["data"] = [item for item in items if item["rel_path"] not in slides]
    return _scan_cache["data"]


def _is_image_item(item: dict) -> bool:
    if item.get("media_type") == "image":
        return True
    return Path(item.get("filename", "")).suffix.lstrip(".").lower() in SM.IMAGE_EXTS


def _engagement_score(sort: str, meta: dict) -> int:
    views = _safe_int(meta.get("views"))
    likes = _safe_int(meta.get("likes"))
    if sort == "views":
        return views
    if sort == "likes":
        return likes
    return views + likes * 20


def _apply_filters(raw: list[dict], folder: str | None, search: str,
                   sort: str, media: str | None = None,
                   tag: str | None = None, location: str | None = None,
                   recent_activity: dict[str, dict] | None = None,
                   db: Session | None = None) -> list[dict]:
    videos = list(raw)
    metadata = None
    if media in ("video", "videos"):
        videos = [v for v in videos if not _is_image_item(v)]
    elif media in ("image", "images"):
        videos = [v for v in videos if _is_image_item(v)]
    elif media == "stereo":
        videos = _stereo_items(videos, db)
    if folder and folder != "ALL FOLDERS":
        videos = [v for v in videos if v["folder"] == folder]
    if tag and _tag_slug(tag):
        wanted = _tag_slug(tag)
        metadata = _metadata_snapshot(videos, db)
        videos = [
            video
            for video in videos
            if wanted in {
                _tag_slug(item_tag)
                for item_tag in _item_meta(video, metadata).get("tags", [])
            }
        ]
    if location and _location_key(*_split_location_key(location)):
        wanted_loc = _location_key(*_split_location_key(location))
        metadata = metadata or _metadata_snapshot(videos, db)
        videos = [video for video in videos if _item_location_key(video, metadata) == wanted_loc]
    if search.strip():
        query_text = search.strip().casefold().lstrip("#")
        query_key = _search_key(query_text)
        metadata = metadata or _metadata_snapshot(videos, db)
        videos = [
            video
            for video in videos
            if query_text in _item_search_text(video, _item_meta(video, metadata))
            or (query_key and query_key in _search_key(_item_search_text(video, _item_meta(video, metadata))))
        ]
    if sort == "oldest":
        videos.sort(key=lambda x: x["mtime"])
    elif sort == "alphabetical":
        videos.sort(key=lambda x: x["filename"].lower())
    elif sort == "shuffle":
        r = random.Random(int(time.time()) // 60)
        r.shuffle(videos)
    elif sort == "recent_trending":
        activity = recent_activity or {}

        def _recent_score(item: dict) -> tuple[float, float]:
            row = activity.get(item.get("rel_path", "")) or {}
            return (
                float(row.get("score") or 0.0),
                float(item.get("mtime") or 0.0),
            )

        videos.sort(key=_recent_score, reverse=True)
    elif sort in ("views", "likes", "trending"):
        metadata = metadata or _metadata_snapshot(videos, db)

        def _engagement(item: dict) -> tuple[int, float]:
            return _engagement_score(sort, _item_meta(item, metadata)), float(item.get("mtime", 0))

        videos.sort(key=_engagement, reverse=True)
    else:
        videos.sort(key=lambda x: x["mtime"], reverse=True)
    return videos


def _codec_key(codec: str | None) -> str:
    return (codec or "hevc").lower()


def _sibling_media_url(play_path: str, sibling: Path, output_root: Path, files: dict | None = None) -> str | None:
    """Reference a cached sibling file (<stem>-explore.mp4 / -poster.jpg) as
    a /media/ URL if present and fresh, else None. With the post's media
    record (*files*) presence is read from it instead of the disk."""
    if files is not None:
        try:
            if SM.has_media_file(sibling, files):
                return public_url(sibling.resolve().relative_to(output_root).as_posix())
        except (OSError, ValueError):
            pass
        return None
    try:
        if sibling.exists() and sibling.stat().st_size > 0:
            try:
                fresh = sibling.stat().st_mtime >= Path(play_path).stat().st_mtime
            except OSError:
                fresh = True
            if fresh:
                prel = sibling.resolve().relative_to(output_root).as_posix()
                return public_url(prel)
    except (OSError, ValueError):
        pass
    return None


# Anonymous payload entries by (rel_path, codec mode), each with the scanned
# item it was built from. They live as long as the reel records they were
# built from (see reel_records_version) and that item.
_payload_cache: dict = {"records": None, "entries": {}}
_PAYLOAD_VIEWER_FIELDS = ("creator", "viewer_state", "liked_by_me", "saved_by_me", "comments")


def _build_payload(
    videos: list[dict],
    codec: str | None,
    tunnel: str = "",
    viewer_id: str | None = None,
    db: Session | None = None,
) -> list[dict]:
    """_build_payload_entries, building each entry once per reel record version.

    Only a post's viewer fields differ between viewers, so a signed-in viewer
    gets the anonymous entry with those fields from their own record.
    """
    if tunnel.strip():
        return _build_payload_entries(videos, codec, tunnel=tunnel, viewer_id=viewer_id, db=db)
    records = reel_records_version()
    if _payload_cache["records"] is not records:
        _payload_cache.update(records=records, entries={})
    entries = _payload_cache["entries"]
    mode = _codec_key(codec)
    missing = [item for item in videos if entries.get((item["rel_path"], mode), (None,))[0] is not item]
    if missing:
        built = {entry["path"]: entry for entry in _build_payload_entries(missing, codec, db=db)}
        for item in missing:
            entries[(item["rel_path"], mode)] = (item, built.get(item["rel_path"]))
    shared = {item["rel_path"]: entries[(item["rel_path"], mode)][1] for item in videos}
    if viewer_id is None:
        return [dict(shared[item["rel_path"]]) for item in videos if shared[item["rel_path"]] is not None]

    try:
        own_rows = reel_records([item["rel_path"] for item in videos], viewer_id=viewer_id, db=db)
    except SQLAlchemyError as exc:
        raise _reel_data_unavailable() from exc
    # A post this viewer has no record of (its owner is blocked) is built as before.
    unshared = [
        item for item in videos
        if item["rel_path"] not in own_rows and (shared[item["rel_path"]] or {}).get("post_id")
    ]
    own = {
        entry["path"]: entry
        for entry in (_build_payload_entries(unshared, codec, viewer_id=viewer_id, db=db) if unshared else [])
    }
    unshared_paths = {item["rel_path"] for item in unshared}
    payload = []
    for item in videos:
        path = item["rel_path"]
        entry = own.get(path) if path in unshared_paths else shared[path]
        if entry is None:
            continue
        row = own_rows.get(path)
        payload.append({**entry, **{field: row[field] for field in _PAYLOAD_VIEWER_FIELDS}} if row else dict(entry))
    return payload


def _player_payload(videos: list[dict], codec: str | None, **kwargs) -> list[dict]:
    """Entries for the player: the first page of comments, their number, and the cursor for the rest."""
    payload = _build_payload(videos, codec, **kwargs)
    for entry in payload:
        comments = entry.get("comments") or []
        entry["comments_count"] = len(comments)
        entry["comments_next_cursor"] = None
        if len(comments) > COMMENTS_PAGE:
            entry["comments"] = comments[:COMMENTS_PAGE]
            entry["comments_next_cursor"] = comments_cursor(entry["comments"][-1])
    return payload


def _master_mbps(src_path: str, files: dict | None, duration_ms: int | None) -> float | None:
    """The master's average bitrate in Mbit/s, from the post's media record; None when unknown."""
    size = ((files or {}).get(media_store.rel_path(src_path)) or {}).get("bytes")
    if not size or not duration_ms:
        return None
    return round(size * 8 / (duration_ms / 1000) / 1e6, 3)


def _build_payload_entries(
    videos: list[dict],
    codec: str | None,
    tunnel: str = "",
    viewer_id: str | None = None,
    db: Session | None = None,
) -> list[dict]:
    """Map scanned media to the reels player payload (relative /media/ URLs),
    including embedded time-synced and general comments.

    Video items keep the codec-aware proxy logic; image items (single image
    tiles) serve the original file directly with a lightweight poster thumb.
    """
    mode = _codec_key(codec)
    output_root = OUTPUT_DIR.resolve()
    payload = []
    paths = [item["rel_path"] for item in videos]
    try:
        social_rows = reel_records(paths, viewer_id=viewer_id, db=db)
    except SQLAlchemyError as exc:
        # Never fall through to the per-item legacy/seed fallbacks on a
        # failed lookup: published posts would get fabricated engagement.
        raise _reel_data_unavailable() from exc
    for item in videos:
        src_path = item["path"]
        social_row = social_rows.get(item["rel_path"])
        # The post's recorded files answer every presence/codec question
        # below; loose files and unrecorded posts still read the disk.
        files = (social_row or {}).get("media_files")
        comments = (
            social_row.get("comments", [])
            if social_row is not None
            else _get_comments_for_video(item["rel_path"], item["filename"])
        )
        meta = social_row or _get_meta_for_video(item["rel_path"], item["filename"])
        loc = _location_with_coords(meta.get("location", {"city": "", "country": ""}))
        base = {
            "post_id": meta.get("post_id"),
            "tags": meta.get("tags", []),
            "title": meta.get("title", ""),
            "caption": meta.get("caption", ""),
            "author_name": meta.get("author_name", ""),
            "author_avatar": meta.get("author_avatar", "👤"),
            "author_avatar_url": meta.get("author_avatar_url"),
            "creator": meta.get("creator"),
            "viewer_state": meta.get("viewer_state", {
                "liked": False,
                "saved": False,
                "following_creator": False,
                "can_edit": False,
            }),
            "source": meta.get("source", ""),
            "created_at": meta.get("created_at", ""),
            "location": loc,
            "likes": meta.get("likes", 0),
            "views": meta.get("views", 0),
            "saves": meta.get("saves", 0),
            # Probed media facts (null when unknown); the details column only
            # renders the chips it has real values for.
            "duration_ms": meta.get("duration_ms"),
            "width": meta.get("width"),
            "height": meta.get("height"),
            "liked_by_me": bool(meta.get("liked_by_me", False)),
            "saved_by_me": bool(meta.get("saved_by_me", False)),
            "filename": item["filename"],
            "folder": item["folder"],
            "size": item["size_human"],
            "path": item["rel_path"],
            "tunnel_url": tunnel.strip(),
            "comments": comments,
        }
        # Stereo layout: the post's stored value; loose files without a post
        # fall back to the legacy folder rule (spatialize output is SBS).
        layout = (
            social_row.get("stereo_layout")
            if social_row is not None
            else SM.legacy_stereo_layout(item["rel_path"], meta.get("width"), meta.get("height"), root=str(OUTPUT_DIR))
        ) or "mono"
        stereo = stereo_fields(item["rel_path"], layout, files)
        # Auto captions (<stem>.vtt) of a video's original; the 2D rendition and stereo file share its audio.
        base["captions_url"] = None if _is_image_item(item) else _sibling_media_url(
            src_path, SM.captions_path(src_path), output_root, files)
        # 2k rendition (<stem>-2k.mp4): the player picks it over the master on links measured under 35 Mbps (in 2D only where HEVC decodes).
        base["vr2k_url"] = None if _is_image_item(item) else _sibling_media_url(
            src_path, SM.vr2k_path(src_path), output_root, files)
        base["stereo_layout"] = stereo["stereo_layout"]
        base["stereo_half"] = social_row.get("stereo_half") if social_row is not None else None
        base["geometry"] = social_row.get("geometry") if social_row is not None else None
        base["aspect"] = post_aspect(
            meta.get("width"), meta.get("height"), stereo["stereo_layout"],
            social_row.get("projection") if social_row is not None else None, base["stereo_half"],
        )
        base["stereo_url"] = stereo["stereo_url"]
        base["stereo_crop"] = stereo["stereo_crop"]
        # What a headset weighs before playing the master over the headset
        # copy: whether it decodes it, and whether the link carries it.
        base["master_codec"] = None if _is_image_item(item) else SM.video_codec(src_path, files)
        base["master_mbps"] = None if _is_image_item(item) else _master_mbps(src_path, files, meta.get("duration_ms"))
        base["depth_url"] = stereo["depth_url"]
        base["projection"] = (social_row.get("projection") if social_row is not None else None) or "flat"
        is_stereo = stereo["stereo_layout"] != "mono"


        if _is_image_item(item):
            # Single image tile: no codec/proxy/transcode needed.
            try:
                rel = Path(src_path).resolve().relative_to(output_root).as_posix()
            except (OSError, ValueError):
                continue
            # 2D shows the left-eye rendition of a stereo still; stereo_url is
            # the full still. The tile is the WebP tile when one exists.
            cover = _image_entry(rel, meta.get("width"), meta.get("height"), layout if is_stereo else "mono", files)
            url, poster_url = cover["url"], cover["poster_url"]
            # Every image of the post in order (a loose file is a 1-image post).
            images = (social_row or {}).get("images") or [cover]
            payload.append({
                **base,
                "media_type": "image",
                "url": url,
                "preview_url": poster_url,
                "poster_url": poster_url,
                "images": images,
                "dwell_ms": (social_row or {}).get("dwell_ms") or IMAGE_POST_DWELL_MS,
                "codec": "IMG",
                "is_proxy": False,
                "stream_tag": "IMAGE 3D" if is_stereo else "IMAGE",
            })
            continue

        if is_stereo and not stereo["stereo_crop"]:
            # 2D plays the H.264 left-eye rendition; grid assets derive from it.
            mono_path = str(SM.mono_sibling_path(src_path))
            preview_url = _sibling_media_url(mono_path, SM.explore_preview_path(mono_path), output_root, files)
            poster_url = _sibling_media_url(mono_path, SM.explore_poster_path(mono_path), output_root, files)
            payload.append({
                **base,
                "media_type": "video",
                "url": stereo["url"],
                "preview_url": preview_url,
                "poster_url": poster_url,
                "codec": "H264",
                "is_proxy": True,
                "stream_tag": f"H.264 2D · 3D {layout.upper()}",
            })
            continue

        codec_name = SM.video_codec(src_path, files)
        play_path = src_path
        is_proxy = False
        # The media worker's 2D copy (H.264, about 1080p): 2D plays it.
        flat_copy = SM.mono_sibling_path(src_path)
        has_flat_copy = SM.has_media_file(flat_copy, files)

        if mode in ("h264", "all"):
            if codec_name not in {"h264", "avc1"} and has_flat_copy:
                play_path = str(flat_copy)
                is_proxy = True

        rel = Path(play_path).resolve().relative_to(output_root).as_posix()
        # The 2D copy is H.264 by construction (server/media_copies.py).
        play_codec = "h264" if play_path == str(flat_copy) else SM.video_codec(play_path, files)

        # Lightweight Explore-grid assets: reference the cached
        # <stem>-explore.mp4 / <stem>-poster.jpg if present and fresh, else
        # None (the grid generates them via POST /explore-preview).
        # A mono post's grid clip sits beside its original, even when the
        # 2D copy plays (server/media_copies.copy_paths).
        grid_of = src_path if play_path == str(flat_copy) else play_path
        preview_url = _sibling_media_url(grid_of, SM.explore_preview_path(grid_of), output_root, files)
        poster_url = _sibling_media_url(grid_of, SM.explore_poster_path(grid_of), output_root, files)

        payload.append({
            **base,
            "media_type": "video",
            "url": public_url(rel),
            "display_url": _sibling_media_url(src_path, flat_copy, output_root, files) if has_flat_copy else None,
            "preview_url": preview_url,
            "poster_url": poster_url,
            "codec": play_codec.upper(),
            "is_proxy": is_proxy,
            "stream_tag": "H.264 4K PROXY" if is_proxy else f"{codec_name.upper()} MASTER",
        })
    return payload


def _pack_feed_data(
    *,
    db: Session,
    viewer: AuthContext | None,
    pack_id: str,
    codec: str | None = "hevc",
    tunnel: str = "",
    restart: bool = False,
) -> dict:
    """Hydrate a finite, authored Reel Pack through the existing player wire shape."""
    from server.features import reel_pack_features
    from server.routers.packs import (
        get_pack_for_viewer,
        member_available_for_viewer,
        progress_card,
        serialize_pack,
    )

    viewer_id = viewer.user.id if isinstance(viewer, AuthContext) else None
    pack = get_pack_for_viewer(db, pack_id, viewer_id)
    scanned = {item["rel_path"]: item for item in _scan_cached(db)}
    available_scan = [
        scanned[item.post.media_path]
        for item in sorted(pack.items, key=lambda row: row.position)
        if item.post and item.post.media_path in scanned
        and member_available_for_viewer(db, item, viewer_id)
    ]
    hydrated = _player_payload(available_scan, codec, tunnel=tunnel, viewer_id=viewer_id, db=db)
    by_path = {item.get("path"): item for item in hydrated}
    # DB fallback for active items whose media file is not (or not yet) in the
    # output/ scan — e.g. fresh uploads, test fixtures, cache TTL gaps. Without
    # this every such item renders as an unavailable tombstone even though the
    # post is published and viewable via post_card.
    from server.social.services import post_card as _pack_post_card

    def _db_fallback_entry(item) -> dict | None:
        post = item.post
        if not post or not member_available_for_viewer(db, item, viewer_id):
            return None
        try:
            card = _pack_post_card(post, db, viewer_id)
        except Exception:
            return None
        is_image = (post.media_type == "image")
        return {
            "post_id": post.id,
            "pack_item_id": item.id,
            "pack_id": pack.id,
            "pack_position": item.position,
            "pack_total": len(pack.items),
            "available": True,
            "media_type": post.media_type or ("image" if is_image else "video"),
            "title": card.get("title", ""),
            "caption": card.get("caption", ""),
            "filename": (post.media_path or "").split("/")[-1] or "Reel",
            "folder": "REEL PACK",
            "size": "",
            "path": post.media_path,
            "url": card.get("url") or public_url(post.media_path),
            "preview_url": card.get("preview_url"),
            "poster_url": card.get("poster_url"),
            "codec": "IMG" if is_image else "MASTER",
            "is_proxy": False,
            "stream_tag": "IMAGE" if is_image else "DB MASTER",
            "tags": card.get("tags", []),
            "location": card.get("location", {}),
            "likes": card.get("likes", 0),
            "views": card.get("views", 0),
            "saves": card.get("saves", 0),
            "duration_ms": card.get("duration_ms"),
            "width": card.get("width"),
            "height": card.get("height"),
            "aspect": card.get("aspect") or 1,
            "stereo_layout": card.get("stereo_layout") or "mono",
            "stereo_url": card.get("stereo_url"),
            "stereo_crop": bool(card.get("stereo_crop")),
            "depth_url": card.get("depth_url"),
            "projection": card.get("projection") or "flat",
            "images": card.get("images") or [],
            "dwell_ms": card.get("dwell_ms"),
            "comments": [],
            "author_name": card.get("author_name", ""),
            "author_avatar_url": (card.get("creator") or {}).get("avatar_url"),
            "creator": card.get("creator"),
            "viewer_state": card.get("viewer_state", {
                "liked": False,
                "saved": False,
                "following_creator": False,
                "can_edit": False,
            }),
            "liked_by_me": card.get("liked_by_me", False),
            "saved_by_me": card.get("saved_by_me", False),
            "tunnel_url": (tunnel or "").strip(),
            "source": card.get("source", ""),
            "created_at": card.get("created_at", ""),
        }

    ordered = []
    total = len(pack.items)
    pack_creator_card = serialize_pack(db, pack, viewer_id)["creator"]
    for item in sorted(pack.items, key=lambda row: row.position):
        media = (
            by_path.get(item.post.media_path)
            if item.post and member_available_for_viewer(db, item, viewer_id)
            else None
        )
        if media:
            entry = dict(media)
            entry.update({
                "pack_item_id": item.id,
                "pack_id": pack.id,
                "pack_position": item.position,
                "pack_total": total,
                "available": True,
            })
        else:
            fallback = _db_fallback_entry(item)
            if fallback is not None:
                entry = fallback
            else:
                entry = {
                "post_id": None,
                "pack_item_id": item.id,
                "pack_id": pack.id,
                "pack_position": item.position,
                "pack_total": total,
                "available": False,
                "media_type": "static",
                "static_kind": "unavailable",
                "title": "Reel unavailable",
                "caption": "This reel was removed or is no longer available.",
                "filename": "Unavailable reel",
                "folder": "REEL PACK",
                "size": "",
                "path": "",
                "url": "",
                "preview_url": None,
                "poster_url": None,
                "codec": "CARD",
                "stream_tag": "UNAVAILABLE",
                "tags": [],
                "location": {},
                "likes": 0,
                "views": 0,
                "saves": 0,
                "comments": [],
                "viewer_state": {
                    "liked": False,
                    "saved": False,
                    "following_creator": False,
                    "can_edit": False,
                },
                "creator": pack_creator_card,
            }
        ordered.append(entry)
    progress = progress_card(db, pack, viewer_id)
    return {
        "surface": "pack",
        "session_id": None,
        "request_id": None,
        "algorithm_version": "authored-pack-v1",
        "items": ordered,
        "next_cursor": None,
        "has_more": False,
        "restarted": False,
        "restart": bool(restart),
        "pack_immersive_enabled": reel_pack_features()["immersive"],
        "total_eligible": len(ordered),
        "pack": serialize_pack(db, pack, viewer_id),
        "resume": progress,
        "feed_params": {
            "pack_id": pack.id,
            "codec": codec,
            "tunnel": tunnel,
        },
    }


def _recommendation_feed_data(
    *,
    request: Request,
    response: Response,
    db: Session,
    viewer: AuthContext | None,
    surface: str | None = None,
    folder: str | None = None,
    codec: str | None = "hevc",
    search: str = "",
    sort: str = "for_you",
    window_days: int = RECENT_ACTIVITY_DEFAULT_DAYS,
    tunnel: str = "",
    refresh: bool = False,
    media: str | None = None,
    tag: str | None = None,
    location: str | None = None,
    feed: str | None = None,
    author: str | None = None,
    post: str | None = None,
    scope_ids: str = "",
    cursor: str | None = None,
    limit: int = 12,
) -> dict:
    """Build one stable materialized feed page and hydrate its media payload."""
    limiter_key = viewer.user.id if isinstance(viewer, AuthContext) else f"ip:{request_identity(request)}"
    rate_limiter.check(db, f"rec-feed:{limiter_key}", 60, 60, shared=True)
    if _admin_refresh(refresh, viewer):
        _scan_cache["at"] = 0.0
    viewer_id = viewer.user.id if isinstance(viewer, AuthContext) else None
    requested_surface = (surface or "").strip().casefold()
    if post or requested_surface == "related":
        requested_surface = "related"
    elif feed == "following" or requested_surface == "following":
        requested_surface = "following"
    elif requested_surface in {"", "discover", "for_you"}:
        requested_surface = "for_you"
    else:
        raise HTTPException(
            status_code=422,
            detail={"code": "INVALID_FEED", "message": "Surface must be for_you, following, or related."},
        )
    if requested_surface == "following" and not viewer_id:
        raise HTTPException(
            status_code=401,
            detail={"code": "AUTH_REQUIRED", "message": "Sign in to view your Following feed."},
        )

    hidden_paths = _hidden_paths(db, viewer, post=post, author=author)
    raw = [item for item in _scan_cached(db) if item["rel_path"] not in hidden_paths]
    activity_days = _bounded_activity_window(window_days)
    recent_activity = _recent_activity_by_path(db, raw, activity_days) if sort == "recent_trending" else None

    seed_post = get_post_by_reference(db, post_id=post) if post else None
    if post and not seed_post:
        raise HTTPException(
            status_code=404,
            detail={"code": "POST_NOT_FOUND", "message": "Reel not found."},
        )
    if requested_surface == "related":
        videos = _apply_filters(raw, folder, "", "newest", media, db=db)
        if seed_post and seed_post.media_path not in {video["rel_path"] for video in videos}:
            seed_video = next((video for video in raw if video["rel_path"] == seed_post.media_path), None)
            if seed_video:
                videos.insert(0, seed_video)
    else:
        videos = _apply_filters(
            raw,
            folder,
            search,
            sort,
            media,
            tag,
            location,
            recent_activity=recent_activity,
            db=db,
        )

    scoped_paths = scoped_media_paths(viewer_id=viewer_id, feed=feed, author=author, db=db)
    if scoped_paths is not None and requested_surface != "related":
        positions = {value: index for index, value in enumerate(scoped_paths)}
        videos = [video for video in videos if video["rel_path"] in positions]
        videos.sort(key=lambda video: positions[video["rel_path"]])

    # A reel opened from a creator, tag, location or search list plays the rest
    # of that list first (from the opened reel on, then the ones before it), and
    # only then the other reels, ranked as related to the opened reel.
    scope_first = None
    scope_id_order: list[str] = []
    if requested_surface == "related" and seed_post and scope_ids.strip():
        # A grid tap: the client sends its reels already ordered from the tapped
        # one on. Keep that order; ids missing from ``raw`` (unknown, hidden,
        # unpublished, blocked) drop out. This wins over the search/tag build.
        requested_ids = list(dict.fromkeys(part.strip() for part in scope_ids.split(",") if part.strip()))[:200]
        if seed_post.id not in requested_ids:
            requested_ids.insert(0, seed_post.id)
        id_to_path = dict(
            db.query(Post.id, Post.media_path).filter(Post.id.in_(requested_ids)).all()
        )
        raw_by_path = {video["rel_path"]: video for video in raw}
        scoped_videos = []
        for requested_id in requested_ids:
            video = raw_by_path.get(id_to_path.get(requested_id))
            if video:
                scope_id_order.append(requested_id)
                scoped_videos.append(video)
        in_scope = {video["rel_path"] for video in scoped_videos}
        videos = scoped_videos + [video for video in videos if video["rel_path"] not in in_scope]
    elif requested_surface == "related" and seed_post and (search.strip() or tag or location or author):
        scoped = _apply_filters(
            raw, folder, search, sort, media, tag, location, recent_activity=recent_activity, db=db,
        )
        if scoped_paths is not None:
            positions = {value: index for index, value in enumerate(scoped_paths)}
            scoped = [video for video in scoped if video["rel_path"] in positions]
            scoped.sort(key=lambda video: positions[video["rel_path"]])
        scoped_list = [video["rel_path"] for video in scoped]
        if seed_post.media_path in scoped_list:
            at = scoped_list.index(seed_post.media_path)
            scoped_list = scoped_list[at:] + scoped_list[:at]
        else:
            scoped_list.insert(0, seed_post.media_path)
        in_scope = set(scoped_list)
        scope_first = scoped_list + [video["rel_path"] for video in videos if video["rel_path"] not in in_scope]
        by_path = {video["rel_path"]: video for video in [*videos, *scoped]}
        videos = [by_path[path] for path in scope_first if path in by_path]

    paths = [video["rel_path"] for video in videos]
    path_to_post_id = {
        media_path: post_id
        for media_path, post_id in db.query(Post.media_path, Post.id)
        .filter(Post.media_path.in_(paths) if paths else False)
        .all()
    }
    allowed_post_ids = set(path_to_post_id.values())
    explicit_scope = bool(search.strip() or tag or location or author)
    personalized = requested_surface == "for_you" and sort in {"for_you", "personalized"} and not explicit_scope
    pool_only = (
        requested_surface == "for_you"
        and sort in {"for_you", "personalized"}
        and bool(search.strip() or tag or location)
        and not author
    )
    manual_order = None
    if requested_surface == "for_you" and not personalized and not pool_only:
        manual_order = [path_to_post_id[path] for path in paths if path in path_to_post_id]
    scope_order = None
    if scope_id_order:
        scope_order = scope_id_order
    elif scope_first is not None:
        scope_order = [path_to_post_id[path] for path in scoped_list if path in path_to_post_id]

    # No valid cookie on the way in: the actor is minted below and has no rows anywhere.
    fresh_actor = not viewer_id and not has_anonymous_cookie(request)
    anonymous_hash = ensure_anonymous_cookie(request, response)
    actor = actor_identity(viewer_id, None if viewer_id else anonymous_hash)
    feed_filters = {
        "folder": folder or "",
        "codec": _codec_key(codec),
        "search": search.strip(),
        "sort": sort,
        "media": media or "all",
        "window_days": activity_days,
        "tag": _tag_slug(tag) if tag else "",
        "location": location or "",
        "feed": feed or "",
        "author": author or "",
        "post": post or "",
        "scope": hashlib.blake2b(",".join(scope_id_order).encode("utf-8"), digest_size=8).hexdigest()
        if scope_id_order
        else "",
    }
    try:
        page = get_reel_page(
            db,
            actor=actor,
            surface=requested_surface,
            seed_post_id=seed_post.id if seed_post else None,
            allowed_post_ids=allowed_post_ids,
            manual_order=manual_order,
            scope_order=scope_order,
            filters=feed_filters,
            cursor=cursor,
            limit=limit,
            pool_only=pool_only,
            extra_post_ids=frozenset(scope_id_order),
            fresh_actor=fresh_actor,
        )
    except RecommendationCursorError as exc:
        raise HTTPException(
            status_code=422,
            detail={"code": "INVALID_CURSOR", "message": str(exc), "field": "cursor"},
        ) from exc

    post_id_to_video = {
        path_to_post_id[video["rel_path"]]: video
        for video in videos
        if video["rel_path"] in path_to_post_id
    }
    selected_videos = [
        post_id_to_video[item.target_id]
        for item in page.items
        if item.target_id in post_id_to_video
    ]
    hydrated = _player_payload(selected_videos, codec, tunnel=tunnel, viewer_id=viewer_id, db=db)
    payload_by_post = {item.get("post_id"): item for item in hydrated if item.get("post_id")}
    items = []
    for recommendation in page.items:
        item = payload_by_post.get(recommendation.target_id)
        if not item:
            continue
        item["recommendation"] = {
            "impression_id": recommendation.impression_id,
            "position": recommendation.position,
            "reason_key": recommendation.reason_key,
        }
        items.append(item)
    return {
        "surface": requested_surface,
        "session_id": page.session_id,
        "request_id": page.request_id,
        "algorithm_version": page.algorithm_version,
        "items": items,
        "next_cursor": page.next_cursor,
        "has_more": page.has_more,
        "restarted": page.restarted,
        "total_eligible": len(videos),
        "feed_params": {
            "surface": requested_surface,
            "folder": folder,
            "codec": codec,
            "search": search,
            "sort": sort,
            "tunnel": tunnel,
            "window_days": activity_days,
            "media": media,
            "tag": tag,
            "location": location,
            "feed": feed,
            "author": author,
            "post": post,
            "limit": max(1, min(int(limit), 24)),
        },
    }


# One page of /api/reels, a tag feed or a place feed: without ``limit``, and at most.
_REELS_PAGE_DEFAULT = 48
_REELS_PAGE_MAX = 100
# Sorts whose order moves between two pages (counts, the ranking) or differs
# between processes. Their cursor carries the order the first page drew.
_MOVING_SORTS = frozenset({"for_you", "views", "likes", "trending", "recent_trending"})
# Reels a cursor's order covers, as many as the ranking does (MAX_CATALOG_SIZE);
# the ones past it follow, newest first. Three bytes a reel keep the cursor
# under 4.2 KB.
_ORDER_MAX = 1000
_ORDER_MARK_BYTES = 3


def _invalid_cursor() -> HTTPException:
    return HTTPException(status_code=400, detail={"code": "INVALID_CURSOR", "message": "This list cursor is invalid. Reload the list."})


def _list_filters_hash(*values) -> str:
    return hashlib.blake2b(json.dumps(values).encode("utf-8"), digest_size=8).hexdigest()


def _urlsafe_b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _encode_list_cursor(filters: str, key: tuple, seed: int | None, order: bytes | None = None) -> str:
    body = json.dumps({"v": 1, "f": filters, "k": list(key), "seed": seed}, separators=(",", ":"))
    return _urlsafe_b64(body.encode("utf-8")) + ("" if order is None else "." + _urlsafe_b64(order))


def _decode_list_cursor(cursor: str, filters: str, ordered: bool) -> tuple[tuple, int | None, bytes | None]:
    """The last item's key, the shuffle seed and, for an ``ordered`` list, the packed order."""
    head, dot, tail = cursor.partition(".")
    try:
        body = json.loads(base64.urlsafe_b64decode(head + "=" * (-len(head) % 4)))
        key, seed = tuple(body["k"]), body["seed"]
        order = base64.b64decode(tail + "=" * (-len(tail) % 4), altchars=b"-_", validate=True) if dot else None
        valid = body["v"] == 1 and body["f"] == filters and (seed is None or isinstance(seed, int))
    except (ValueError, TypeError, KeyError):
        raise _invalid_cursor()
    if ordered:
        valid = valid and bool(order) and len(order) % _ORDER_MARK_BYTES == 0 and len(order) <= _ORDER_MAX * _ORDER_MARK_BYTES
    if not valid or (order is not None and not ordered):
        raise _invalid_cursor()
    return key, seed, order


def _order_mark(item: dict) -> bytes:
    return hashlib.blake2b(item["rel_path"].encode("utf-8"), digest_size=_ORDER_MARK_BYTES).digest()


def _ordered_key(order: bytes):
    """Sort key for a packed order. Reels it does not name come last, newest first.

    Two reels with the same mark share a rank and fall back to time and path,
    so every page, the first included, must sort with this key.
    """
    ranks: dict[bytes, int] = {}
    for at in range(0, len(order), _ORDER_MARK_BYTES):
        ranks.setdefault(order[at:at + _ORDER_MARK_BYTES], at // _ORDER_MARK_BYTES)
    last = len(order) // _ORDER_MARK_BYTES
    return lambda item: (ranks.get(_order_mark(item), last), -float(item.get("mtime") or 0.0), item["rel_path"])


def _list_page(
    videos: list[dict],
    *,
    sort: str,
    filters: str,
    limit: int | None,
    cursor: str | None,
    db: Session,
    scoped: bool = False,
    recent_activity: dict[str, dict] | None = None,
    first_key=None,
) -> tuple[list[dict], str | None, int]:
    """Sort ``videos`` in place; return one page, the next cursor and the page's start.

    A cursor needs nothing kept on the server: the sort is a total order, and
    where it could move between pages (``_MOVING_SORTS``) the first page packs
    the order it drew into the cursor. So any process answers any page, and no
    reel comes twice or is left out. ``first_key`` (only called for a first
    page) replaces the order of the sort.
    """
    limit = _REELS_PAGE_DEFAULT if limit is None else max(1, min(int(limit), _REELS_PAGE_MAX))
    ordered = sort in _MOVING_SORTS and not scoped
    anchor, seed, order = _decode_list_cursor(cursor, filters, ordered) if cursor else (None, None, None)
    if sort == "shuffle" and seed is None:
        seed = int(time.time()) // 60
    if order is None:
        key = first_key() if first_key else _list_page_key(sort, scoped, seed, videos, recent_activity, db)
        if ordered:
            order = b"".join(_order_mark(item) for item in sorted(videos, key=key)[:_ORDER_MAX])
    if ordered:
        key = _ordered_key(order)
    videos.sort(key=key)
    page = videos
    if anchor is not None:
        try:
            page = [video for video in videos if key(video) > anchor]
        except TypeError:
            raise _invalid_cursor()
    start = len(videos) - len(page)
    if len(page) <= limit:
        return page, None, start
    page = page[:limit]
    return page, _encode_list_cursor(filters, key(page[-1]), seed, order), start


def _list_payload(videos: list[dict], codec: str | None, viewer_id: str | None, db: Session) -> list[dict]:
    """Player entries for a list page: ``comments_count`` instead of the comments."""
    payload = _build_payload(videos, codec, viewer_id=viewer_id, db=db)
    for entry in payload:
        entry["comments_count"] = len(entry.pop("comments", None) or [])
    return payload


_GRID_ANONYMOUS_ACTOR = ActorIdentity(actor_key="grid:anonymous", user_id=None, anonymous_id=None)
_GRID_SEED_SECONDS = 600


def _post_ids_by_path(videos: list[dict], db: Session) -> dict[str, str]:
    return {
        row.media_path: row.id
        for row in db.query(Post.id, Post.media_path).filter(Post.media_path.in_([v["rel_path"] for v in videos]))
    }


def _grid_key(videos: list[dict], path_to_post_id: dict[str, str], filters: str, viewer_id: str | None, titled: set[str], db: Session):
    """The for_you grid order: title matches of a search, then ranked posts, then the rest newest first."""
    actor = actor_identity(viewer_id, None) if viewer_id else _GRID_ANONYMOUS_ACTOR
    ids = rank_grid(
        db, actor=actor, allowed_post_ids=set(path_to_post_id.values()), filters_key=filters,
        seed=int(time.time()) // _GRID_SEED_SECONDS,
    )
    ranks = {post_id: index for index, post_id in enumerate(ids)}
    return lambda item: (
        item["rel_path"] not in titled,
        ranks.get(path_to_post_id.get(item["rel_path"]), len(ranks)),
        -float(item.get("mtime") or 0.0),
        item["rel_path"],
    )


# A pack's place in the grid: the mean rank of its best few member reels, with
# at least this many tiles between two packs.
_PACK_TOP_MEMBERS = 3
_PACK_GAP = 8


def _title_matches(title: str, search: str) -> bool:
    text = search.strip().casefold().lstrip("#")
    key = _search_key(text)
    return bool(text) and (text in str(title or "").casefold() or bool(key) and key in _search_key(title))


def _pack_slots(db: Session, viewer_id: str | None, videos: list[dict], path_to_post_id: dict[str, str],
                search: str, tag: str | None, location: str | None, titled: int = 0) -> list[tuple[int, object]]:
    """Each discoverable pack with the index in `videos` (ranked) it goes before.

    Members that are not in `videos` count as ranked last. `titled` is how
    many reels lead `videos` because their title matches the search; a pack
    whose title matches comes no later than the end of them.
    """
    from server.routers.packs import list_visible_packs

    last = len(videos)
    index_of = {
        path_to_post_id[video["rel_path"]]: index
        for index, video in enumerate(videos)
        if video["rel_path"] in path_to_post_id
    }
    scored = []
    for pack in list_visible_packs(db, viewer_id, search=search, tag=tag or "", location=location or ""):
        best = sorted(index_of.get(item.post_id, last) for item in pack.items)[:_PACK_TOP_MEMBERS]
        score = sum(best) // len(best) if best else last
        if _title_matches(pack.title, search):
            score = min(score, titled)
        scored.append((score, pack.id, pack))
    slots, free = [], 0
    for score, _, pack in sorted(scored, key=lambda row: row[:2]):
        slot = max(score, free)
        slots.append((slot, pack))
        free = slot + _PACK_GAP
    return slots


def _list_page_key(sort: str, scoped: bool, seed: int | None, videos: list[dict],
                   recent_activity: dict[str, dict] | None, db: Session):
    """A total order for one page of the list, in the order _apply_filters gives.

    Each key ends with the path, so the cursor (the last item's key) still
    marks its place after that item or any other is added or removed. A
    shuffle orders by a hash of the path with the seed the first page drew.
    The ``_MOVING_SORTS`` use this key for the first page only.
    """
    def mtime(item: dict) -> float:
        return float(item.get("mtime") or 0.0)

    if scoped:
        # Same order as scoped_media_paths: post created_at, then post id, both
        # newest first. Hex digits are flipped so an ascending sort of the id
        # runs descending.
        flip = str.maketrans("0123456789abcdef", "fedcba9876543210")
        posts = {
            row.media_path: (
                -_as_utc_datetime(row.created_at).timestamp(),
                row.id.lower().translate(flip),
            )
            for row in db.query(Post.media_path, Post.created_at, Post.id)
            .filter(Post.media_path.in_([item["rel_path"] for item in videos]))
        }
        return lambda item: (*posts[item["rel_path"]], item["rel_path"])
    if sort not in ("oldest", "alphabetical", "shuffle", "recent_trending", "views", "likes", "trending"):
        return lambda item: (-mtime(item), item["rel_path"])
    if sort == "oldest":
        return lambda item: (mtime(item), item["rel_path"])
    if sort == "alphabetical":
        return lambda item: (item["filename"].lower(), item["rel_path"])
    if sort == "shuffle":
        return lambda item: (hashlib.blake2b(f"{seed}:{item['rel_path']}".encode("utf-8"), digest_size=8).hexdigest(), item["rel_path"])
    if sort == "recent_trending":
        activity = recent_activity or {}
        return lambda item: (
            -float((activity.get(item["rel_path"]) or {}).get("score") or 0.0), -mtime(item), item["rel_path"],
        )
    metadata = _metadata_snapshot(videos, db)
    return lambda item: (-_engagement_score(sort, _item_meta(item, metadata)), -mtime(item), item["rel_path"])


# response_model makes FastAPI serialize the list with pydantic-core instead of
# walking it with jsonable_encoder (about 10 times faster).
@router.get("", response_model=dict, dependencies=[HEAVY_READ])
def list_reels(
    folder: str | None = None,
    codec: str | None = "hevc",
    search: str = "",
    sort: str = "newest",
    window_days: int = RECENT_ACTIVITY_DEFAULT_DAYS,
    refresh: bool = False,
    media: str | None = None,
    tag: str | None = None,
    location: str | None = None,
    feed: str | None = None,
    author: str | None = None,
    post: str | None = None,
    limit: int | None = None,
    cursor: str | None = None,
    packs: bool = False,
    viewer: AuthContext | None = Depends(get_optional_auth),
    db: Session = Depends(get_db),
):
    """Scan output dir and return the filtered, codec-aware reels list.

    media: all (default) | video | image — lets callers filter to one kind;
    stereo keeps only 3D (SBS/TB) reels, a testing filter for now.

    The list always comes in pages of ``limit`` (1-100, default 48): ``videos``
    holds one page without comments (each entry has ``comments_count``;
    clients load the comments from /api/posts/{id}/comments), ``count`` stays
    the whole filtered count, and ``next_cursor`` (null on the last page)
    fetches the next page with the same filters. ``post`` returns that one reel.

    ``packs`` (paged ``sort=for_you`` only) adds ``packs``: the Reel Packs that
    belong on this page, each with ``slot``, the index in the whole ranked list
    of the reel it goes before. The last page also carries every later pack.
    """
    if _admin_refresh(refresh, viewer):
        _scan_cache["at"] = 0.0
    viewer_id = viewer.user.id if isinstance(viewer, AuthContext) else None
    hidden_paths = _hidden_paths(db, viewer, post=post, author=author)
    raw = [item for item in _scan_cached(db) if item["rel_path"] not in hidden_paths]
    recent_activity = _recent_activity_by_path(db, raw, window_days) if sort == "recent_trending" else None

    if post:
        target = get_post_by_reference(db, post_id=post)
        videos = [item for item in raw if target and item["rel_path"] == target.media_path]
        if not videos:
            raise HTTPException(status_code=404, detail={"code": "POST_NOT_FOUND", "message": "Reel not found."})
    else:
        videos = _apply_filters(
            raw,
            folder,
            search,
            sort,
            media,
            tag,
            location,
            recent_activity=recent_activity,
            db=db,
        )
    scoped_paths = scoped_media_paths(
        viewer_id=viewer.user.id if isinstance(viewer, AuthContext) else None,
        feed=feed,
        author=author,
        db=db,
    )
    if feed == "following" and not isinstance(viewer, AuthContext):
        raise HTTPException(status_code=401, detail={"code": "AUTH_REQUIRED", "message": "Sign in to view your Following feed."})
    if scoped_paths is not None and not post:
        positions = {value: index for index, value in enumerate(scoped_paths)}
        videos = [video for video in videos if video["rel_path"] in positions]
        videos.sort(key=lambda video: positions[video["rel_path"]])
    count = len(videos)
    next_cursor = None
    pack_page = None
    if not post:
        filters = _list_filters_hash(folder, search, sort, window_days, media, tag, location, feed, author)
        grid = sort == "for_you" and scoped_paths is None
        first_key = path_to_post_id = None
        titled: set[str] = set()
        if grid and (packs or not cursor):
            path_to_post_id = _post_ids_by_path(videos, db)
            if search.strip():
                # A search lists the reels with the query in their title first.
                metadata = _metadata_snapshot(videos, db)
                titled = {
                    video["rel_path"] for video in videos
                    if _title_matches(_item_meta(video, metadata).get("title", ""), search)
                }
        if grid:
            first_key = lambda: _grid_key(videos, path_to_post_id, filters, viewer_id, titled, db)
        ranked = videos
        videos, next_cursor, page_start = _list_page(
            ranked, sort=sort, filters=filters, limit=limit, cursor=cursor, db=db,
            scoped=scoped_paths is not None, recent_activity=recent_activity, first_key=first_key,
        )
        if packs and grid:
            from server.features import reel_pack_features

            if reel_pack_features()["discovery"]:
                from server.routers.packs import serialize_pack

                pack_page = [
                    {**serialize_pack(db, pack, viewer_id), "slot": slot}
                    for slot, pack in _pack_slots(db, viewer_id, ranked, path_to_post_id, search, tag, location, len(titled))
                    if slot >= page_start and (next_cursor is None or slot < page_start + len(videos))
                ]
    payload = _list_payload(videos, codec, viewer_id, db)
    return {
        "total": len(raw),
        "count": count,
        "folders": sorted({v["folder"] for v in raw}),
        "active_tag": _tag_slug(tag) if tag else None,
        "videos": payload,
        "next_cursor": next_cursor,
        **({"packs": pack_page} if pack_page is not None else {}),
    }


@router.get("/feed", dependencies=[HEAVY_READ])
def reels_feed(
    request: Request,
    response: Response,
    surface: str = "for_you",
    folder: str | None = None,
    codec: str | None = "hevc",
    search: str = "",
    sort: str = "for_you",
    window_days: int = RECENT_ACTIVITY_DEFAULT_DAYS,
    tunnel: str = "",
    refresh: bool = False,
    media: str | None = None,
    tag: str | None = None,
    location: str | None = None,
    feed: str | None = None,
    author: str | None = None,
    post: str | None = None,
    scope_ids: str = "",
    cursor: str | None = None,
    limit: int = 12,
    pack_id: str | None = None,
    restart: bool = False,
    viewer: AuthContext | None = Depends(get_optional_auth),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    # A pack opened in the VR shell: the finite pack payload the player page embeds.
    if pack_id:
        return _pack_feed_data(db=db, viewer=viewer, pack_id=pack_id, codec=codec, tunnel=tunnel, restart=restart)
    return _recommendation_feed_data(
        request=request,
        response=response,
        db=db,
        viewer=viewer,
        surface=surface,
        folder=folder,
        codec=codec,
        search=search,
        sort=sort,
        tunnel=tunnel,
        window_days=window_days,
        refresh=refresh,
        media=media,
        tag=tag,
        location=location,
        feed=feed,
        author=author,
        post=post,
        scope_ids=scope_ids,
        cursor=cursor,
        limit=limit,
    )


def tag_suggestions(q: str = "", limit: int = 8, db: Session | None = None) -> dict:
    """Ranked tag suggestions; callers holding a request ``db`` pass it.

    Without ``db`` each helper opens its own session (safe: sequential). A
    caller that already has a pooled connection checked out must pass its
    session, or the helpers wait for a second connection while holding the
    first (the nested pool-hold of tests/test_db_pool_isolation.py).
    """
    bounded_limit = max(1, min(int(limit), 20))
    hidden_paths = unavailable_media_paths_for_viewer(None, db=db)
    catalog, contexts = _tag_catalog(
        [item for item in _scan_cached(db) if item["rel_path"] not in hidden_paths], db
    )
    return {
        "query": q,
        "strategy": "metadata-v1",
        "tags": _rank_tag_catalog(catalog, contexts, q, bounded_limit),
    }


@router.get("/tags", dependencies=[HEAVY_READ])
def list_reel_tags(q: str = "", limit: int = 8):
    """Return ranked tag suggestions for header search and discovery UI."""
    return tag_suggestions(q, limit)


@router.get("/tags/{tag_name}", dependencies=[HEAVY_READ])
def get_reel_tag(
    tag_name: str,
    codec: str | None = "hevc",
    sort: str = "trending",
    window_days: int = RECENT_ACTIVITY_DEFAULT_DAYS,
    folder: str | None = None,
    refresh: bool = False,
    limit: int | None = None,
    cursor: str | None = None,
    viewer: AuthContext | None = Depends(get_optional_auth),
    db: Session = Depends(get_db),
):
    """Return one page of an exact tag feed (as list_reels) plus stats and co-occurring tags."""
    slug = _tag_slug(tag_name)
    if not slug:
        raise HTTPException(status_code=400, detail="Tag cannot be empty")
    if _admin_refresh(refresh, viewer):
        _scan_cache["at"] = 0.0

    viewer_id = viewer.user.id if isinstance(viewer, AuthContext) else None
    hidden_paths = unavailable_media_paths_for_viewer(viewer_id, db=db)
    raw = [item for item in _scan_cached(db) if item["rel_path"] not in hidden_paths]
    catalog, _ = _tag_catalog(raw, db)
    recent_activity = _recent_activity_by_path(db, raw, window_days) if sort == "recent_trending" else None
    videos = _apply_filters(raw, folder, "", sort, tag=slug, recent_activity=recent_activity, db=db)
    page, next_cursor, _ = _list_page(
        videos, sort=sort, filters=_list_filters_hash("tag", slug, sort, window_days, folder),
        limit=limit, cursor=cursor, db=db, recent_activity=recent_activity,
    )
    row = catalog.get(slug, {
        "name": slug,
        "slug": slug,
        "reel_count": 0,
        "views": 0,
        "likes": 0,
        "image_count": 0,
        "video_count": 0,
        "related": {},
    })
    tag_summary = {key: value for key, value in row.items() if key != "related"}
    return {
        "strategy": "cooccurrence-v1",
        "tag": tag_summary,
        "count": len(videos),
        "total": len(raw),
        "folders": sorted({video["folder"] for video in videos}),
        "related_tags": _related_tag_rows(slug, catalog),
        "videos": _list_payload(page, codec, viewer_id, db),
        "next_cursor": next_cursor,
    }


def location_suggestions(q: str = "", limit: int = 8, db: Session | None = None) -> dict:
    """Ranked place suggestions; callers holding a request ``db`` pass it (see tag_suggestions)."""
    bounded_limit = max(1, min(int(limit), 20))
    hidden_paths = unavailable_media_paths_for_viewer(None, db=db)
    catalog = _location_catalog([item for item in _scan_cached(db) if item["rel_path"] not in hidden_paths], db)
    return {
        "query": q,
        "strategy": "reel-count-v1",
        "locations": _rank_location_catalog(catalog, q, bounded_limit),
    }


@router.get("/locations", dependencies=[HEAVY_READ])
def list_reel_locations(q: str = "", limit: int = 8):
    """Return ranked location suggestions for discovery UI."""
    return location_suggestions(q, limit)


_EARTH_ASSET_DIR = Path(__file__).resolve().parent.parent.parent / "web" / "public" / "assets"
# Prefer the 4K base; the 1024x512 original stays as the fallback.
EARTH_TEXTURE_FILE = next(
    (f for f in (
        _EARTH_ASSET_DIR / "earth-natural-4096x2048.jpg",
        _EARTH_ASSET_DIR / "earth-natural-1024x512.jpg",
    ) if f.is_file()),
    _EARTH_ASSET_DIR / "earth-natural-1024x512.jpg",
)


@router.get("/earth-texture")
def reels_earth_texture():
    """Serve the Natural Earth base photo for the WebXR globe hologram.

    The VR engine re-styles it per-pixel client-side; procedural fallback
    covers a missing file (never 500 — the globe must always render).
    """
    if not EARTH_TEXTURE_FILE.is_file():
        raise HTTPException(status_code=404, detail="Earth texture missing")
    return FileResponse(
        str(EARTH_TEXTURE_FILE),
        media_type="image/jpeg",
        headers={"Cache-Control": "public, max-age=86400, immutable"},
    )


@router.get("/locations/activity", dependencies=[HEAVY_READ])
def list_reel_location_activity(
    window_days: int = RECENT_ACTIVITY_DEFAULT_DAYS,
    limit: int = 128,
    zoom: int | None = None,
    bbox: str | None = None,
    viewer: AuthContext | None = Depends(get_optional_auth),
    db: Session = Depends(get_db),
):
    """Return privacy-safe city heat markers for recent positive reel activity.

    Z3 (docs/earth-zoom-map-plan.md §8): an optional `zoom` (0-17) aggregates
    the city rows into geohash cells at a precision matched to the zoom band,
    so heat resolves finer as the viewer zooms in (Snap Map mechanic). `bbox`
    ('west,south,east,north') narrows the window; heat is renormalized within
    the returned set. No `zoom` → the legacy city-row payload, verbatim.

    Privacy: cluster coordinates are quantized geohash CELL CENTERS, never raw
    means; zoom ≥ 12 keeps the city rows (the published privacy floor) and
    sub-city cells (length ≥ 6) are suppressed below the k-anonymity floor
    (`SX_MAP_MIN_CELL_REELS`). Media paths/actors are never returned.
    """
    days = _bounded_activity_window(window_days)
    bounded_limit = max(1, min(int(limit), 128))
    viewer_id = viewer.user.id if isinstance(viewer, AuthContext) else None
    hidden_paths = unavailable_media_paths_for_viewer(viewer_id, db=db)
    raw = [item for item in _scan_cached(db) if item["rel_path"] not in hidden_paths]
    activity = _recent_activity_by_path(db, raw, days)
    locations = _location_activity_rows(raw, activity, limit=bounded_limit, db=db)
    if zoom is None:
        return {
            "strategy": "recent-activity-v1",
            "window_days": days,
            "half_life_hours": RECENT_ACTIVITY_HALF_LIFE_HOURS,
            "count": len(locations),
            "locations": locations,
        }

    z = max(0, min(17, int(zoom)))
    bounds = _parse_bbox(bbox)
    if z >= 12 or not locations:
        # City granularity is the privacy floor: deep zooms keep exact city
        # rows instead of emitting sub-city clusters.
        rows = [row for row in locations if _in_bbox(row["lat"], row["lon"], bounds)]
        precision = None
    else:
        precision = _cluster_precision(z)
        rows = _cluster_activity_rows(locations, precision, bounds, MAP_MIN_CELL_REELS)
    return {
        "strategy": "zoom-cluster-v1",
        "zoom": z,
        "cluster_precision": precision,
        "bbox": list(bounds) if bounds else None,
        "window_days": days,
        "half_life_hours": RECENT_ACTIVITY_HALF_LIFE_HOURS,
        "count": len(rows),
        "locations": rows,
    }


@router.get("/locations/{location_key}", dependencies=[HEAVY_READ])
def get_reel_location(
    location_key: str,
    codec: str | None = "hevc",
    sort: str = "trending",
    window_days: int = RECENT_ACTIVITY_DEFAULT_DAYS,
    folder: str | None = None,
    refresh: bool = False,
    limit: int | None = None,
    cursor: str | None = None,
    viewer: AuthContext | None = Depends(get_optional_auth),
    db: Session = Depends(get_db),
):
    """Return one page of an exact city+country feed (as list_reels) plus stats and related places."""
    slug = _location_key(*_split_location_key(location_key))
    if not slug:
        raise HTTPException(status_code=400, detail="Location cannot be empty")
    if _admin_refresh(refresh, viewer):
        _scan_cache["at"] = 0.0

    viewer_id = viewer.user.id if isinstance(viewer, AuthContext) else None
    hidden_paths = unavailable_media_paths_for_viewer(viewer_id, db=db)
    raw = [item for item in _scan_cached(db) if item["rel_path"] not in hidden_paths]
    catalog = _location_catalog(raw, db)
    recent_activity = _recent_activity_by_path(db, raw, window_days) if sort == "recent_trending" else None
    videos = _apply_filters(raw, folder, "", sort, location=slug, recent_activity=recent_activity, db=db)
    page, next_cursor, _ = _list_page(
        videos, sort=sort, filters=_list_filters_hash("location", slug, sort, window_days, folder),
        limit=limit, cursor=cursor, db=db, recent_activity=recent_activity,
    )
    row = catalog.get(slug, {
        "name": slug,
        "slug": slug,
        "city": "",
        "country": "",
        "reel_count": 0,
        "views": 0,
        "likes": 0,
        "image_count": 0,
        "video_count": 0,
        "lat": None,
        "lon": None,
    })
    location_summary = {key: value for key, value in row.items()}
    return {
        "strategy": "proximity-v1",
        "location": location_summary,
        "count": len(videos),
        "total": len(raw),
        "folders": sorted({video["folder"] for video in videos}),
        "related_locations": _related_location_rows(slug, catalog),
        "videos": _list_payload(page, codec, viewer_id, db),
        "next_cursor": next_cursor,
    }


# ─── EXPLORE PREVIEWS (lightweight 720p muted tiles + posters) ─────────

MAX_EXPLORE_PATHS = 24
EXPLORE_GEN_WORKERS = 4


def _stereo_layouts(db: Session, rels: list[str]) -> dict[str, str]:
    """Stored stereo layout of each rel that belongs to a stereo post (cover or slide)."""
    if not rels:
        return {}
    layouts = {
        path: layout
        for path, layout in db.query(Post.media_path, Post.stereo_layout)
        .filter(Post.media_path.in_(rels), Post.stereo_layout != "mono")
    }
    layouts.update(
        (path, layout)
        for path, layout in db.query(PostSlide.media_path, Post.stereo_layout)
        .join(Post, Post.id == PostSlide.post_id)
        .filter(PostSlide.media_path.in_(rels), Post.stereo_layout != "mono")
    )
    return layouts


def _post_projections(db: Session, rels: list[str]) -> dict[str, str]:
    """Projection of the post each rel belongs to (cover or slide)."""
    if not rels:
        return {}
    projections = dict(db.query(Post.media_path, Post.projection).filter(Post.media_path.in_(rels)))
    projections.update(
        db.query(PostSlide.media_path, Post.projection)
        .join(Post, Post.id == PostSlide.post_id)
        .filter(PostSlide.media_path.in_(rels))
    )
    return projections


def _stereo_items(videos: list[dict], db: Session | None) -> list[dict]:
    """Keep stereo items only (the `media=stereo` testing filter): items whose
    post is stereo, and loose legacy-folder files that are exactly 2:1."""
    rels = [video["rel_path"] for video in videos]
    if db is None or not rels:
        layouts, with_post = {}, set()
    else:
        layouts = _stereo_layouts(db, rels)
        with_post = {path for (path,) in db.query(Post.media_path).filter(Post.media_path.in_(rels))}
    return [
        video
        for video in videos
        if video["rel_path"] in layouts
        or (
            video["rel_path"] not in with_post
            and SM.legacy_stereo_layout(video["rel_path"], root=str(OUTPUT_DIR)) != "mono"
        )
    ]


def _gen_explore_assets(
    rel: str, layout: str = "mono", files: dict | None = None, projection: str | None = "flat",
    half: bool | None = None,
) -> tuple[str, str | None, str | None, str | None]:
    """One item's Explore assets. Returns (rel, preview_url, poster_url, error).
    A video's grid clip and poster are the media worker's: until they exist
    the tile keeps its fallback ("pending"); nothing is encoded here. Image
    tiles only need a poster (the full image is its own preview).

    Assets the post's media record (*files*) already lists are answered from
    it; the source is fetched back from R2 only when something must be built.
    """
    root = OUTPUT_DIR.resolve()
    p = (root / rel).resolve()
    if not p.is_relative_to(root) or (files is None and not p.is_file()):
        return rel, None, None, "not found"
    if SM.derived_pending(p):
        # The publish job is building these; the tile keeps its fallback.
        return rel, None, None, "pending"
    # A 3D original's grid assets come from its left-eye 2D rendition, so
    # tiles show one eye at its own aspect (the rendition only exists for
    # stereo posts).
    # A mono video's 2D copy is not a left eye: its grid sits beside the original.
    mono_video = layout == "mono" and p.suffix.lstrip(".").lower() in SM.VIDEO_EXTS
    mono = None if mono_video else SM.stereo_paths(str(p), files)[0]
    if mono is not None:
        p = mono.resolve()
    elif layout in SM.STEREO_LAYOUTS and layout != "mono" and p.suffix.lstrip(".").lower() in SM.IMAGE_EXTS:
        # A still's left eye is a cheap PIL crop: build the rendition now.
        built = (
            SM.make_left_eye_rendition(str(p), layout, projection or "flat", half=half)
            if media_store.fetch_local(p) else None
        )
        if built:
            p = Path(built).resolve()

    def _url(local: str | None) -> str | None:
        if not local:
            return None
        try:
            return public_url(Path(local).resolve().relative_to(root).as_posix())
        except ValueError:
            return None

    def _recorded(path: Path) -> str | None:
        return _url(str(path)) if files is not None and SM.has_media_file(path, files) else None

    if p.suffix.lstrip(".").lower() in SM.IMAGE_EXTS:
        tile_url = _recorded(SM.image_rendition_path(str(p), "tile"))
        if tile_url:
            return rel, tile_url, tile_url, None
        poster_url = _recorded(SM.explore_poster_path(str(p)))
        if not poster_url:
            if not media_store.fetch_local(p):
                return rel, None, None, "not found"
            try:
                poster_url = _url(SM.make_image_poster(str(p)))
            except Exception as ex:  # noqa: BLE001
                return rel, None, None, str(ex)
        # The tile uses the full image (or its left eye) as its own preview.
        return rel, _url(str(p)), poster_url, None
    if files is None:
        # A loose file or an unrecorded post: what is on disk.
        preview, poster = SM.explore_preview_path(str(p)), SM.explore_poster_path(str(p))
        preview_url = _url(str(preview)) if SM.has_media_file(preview, None) else None
        poster_url = _url(str(poster)) if SM.has_media_file(poster, None) else None
    else:
        preview_url = _recorded(SM.explore_preview_path(str(p)))
        poster_url = _recorded(SM.explore_poster_path(str(p)))
    if not preview_url:
        return rel, None, poster_url, "pending"
    return rel, preview_url, poster_url, None


def _drop_local_copies(rels: list[str]) -> None:
    """Drop what a request fetched or built; R2 holds published media.

    A post whose publish job still runs keeps its files: the job reads them.
    """
    media_store.drop_local(
        path for rel in rels if not SM.derived_pending(OUTPUT_DIR / rel) for path in SM.derived_files(OUTPUT_DIR / rel)
    )


EXPLORE_PREVIEW_PER_MINUTE = 30


@router.post("/explore-preview")
def generate_explore_previews(
    paths: list[str],
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    """Generate tiny muted H.264 previews + JPEG posters for Explore tiles.

    Capped per request and fanned out over worker threads so a fresh grid
    visit warms up in seconds, not minutes. Posters generate ~10x faster
    than previews, so tiles paint instantly and upgrade to video as each
    transcode lands. Returns {generated: {rel: preview_url},
    posters: {rel: poster_url}, failed: [...]}.

    Signed-in callers only, rate limited, and in production restricted to
    live published posts so it is not a free transcoder for arbitrary files.
    """
    validate_origin(request)
    kill_switch.require_open(db, paid=False)
    quotas.check_identity(db, request, context, "explore-preview", EXPLORE_PREVIEW_PER_MINUTE, 60)
    if len(paths) > MAX_EXPLORE_PATHS:
        raise HTTPException(
            status_code=400,
            detail=f"Too many paths in one request (max {MAX_EXPLORE_PATHS})",
        )
    from concurrent.futures import ThreadPoolExecutor

    generated: dict[str, str] = {}
    posters: dict[str, str] = {}
    failed = []
    rels = list(paths)
    if is_production():
        hidden = unavailable_media_paths_for_viewer(context.user.id, db, reveal_owner_id=context.user.id)
        live = published_media_paths(db) - hidden
        failed.extend({"path": rel, "error": "not found"} for rel in rels if rel not in live)
        rels = [rel for rel in rels if rel in live]
    layouts = _stereo_layouts(db, rels)
    # Loose files without a post follow the legacy folder rule.
    layouts.update(
        (rel, SM.legacy_stereo_layout(rel, root=str(OUTPUT_DIR)))
        for rel in rels
        if rel not in layouts and Path(rel).parts[:1] and Path(rel).parts[0] in SM.LEGACY_SBS_FOLDERS
        and db.query(Post.id).filter(Post.media_path == rel).first() is None
    )
    records = dict(db.query(Post.media_path, Post.media_files).filter(Post.media_path.in_(rels)).all()) if rels else {}
    projections = _post_projections(db, rels)
    halves = dict(db.query(Post.media_path, Post.stereo_half).filter(Post.media_path.in_(rels)).all()) if rels else {}
    with ThreadPoolExecutor(max_workers=EXPLORE_GEN_WORKERS) as ex:
        for rel, preview_url, poster_url, err in ex.map(
            lambda rel: _gen_explore_assets(
                rel, layouts.get(rel, "mono"), records.get(rel), projections.get(rel), halves.get(rel)
            ),
            rels,
        ):
            if preview_url:
                generated[rel] = preview_url
            if poster_url:
                posters[rel] = poster_url
            if err:
                failed.append({"path": rel, "error": err})
    # Readers serve recorded files only (posts.media_files).
    rerecord_media_files(db, [*generated, *posters])
    db.commit()
    _drop_local_copies(rels)
    return {"generated": generated, "posters": posters, "failed": failed}


# ─── VR TELEMETRY (in-headset diagnostics) ──────────────────────────────

def _dev_only() -> None:
    """Debug endpoints exist only outside production."""
    if is_production():
        raise HTTPException(status_code=404, detail="Not Found")


@router.post("/diag")
def post_diag(payload: dict):
    """Receive a live VR telemetry snapshot from the WebXR render loop."""
    _dev_only()
    _diag.clear()
    _diag.update(payload)
    _diag["server_ts"] = time.time()
    return {"ok": True}


@router.get("/diag")
def get_diag():
    """Return the most recent VR telemetry snapshot (empty until first POST)."""
    _dev_only()
    if not _diag:
        return {"empty": True}
    return _diag


# ─── COMMENTS + ENGAGEMENT COMPATIBILITY ENDPOINTS ──────────────────────

@router.get("/comments")
def get_comments(
    video_path: str,
    viewer: AuthContext | None = Depends(get_optional_auth),
    db: Session = Depends(get_db),
):
    """Return database-backed comments for the legacy player route."""
    records = reel_records(
        [video_path.strip().replace(chr(92), "/")],
        viewer_id=viewer.user.id if isinstance(viewer, AuthContext) else None,
        db=db,
    )
    return {"video_path": video_path, "comments": records.get(video_path, {}).get("comments", [])}


@router.post("/comments")
def create_comment(
    req: CommentCreate,
    request: Request,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    """Create a comment using the authenticated account."""
    from server.routers.social import CommentRequest, create_post_comment

    post = get_post_by_reference(db, media_path=req.video_path)
    if not post:
        raise HTTPException(status_code=404, detail={"code": "POST_NOT_FOUND", "message": "Post not found."})
    return create_post_comment(
        post.id,
        CommentRequest(text=req.text, timestamp=req.timestamp),
        request,
        context,
        db,
    )


@router.post("/comments/{comment_id}/like")
def like_comment(
    comment_id: str,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    """Like a comment through the legacy player route."""
    from server.routers.social import like_social_comment

    return like_social_comment(comment_id, context, db)


@router.delete("/comments/{comment_id}")
def delete_comment(
    comment_id: str,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    from server.routers.social import delete_social_comment

    return delete_social_comment(comment_id, context, db)


class EngagementRequest(BaseModel):
    video_path: str


@router.post("/like")
def like_reel(
    req: EngagementRequest,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    from server.routers.social import set_post_like

    post = get_post_by_reference(db, media_path=req.video_path)
    if not post:
        raise HTTPException(status_code=404, detail={"code": "POST_NOT_FOUND", "message": "Post not found."})
    result = set_post_like(db, post, context.user.id, True)
    return {**result, "video_path": post.media_path}


@router.post("/unlike")
def unlike_reel(
    req: EngagementRequest,
    context: AuthContext = Depends(require_auth_csrf),
    db: Session = Depends(get_db),
):
    from server.routers.social import set_post_like

    post = get_post_by_reference(db, media_path=req.video_path)
    if not post:
        raise HTTPException(status_code=404, detail={"code": "POST_NOT_FOUND", "message": "Post not found."})
    result = set_post_like(db, post, context.user.id, False)
    return {**result, "video_path": post.media_path}


@router.post("/view")
def view_reel(
    req: EngagementRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
    viewer: AuthContext | None = Depends(get_optional_auth),
):
    """Compatibility view route; a loaded reel qualifies as a three-second view."""
    from server.routers.social import ViewRequest, record_view

    post = get_post_by_reference(db, media_path=req.video_path)
    if not post:
        raise HTTPException(status_code=404, detail={"code": "POST_NOT_FOUND", "message": "Post not found."})
    return record_view(
        post.id,
        ViewRequest(watch_ms=3000, source="reels"),
        request,
        response,
        db,
        viewer,
    )


# ─── LOCAL 2D -> SBS SPATIALIZATION ──────────────────────────────────────

MAX_PROXY_PATHS = 50

SPATIALIZE_SRC_DIR = "output/testpipeline"
SPATIALIZE_OUT_DIR = "output/testpipeline-3d"


class SpatializeRequest(BaseModel):
    paths: list[str] | None = None  # output-relative; defaults to all HEVC masters in testpipeline
    strength: float = Field(default=1.0, ge=0.0, le=2.0)
    half_sbs: bool = False


@router.post("/spatialize")
def spatialize(
    req: SpatializeRequest,
    request: Request,
    context: AuthContext = Depends(require_admin_csrf),
    db: Session = Depends(get_db),
):
    """Queue local depth-based SBS conversion of HEVC masters as a background job (admin only)."""
    validate_origin(request)
    rate_limiter.check(db, f"reels-spatialize:{context.user.id}", 10, 60)
    from pipeline.spatial_worker import SpatializeError, discover_hevc_sources

    if req.paths:
        root = Path(SPATIALIZE_SRC_DIR).resolve()
        sources = []
        for rel in req.paths[:MAX_PROXY_PATHS]:
            p = (root / rel).resolve()
            if p.is_relative_to(root) and p.is_file():
                sources.append(str(p))
        if not sources:
            raise HTTPException(status_code=400, detail="No valid HEVC sources under testpipeline")
    else:
        sources = discover_hevc_sources(SPATIALIZE_SRC_DIR)
        if not sources:
            raise HTTPException(
                status_code=400,
                detail=f"No HEVC masters found in {SPATIALIZE_SRC_DIR}",
            )

    def _run(status_callback=None, _sources=tuple(sources)):
        from pipeline.spatial_worker import process_video_spatial

        out_root = Path(SPATIALIZE_OUT_DIR)
        out_root.mkdir(parents=True, exist_ok=True)
        done, failed = [], []
        total = len(_sources)
        for i, src in enumerate(_sources, 1):
            dest = out_root / Path(src).name

            def per_file(msg, _i=i, _n=total, _name=Path(src).name):
                status_callback(f"[{_i}/{_n}] {_name}: {msg}")

            try:
                _, metrics = process_video_spatial(
                    src, str(dest),
                    status_callback=per_file,
                    strength=req.strength,
                    half_sbs=req.half_sbs,
                )
                done.append({"path": dest.as_posix(), **metrics})
            except Exception as ex:  # noqa: BLE001
                if isinstance(ex, SpatializeError):
                    failed.append({"path": Path(src).name, "error": str(ex)})
                else:
                    failed.append({"path": Path(src).name, "error": f"{type(ex).__name__}: {ex}"})
        _scan_cache["at"] = 0.0
        return {"generated": [d["path"] for d in done], "failed": failed}

    job_id = job_manager.create_job("video", owner_id=context.user.id)
    job_manager.submit(job_id, _run, {})
    return {
        "job_id": job_id,
        "queued": [Path(s).name for s in sources],
        "out_dir": SPATIALIZE_OUT_DIR,
    }


@router.get("/spatialize/jobs/{job_id}")
def spatialize_status(
    job_id: str,
    context: AuthContext = Depends(require_admin_csrf),
):
    rec = job_manager.get_job(job_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Unknown job")
    return {
        "status": rec.status.value,
        "phase": rec.phase,
        "elapsed": rec.elapsed,
        "messages": rec.messages[-8:],
        "result": rec.result,
        "error": rec.error,
    }


# Characters that can end or confuse an inline script when they sit in data:
# "<" (a closing tag or an HTML comment), ">" and "&". json.dumps already
# escapes everything outside ASCII, the two line separators included.
_SCRIPT_UNSAFE = str.maketrans({"<": "\\u003c", ">": "\\u003e", "&": "\\u0026"})


def _json_for_script(payload) -> str:
    """JSON-serialize *payload* for embedding inside an inline <script> tag."""
    return json.dumps(payload).translate(_SCRIPT_UNSAFE)


_PLAYER_DATA_SLOTS = re.compile(r"__VIDEO_DATA_JSON__|__FEED_STATE_JSON__|loadVideo\(0\);")
# The same slots in a group, so split() keeps them: {script text: its parts}.
_PLAYER_DATA_SPLIT = re.compile(f"({_PLAYER_DATA_SLOTS.pattern})")
_player_data_split_cache: dict[str, list[str]] = {}


def _fill_player_data(text: str, payload, feed_data, start_idx: int) -> str:
    """Put the feed data and the start index into player script text.

    One pass, so text inside the data is never substituted again: a title
    that holds a placeholder name stays a title.
    """
    values = {
        "__VIDEO_DATA_JSON__": _json_for_script(payload),
        "__FEED_STATE_JSON__": _json_for_script(feed_data),
        "loadVideo(0);": f"loadVideo({start_idx});",
    }
    # The script text comes from the cached template, so it is split around
    # its slots once (a regex pass over 284 KB took about 1.9 ms per request).
    parts = _player_data_split_cache.get(text)
    if parts is None:
        if len(_player_data_split_cache) >= 8:
            _player_data_split_cache.clear()
        parts = _player_data_split_cache[text] = _PLAYER_DATA_SPLIT.split(text)
    # Even items are literal text, odd items the slot names.
    return "".join(values[part] if index % 2 else part for index, part in enumerate(parts))


_player_template_cache: dict = {"key": None, "html": None}


def _player_template() -> str:
    """reels.html for /player with its icons injected and each vendored-script
    placeholder turned into a <script src>. None of that depends on the
    request, and the nine regex passes over 400 KB took about 10 ms, so it is
    redone only when the template, an icon or a vendored script changes."""
    path = ASSETS_DIR / "reels.html"
    urls = {placeholder: _player_script_url(name) for placeholder, name in PLAYER_SCRIPTS.items()}
    key = (path, path.stat().st_mtime_ns, dict(_icon_snippets()), urls)
    if _player_template_cache["key"] == key:
        return _player_template_cache["html"]
    html = _inject_icons(path.read_text(encoding="utf-8"))
    for placeholder, url in urls.items():
        html = re.sub(
            rf"(<script\b[^>]*)>\s*{placeholder}\s*</script>",
            (lambda m, url=url: f'{m.group(1)} src="{url}"></script>') if url else "",
            html,
        )
    _player_template_cache.update(key=key, html=html)
    return html


@router.get("/player", response_class=HTMLResponse, dependencies=[HEAVY_READ])
def reels_player(
    request: Request,
    response: Response,
    folder: str | None = None,
    codec: str | None = "hevc",
    search: str = "",
    sort: str = "for_you",
    window_days: int = RECENT_ACTIVITY_DEFAULT_DAYS,
    tunnel: str = "",
    refresh: bool = False,
    start: int = 0,
    media: str | None = None,
    tag: str | None = None,
    location: str | None = None,
    feed: str | None = None,
    author: str | None = None,
    post: str | None = None,
    pack_id: str | None = None,
    restart: bool = False,
    viewer: AuthContext | None = Depends(get_optional_auth),
    db: Session = Depends(get_db),
):
    """Render the full Reels/VR player page for embedding in an iframe."""
    feed_data = _pack_feed_data(
        db=db,
        viewer=viewer,
        pack_id=pack_id,
        codec=codec,
        tunnel=tunnel,
        restart=restart,
    ) if pack_id else _recommendation_feed_data(
        request=request,
        response=response,
        db=db,
        viewer=viewer,
        folder=folder,
        codec=codec,
        search=search,
        window_days=window_days,
        sort=sort,
        tunnel=tunnel,
        refresh=refresh,
        media=media,
        tag=tag,
        location=location,
        feed=feed,
        author=author,
        post=post,
    )
    payload = feed_data["items"]
    try:
        if pack_id and not restart and (feed_data.get("resume") or {}).get("current_item_id"):
            resume_item_id = feed_data["resume"]["current_item_id"]
            start_idx = next(
                (index for index, item in enumerate(payload) if item.get("pack_item_id") == resume_item_id),
                0,
            )
        else:
            start_idx = 0 if post else max(0, min(int(start), max(0, len(payload) - 1)))
    except (TypeError, ValueError):
        start_idx = 0
    feed_data["start_index"] = start_idx

    try:
        html = _player_template()
    except OSError as ex:
        raise HTTPException(status_code=500, detail=f"Template missing: {ex}") from ex

    # CSP nonce on every <script> tag (server/security_headers.py).
    html = nonce_request_html(request, html)

    html = _fill_player_data(html, payload, feed_data, start_idx)
    headers = {"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0", "Vary": "Accept-Encoding"}
    content = html.encode("utf-8")
    # ~400 KB of HTML crosses the tunnel to Cloudflare; gzip sends about a fifth of it.
    if "gzip" in request.headers.get("accept-encoding", "").lower():
        content = gzip.compress(content, compresslevel=5)
        headers["Content-Encoding"] = "gzip"
    result = Response(content=content, media_type="text/html; charset=utf-8", headers=headers)
    for header, value in response.raw_headers:
        if header.lower() == b"set-cookie":
            result.raw_headers.append((header, value))
    return result


def _scope_rules(css: str, root: str = "#sxReelsRoot") -> list[str]:
    """Scope one flat level of `selector { body }` rules to *root*."""
    out = []
    for rule in css.split("}"):
        rule = rule.strip()
        if "{" not in rule:
            continue
        sel, _, body = rule.partition("{")
        sel = sel.strip()
        if not sel or sel.startswith("@"):
            continue
        if re.fullmatch(r"(html|body)(\s*,\s*(html|body))*", sel):
            continue
        parts = [p.strip() for p in sel.split(",") if p.strip()]
        scoped = ", ".join(f"{root} *" if p == "*" else f"{root} {p}" for p in parts)
        out.append(f"{scoped} {{ {body.strip()} }}")
    return out


def _extract_at_blocks(css: str, at_rule: str) -> tuple[str, list[tuple[str, str]]]:
    """Split out `@<at_rule> header { ... }` blocks (balanced braces).

    Returns (remaining_css, [(header, inner_css), ...]) where header includes
    the at-rule name and its prelude, e.g. "@media (max-width:480px)".
    """
    blocks = []
    rest: list[str] = []
    i = 0
    while True:
        m = re.search(rf"@{at_rule}\b[^{{]*\{{", css[i:])
        if not m:
            rest.append(css[i:])
            break
        start = i + m.start()
        rest.append(css[i:start])
        depth = 0
        j = start
        while j < len(css):
            if css[j] == "{":
                depth += 1
            elif css[j] == "}":
                depth -= 1
                if depth == 0:
                    break
            j += 1
        header, _, _ = css[start:].partition("{")
        inner = css[start + len(header) + 1: j]
        blocks.append((header.strip(), inner))
        i = j + 1
    return "".join(rest), blocks


def _extract_media_blocks(css: str) -> tuple[str, list[tuple[str, str]]]:
    return _extract_at_blocks(css, "media")


def _scope_css(css: str, root: str = "#sxReelsRoot") -> str:
    """Scope the player's page-level CSS to the mount root so it can be
    embedded directly in the SPA without clobbering the app's own styles."""
    # Preserve @import statements (e.g. Google Fonts / Material Symbols).
    # URLs contain `;` (font-weight ranges) so match `url(...)` not bare `;`.
    imports = re.findall(r"@import\s+url\([^)]+\)\s*;", css)
    # Remove imports before block parsing so they don't get split on '}'
    css_no_imports = re.sub(r"@import\s+url\([^)]+\)\s*;", "", css)
    # @keyframes names are global and their `from`/`to` steps are not selectors,
    # so pass them through verbatim (they used to be dropped, leaving the ticker
    # slide-up and the comment highlight pulse without animation in the SPA).
    css_no_frames, keyframe_blocks = _extract_at_blocks(css_no_imports, "keyframes")
    # Keep @media blocks (responsive rail/overlay rules) with scoped inners;
    # any other @-rule is still dropped.
    css_no_media, media_blocks = _extract_media_blocks(css_no_frames)
    out = _scope_rules(css_no_media, root)
    for header, inner in media_blocks:
        scoped_inner = _scope_rules(inner, root)
        if scoped_inner:
            out.append(f"{header} {{ {' '.join(scoped_inner)} }}")
    for header, inner in keyframe_blocks:
        out.append(f"{header} {{ {' '.join(inner.split())} }}")
    # Keep imports at top so font loads before scoped rules
    if imports:
        return "\n".join(imports) + "\n" + "\n".join(out)
    return "\n".join(out)


@router.get("/vr-video-path-ab", response_class=HTMLResponse)
def vr_video_path_ab(
    request: Request,
    master: str | None = None,
):
    """Temporary diagnostic page (black-square investigation §3.6+): plays one
    master through a direct THREE.VideoTexture — the path other Quest video
    sites use — with no canvas proxy, no UI meshes, no readbacks.
    `master` picks a path under the media root; defaults to the largest
    master. The page's own `?src=` overrides the video URL client-side."""
    _dev_only()
    try:
        html = (ASSETS_DIR / "vr_video_path_ab.html").read_text(encoding="utf-8")
    except OSError as ex:
        raise HTTPException(status_code=500, detail=f"Template missing: {ex}") from ex
    html = nonce_request_html(request, html)
    default_rel = master
    if not default_rel:
        try:
            candidates = [
                p for p in OUTPUT_DIR.rglob("*.mp4")
                if not any(s in p.name for s in ("-preview", "-explore", "-quest", SM.MONO_SUFFIX + "."))
            ]
            if candidates:
                biggest = max(candidates, key=lambda p: p.stat().st_size)
                default_rel = biggest.resolve().relative_to(OUTPUT_DIR.resolve()).as_posix()
        except (OSError, ValueError):
            default_rel = None
    default_src = public_url(default_rel) if default_rel else ""
    three_js = ASSETS_DIR / "three.min.js"
    if three_js.exists():
        html = html.replace("__THREE_JS__", three_js.read_text(encoding="utf-8"))
    html = html.replace("__DEFAULT_SRC__", default_src)
    return Response(
        content=html,
        media_type="text/html; charset=utf-8",
        headers={"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0"},
    )


@router.get("/player-script/{name}")
def reels_player_script(name: str, v: str = ""):
    """One vendored player script at its old /api/ path (no edge cache)."""
    return _player_script_response(name, v)


# Mounted at the root by server/app.py: the edge-cacheable home of the scripts.
asset_router = APIRouter(tags=["reels"])


@asset_router.get(PLAYER_ASSET_PREFIX + "{name}")
def player_asset(name: str, v: str = ""):
    """One vendored player script, outside /api/ so the edge may keep it."""
    return _player_script_response(name, v)


def _player_script_response(name: str, v: str) -> FileResponse:
    """A request carrying the file's current hash is cached for a year by
    browsers and the edge (a changed file gets a new URL); any other revalidates.
    The body is the same static file for every visitor."""
    if name not in PLAYER_SCRIPTS.values() and name not in ON_DEMAND_PLAYER_SCRIPTS:
        raise HTTPException(status_code=404, detail="Not found")
    url = _player_script_url(name)
    if url is None:
        raise HTTPException(status_code=404, detail="Not found")
    current = url.endswith(f"?v={v}")
    return FileResponse(
        ASSETS_DIR / name,
        media_type="text/javascript; charset=utf-8",
        headers={"Cache-Control": "public, max-age=31536000, immutable" if current else "no-cache"},
    )


_inline_template_cache: dict = {"key": None, "parts": None}


def _inline_player_template() -> tuple[list[str], str, str]:
    """reels.html split for /player-inline: the bodies of its inline <script>
    tags, its CSS scoped to the mount root, and its body markup. None of that
    depends on the request, and splitting 400 KB took about 8 ms, so it is
    redone only when the template or an icon changes on disk."""
    path = ASSETS_DIR / "reels.html"
    key = (path, path.stat().st_mtime_ns, dict(_icon_snippets()))
    if _inline_template_cache["key"] == key:
        return _inline_template_cache["parts"]
    html = path.read_text(encoding="utf-8")

    # Resolve shared icon tokens before script extraction so both markup
    # and inline player JS get artwork from the one icons folder.
    html = _inject_icons(html)

    tags = re.findall(r"<script>(.*?)</script>", html, re.S)

    style_match = re.search(r"<style>(.*?)</style>", html, re.S)
    css = _scope_css(style_match.group(1)) if style_match else ""
    # Also forward any <link rel="stylesheet"> (Google Fonts / Material Symbols) as @import for the SPA mount.
    for href in re.findall(r'<link[^>]+href="([^"]+)"[^>]*>', html):
        if ("fonts.googleapis" in href or "material" in href.lower() or "gstatic" in href) and href not in css:
            css = f'@import url("{href}");\n' + css
    # The frame fills the mount: .sx-reels-mount (global.css) already caps the square by the
    # viewport, so a second cap here left black bands inside the mount's border.
    css += (
        "\n#sxReelsRoot .reels-phone-frame {"
        " width: 100%;"
        " height: auto;"
        " aspect-ratio: 1 / 1;"
        "}"
        "\n#sxReelsRoot .reels-phone-frame:fullscreen,"
        " #sxReelsRoot .reels-phone-frame:-webkit-full-screen {"
        " width: min(100vw, 100vh);"
        " height: min(100vw, 100vh);"
        " max-width: none;"
        " max-height: none;"
        " position: absolute;"
        " inset: 0;"
        " margin: auto;"
        " border: none;"
        "}"
    )

    # Anchor the body search after </style>: a literal "<body>" inside a
    # head comment would otherwise hijack this naive match and leak raw
    # CSS into the player markup.
    _style_end = html.find("</style>")
    _body_scope = html[_style_end:] if _style_end != -1 else html
    body_match = re.search(r"<body>(.*?)</body>", _body_scope, re.S)
    body_html = body_match.group(1) if body_match else ""
    # Strip <script> tags from body_html so innerHTML gets clean markup without unparsed placeholders
    body_html = re.sub(r"<script.*?>.*?</script>", "", body_html, flags=re.S)

    parts = (tags, css, body_html)
    _inline_template_cache.update(key=key, parts=parts)
    return parts


@router.get("/player-inline", dependencies=[HEAVY_READ])
def reels_player_inline(
    request: Request,
    response: Response,
    folder: str | None = None,
    codec: str | None = "hevc",
    search: str = "",
    sort: str = "for_you",
    window_days: int = RECENT_ACTIVITY_DEFAULT_DAYS,
    tunnel: str = "",
    refresh: bool = False,
    start: int = 0,
    media: str | None = None,
    tag: str | None = None,
    location: str | None = None,
    feed: str | None = None,
    author: str | None = None,
    post: str | None = None,
    play: str | None = None,
    pack_id: str | None = None,
    restart: bool = False,
    viewer: AuthContext | None = Depends(get_optional_auth),
    db: Session = Depends(get_db),
):
    """Return the Reels/VR player as CSS + HTML + scripts for direct in-SPA
    embedding (no iframe, so the player sizes itself to the page).

    `play` is a deep-linked media path; the player starts on it."""
    feed_data = _pack_feed_data(
        db=db,
        viewer=viewer,
        pack_id=pack_id,
        codec=codec,
        tunnel=tunnel,
        restart=restart,
    ) if pack_id else _recommendation_feed_data(
        request=request,
        response=response,
        db=db,
        viewer=viewer,
        folder=folder,
        codec=codec,
        search=search,
        window_days=window_days,
        sort=sort,
        tunnel=tunnel,
        refresh=refresh,
        media=media,
        tag=tag,
        location=location,
        feed=feed,
        author=author,
        post=post,
    )
    payload = feed_data["items"]
    # The feed holds posts only, so a deep-linked file without a post is
    # hydrated on its own and put first.
    play_idx = None
    if play and not pack_id and not post:
        play_idx = next((index for index, item in enumerate(payload) if item.get("path") == play), None)
        if play_idx is None:
            viewer_id = viewer.user.id if isinstance(viewer, AuthContext) else None
            # Only the path in ``play`` is looked up, so this opens the
            # creator's own private reel and nobody else's.
            hidden_paths = unavailable_media_paths_for_viewer(viewer_id, db=db, reveal_owner_id=viewer_id)
            video = next(
                (item for item in _scan_cached(db) if item["rel_path"] == play and play not in hidden_paths),
                None,
            )
            if video:
                payload[:0] = _player_payload([video], codec, tunnel=tunnel, viewer_id=viewer_id, db=db)
                play_idx = 0
    try:
        if pack_id and not restart and (feed_data.get("resume") or {}).get("current_item_id"):
            resume_item_id = feed_data["resume"]["current_item_id"]
            start_idx = next(
                (index for index, item in enumerate(payload) if item.get("pack_item_id") == resume_item_id),
                0,
            )
        elif play_idx is not None:
            start_idx = play_idx
        else:
            start_idx = 0 if post else max(0, min(int(start), max(0, len(payload) - 1)))
    except (TypeError, ValueError):
        start_idx = 0
    feed_data["start_index"] = start_idx

    try:
        tags, css, body_html = _inline_player_template()
    except OSError as ex:
        raise HTTPException(status_code=500, detail=f"Template missing: {ex}") from ex

    # Inline template scripts come back as strings; vendored ones as
    # {"src": url}, which the client loads (in order) from the browser cache.
    scripts: list = []
    for tag in tags:
        name = PLAYER_SCRIPTS.get(tag.strip())
        if name:
            url = _player_script_url(name)
            if url:
                scripts.append({"src": url, "lazy": True} if name in LAZY_PLAYER_SCRIPTS else {"src": url})
        else:
            # Also sets the deep-link start index (Explore → Reels): the
            # hard-coded initial loadVideo(0) becomes the clamped start offset.
            scripts.append(_fill_player_data(tag, payload, feed_data, start_idx))

    if scripts:
        init = scripts[-1]
        init += (
            "\nwindow.__sxReelsDomCleanup = window.__sxReelsCleanup;\n"
            "window.__sxReelsCleanup = function () {\n"
            "  if (window.__sxReelsDomCleanup) {\n"
            "    try { window.__sxReelsDomCleanup(); } catch (e) {}\n"
            "    window.__sxReelsDomCleanup = null;\n"
            "  }\n"
            "  if (window.__sxReelsRuntimeCleanup) {\n"
            "    try { window.__sxReelsRuntimeCleanup(); } catch (e) {}\n"
            "    window.__sxReelsRuntimeCleanup = null;\n"
            "  }\n"
            "  if (window.__sxImageTimer) {\n"
            "    clearTimeout(window.__sxImageTimer);\n"
            "    window.__sxImageTimer = null;\n"
            "  }\n"
            "  if (window.__sxReelsKeydown) {\n"
            "    window.removeEventListener('keydown', window.__sxReelsKeydown);\n"
            "    window.__sxReelsKeydown = null;\n"
            "  }\n"
            "  if (window.__sxGlowInterval) {\n"
            "    clearInterval(window.__sxGlowInterval);\n"
            "    window.__sxGlowInterval = null;\n"
            "  }\n"
            "  try {\n"
            "    const v = document.getElementById('reelsVideo');\n"
            "    if (v) {\n"
            "      v.pause();\n"
            "      v.removeAttribute('src');\n"
            "      v.load();\n"
            "    }\n"
            "  } catch (e) {}\n"
            "};"
        )
        scripts[-1] = init

    result = JSONResponse(
        {
            "count": len(payload),
            "start": start_idx,
            "feed": {
                key: value
                for key, value in feed_data.items()
                if key not in {"items", "feed_params"}
            },
            "css": css,
            "html": body_html,
            "scripts": scripts,
        },
        headers={"Cache-Control": "no-store, no-cache, must-revalidate, max-age=0"},
    )
    for header, value in response.raw_headers:
        if header.lower() == b"set-cookie":
            result.raw_headers.append((header, value))
    return result
