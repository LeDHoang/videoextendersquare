"""Group a saved cProfile by layer: how much of a request is the ORM, the driver, our code, the framework.

    python group_profile.py <profile file> [n_requests]

Self time (tottime) of every function, summed by the layer its file belongs to.
"""
import pstats
import sys
from collections import defaultdict

LAYERS = [  # first match wins
    ("sqlalchemy ORM/core", ("sqlalchemy/",)),
    ("psycopg driver (incl. waiting on Postgres)", ("psycopg/", "psycopg_pool/", "psycopg_binary")),
    ("pydantic / json", ("pydantic", "json/", "orjson")),
    ("templates", ("jinja2/", "markupsafe/")),
    ("framework (starlette/fastapi/anyio)", ("starlette/", "fastapi/", "anyio/", "httpx/", "h11/")),
    ("recommendations (our code)", ("server/social/recommendations/",)),
    ("other server code (our code)", ("server/",)),
    ("python stdlib", ("/lib/python3",)),
]

stats = pstats.Stats(sys.argv[1]).stats
n = int(sys.argv[2]) if len(sys.argv) > 2 else 1
total = defaultdict(float)
for (path, _line, _name), (_cc, _nc, tottime, _ct, _callers) in stats.items():
    layer = next((name for name, keys in LAYERS if any(k in path for k in keys)), "builtins / C calls")
    total[layer] += tottime
grand = sum(total.values())
for layer, t in sorted(total.items(), key=lambda kv: -kv[1]):
    print(f"{layer:46} {t * 1000 / n:7.1f} ms/request  {100 * t / grand:5.1f}%")
print(f"{'total (profiled, inflated by cProfile)':46} {grand * 1000 / n:7.1f} ms/request")
