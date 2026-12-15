"""Cost of one cold anonymous /reels open, request by request, on whichever tree is on PYTHONPATH.

Seeds the production catalog size (279 posts, 25 creators) into a throwaway database, then
replays the 20 requests of the probe's `player_open` (docs/perf-probes/2026-12-14/player_probe.py)
as a first-time visitor, one at a time, through the full ASGI stack. For each path it reports the
median wall time, the median process CPU time (every thread of the process), the SQL statements
and the response size. CPU per open is the figure that sets capacity: a saturated box serves
(cores / CPU per open) opens per second.

usage: PYTHONPATH=<tree> PYTHON_DOTENV_DISABLED=1 .venv/bin/python open_profile.py <label>
env:   DB_URL      a throwaway Postgres URL (default: SQLite in a temp dir). The schema is dropped.
       STATIC_DIR  a built SPA (web/dist); default: the tree's server/static
       OPENS       timed opens (default 30), after 3 warm-up opens
       PROFILE=path  cProfile that one path over the timed opens and print the top of it
       PROFILE_OUT=file  also save that profile (for `group_profile.py`)
       JSON=1      print one JSON line per path instead of the table
       OPEN_PATHS  a JSON list of paths to replay instead of the open; "POST <event_type>" sends one
                   player event ("POST view" a completed view) as a returning anonymous viewer
       SIGNED_IN=1 replay as one signed-in viewer, cookies kept
       COMPARE_COLD=n  compare the first feed page of n first-time anonymous visitors, then exit
       WARM        warm-up opens before timing (default 3)
"""
import cProfile
import io
import json
import os
import pstats
import random
import re
import statistics
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import pytest

label = sys.argv[1] if len(sys.argv) > 1 else "run"
N_POSTS = int(os.environ.get("N_POSTS", 279))
OPENS = int(os.environ.get("OPENS", 30))
random.seed(7)
tmp = tempfile.mkdtemp()
os.chdir(tmp)
mp = pytest.MonkeyPatch()
mp.delenv("SX_ENV", raising=False)
mp.setenv("SX_SECURITY_SECRET", "test-only-security-secret")

with patch("dotenv.load_dotenv"):
    from server import app as app_module
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker

from server.routers import reels
from server.social import database, safety
from server.social.database import Base, get_db
from server.social.models import Post, PostLike, User
from server.social.services import create_or_update_post

TAGS = [f"tag{i}" for i in range(40)]
CITIES = [("Tokyo", "Japan"), ("Hanoi", "Vietnam"), ("Paris", "France"), ("Seattle", "United States"), ("Sydney", "Australia")]
ITEMS = []
DB_URL = os.environ.get("DB_URL")
if DB_URL:
    engine = create_engine(DB_URL, pool_size=5, max_overflow=10)
    Base.metadata.drop_all(engine)
else:
    engine = create_engine("sqlite:///" + os.path.join(tmp, "p.db"), connect_args={"check_same_thread": False})
Base.metadata.create_all(engine)
Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
mp.setattr(database, "SessionLocal", Session)
mp.setattr(safety, "SessionLocal", Session)
start = datetime(2026, 9, 1, tzinfo=timezone.utc)
with Session() as db:
    users = []
    for i in range(25):
        u = User(id=f"u{i}", username=f"u{i}", username_norm=f"u{i}", display_name=f"User {i}", status="active")
        db.add(u)
        users.append(u)
    db.flush()
    for n in range(N_POSTS):
        rel = f"uploads/u{n % 25}/reel{n}.mp4"
        city, country = random.choice(CITIES)
        create_or_update_post(
            db, media_path=rel, media_type="video", owner=users[n % 25], title=f"Reel {n} {city}",
            caption=f"A walk around {city} #{random.choice(TAGS)}", tags=random.sample(TAGS, 3),
            location={"city": city, "country": country}, created_at=start + timedelta(hours=7 * n),
        )
        ITEMS.append({"rel_path": rel, "path": f"output/{rel}", "filename": f"reel{n}.mp4", "folder": "uploads",
                      "size_human": "20 MB", "mtime": 1_700_000_000 + n, "media_type": "video"})
    db.flush()
    posts = db.query(Post).all()
    for u in users:
        for p in random.sample(posts, 30):
            db.add(PostLike(user_id=u.id, post_id=p.id))
    from server.social import models as M
    if hasattr(M, "PostRecommendationDailyStats"):
        today = datetime.now(timezone.utc).date()
        for p in posts:
            for d in range(7):
                db.add(M.PostRecommendationDailyStats(
                    post_id=p.id, day=today - timedelta(days=d), impressions=random.randint(5, 200),
                    qualified_views=random.randint(1, 50), completions=random.randint(0, 20),
                    likes=random.randint(0, 10), saves=0, shares=0))
    db.commit()

