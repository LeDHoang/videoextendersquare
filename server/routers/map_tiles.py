"""Map tile proxy for the VR earth zoom map (docs/earth-zoom-map-plan.md, Phase Z0).

Serves slippy-map raster tiles same-origin so the WebXR globe can drape real
basemap geography on the sphere past the holographic crossfade band. Two layers
(Earth Zoom v2): ``base`` (geography) and ``labels`` (text-only, transparent)
so the client can tint geography toward the holographic palette without
touching glyphs. Upstream defaults to keyless OSM standard raster (labels baked
in; labels layer disabled by default → client renders base-only); Esri World
Street Map and keyed CARTO dark @2x split layers are opt-in via
SX_MAP_TILES_URL / SX_MAP_LABELS_URL (anonymous CARTO returns key-wall
placeholders). Every tile is
fetched upstream at most once (disk cache keyed per layer and per upstream
template), then served immutable — Cloudflare edge caching (topology in
docs/to-beta.md) absorbs repeat traffic.

Hard contracts:
- Never 500 for tile content: disabled → 404, upstream failure → 502 with a
  short Retry-After. The globe must always render (client falls back to the
  holographic canvas, same contract as /api/reels/earth-texture).
- Provider usage policy: compliant User-Agent upstream, per-IP fetch guard
  against planetary enumeration through the proxy.
- Attribution is a license requirement: every tile response carries the
  X-Map-Attribution header and /attribution exposes it as JSON for the UI.
"""

from __future__ import annotations

import collections
import hashlib
import math
import os
import threading
import time
import urllib.request
import urllib3
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import FileResponse

from server.social.auth import request_identity

router = APIRouter(prefix="/api/reels/map-tiles", tags=["reels"])

MAX_ZOOM = 17
# Keyless default: OSM standard raster (labels baked in, light theme — the
# client GPU-tints it toward holo cyan). OSM may block a proxy it considers
# out of policy (seen 2026-10-04: TLS resets plus an "Access blocked"
# placeholder flagged by X-Blocked, which _fetch_upstream rejects so it is never
# cached). Esri World Street Map
# (https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x})
# works keyless but needs an ArcGIS plan for commercial use; CARTO's anonymous
# basemaps return "API KEY REQUIRED" placeholders (2026-10-03). An empty labels
# template disables the labels layer (404 fast-path; the client renders
# base-only, non-fatal).
DEFAULT_UPSTREAM = "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
DEFAULT_LABELS_UPSTREAM = ""
UPSTREAM_SUBDOMAINS = ("a", "b", "c", "d")
LAYERS = ("base", "labels")
DEFAULT_CACHE_DIR = "data/map_tiles"
USER_AGENT = "EchoVR-MapTiles/1.0 (https://github.com/LeDHoang/videoextendersquare)"
FETCH_TIMEOUT_S = 10.0
MAX_TILE_BYTES = 1 << 20  # 1 MB — a legit 256px raster tile is ~10-60 KB
OSM_ATTRIBUTION_BASE = "© OpenStreetMap contributors"
OSM_ATTRIBUTION_URL = "https://www.openstreetmap.org/copyright"
ESRI_ATTRIBUTION = "Powered by Esri — Sources: Esri, HERE, Garmin, USGS, NGA, © OpenStreetMap contributors, GIS User Community"
ESRI_ATTRIBUTION_URL = "https://www.esri.com/en-us/legal/terms/full-master-agreement"

_pool: urllib3.PoolManager | None = None
_pool_lock = threading.Lock()


def _get_http_pool() -> urllib3.PoolManager:
    global _pool
    if _pool is None:
        with _pool_lock:
            if _pool is None:
                _pool = urllib3.PoolManager(
                    num_pools=10,
                    maxsize=32,
                    timeout=urllib3.Timeout(connect=3.0, read=FETCH_TIMEOUT_S),
                    headers={"User-Agent": USER_AGENT, "Accept": "image/png,image/*;q=0.8"},
                )
    return _pool


