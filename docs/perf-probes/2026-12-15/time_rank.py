"""Time the steps of the recommendation feed with process_time, no profiler.

    OPEN_PROFILE=open_profile.py OPEN_PATHS=... N_POSTS=... python time_rank.py

Wraps a few functions, replays the open with open_profile.py, prints CPU ms per request.
Nested steps overlap: 1c (materialize) includes 4 (rerank_page).
"""
import os, runpy, sys, time, atexit
from collections import defaultdict
from unittest.mock import patch
with patch("dotenv.load_dotenv"):
    import server.app  # noqa: F401
from server.social.recommendations import service
from server.routers import reels
acc, calls = defaultdict(float), defaultdict(int)
def timed(mod, name, label):
    fn = getattr(mod, name)
    def wrapper(*a, **k):
        t = time.process_time()
        try:
            return fn(*a, **k)
        finally:
            acc[label] += time.process_time() - t; calls[label] += 1
    setattr(mod, name, wrapper)
timed(reels, "_recommendation_feed_data", "1 feed data (whole recommendation step)")
timed(service, "get_reel_page", "1a get_reel_page")
timed(service, "_pipeline_context", "1b context (queries, stats, catalog)")
timed(service, "_materialize_reel_page", "1c materialize page (writes rows)")
timed(reels, "_scan_cached", "1d reels._scan_cached + filtering")
timed(service, "gather_source_hits", "2 sources")
timed(service, "rank_candidates", "3 features + scoring")
timed(service, "rerank_page", "4 rerank_page")
def report():
    n = calls["1 feed data (whole recommendation step)"]
    for k in sorted(acc):
        print(f"{k:42} {acc[k]*1000/max(n,1):6.2f} ms/request  ({calls[k]} calls)")
sys.argv = ["open_profile.py", "rank"]
def go():
    try:
        runpy.run_path(os.environ["OPEN_PROFILE"], run_name="__main__")
    finally:
        report()
go()