static = Path(os.environ["STATIC_DIR"]) if os.environ.get("STATIC_DIR") else None
if static:
    real_mount = app_module.mount_spa
    mp.setattr(app_module, "mount_spa", lambda app, _dir: real_mount(app, static))
mp.setattr(reels.SM, "scan_output_media", lambda _root: [])
mp.setattr(reels, "post_media_items", lambda _db=None: [dict(i) for i in ITEMS])
mp.setattr(reels, "slide_media_paths", lambda _db=None: set())
mp.setattr(reels, "META_FILE", os.path.join(tmp, "m.json"))
mp.setattr(reels, "COMMENTS_FILE", os.path.join(tmp, "c.json"))
# Keep the real shared rate-limit write (production does it), with a limit nobody reaches.
real_check = reels.rate_limiter.check
mp.setattr(reels.rate_limiter, "check", lambda db, key, limit, window, **k: real_check(db, key, 10**9, window, **k))

queries = [0]
event.listen(engine, "before_cursor_execute", lambda *a, **k: queries.__setitem__(0, queries[0] + 1))


def override_get_db():
    with Session() as db:
        yield db


app = app_module.create_app()
app.dependency_overrides[get_db] = override_get_db
client = TestClient(app)
H = {"Accept-Encoding": "gzip", "CF-Connecting-IP": "10.0.0.1"}
PLAYER = "/api/reels/player-inline?folder=ALL+FOLDERS&codec=hevc&search=&sort=for_you&start=0"
OPEN = os.environ.get("OPEN_PATHS")


EVENT_POST = posts[0].id
SIGNED_IN = bool(os.environ.get("SIGNED_IN"))
if SIGNED_IN:
    # A returning signed-in viewer: one account, its cookies kept on every request.
    sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tests"))
    os.environ["SX_PASSWORD_RESET_EXPOSE_TOKEN"] = "1"
    from verified_signup import register_verified
    signup = register_verified(client, json={"email": "viewer@example.com", "username": "viewer",
                                             "password": "correct-horse-battery", "accept_terms": True,
                                             "display_name": "viewer"})
    assert signup.status_code == 200, signup.text[:300]


def get(path):
    if path.startswith("POST "):
        # One per-reel write from the player, as a returning anonymous viewer (cookie kept).
        kind, _, rest = path[5:].partition(" ")
        body = {"event_type": kind, "post_id": EVENT_POST, "source": "reels", "client_event_id": os.urandom(8).hex()}
        if kind == "view":
            return client.post(f"/api/posts/{EVENT_POST}/view", json={"watch_ms": 4000, "completed": True}, headers=H)
        return client.post("/api/events", json=body, headers=H)
    if not SIGNED_IN:
        client.cookies.clear()  # every request of the probe is a first-time visitor
    return client.get(path, headers=H)


body = get(PLAYER).text
scripts = sorted(set(re.findall(r"/(?:api/reels/player-script|player-assets)/[A-Za-z0-9_./-]+?\.js(?:\?v=[0-9a-f]+)?", body)))
PATHS = json.loads(OPEN) if OPEN else (
    ["/reels", "/api/config", "/api/health", "/api/messages/capabilities", "/api/billing/catalog", "/api/auth/me", PLAYER,
     "/api/reels?folder=ALL+FOLDERS&codec=hevc&search=&sort=for_you&limit=60&refresh=false"] + scripts)
if os.environ.get("COMPARE_COLD"):
    # Do two first-time anonymous visitors get the same first page, in the same order?
    pages = []
    for _ in range(int(os.environ["COMPARE_COLD"])):
        client.cookies.clear()
        feed = client.get("/api/reels/feed?sort=for_you&limit=12", headers=H).json()
        pages.append([item.get("post_id") for item in feed.get("items", feed.get("videos", []))])
    first = pages[0]
    print("cold first pages:", len(pages), "identical order:", sum(p == first for p in pages),
          "same set:", sum(set(p) == set(first) for p in pages),
          "mean overlap with the first:", round(statistics.mean(len(set(p) & set(first)) for p in pages), 1), "of", len(first))
    sys.exit(0)