def _configured_templates() -> tuple[str, ...]:
    try:
        return (_upstream_template("base"), _upstream_template("labels"))
    except Exception:
        return ()


def map_labels_enabled() -> bool:
    """A labels upstream is configured. The player reads this (feed data) and asks for no labels tile without one."""
    return bool(_upstream_template("labels"))


def _uses_esri() -> bool:
    return "arcgisonline" in (_upstream_template("base") or "").lower()


def _attribution_text() -> str:
    """Credit data actually served: Esri's required credit for the Esri
    default, else OSM (plus CARTO only when a CARTO template is configured)."""
    if _uses_esri():
        return ESRI_ATTRIBUTION
    text = OSM_ATTRIBUTION_BASE
    if any("carto" in (t or "").lower() for t in _configured_templates()):
        text += " © CARTO"
    return text


def _tile_theme() -> str:
    """Raster palette hint for the client tint: dark CARTO styles are already
    night-coloured, every other default (Esri, OSM) is a light street map."""
    base = (_upstream_template("base") or "").lower()
    return "dark" if ("carto" in base and "dark" in base) else "light"


def _sniff_image_type(head: bytes) -> str:
    """Media type from magic bytes: providers mix PNG and JPEG (Esri) while
    the cache layout keeps one ``.png`` file name per tile."""
    if head.startswith(b"\xff\xd8"):
        return "image/jpeg"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    return "image/png"


def _attribution_header() -> str:
    text = _attribution_text().replace("©", "(C)").replace("—", "-")
    return text.encode("ascii", "ignore").decode("ascii")
CACHE_HEADERS = {"Cache-Control": "public, max-age=604800, immutable"}
# Header-safe copy of the attribution: HTTP headers are latin-1/ASCII tooling
# territory, so the © glyph stays in the JSON route (UTF-8) and headers use (C).

# Per-IP sliding-window guard counted on upstream fetches only (cache hits are
# free). A heavy VR zoom session pulls bursts of ≤ ~200 tile slots × 2 layers;
# the cap blocks whole-planet enumeration without touching legit play. A second
# budget caps upstream fetches for all clients together, so many IPs cannot
# add up to a load the provider's usage policy would block.
RATE_LIMIT_COUNT = 720
RATE_LIMIT_WINDOW_S = 60.0
GLOBAL_RATE_LIMIT_COUNT = 30000
GLOBAL_RATE_LIMIT_WINDOW_S = 3600.0
# One client's share of the hour budget, so a single IP under its per-minute
# cap cannot keep the shared budget empty for everyone else.
CLIENT_HOURLY_LIMIT_COUNT = 6000
CLIENT_HOURLY_WINDOW_S = 3600.0
# A client with no accepted fetch for this long is dropped from _rate_hits, and
# its hourly count starts again.
CLIENT_IDLE_S = 1800.0
_rate_lock = threading.Lock()
_rate_hits: dict[str, list[float]] = {}
_global_hits: collections.deque[float] = collections.deque()
_next_rate_sweep = 0.0  # monotonic time of the next sweep of idle _rate_hits keys

# Disk cache cap: past it, the least recently used tiles are deleted down to
# CACHE_PRUNE_TARGET of the cap. A pruned tile is fetched again on demand.
MAX_CACHE_BYTES = 2 << 30
CACHE_PRUNE_TARGET = 0.8
# A cache hit refreshes a tile's mtime when it is older than this, so "used"
# is tracked to within a day without a write on every hit.
CACHE_TOUCH_AFTER_S = 86400.0
# A temp file older than this was left by a write that crashed; the prune deletes it.
TEMP_FILE_MAX_AGE_S = 3600.0
_cache_size_lock = threading.Lock()
_cache_bytes: int | None = None  # None until the first store measures the directory


