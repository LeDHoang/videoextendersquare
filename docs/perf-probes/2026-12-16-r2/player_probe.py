#!/usr/bin/env python3
"""Max concurrent players, loopback on the VPS (no Cloudflare). Read-only GETs, 20 s per step.

Targets:
  player_inline  the SPA's player route alone
  player_open    a cold open of /reels as a first-time visitor: the shell, the boot API calls,
                 player-inline, the first reels page and the ten player scripts (no browser cache)
Each worker is one player opening back to back (closed loop). Steps go past the 11-12 run's 50.
Stops a target when p95 per request passes 3 s or any non-200 shows up.
2026-12-14 run: player_open stops at 50 players (the owner's cap) and adds steps 8, 12 and 14 to
pin the open p95 of 1.5 s; each player_open step also reports p50/p95 per path.
PORT=8080 is the proxy (what visitors get), 8000 the writer alone.
2026-12-16 run: adds player_open_origin, the part of a first anonymous open that still reaches the
origin once the Cloudflare edge holds the cacheable rest (docs/perf-probes/2026-12-15-scale-plan.md):
the shell, the three uncached boot calls and player-inline. The edge serves /api/config, /api/reels
and the /player-assets/ scripts; the new SPA no longer asks /api/messages/capabilities when anonymous.
2026-12-16 round 2: adds player_open_now. Since the Cache Rule also covers /api/auth/me,
/api/billing/catalog and /api/health (about 02:30 ICT), only the shell and player-inline reach the origin.
"""
import http.client, json, os, re, sys, threading, time

ORIGIN, HOST = ("127.0.0.1", int(os.environ.get("PORT", 8080))), "echomultiverse.com"
STEP_S, STEPS = 20, [1, 2, 5, 10, 15, 25, 50, 75, 100, 150]
OPEN_STEPS = [1, 2, 5, 8, 10, 12, 14, 15, 25, 50]
STEPS_BY = {"player_open": OPEN_STEPS, "player_open_origin": OPEN_STEPS, "player_open_now": OPEN_STEPS}
STOP_P95_MS = 3000
BASE_H = {"Host": HOST, "X-Forwarded-Proto": "https", "Accept-Encoding": "gzip", "User-Agent": "echo-loadprobe/player"}
PLAYER = "/api/reels/player-inline?folder=ALL+FOLDERS&codec=hevc&search=&sort=for_you&start=0"


def fetch(path):
    c = http.client.HTTPConnection(*ORIGIN, timeout=30)
    c.request("GET", path, headers={**BASE_H, "CF-Connecting-IP": "10.250.0.1"})
    body = c.getresponse().read().decode(errors="replace")
    c.close()
    return body


scripts = sorted(set(re.findall(r"(?:/api/reels/player-script/|/player-assets/)[A-Za-z0-9_.-]+\?v=[0-9a-f]+", fetch(PLAYER))))
TARGETS = {
    "player_inline": [PLAYER],
    "player_open": ["/reels", "/api/config", "/api/health", "/api/messages/capabilities", "/api/billing/catalog",
                    "/api/auth/me", PLAYER,
                    "/api/reels?folder=ALL+FOLDERS&codec=hevc&search=&sort=for_you&limit=60&refresh=false"] + scripts,
    "player_open_origin": ["/reels", "/api/health", "/api/billing/catalog", "/api/auth/me", PLAYER],
    "player_open_now": ["/reels", PLAYER],
}


def pct(xs, p):
    xs = sorted(xs)
    return round(xs[min(len(xs) - 1, int(len(xs) * p))]) if xs else None


def step(paths, conc):
    rows, opens, lock = [], [], threading.Lock()
    stop_at = time.perf_counter() + STEP_S

    def worker(i):
        headers = dict(BASE_H)
        c = http.client.HTTPConnection(*ORIGIN, timeout=60)
        k = 0
        while time.perf_counter() < stop_at:
            s0, ok = time.perf_counter(), True
            for path in paths:
                k += 1
                headers["CF-Connecting-IP"] = f"10.{conc % 250}.{i % 250 + 1}.{k % 250 + 1}"
                t0 = time.perf_counter()
                try:
                    c.request("GET", path, headers=headers)
                    r = c.getresponse()
                    r.read()
                    status = r.status
                except Exception:  # noqa: BLE001 - count it and reconnect
                    status = 0
                    c.close()
                    c = http.client.HTTPConnection(*ORIGIN, timeout=60)
                ok = ok and status == 200
                with lock:
                    rows.append((status, (time.perf_counter() - t0) * 1e3, path))
            with lock:
                opens.append(((time.perf_counter() - s0) * 1e3, ok))
        c.close()

    t0 = time.perf_counter()
    threads = [threading.Thread(target=worker, args=(i,)) for i in range(conc)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    wall = time.perf_counter() - t0
    good = [ms for status, ms, _ in rows if status == 200]
    statuses = {}
    for status, _, _ in rows:
        statuses[str(status)] = statuses.get(str(status), 0) + 1
    od = [d for d, ok in opens if ok]
    per_path = {}
    if len(paths) > 1:
        for path in dict.fromkeys(paths):
            ms = [m for status, m, p in rows if p == path and status == 200]
            per_path[path.split("?")[0]] = dict(n=len(ms), p50=pct(ms, .5), p95=pct(ms, .95))
    return dict(per_path=per_path, conc=conc, n=len(rows), statuses=statuses, good_rps=round(len(good) / wall, 2),
                p50=pct(good, .5), p95=pct(good, .95), p99=pct(good, .99), max=pct(good, 1),
                open=dict(per_min=round(len(od) / wall * 60, 1), n=len(opens), p50=pct(od, .5), p95=pct(od, .95),
                          p99=pct(od, .99), max=pct(od, 1)))


print("scripts", len(scripts), flush=True)
for name, paths in TARGETS.items():
    if sys.argv[1:] and name not in sys.argv[1:]:
        continue
    for conc in STEPS_BY.get(name, STEPS):
        s = step(paths, conc)
        print(name, json.dumps(s), flush=True)
        if not s["p95"] or s["p95"] > STOP_P95_MS or list(s["statuses"]) != ["200"]:
            break
        time.sleep(3)