PROFILE = os.environ.get("PROFILE")


WRITTEN_TABLES = ("rate_limit_events", "recommendation_sessions", "recommendation_requests",
                  "recommendation_impressions", "engagement_events")


def pg_writes():
    """WAL position and rows inserted so far (Postgres only): what one open writes."""
    if engine.dialect.name != "postgresql":
        return None
    from sqlalchemy import text
    with engine.connect() as conn:
        lsn = conn.execute(text("SELECT pg_current_wal_lsn() - '0/0'::pg_lsn")).scalar()
        rows = {t: conn.execute(text(f"SELECT count(*) FROM {t}")).scalar() for t in WRITTEN_TABLES}
    return lsn, rows



prof = cProfile.Profile() if PROFILE else None
rows = {p: [] for p in PATHS}
WARM = int(os.environ.get("WARM", 3))
before = pg_writes() if WARM == 0 else None
for k in range(WARM + OPENS):
    for path in PATHS:
        q0, c0, t0 = queries[0], time.process_time(), time.perf_counter()
        if prof and k >= WARM and path.startswith(PROFILE):
            prof.enable()
        r = get(path)
        if path.startswith("POST "):
            assert r.status_code < 300, (path, r.status_code, r.text[:300])
        if prof:
            prof.disable()
        wall, cpu, nq = (time.perf_counter() - t0) * 1e3, (time.process_time() - c0) * 1e3, queries[0] - q0
        assert path.startswith("POST ") or r.status_code in (200, 404 if path == "/reels" and not static else 200), (path, r.status_code, r.text[:200])
        if k == WARM - 1 and path == PATHS[-1]:
            before = pg_writes()
        if k >= WARM:
            rows[path].append((wall, cpu, nq, len(r.content), r.headers.get("cache-control", "")))

after = pg_writes()
if before and after:
    wal = (after[0] - before[0]) / OPENS
    ins = {k: (v - before[1].get(k, 0)) / OPENS for k, v in after[1].items() if v - before[1].get(k, 0)}
    print(f"writes per open: WAL {wal / 1024:.1f} KB, rows inserted {sum(ins.values()):.1f} "
          + json.dumps({k: round(v, 1) for k, v in sorted(ins.items())}))
tot_w = tot_c = tot_q = tot_m = 0
out = []
for path, rs in rows.items():
    w, c = statistics.median(x[0] for x in rs), statistics.median(x[1] for x in rs)
    cmin = min(x[1] for x in rs)
    q, b, cc = statistics.median(x[2] for x in rs), rs[-1][3], rs[-1][4]
    tot_w, tot_c, tot_q, tot_m = tot_w + w, tot_c + c, tot_q + q, tot_m + cmin
    out.append(dict(path=path.split("?")[0], wall_ms=round(w, 1), cpu_ms=round(c, 1), cpu_min_ms=round(cmin, 1),
                    queries=q, bytes=b, cache_control=cc))
if os.environ.get("JSON"):
    for o in out:
        print(json.dumps(o))
else:
    print(f"{label}: db={engine.dialect.name} posts={N_POSTS} opens={OPENS} requests/open={len(PATHS)}")
    print(f"{'path':58} {'wall':>7} {'cpu':>7} {'cpumin':>7} {'q':>4} {'bytes':>8}  cache-control")
    for o in out:
        print(f"{o['path'][:58]:58} {o['wall_ms']:7.1f} {o['cpu_ms']:7.1f} {o['cpu_min_ms']:7.1f} {o['queries']:4.0f} {o['bytes']:8d}  {o['cache_control'][:50]}")
    print(f"{'TOTAL per open':58} {tot_w:7.1f} {tot_c:7.1f} {tot_m:7.1f} {tot_q:4.0f}")
    print(f"load average at the end: {os.getloadavg()[0]:.1f}")
if prof:
    s = io.StringIO()
    pstats.Stats(prof, stream=s).sort_stats("cumulative").print_stats(40)
    print(s.getvalue())
    if os.environ.get("PROFILE_OUT"):
        prof.dump_stats(os.environ["PROFILE_OUT"])
