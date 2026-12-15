#!/usr/bin/env python3
"""Tables for the 2026-12-14 README: this run against 11-22 (r1) and r4 (11-24).

usage: python3 compare.py   (from this folder; reads raw/ here and ../2026-11-22/)
"""
import json, os, re

HERE = os.path.dirname(os.path.abspath(__file__))
OLD = os.path.join(HERE, "..", "2026-11-22")
RUNS = {
    "11-22": {"player": f"{OLD}/raw/player-proxy.log", "proxy": f"{OLD}/raw/loopback-proxy.log", "writer": f"{OLD}/raw/loopback-writer.log"},
    "r4": {"player": f"{OLD}/raw-5c327ce/player-proxy-r4.log", "proxy": f"{OLD}/raw-5c327ce/loopback-proxy-r4.log", "writer": f"{OLD}/raw-5c327ce/loopback-writer-r4.log"},
    "12-14": {"player": f"{HERE}/raw/player-proxy.log", "proxy": f"{HERE}/raw/loopback-proxy.log", "writer": f"{HERE}/raw/loopback-writer.log"},
}


def load(path):
    out = {}
    if not os.path.exists(path):
        return out
    for line in open(path):
        m = re.match(r"(\w+) (\{.*\})$", line.strip())
        if m:
            out.setdefault(m.group(1), []).append(json.loads(m.group(2)))
    return out


data = {run: {k: load(p) for k, p in paths.items()} for run, paths in RUNS.items()}


def ceiling(steps, key="good_rps"):
    return max((s[key] for s in steps), default=None)


def best_step(steps, limit_ms, field):
    ok = [s["conc"] for s in steps if field(s) is not None and field(s) <= limit_ms]
    return max(ok) if ok else None


print("## player_open (cold /reels open), through the proxy\n")
for run in RUNS:
    steps = data[run]["player"].get("player_open", [])
    print(f"### {run}\n\n| Players | Opens/min | Open p50 | Open p95 | Open p99 | Req p95 | statuses |\n|---|---|---|---|---|---|---|")
    for s in steps:
        o = s["open"]
        print(f"| {s['conc']} | {o['per_min']} | {o['p50']} | {o['p95']} | {o['p99']} | {s['p95']} | {s['statuses']} |")
    for lim in (1000, 1500, 2000):
        print(f"\nhighest step with open p95 <= {lim} ms: {best_step(steps, lim, lambda s: s['open']['p95'])}")
    print()

print("## player_inline alone, through the proxy\n\n| Players | " + " | ".join(f"{r} rps / p95" for r in RUNS) + " |\n|---|" + "---|" * len(RUNS))
concs = sorted({s["conc"] for r in RUNS for s in data[r]["player"].get("player_inline", [])})
for c in concs:
    cells = []
    for r in RUNS:
        s = next((s for s in data[r]["player"].get("player_inline", []) if s["conc"] == c), None)
        cells.append(f"{s['good_rps']} / {s['p95']}" if s else "")
    print(f"| {c} | " + " | ".join(cells) + " |")

for side in ("writer", "proxy"):
    print(f"\n## Loopback, {side}: ceiling rps, p95 at c=10, highest step with p95 <= 1 s\n")
    print("| Route | " + " | ".join(f"{r} rps" for r in RUNS) + " | " + " | ".join(f"{r} p95@10" for r in RUNS) + " | " + " | ".join(f"{r} c@1s" for r in RUNS) + " |")
    print("|---|" + "---|" * (3 * len(RUNS)))
    for route in data["11-22"][side]:
        rps, p95, c1 = [], [], []
        for r in RUNS:
            steps = data[r][side].get(route, [])
            if route.startswith("session"):
                rps.append(max((s["session"]["good_per_min"] for s in steps), default=""))
            else:
                rps.append(ceiling(steps) or "")
            s10 = next((s for s in steps if s["conc"] == 10), None)
            p95.append(s10["p95"] if s10 else "")
            c1.append(best_step(steps, 1000, lambda s: s["p95"]) or "")
        print(f"| {route} | " + " | ".join(map(str, rps + p95 + c1)) + " |")
    print("\n(session rows: sessions per minute)")

steps = data["12-14"]["player"].get("player_open", [])
if steps and steps[0].get("per_path"):
    print("\n## player_open per path, 12-14 (p50 / p95 ms)\n")
    paths = list(steps[0]["per_path"])
    print("| Path | " + " | ".join(str(s["conc"]) for s in steps) + " |\n|---|" + "---|" * len(steps))
    for p in paths:
        print(f"| `{p}` | " + " | ".join(f"{s['per_path'][p]['p50']} / {s['per_path'][p]['p95']}" for s in steps) + " |")