class UpstreamTileError(Exception):
    """Upstream fetch failed; the route turns this into a 502, never a 500."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def _tiles_enabled() -> bool:
    return os.environ.get("SX_MAP_TILES_ENABLED", "1").strip().lower() not in {"0", "false", "no"}


def _upstream_template(layer: str = "base") -> str:
    if layer == "labels":
        return os.environ.get("SX_MAP_LABELS_URL", DEFAULT_LABELS_UPSTREAM).strip() or DEFAULT_LABELS_UPSTREAM
    return os.environ.get("SX_MAP_TILES_URL", DEFAULT_UPSTREAM).strip() or DEFAULT_UPSTREAM


def _upstream_url(layer: str, z: int, x: int, y: int) -> str:
    """Expand {z}/{x}/{y} plus an optional {s} subdomain (deterministic per tile
    so the browser/edge cache and our disk cache agree on one URL)."""
    template = _upstream_template(layer)
    sub = UPSTREAM_SUBDOMAINS[(x + y) % len(UPSTREAM_SUBDOMAINS)]
    return template.replace("{s}", sub).format(z=z, x=x, y=y)


def _cache_dir() -> Path:
    return Path(os.environ.get("SX_MAP_TILES_CACHE_DIR", DEFAULT_CACHE_DIR))


def _fetch_upstream(url: str) -> tuple[bytes, str]:
    """Fetch one tile upstream using connection-pooled HTTP keep-alive."""
    pool = _get_http_pool()
    try:
        resp = pool.request(
            "GET",
            url,
            retries=urllib3.util.Retry(total=1, connect=1, read=1, status=1, backoff_factor=0.2),
        )
        status = getattr(resp, "status", 200) or 200
        if status != 200:
            raise UpstreamTileError(f"upstream status {status}")
        # OSM answers blocked clients with a 200 "Access blocked" placeholder
        # image flagged only by this header — never cache it as geography.
        if resp.headers.get("X-Blocked"):
            raise UpstreamTileError(f"upstream blocked: {resp.headers.get('X-Blocked')}")
        content_type = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        data = resp.data
    except UpstreamTileError:
        raise
    except Exception as exc:
        raise UpstreamTileError(f"upstream unreachable: {exc}") from exc
    return data, content_type


def _validate_tile_payload(data: bytes, content_type: str) -> None:
    """Reject HTML error pages / oversized payloads from any fetch path (route-level,
    so a stubbed fetch in tests exercises the same guard)."""
    ctype = (content_type or "").split(";")[0].strip().lower()
    if not ctype.startswith("image/"):
        raise UpstreamTileError(f"upstream content-type {ctype or 'unknown'}")
    if not data or len(data) > MAX_TILE_BYTES:
        raise UpstreamTileError(f"upstream payload {len(data)} bytes out of bounds")


def _check_fetch_rate(identity: str) -> bool:
    """Sliding-window caps on upstream fetches (cache hits never count): per IP
    RATE_LIMIT_COUNT a minute and CLIENT_HOURLY_LIMIT_COUNT an hour, and
    GLOBAL_RATE_LIMIT_COUNT an hour for all clients together. A fetch is
    recorded only when every cap has room."""
    global _next_rate_sweep
    now = time.monotonic()
    cutoff = now - RATE_LIMIT_WINDOW_S
    hour_cutoff = now - CLIENT_HOURLY_WINDOW_S
    global_cutoff = now - GLOBAL_RATE_LIMIT_WINDOW_S
    with _rate_lock:
        if now >= _next_rate_sweep:
            # Drop clients idle for CLIENT_IDLE_S, so the table stays small.
            idle_cutoff = now - CLIENT_IDLE_S
            for idle in [key for key, times in _rate_hits.items() if not times or times[-1] <= idle_cutoff]:
                del _rate_hits[idle]
            _next_rate_sweep = now + RATE_LIMIT_WINDOW_S
        hits = [t for t in _rate_hits.get(identity, []) if t > hour_cutoff]
        _rate_hits[identity] = hits
        while _global_hits and _global_hits[0] <= global_cutoff:
            _global_hits.popleft()
        recent = sum(1 for t in hits if t > cutoff)
        if (
            recent >= RATE_LIMIT_COUNT
            or len(hits) >= CLIENT_HOURLY_LIMIT_COUNT
            or len(_global_hits) >= GLOBAL_RATE_LIMIT_COUNT
        ):
            return False
        hits.append(now)
        _global_hits.append(now)
    return True


def _retry_after_s(identity: str) -> int:
    """Seconds until a refused client's next upstream fetch can pass."""
    now = time.monotonic()
    waits = [1.0]
    with _rate_lock:
        hits = _rate_hits.get(identity, [])
        recent = [t for t in hits if t > now - RATE_LIMIT_WINDOW_S]
        if len(recent) >= RATE_LIMIT_COUNT:
            waits.append(recent[-RATE_LIMIT_COUNT] + RATE_LIMIT_WINDOW_S - now)
        if len(hits) >= CLIENT_HOURLY_LIMIT_COUNT:
            # Freed when enough hits leave the hour, or when the idle sweep drops the client.
            leaves_hour = hits[-CLIENT_HOURLY_LIMIT_COUNT] + CLIENT_HOURLY_WINDOW_S
            waits.append(min(leaves_hour, hits[-1] + CLIENT_IDLE_S) - now)
        if len(_global_hits) >= GLOBAL_RATE_LIMIT_COUNT:
            waits.append(_global_hits[-GLOBAL_RATE_LIMIT_COUNT] + GLOBAL_RATE_LIMIT_WINDOW_S - now)
    return math.ceil(max(waits))


