"""Split the recommendation step of a cold player-inline: CPU (process_time) per request.

    OPEN_PROFILE=open_profile.py OPEN_PATHS=... DB_URL=... python time_writes.py

Like time_rank.py; the db.* lines count only calls made inside the feed step.
Nested steps overlap: 1c includes 1c.1-1c.6 and its db calls.
"""
import os, runpy, sys, time
from collections import defaultdict
from unittest.mock import patch
with patch("dotenv.load_dotenv"):
    import server.app  # noqa: F401
from server.social.recommendations import service
from server.routers import reels
from sqlalchemy.orm import Session
acc, calls = defaultdict(float), defaultdict(int)
inside = [0]
def timed(owner, name, label, only_inside=False, scope=False):
    fn = getattr(owner, name)
    def wrapper(*a, **k):
        if only_inside and not inside[0]:
            return fn(*a, **k)
        if scope: inside[0] += 1
        t = time.process_time()
        try:
            return fn(*a, **k)
        finally:
            acc[label] += time.process_time() - t; calls[label] += 1
            if scope: inside[0] -= 1
    setattr(owner, name, wrapper)
timed(reels, "_recommendation_feed_data", "1 feed data", scope=True)
timed(service, "get_reel_page", "1z get_reel_page")
timed(service, "_replay_reel_page", "1y replay")
timed(service, "_resolve_session", "1a _resolve_session (session row)")
timed(service, "_materialize_reel_page", "1c materialize")
timed(service, "_pipeline_context", "1c.1 context")
timed(service, "gather_source_hits", "1c.2 sources")
timed(service, "rank_candidates", "1c.3 scoring")
timed(service, "rerank_page", "1c.4 rerank")
timed(service, "_provenance", "1c.5 _provenance")
timed(service, "_page_from_request", "1c.6 _page_from_request")
timed(Session, "flush", "db flush", only_inside=True)
timed(Session, "commit", "db commit", only_inside=True)
timed(Session, "add", "db add", only_inside=True)
timed(Session, "execute", "db execute (queries)", only_inside=True)
timed(Session, "_autoflush", "db autoflush", only_inside=True)
from server.social import auth as _auth
timed(_auth.RateLimiter, "_check_shared", "2a rate limit (shared, 1 insert + commit)", only_inside=True)
for name in ("_hidden_paths","_apply_filters","scoped_media_paths","ensure_anonymous_cookie","_build_payload","_bounded_activity_window"):
    if hasattr(reels, name): timed(reels, name, "2b reels." + name, only_inside=True)
timed(reels, "_build_payload_entries", "2c reels._build_payload_entries", only_inside=True)
timed(reels, "reel_records", "2d reels.reel_records", only_inside=True)
timed(reels, "reel_records_version", "2e reels.reel_records_version", only_inside=True)
def report():
    n = calls["1 feed data"]
    for k in sorted(acc):
        print(f"{k:38} {acc[k]*1000/max(n,1):6.2f} ms/request  ({calls[k]} calls)")
sys.argv = ["open_profile.py", "rank"]
try:
    runpy.run_path(os.environ["OPEN_PROFILE"], run_name="__main__")
finally:
    report()