def _tile_cache_path(z: int, x: int, y: int, layer: str = "base") -> Path:
    # Keyed by a short hash of the upstream template: swapping provider (e.g.
    # the legacy light OSM raster → CARTO dark) never serves stale-style tiles.
    tag = hashlib.sha1(_upstream_template(layer).encode("utf-8"), usedforsecurity=False).hexdigest()[:10]
    return _cache_dir() / layer / tag / str(z) / str(x) / f"{y}.png"


def _store_tile(cache_file: Path, data: bytes) -> None:
    """Atomic write: temp sibling + rename so concurrent readers never see halves."""
    try:
        cache_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = cache_file.with_name(cache_file.name + f".tmp-{threading.get_ident()}")
        tmp.write_bytes(data)
        os.replace(tmp, cache_file)
    except OSError:
        return  # caching is an optimization; serving the bytes still succeeded
    global _cache_bytes
    with _cache_size_lock:
        if _cache_bytes is None:
            _prune_cache()  # measures the directory (and prunes if already over)
        else:
            _cache_bytes += len(data)
        if _cache_bytes > MAX_CACHE_BYTES:
            _prune_cache()


def _prune_cache() -> None:
    """Delete the least recently used tiles until the cache is at or under
    CACHE_PRUNE_TARGET of MAX_CACHE_BYTES, and record the resulting size.
    Also deletes temp files left by writes that crashed."""
    global _cache_bytes
    tiles = []
    stale_before = time.time() - TEMP_FILE_MAX_AGE_S
    for path in _cache_dir().rglob("*.png*"):
        try:
            stat = path.stat()
        except OSError:
            continue  # vanished while listing
        if not path.is_file():
            continue
        if path.suffix == ".png":
            tiles.append((stat.st_mtime, stat.st_size, path))
        elif ".png.tmp-" in path.name and stat.st_mtime < stale_before:
            path.unlink(missing_ok=True)  # a newer temp file may be a write in flight
    total = sum(size for _, size, _ in tiles)
    if total > MAX_CACHE_BYTES:
        target = MAX_CACHE_BYTES * CACHE_PRUNE_TARGET
        for _, size, path in sorted(tiles, key=lambda tile: tile[0]):
            if total <= target:
                break
            path.unlink(missing_ok=True)
            total -= size
    _cache_bytes = total


def _tile_headers() -> dict[str, str]:
    return {**CACHE_HEADERS, "X-Map-Attribution": _attribution_header()}


def _validate_tile_coords(z: int, x: int, y: int) -> None:
    if z < 0 or z > MAX_ZOOM:
        raise HTTPException(
            status_code=400,
            detail={"code": "MAP_TILE_ZOOM_INVALID", "message": f"Zoom must be 0-{MAX_ZOOM}."},
        )
    span = 1 << z
    if x < 0 or x >= span or y < 0 or y >= span:
        raise HTTPException(
            status_code=400,
            detail={"code": "MAP_TILE_COORD_INVALID", "message": f"Tile x/y must be 0-{span - 1} at zoom {z}."},
        )


@router.get("/attribution")
def map_tile_attribution():
    """Attribution metadata for the VR globe UI (license requirement)."""
    return {
        "attribution": _attribution_text(),
        "url": ESRI_ATTRIBUTION_URL if _uses_esri() else OSM_ATTRIBUTION_URL,
        "theme": _tile_theme(),
        "enabled": _tiles_enabled(),
        "max_zoom": MAX_ZOOM,
        "layers": list(LAYERS),
    }


@router.get("/{z}/{x}/{y}.png")
def get_map_tile(z: int, x: int, y: int, request: Request):
    """Legacy single-layer route: alias for the ``base`` layer."""
    return _serve_tile("base", z, x, y, request)


@router.get("/{layer}/{z}/{x}/{y}.png")
def get_map_layer_tile(layer: str, z: int, x: int, y: int, request: Request):
    """Serve one tile of a named layer (``base`` geography or ``labels`` text)."""
    if layer not in LAYERS:
        raise HTTPException(
            status_code=400,
            detail={"code": "MAP_TILE_LAYER_INVALID", "message": f"Layer must be one of {', '.join(LAYERS)}."},
        )
    return _serve_tile(layer, z, x, y, request)


def _serve_tile(layer: str, z: int, x: int, y: int, request: Request):
    """Serve one slippy-map raster tile, disk-cached and upstream-guarded."""
    if not _tiles_enabled():
        raise HTTPException(
            status_code=404,
            detail={"code": "MAP_TILES_DISABLED", "message": "Map tiles are disabled on this server."},
        )
    if layer == "labels" and not map_labels_enabled():
        # Labels opt-in: no labels upstream configured (default) → fast 404.
        # The client treats labels failure as non-fatal and renders base-only.
        raise HTTPException(
            status_code=404,
            detail={"code": "MAP_TILE_LAYER_DISABLED", "message": "Labels layer has no upstream configured."},
        )
    _validate_tile_coords(z, x, y)

    cache_file = _tile_cache_path(z, x, y, layer)
    if cache_file.is_file():
        try:
            with cache_file.open("rb") as fh:
                media_type = _sniff_image_type(fh.read(12))
        except OSError:
            media_type = "image/png"
        try:
            if time.time() - cache_file.stat().st_mtime > CACHE_TOUCH_AFTER_S:
                os.utime(cache_file)  # mark as used, so the prune deletes unused tiles first
        except OSError:
            pass
        return FileResponse(str(cache_file), media_type=media_type, headers=_tile_headers())

    identity = request_identity(request)
    if not _check_fetch_rate(identity):
        raise HTTPException(
            status_code=429,
            detail={"code": "MAP_TILE_RATE_LIMITED", "message": "Tile fetch budget exhausted; cached tiles still serve."},
            headers={"Retry-After": str(_retry_after_s(identity))},
        )

    url = _upstream_url(layer, z, x, y)
    try:
        data, content_type = _fetch_upstream(url)
        _validate_tile_payload(data, content_type)
    except UpstreamTileError as exc:
        raise HTTPException(
            status_code=502,
            detail={"code": "MAP_TILE_UPSTREAM_FAILED", "message": exc.reason},
            headers={"Retry-After": "5"},
        ) from exc

    _store_tile(cache_file, data)
    return Response(content=data, media_type=_sniff_image_type(data[:12]), headers=_tile_headers())

